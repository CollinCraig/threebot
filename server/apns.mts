// Native iPhone push through Apple Push Notification service (APNs), with token-based auth.
// Node's own HTTP/2 client and an ES256 JWT signed by node:crypto: no extra dependency. Configured
// by four optional variables; when any is missing the gateway keeps Web Push only and this file
// does nothing.
//
//   APNS_KEY_FILE   path to the AuthKey_<key id>.p8 file from the Apple Developer account
//   APNS_KEY_ID     its 10-character key ID
//   APNS_TEAM_ID    the 10-character team ID
//   APNS_BUNDLE_ID  the iPhone app's bundle ID, sent as apns-topic
import { createPrivateKey, sign, type KeyObject } from "node:crypto";
import { readFileSync } from "node:fs";
import http2 from "node:http2";

export type ApnsEnvironment = "production" | "sandbox";

export type ApnsConfig = { key: KeyObject; keyId: string; teamId: string; bundleId: string };

export const APNS_HOSTS: Record<ApnsEnvironment, string> = {
  production: "https://api.push.apple.com",
  sandbox: "https://api.sandbox.push.apple.com",
};

// Apple refuses a provider token older than an hour and one refreshed more than once every 20
// minutes (429 TooManyProviderTokenUpdates), so one token serves 50 minutes.
const TOKEN_MS = 50 * 60_000;
const REQUEST_MS = 15_000;
// An unused connection closes on its own; the next push opens a new one.
const IDLE_MS = 10 * 60_000;
const KEY_ID = /^[A-Z0-9]{10}$/u;
const BUNDLE_ID = /^[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/u;

/** An APNs device token: hex, 32 bytes today. Apple says the length may grow, so allow up to 100 bytes. */
export function validApnsToken(value: unknown): value is string {
  return typeof value === "string" && value.length % 2 === 0 && /^[0-9a-f]{64,200}$/u.test(value);
}

/** A key file that loads as a P-256 private key, the only kind APNs signs with. */
export function loadApnsKey(pem: string | Buffer): KeyObject {
  const key = createPrivateKey(pem);
  if (key.asymmetricKeyType !== "ec" || key.asymmetricKeyDetails?.namedCurve !== "prime256v1") {
    throw new Error("the APNs key is not a P-256 (ES256) private key");
  }
  return key;
}

/**
 * The APNs settings from the environment, or null when push to the iPhone app is not set up. A set
 * but broken value is logged once and also leaves APNs off, so Web Push keeps working.
 */
export function apnsConfigFromEnv(env: NodeJS.ProcessEnv = process.env, log: (line: string) => void = (line) => console.error(line)): ApnsConfig | null {
  const keyFile = env.APNS_KEY_FILE?.trim();
  const keyId = env.APNS_KEY_ID?.trim();
  const teamId = env.APNS_TEAM_ID?.trim();
  const bundleId = env.APNS_BUNDLE_ID?.trim();
  if (!keyFile && !keyId && !teamId && !bundleId) return null;
  if (!keyFile || !keyId || !teamId || !bundleId) {
    log("apns: set all of APNS_KEY_FILE, APNS_KEY_ID, APNS_TEAM_ID and APNS_BUNDLE_ID to send to the iPhone app; it stays off");
    return null;
  }
  if (!KEY_ID.test(keyId) || !KEY_ID.test(teamId)) {
    log("apns: APNS_KEY_ID and APNS_TEAM_ID are 10 letters and digits; iPhone push stays off");
    return null;
  }
  if (!BUNDLE_ID.test(bundleId)) {
    log("apns: APNS_BUNDLE_ID is not a bundle ID; iPhone push stays off");
    return null;
  }
  try {
    return { key: loadApnsKey(readFileSync(keyFile)), keyId, teamId, bundleId };
  } catch (error) {
    // The message names the problem, never the key.
    log(`apns: couldn't load APNS_KEY_FILE (${(error as NodeJS.ErrnoException).code ?? (error as Error).message}); iPhone push stays off`);
    return null;
  }
}

/** One device to send to. */
export type ApnsDevice = { token: string; environment: ApnsEnvironment };

/** What Apple answered. `reason` is APNs's own word for a refusal, such as Unregistered. */
export type ApnsResult = { status: number; reason?: string; apnsId?: string };

/** An APNs request: the headers that differ per push, and the JSON body. */
export type ApnsRequest = { headers: Record<string, string>; body: string };

/** Whether Apple says this token will never work again, so the gateway forgets it. */
export function apnsTokenGone(result: ApnsResult): boolean {
  return result.status === 410 || (result.status === 400 && result.reason === "BadDeviceToken");
}

const toBase64Url = (value: string | Buffer) => Buffer.from(value).toString("base64url");

/**
 * Sends to APNs over one HTTP/2 connection per host, kept open between pushes as Apple asks.
 * `hosts` and `connectOptions` exist for tests (a local TLS server and its certificate).
 */
export function createApnsClient(config: ApnsConfig, {
  hosts = APNS_HOSTS,
  connectOptions = {},
  now = () => Date.now(),
  timeoutMs = REQUEST_MS,
}: {
  hosts?: Record<ApnsEnvironment, string>;
  connectOptions?: http2.SecureClientSessionOptions;
  now?: () => number;
  timeoutMs?: number;
} = {}) {
  let token: { value: string; issuedAt: number } | null = null;
  const sessions = new Map<string, http2.ClientHttp2Session>();

  /** The provider token, signed again after 50 minutes or when Apple rejects it. */
  function providerToken(): string {
    const time = now();
    if (token && time - token.issuedAt < TOKEN_MS) return token.value;
    const header = toBase64Url(JSON.stringify({ alg: "ES256", kid: config.keyId }));
    const claims = toBase64Url(JSON.stringify({ iss: config.teamId, iat: Math.floor(time / 1000) }));
    // JWS wants the raw r||s pair, not the DER signature node:crypto gives by default.
    const signature = sign("sha256", Buffer.from(`${header}.${claims}`), { key: config.key, dsaEncoding: "ieee-p1363" });
    token = { value: `${header}.${claims}.${toBase64Url(signature)}`, issuedAt: time };
    return token.value;
  }

  function session(origin: string): http2.ClientHttp2Session {
    const open = sessions.get(origin);
    if (open && !open.closed && !open.destroyed) return open;
    const created = http2.connect(origin, connectOptions);
    const forget = () => { if (sessions.get(origin) === created) sessions.delete(origin); };
    created.on("error", forget);
    created.on("goaway", forget);
    created.on("close", forget);
    created.setTimeout(IDLE_MS, () => created.close());
    // An idle connection must not keep the gateway (or a test) running.
    created.unref();
    sessions.set(origin, created);
    return created;
  }

  /** One push, and the provider token it carried (so a rejection only resets that token). */
  function post(device: ApnsDevice, request: ApnsRequest): Promise<ApnsResult & { jwt: string }> {
    return new Promise((resolve, reject) => {
      let stream: http2.ClientHttp2Stream;
      let connection: http2.ClientHttp2Session;
      const jwt = providerToken();
      const origin = hosts[device.environment];
      try {
        connection = session(origin);
        stream = connection.request({
          ":method": "POST",
          ":path": `/3/device/${device.token}`,
          authorization: `bearer ${jwt}`,
          "apns-topic": config.bundleId,
          "content-type": "application/json",
          ...request.headers,
        });
      } catch (error) {
        reject(error);
        return;
      }
      let status = 0;
      let apnsId: string | undefined;
      const chunks: Buffer[] = [];
      const timer = setTimeout(() => {
        stream.close(http2.constants.NGHTTP2_CANCEL);
        // A connection that stops answering stays stalled: drop it so the next push opens a new one.
        if (sessions.get(origin) === connection) sessions.delete(origin);
        connection.destroy();
        reject(new Error("APNs did not answer in time"));
      }, timeoutMs);
      timer.unref?.();
      stream.on("response", (headers) => {
        status = Number(headers[":status"]) || 0;
        const id = headers["apns-id"];
        apnsId = typeof id === "string" ? id : undefined;
      });
      stream.on("data", (chunk: Buffer) => chunks.push(chunk));
      stream.on("error", (error) => { clearTimeout(timer); reject(error); });
      stream.on("end", () => {
        clearTimeout(timer);
        let reason: string | undefined;
        if (chunks.length) {
          try { reason = (JSON.parse(Buffer.concat(chunks).toString("utf8")) as { reason?: unknown }).reason as string | undefined; } catch {}
        }
        resolve({ status, ...(typeof reason === "string" ? { reason } : {}), ...(apnsId ? { apnsId } : {}), jwt });
      });
      stream.end(request.body);
    });
  }

  return {
    async send(device: ApnsDevice, request: ApnsRequest): Promise<ApnsResult> {
      // Only the token this push carried is dropped: pushes refused at the same moment share one
      // new token instead of each signing their own (Apple limits how often a token may change).
      const forget = (jwt: string) => { if (token?.value === jwt) token = null; };
      let { jwt, ...result } = await post(device, request);
      // A token Apple calls expired (a clock jump, a long sleep) is signed again once.
      if (result.status === 403 && result.reason === "ExpiredProviderToken") {
        forget(jwt);
        ({ jwt, ...result } = await post(device, request));
      }
      if (result.status === 403 && (result.reason === "ExpiredProviderToken" || result.reason === "InvalidProviderToken")) forget(jwt);
      return result;
    },
    /** For tests: the token the next push would carry. */
    providerToken,
    close() {
      for (const open of sessions.values()) open.close();
      sessions.clear();
    },
  };
}

export type ApnsClient = ReturnType<typeof createApnsClient>;
