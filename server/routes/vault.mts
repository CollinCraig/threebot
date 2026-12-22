import type { IncomingMessage } from "node:http";
import { cleanSourceToken, type Vault, type VaultInput } from "../vault.mts";
import { listVaults, pullVault, type OnePasswordVault, type PullResult } from "../vault-1password.mts";
import { createRouter, type RouteContext, type SendFn } from "./router.mts";

/** The 1Password calls, so a test can answer them without the CLI. */
export type OnePasswordSource = {
  listVaults: (options: { token: string }) => Promise<OnePasswordVault[]>;
  pull: (options: { token: string; vaultId: string }) => Promise<PullResult>;
};

const defaultSource: OnePasswordSource = {
  listVaults: (options) => listVaults(options),
  pull: (options) => pullVault(options),
};

/** Nothing about a connected source is cacheable: it holds a credential's status and counts. */
const NO_STORE = { "cache-control": "no-store" };

type HttpError = Error & { status?: number };

export function createVaultRoutes({ vault, send, readBody, requireJson, onePassword = defaultSource }: {
  vault: Vault;
  send: SendFn;
  readBody: (req: IncomingMessage, limit?: number) => Promise<VaultInput>;
  requireJson: (req: IncomingMessage) => void;
  onePassword?: OnePasswordSource;
}) {
  const router = createRouter();
  const itemPath = /^\/api\/vault\/([\w-]+)$/;
  // One pull at a time: a double-click must not spend the service account's read limit twice.
  let pulling = false;

  /** The token to use: the one just pasted, else the saved one, checked before it reaches the CLI. */
  async function tokenFor(body: VaultInput): Promise<string | null> {
    const submitted = typeof body.token === "string" && body.token.trim() ? cleanSourceToken(body.token) : "";
    return submitted || (await vault.sourceToken());
  }

  /**
   * Source routes answer their own failures with no-store, so even an error body never lands in a cache.
   */
  function guarded(handler: (ctx: RouteContext) => Promise<unknown>) {
    return async (ctx: RouteContext) => {
      try {
        return await handler(ctx);
      } catch (error) {
        const status = (error as HttpError).status ?? 500;
        return send(ctx.res, status, { error: String((error as HttpError)?.message ?? error) }, NO_STORE);
      }
    };
  }

  // Sources come before the item routes: "sources" is not an item id.
  router.get("/api/vault/sources", guarded(async ({ res }) => send(res, 200, await vault.sources(), NO_STORE)));
  router.put("/api/vault/sources/1password", guarded(async ({ req, res }) => {
    requireJson(req);
    return send(res, 200, await vault.setSource(await readBody(req)), NO_STORE);
  }));
  router.delete("/api/vault/sources/1password", guarded(async ({ res }) => send(res, 200, await vault.clearSource(), NO_STORE)));

  router.post("/api/vault/1password/vaults", guarded(async ({ req, res }) => {
    requireJson(req);
    const body = await readBody(req);
    const token = await tokenFor(body);
    if (!token) return send(res, 400, { error: "Paste a 1Password service-account token first." }, NO_STORE);
    const vaults = await onePassword.listVaults({ token });
    return send(res, 200, { vaults }, NO_STORE);
  }));

  router.post("/api/vault/1password/pull", guarded(async ({ req, res }) => {
    requireJson(req);
    const body = await readBody(req);
    const token = await tokenFor(body);
    if (!token) return send(res, 400, { error: "Paste a 1Password service-account token first." }, NO_STORE);
    const saved = (await vault.sources()).onepassword;
    const vaultId = String(body.vaultId ?? saved?.vaultId ?? "").trim();
    if (!vaultId) return send(res, 400, { error: "Pick a 1Password vault first." }, NO_STORE);
    if (pulling) return send(res, 409, { error: "A pull from 1Password is already running. Wait for it to finish." }, NO_STORE);
    // Taken here, with no await between the check above and this line, so two requests can't both run.
    pulling = true;
    try {
      // Read before the pull: a disconnect while it runs bumps this, and the pull then leaves the
      // connection alone instead of writing the deleted token back.
      const revision = vault.sourceRevision();
      const { items, ignored } = await onePassword.pull({ token, vaultId });
      const vaultName = typeof body.vaultName === "string" && body.vaultName ? body.vaultName : saved?.vaultId === vaultId ? saved.vaultName ?? "" : "";
      const { counts, source } = await vault.commitPull({ items, token, revision, vaultId, vaultName, lastPullAt: new Date().toISOString() });
      console.log(`vault: pulled 1Password vault ${vaultId}: ${counts.added} added, ${counts.updated} updated, ${counts.skipped} unchanged, ${ignored} ignored`);
      return send(res, 200, { ...counts, ignored, source }, NO_STORE);
    } finally {
      pulling = false;
    }
  }));

  router.get("/api/vault", async ({ res }) => send(res, 200, { items: await vault.list() }, { "cache-control": "no-store" }));
  // Keep parser exceptions (which may quote literal input) out of responses and logs.
  const apple = (run: (body: VaultInput) => Promise<unknown>) => async ({ req, res }: RouteContext) => {
    try {
      let body: VaultInput = {};
      if (req.method === "POST") {
        requireJson(req);
        body = await readBody(req, 128 << 10);
        if (body.confirmed !== true) return send(res, 400, { error: "Confirm your selection first." }, NO_STORE);
      }
      const result = await run(body);
      if (typeof result === "string") return send(res, 200, result, { ...NO_STORE, "content-type": "text/csv; charset=utf-8", "content-disposition": 'attachment; filename="threebot-apple-passwords.csv"' });
      return send(res, 200, result, NO_STORE);
    } catch (error) {
      return send(res, (error as HttpError)?.status ?? 500, { error: "Couldn’t finish the transfer. Reopen Apple Passwords transfer and review Vault again." }, NO_STORE);
    }
  };
  router.get("/api/vault/apple-passwords/preview", apple(() => vault.applePasswordsPreview()));
  router.post("/api/vault/apple-passwords/enable", apple(body => vault.trackApplePasswords(true, body.revision)));
  router.post("/api/vault/apple-passwords/disable", apple(body => vault.trackApplePasswords(false, body.revision)));
  router.post("/api/vault/apple-passwords/export", apple(body => vault.appleHandoff("export", body.ids, body.revision)));
  router.post("/api/vault/apple-passwords/complete", apple(body => vault.appleHandoff("complete", body.ids, body.revision)));
  router.post("/api/vault/apple-passwords/import", apple(body => vault.importApplePassword(body.entry, body.revision)));
  router.post("/api/vault", async ({ req, res }) => {
    requireJson(req);
    return send(res, 200, await vault.create(await readBody(req)));
  });
  router.post("/api/vault/import", async ({ req, res }) => {
    requireJson(req);
    const body = await readBody(req, 8 << 20);
    const result = await vault.importItems(body.items);
    console.log(`vault: imported ${result.added} added, ${result.updated} updated, ${result.skipped} skipped`);
    return send(res, 200, result);
  });
  router.get("/api/vault/export.csv", async ({ res, url }) => {
    const type = url.searchParams.get("type") === "contact" ? "contact" : "login";
    console.log(`vault: exported ${type}s as CSV`);
    const name = type === "contact" ? "bot-vault-contacts.csv" : "bot-vault-logins.csv";
    return send(res, 200, await vault.exportCsv(type), { "content-type": "text/csv; charset=utf-8", "content-disposition": `attachment; filename="${name}"`, "cache-control": "no-store" });
  });
  router.get(itemPath, async ({ res, url, match }) => {
    const reveal = url.searchParams.get("reveal") === "1";
    const item = await vault.get(match![1], { reveal });
    if (!item) return send(res, 404, { error: "not found" });
    if (reveal) console.log(`vault: revealed item ${match![1]} in the app`);
    return send(res, 200, item, { "cache-control": "no-store" });
  });
  router.put(itemPath, async ({ req, res, match }) => {
    requireJson(req);
    return send(res, 200, await vault.update(match![1], await readBody(req)));
  });
  router.delete(itemPath, async ({ res, match }) => send(res, 200, await vault.remove(match![1])));
  router.any(/^\/api\/vault(?:\/|$)/, ({ res }) => send(res, 404, { error: "not found" }));
  return { handle: router.handle };
}
