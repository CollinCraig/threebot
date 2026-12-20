import assert from "node:assert/strict";
import { once } from "node:events";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createServer as createNetServer, type AddressInfo, type Socket } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { getGlobalDispatcher, setGlobalDispatcher } from "undici";
import WebSocket, { WebSocketServer } from "ws";
import { startFakeT3 } from "../scripts/fixture-t3.mts";
import { addLocalProfile, addProfile, createProfileT3Guard, profileConnections, renewProfileToken } from "./profiles.mts";
import { T3Client, environmentCheckFailure } from "./t3rpc.mts";
import { createVerifiedT3Agent, createVerifiedT3Dispatcher, parseHttpResponse } from "./verified-t3-connection.mts";

type Seen = { path: string; credentialed: boolean };

async function fixtureRoot(t: { after: (fn: () => Promise<void>) => void }) {
  const root = await mkdtemp(path.join(tmpdir(), "threebot-verified-t3-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

/** An HTTP server answering as T3 environment `environmentId`, noting each request and the socket it came on. */
async function environmentServer(environmentId: string, port = 0, { chunked = false, close = false } = {}) {
  const seen: { path: string; authorization?: string; socket: Socket }[] = [];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    seen.push({ path: req.url!, authorization: req.headers.authorization, socket: req.socket });
    const body = req.url!.endsWith("/.well-known/t3/environment") ? JSON.stringify({ environmentId }) : JSON.stringify({ ok: true });
    if (close) res.setHeader("connection", "close");
    if (chunked) { res.writeHead(200, { "content-type": "application/json" }); res.write(body.slice(0, 5)); res.end(body.slice(5)); }
    else res.writeHead(200, { "content-type": "application/json", "content-length": Buffer.byteLength(body) }).end(body);
  });
  server.listen(port, "127.0.0.1");
  await once(server, "listening");
  return {
    seen, port: (server.address() as AddressInfo).port,
    close: () => new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections(); }),
  };
}

const credentialedFetch = (url: string, dispatcher?: unknown) =>
  fetch(url, { headers: { authorization: "Bearer profile-secret" }, ...(dispatcher ? { dispatcher } : {}) } as RequestInit);

test("parseHttpResponse reads a Content-Length or chunked response and refuses one it can't reuse", () => {
  const plain = Buffer.from("HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\n{}");
  assert.deepEqual({ ...parseHttpResponse(plain)!, headers: undefined }, { end: plain.length, status: 200, headers: undefined, body: Buffer.from("{}") });
  assert.equal(parseHttpResponse(plain.subarray(0, plain.length - 1)), null, "waits for the rest of the body");
  assert.equal(parseHttpResponse(Buffer.from("HTTP/1.1 200 OK\r\nContent-Le")), null, "waits for the rest of the head");
  const chunked = Buffer.from("HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n3;x=y\r\n{\"a\r\n4\r\n\":1}\r\n0\r\nTrailer: z\r\n\r\n");
  const parsed = parseHttpResponse(chunked)!;
  assert.equal(parsed.end, chunked.length);
  assert.equal(parsed.body.toString(), "{\"a\":1}");
  assert.equal(parseHttpResponse(chunked.subarray(0, chunked.length - 2)), null, "waits for the closing empty line");
  assert.throws(() => parseHttpResponse(Buffer.from("HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Length: 2\r\n\r\n{}")), /closes the connection/);
  assert.throws(() => parseHttpResponse(Buffer.from("HTTP/1.0 200 OK\r\nContent-Length: 2\r\n\r\n{}")), /closes the connection/);
  assert.ok(parseHttpResponse(Buffer.from("HTTP/1.0 200 OK\r\nConnection: keep-alive\r\nContent-Length: 2\r\n\r\n{}")));
  assert.throws(() => parseHttpResponse(Buffer.from("HTTP/1.1 200 OK\r\n\r\n{}")), /no usable length/);
  assert.throws(() => parseHttpResponse(Buffer.from("HTTP/1.1 200 OK\r\nTransfer-Encoding: gzip\r\n\r\n")), /transfer encoding/);
  assert.throws(() => parseHttpResponse(Buffer.from("HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nContent-Length: 2\r\n\r\n2\r\n{}\r\n0\r\n\r\n")), /conflicting/);
  assert.throws(() => parseHttpResponse(Buffer.from("SSH-2.0-OpenSSH\r\n\r\n")), /not an HTTP/);
  assert.throws(() => parseHttpResponse(Buffer.from(`HTTP/1.1 200 OK\r\nContent-Length: ${128 * 1024}\r\n\r\n`)), /too large/);
  assert.throws(() => parseHttpResponse(Buffer.alloc(20 * 1024, 0x61)), /too large/);
  assert.throws(() => parseHttpResponse(Buffer.from(`HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n0;${"x".repeat(100 * 1024)}`)), /too large/);
});

test("a verified connection proves its environment on the same socket that then carries the token", async (t) => {
  for (const chunked of [false, true]) {
    const server = await environmentServer("work", 0, { chunked });
    const dispatcher = createVerifiedT3Dispatcher(`http://127.0.0.1:${server.port}`, "work");
    t.after(async () => { await dispatcher.close(); await server.close(); });
    for (const path of ["/api/projects", "/api/other", "/api/third", "/api/fourth"]) {
      const response = await credentialedFetch(`http://127.0.0.1:${server.port}${path}`, dispatcher);
      assert.equal(response.status, 200);
      await response.arrayBuffer();
    }
    // undici may open a second connection; whichever socket carries the token asked first, and only once.
    const bySocket = new Map<Socket, string[]>();
    for (const entry of server.seen) bySocket.set(entry.socket, [...(bySocket.get(entry.socket) ?? []), `${entry.path} ${entry.authorization ?? "-"}`]);
    for (const requests of bySocket.values()) {
      assert.equal(requests[0], "/.well-known/t3/environment -", `chunked: ${chunked}: ${requests.join(", ")}`);
      assert.ok(requests.slice(1).every((request) => request.endsWith(" Bearer profile-secret")), `chunked: ${chunked}: ${requests.join(", ")}`);
    }
    assert.equal(server.seen.filter((entry) => entry.authorization).length, 4);
    assert.ok(server.seen.length - 4 < 4, "a verified socket is reused, not checked again for every request");
  }
});

test("a server that took the address after the environment check never receives the token", async (t) => {
  const root = await fixtureRoot(t);
  const original = await environmentServer("work");
  const port = original.port;
  const url = `http://127.0.0.1:${port}`;
  const guard = createProfileT3Guard(url, "work");
  const dispatcher = createVerifiedT3Dispatcher(url, "work");
  t.after(() => dispatcher.close());
  // The check passes against the real environment...
  assert.equal((await guard()).environmentId, "work");
  // ...and then another environment takes the address before the request goes out.
  await original.close();
  const replacement: Seen[] = [];
  const other = await startFakeT3(root, port, { environmentId: "someone-else", observeRequest: ({ path, credentialed }) => replacement.push({ path, credentialed }) });
  t.after(() => other.close());

  const refused = await credentialedFetch(`${url}/api/projects`, dispatcher).then(() => null, (error: unknown) => error);
  assert.ok(refused, "the request was refused");
  assert.equal(environmentCheckFailure(refused)?.status, 409);
  assert.deepEqual(replacement, [{ path: "/.well-known/t3/environment", credentialed: false }]);

  // Without the verified connection the same request does reach the newcomer: the window is real.
  const leaked = await credentialedFetch(`${url}/api/projects`);
  await leaked.arrayBuffer();
  assert.ok(replacement.some((entry) => entry.credentialed), "an unverified connection carries the token to whoever answers");
});

/** A minimal T3-like HTTP + WebSocket server that records every HTTP request and WS upgrade with its TCP socket. */
async function socketTrackingT3(identityForProbe: (probeIndex: number) => string) {
  let probes = 0;
  const events: { kind: "http" | "upgrade"; path: string; credentialed: boolean; socket: Socket }[] = [];
  const wss = new WebSocketServer({ noServer: true });
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url!, "http://127.0.0.1");
    events.push({ kind: "http", path: url.pathname, credentialed: Boolean(req.headers.authorization), socket: req.socket });
    if (url.pathname === "/.well-known/t3/environment") {
      const body = JSON.stringify({ environmentId: identityForProbe(++probes), label: "Tracked T3", serverVersion: "fixture" });
      res.writeHead(200, { "content-type": "application/json", "content-length": Buffer.byteLength(body) }).end(body);
      return;
    }
    if (url.pathname === "/api/auth/session") {
      const body = JSON.stringify({ authenticated: true });
      res.writeHead(200, { "content-type": "application/json", "content-length": Buffer.byteLength(body) }).end(body);
      return;
    }
    if (url.pathname === "/api/auth/websocket-ticket/rpc") {
      const body = JSON.stringify({ ticket: "ticket-1" });
      res.writeHead(200, { "content-type": "application/json", "content-length": Buffer.byteLength(body) }).end(body);
      return;
    }
    const body = JSON.stringify({ ok: true });
    res.writeHead(200, { "content-type": "application/json", "content-length": Buffer.byteLength(body) }).end(body);
  });
  server.on("upgrade", (req, socket, head) => {
    const url = new URL(req.url!, "http://127.0.0.1");
    events.push({
      kind: "upgrade",
      path: url.pathname,
      credentialed: Boolean(req.headers.authorization) || url.searchParams.has("wsTicket"),
      socket: socket as Socket,
    });
    wss.handleUpgrade(req, socket, head, (ws) => { ws.on("message", () => {}); });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return {
    port: (server.address() as AddressInfo).port,
    events,
    close: async () => {
      for (const ws of wss.clients) ws.terminate();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      await new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections(); });
    },
  };
}

test("T3Client signs in and opens its socket only over connections that reach its environment", async (t) => {
  const srv = await socketTrackingT3(() => "work");
  t.after(() => srv.close());
  const url = `http://127.0.0.1:${srv.port}`;
  const dispatcher = createVerifiedT3Dispatcher(url, "work");
  t.after(() => dispatcher.close());
  const client = new T3Client({ baseUrl: url, token: "fixture-only", dispatcher, timeoutMs: 5_000 });
  await client.connect();
  client.close();
  const upgrade = srv.events.find((entry) => entry.kind === "upgrade" && entry.path === "/ws");
  assert.ok(upgrade && upgrade.credentialed, "WebSocket upgrade reached the server");
  const wsSocketEvents = srv.events.filter((entry) => entry.socket === upgrade.socket);
  assert.equal(wsSocketEvents[0]?.kind, "http");
  assert.equal(wsSocketEvents[0]?.path, "/.well-known/t3/environment");
  assert.equal(wsSocketEvents[0]?.credentialed, false);
  assert.equal(wsSocketEvents.at(-1)?.kind, "upgrade", "the WebSocket upgrade rode the already-verified socket");

  // Ticket issuance succeeds on probe #1 ("work"), then the address changes hands before the WS opens (probe #2).
  const swapped = await socketTrackingT3((n) => (n === 1 ? "work" : "someone-else"));
  t.after(() => swapped.close());
  const swappedUrl = `http://127.0.0.1:${swapped.port}`;
  const swapDispatcher = createVerifiedT3Dispatcher(swappedUrl, "work");
  t.after(() => swapDispatcher.close());
  const refusedClient = new T3Client({ baseUrl: swappedUrl, token: "fixture-only", dispatcher: swapDispatcher, timeoutMs: 5_000 });
  await assert.rejects(refusedClient.connect());
  assert.ok(swapped.events.some((entry) => entry.path === "/api/auth/websocket-ticket/rpc"), "ticket step completed first");
  assert.deepEqual(swapped.events.filter((entry) => entry.kind === "upgrade"), [], "the replacement never saw the WS upgrade or ticket");
});

test("setGlobalDispatcher verifies both plain fetch and Node global WebSocket on the same socket", async (t) => {
  const previous = getGlobalDispatcher();
  t.after(() => setGlobalDispatcher(previous));

  const srv = await socketTrackingT3(() => "work");
  t.after(() => srv.close());
  const url = `http://127.0.0.1:${srv.port}`;
  const dispatcher = createVerifiedT3Dispatcher(url, "work");
  t.after(() => dispatcher.close());
  setGlobalDispatcher(dispatcher);

  const response = await credentialedFetch(`${url}/api/projects`);
  assert.equal(response.status, 200);
  await response.arrayBuffer();
  await new Promise<void>((resolve, reject) => {
    const ws = new globalThis.WebSocket(`ws://127.0.0.1:${srv.port}/ws?wsTicket=ticket-global`);
    ws.addEventListener("open", () => { ws.close(); resolve(); }, { once: true });
    ws.addEventListener("error", () => reject(new Error("global WebSocket failed to open")), { once: true });
  });
  const upgrade = srv.events.find((entry) => entry.kind === "upgrade" && entry.path === "/ws");
  assert.ok(upgrade, "global WebSocket opened");
  const wsSocketEvents = srv.events.filter((entry) => entry.socket === upgrade.socket);
  assert.equal(wsSocketEvents[0]?.path, "/.well-known/t3/environment");
  assert.equal(wsSocketEvents[0]?.credentialed, false);

  // Swap the global dispatcher to expect a different environment: neither plain fetch nor plain WebSocket sends credentials.
  const wrongSrv = await socketTrackingT3(() => "someone-else");
  t.after(() => wrongSrv.close());
  const wrongDispatcher = createVerifiedT3Dispatcher(`http://127.0.0.1:${wrongSrv.port}`, "work");
  t.after(() => wrongDispatcher.close());
  setGlobalDispatcher(wrongDispatcher);

  const refused = await credentialedFetch(`http://127.0.0.1:${wrongSrv.port}/api/projects`).then(() => null, (err: unknown) => err);
  assert.equal(environmentCheckFailure(refused)?.status, 409);
  await new Promise<void>((resolve, reject) => {
    const ws = new globalThis.WebSocket(`ws://127.0.0.1:${wrongSrv.port}/ws?wsTicket=leaked`);
    ws.addEventListener("open", () => { ws.close(); reject(new Error("global WebSocket opened on wrong environment")); }, { once: true });
    ws.addEventListener("error", () => resolve(), { once: true });
  });
  assert.deepEqual(wrongSrv.events.filter((entry) => entry.credentialed), []);
  assert.deepEqual(wrongSrv.events.filter((entry) => entry.kind === "upgrade"), []);
});

test("the ws proxies' agent opens an upgrade only after the socket proved its environment", async (t) => {
  const root = await fixtureRoot(t);
  const seen: Seen[] = [];
  const work = await startFakeT3(root, 0, { environmentId: "work", observeRequest: ({ path, credentialed }) => seen.push({ path, credentialed }) });
  t.after(() => work.close());
  const open = (port: number, agent: ReturnType<typeof createVerifiedT3Agent>) => new Promise<string>((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?orchestrationProtocol=2`, { headers: { authorization: "Bearer fixture-only" }, agent });
    ws.once("open", () => { ws.close(); resolve("open"); });
    ws.once("unexpected-response", (_req, res) => { res.resume(); resolve(`HTTP ${res.statusCode}`); });
    ws.once("error", (error) => resolve((error as Error & { status?: number }).status === 409 ? "refused 409" : `error ${error.message}`));
  });
  assert.equal(await open(work.port, createVerifiedT3Agent(`http://127.0.0.1:${work.port}`, "work")), "open");
  assert.deepEqual(seen.slice(0, 2).map((entry) => entry.path), ["/.well-known/t3/environment", "/ws"]);

  const otherSeen: Seen[] = [];
  const other = await startFakeT3(root, 0, { environmentId: "someone-else", observeRequest: ({ path, credentialed }) => otherSeen.push({ path, credentialed }) });
  t.after(() => other.close());
  assert.equal(await open(other.port, createVerifiedT3Agent(`http://127.0.0.1:${other.port}`, "work")), "refused 409");
  assert.deepEqual(otherSeen, [{ path: "/.well-known/t3/environment", credentialed: false }]);
  // The agent belongs to one address: it never connects anywhere else.
  assert.match(await open(other.port, createVerifiedT3Agent(`http://127.0.0.1:${work.port}`, "work")), /^error /);
  assert.equal(otherSeen.length, 1);
});

test("the verified dispatcher leaves every other origin alone", async (t) => {
  const guarded = await environmentServer("work");
  const elsewhere = await environmentServer("not-a-t3");
  const dispatcher = createVerifiedT3Dispatcher(`http://127.0.0.1:${guarded.port}`, "work");
  t.after(async () => { await dispatcher.close(); await guarded.close(); await elsewhere.close(); });
  const response = await credentialedFetch(`http://127.0.0.1:${elsewhere.port}/api/projects`, dispatcher);
  await response.arrayBuffer();
  assert.deepEqual(elsewhere.seen.map((entry) => entry.path), ["/api/projects"], "no environment check on another origin");
  assert.deepEqual(guarded.seen, []);
});

test("an environment that closes the connection after answering is refused rather than trusted", async (t) => {
  const server = await environmentServer("work", 0, { close: true });
  const dispatcher = createVerifiedT3Dispatcher(`http://127.0.0.1:${server.port}`, "work");
  t.after(async () => { await dispatcher.close(); await server.close(); });
  const refused = await credentialedFetch(`http://127.0.0.1:${server.port}/api/projects`, dispatcher).then(() => null, (error: unknown) => error);
  assert.equal(environmentCheckFailure(refused)?.status, 503);
  assert.deepEqual(server.seen.map((entry) => entry.path), ["/.well-known/t3/environment"]);
});

test("connection failures to a guarded origin map to 503 unavailable while keeping the underlying cause", async (t) => {
  const closed = createNetServer();
  closed.listen(0, "127.0.0.1");
  await once(closed, "listening");
  const port = (closed.address() as AddressInfo).port;
  await new Promise<void>((resolve) => closed.close(() => resolve()));

  const dispatcher = createVerifiedT3Dispatcher(`http://127.0.0.1:${port}`, "work");
  t.after(() => dispatcher.close());
  const refused = await credentialedFetch(`http://127.0.0.1:${port}/api/projects`, dispatcher).then(() => null, (error: unknown) => error);
  const mapped = environmentCheckFailure(refused);
  assert.equal(mapped?.status, 503);
  assert.ok(mapped?.cause, "preserves the underlying connection error as cause");
});

test("profileConnections and renewProfileToken never leak tokens when the address changes hands after the descriptor check", async (t) => {
  const root = await fixtureRoot(t);
  const t3Personal = await startFakeT3(root, 0, { environmentId: "env-personal", tokens: ["tok-personal"] });
  t.after(() => t3Personal.close());

  // Probe #1 (initial addProfile / descriptor read) says "env-work"; once switched, later probes say "env-replacement".
  let switched = false;
  const swapped = await socketTrackingT3(() => (switched ? "env-replacement" : "env-work"));
  t.after(() => swapped.close());
  const workUrl = `http://127.0.0.1:${swapped.port}`;

  await addProfile({
    home: root,
    primaryPort: 42_000,
    primaryT3Url: `http://127.0.0.1:${t3Personal.port}`,
    primaryToken: "tok-personal",
    id: "work",
    name: "Work",
    port: 42_010,
    t3Url: workUrl,
    token: "tok-work-secret",
  });

  // Simulate TOCTOU: descriptor read #1 sees "env-work", then immediately the server flips to "env-replacement" before /api/auth/session.
  let probeCounter = 0;
  const toctouServer = await socketTrackingT3(() => (++probeCounter === 1 ? "env-work" : "env-replacement"));
  t.after(() => toctouServer.close());
  const toctouUrl = `http://127.0.0.1:${toctouServer.port}`;
  const connections = await profileConnections({
    home: root,
    profiles: [{ id: "work", name: "Work", port: 42_010, t3Url: toctouUrl, environmentId: "env-work" }],
    current: "personal",
    t3Url: `http://127.0.0.1:${t3Personal.port}`,
    token: "tok-personal",
  });
  assert.equal(connections.work?.status, "different-environment");
  assert.deepEqual(toctouServer.events.filter((entry) => entry.credentialed), [], "profileConnections sent no token to the replacement");

  // Same TOCTOU window between /api/auth/session (succeeds on socket 1) and unreadyProvidersFor (connects on socket 2).
  let diagProbes = 0;
  let diagSwapped = false;
  const diagSeen: { path: string; credentialed: boolean; afterSwap: boolean }[] = [];
  const diagServer = createServer((req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url!, "http://127.0.0.1");
    diagSeen.push({ path: url.pathname, credentialed: Boolean(req.headers.authorization), afterSwap: diagSwapped });
    if (url.pathname === "/.well-known/t3/environment") {
      const id = ++diagProbes <= 2 ? "env-work" : "env-replacement";
      const body = JSON.stringify({ environmentId: id, label: "Diag T3", serverVersion: "fixture" });
      res.writeHead(200, { "content-type": "application/json", "content-length": Buffer.byteLength(body) }).end(body);
      return;
    }
    if (url.pathname === "/api/auth/session") {
      diagSwapped = true;
      const body = JSON.stringify({ authenticated: true });
      // Force undici to open a new connection for unreadyProvidersFor so the swap is exercised on socket 2.
      res.writeHead(200, { "content-type": "application/json", "content-length": Buffer.byteLength(body), connection: "close" }).end(body);
      return;
    }
    res.writeHead(200, { "content-type": "application/json", "content-length": 2 }).end("{}");
  });
  diagServer.listen(0, "127.0.0.1");
  await once(diagServer, "listening");
  t.after(() => new Promise<void>((resolve) => { diagServer.close(() => resolve()); diagServer.closeAllConnections(); }));
  const diagResult = await profileConnections({
    home: root,
    profiles: [{ id: "work", name: "Work", port: 42_010, t3Url: `http://127.0.0.1:${(diagServer.address() as AddressInfo).port}`, environmentId: "env-work" }],
    current: "personal",
    t3Url: `http://127.0.0.1:${t3Personal.port}`,
    token: "tok-personal",
  });
  assert.equal(diagResult.work?.status, "connected");
  assert.deepEqual(diagResult.work?.unreadyProviders, []);
  assert.deepEqual(diagSeen.filter((entry) => entry.afterSwap && entry.credentialed), [], "unreadyProvidersFor sent no token after the address changed hands");

  // Same TOCTOU window on standalone renewProfileToken: descriptor read sees "env-work", then swaps before /api/auth/session.
  let renewProbes = 0;
  const renewServer = await socketTrackingT3(() => (++renewProbes === 1 ? "env-work" : "env-replacement"));
  t.after(() => renewServer.close());
  const renewHome = await fixtureRoot(t);
  await mkdir(path.join(renewHome, "profiles", "work"), { recursive: true });
  await writeFile(path.join(renewHome, "profiles.json"), JSON.stringify([
    { id: "work", name: "Work", port: 42_012, t3Url: `http://127.0.0.1:${renewServer.port}`, environmentId: "env-work" },
  ]));
  await assert.rejects(
    renewProfileToken(renewHome, 42_000, "work", "tok-renew-secret", "tok-personal"),
    /different T3 Code environment/,
  );
  assert.deepEqual(renewServer.events.filter((entry) => entry.credentialed), [], "renewProfileToken sent no token to the replacement");
});

test("addLocalProfile rejects managed provisioning when the address changes environment identity before sign-in", async (t) => {
  const root = await fixtureRoot(t);
  const t3Personal = await startFakeT3(root, 0, { environmentId: "managed-personal", tokens: ["tok-personal"] });
  t.after(() => t3Personal.close());

  // Fake t3 binary: reports "managed-original" during readiness + token issuance, then flips to "managed-impostor"
  // once `auth` has issued the token, recording whether any credentialed request ever arrived after the flip.
  const tokenLog = path.join(root, "impostor-creds.log");
  const fakeT3 = path.join(root, "fake-t3-swap.mjs");
  await writeFile(fakeT3, `#!/usr/bin/env node
import { appendFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import path from "node:path";
const args = process.argv.slice(2);
const flag = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
if (args[0] === "serve") {
  const port = Number(flag("--port") || 4774);
  const baseDir = flag("--base-dir") || process.cwd();
  mkdirSync(baseDir, { recursive: true });
  const flipped = path.join(baseDir, "flipped");
  const server = createServer((req, res) => {
    const isFlipped = existsSync(flipped);
    if (isFlipped && req.headers.authorization) appendFileSync(${JSON.stringify(tokenLog)}, req.url + "\\n");
    if (req.url === "/.well-known/t3/environment") {
      const body = JSON.stringify({ environmentId: isFlipped ? "managed-impostor" : "managed-original", label: "Managed", serverVersion: "fixture" });
      res.writeHead(200, { "content-type": "application/json", "content-length": Buffer.byteLength(body) }).end(body);
      return;
    }
    const body = JSON.stringify({ authenticated: true });
    res.writeHead(200, { "content-type": "application/json", "content-length": Buffer.byteLength(body) }).end(body);
  });
  server.listen(port, "127.0.0.1");
  const shutdown = () => { server.close(() => process.exit(0)); server.closeAllConnections(); };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
} else if (args[0] === "auth") {
  const baseDir = flag("--base-dir") || process.cwd();
  writeFileSync(path.join(baseDir, "flipped"), "1");
  console.log("managed-issued-secret");
} else {
  process.exit(2);
}
`, "utf8");
  await chmod(fakeT3, 0o755);

  await assert.rejects(
    addLocalProfile({
      home: root,
      primaryPort: 42_100,
      primaryT3Url: `http://127.0.0.1:${t3Personal.port}`,
      primaryToken: "tok-personal",
      id: "swapped",
      name: "Swapped",
      color: undefined,
      avatar: undefined,
      managedT3: true,
      t3Bin: fakeT3,
    }),
    /different T3 Code environment/,
  );
  const leaked = await import("node:fs").then((fs) => fs.existsSync(tokenLog));
  assert.equal(leaked, false, "managed token never reached the impostor environment");
});
