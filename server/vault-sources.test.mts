// A Vault source (the opt-in 1Password connection) has to survive every other Vault write, clear on
// reload, and never hand its token to the app. The routes are driven directly here.
import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { createVault, type Vault } from "./vault.mts";
import { createVaultRoutes, type OnePasswordSource } from "./routes/vault.mts";

const TOKEN = "ops_SOURCETOKEN0123456789abcdefgh";
const VAULT_ID = "vault-work";
const SUMMARY = { id: "1password" as const, vaultId: VAULT_ID, vaultName: "Work", lastPullAt: null };

type TempVault = Vault & { dir: string; reopen: () => Vault };

async function tempVault(t: TestContext): Promise<TempVault> {
  const dir = await mkdtemp(path.join(tmpdir(), "vault-sources-"));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const open = () => createVault({ file: path.join(dir, "vault.enc"), keyFile: path.join(dir, ".vault-key") });
  // A second instance reads the same files, standing in for a node that synced vault.enc over.
  return Object.assign(open(), { dir, reopen: open });
}

type Call = { status: number; body: any; headers: Record<string, string>; handled: boolean };

function harness(vault: Vault, client?: OnePasswordSource) {
  const routes = createVaultRoutes({
    vault,
    onePassword: client,
    requireJson: () => {},
    readBody: async (req) => ((req as unknown as { body?: unknown }).body ?? {}) as Record<string, any>,
    send: (res, status, body, headers = {}) => {
      Object.assign(res, { status, body, headers });
    },
  });
  return async (method: string, target: string, body?: unknown): Promise<Call> => {
    const req = { method, headers: { "content-type": "application/json" }, body } as unknown as IncomingMessage;
    const res = {} as ServerResponse & Call;
    const handled = await routes.handle(req, res, new URL(`http://gateway${target}`));
    return { handled, status: res.status, body: res.body, headers: res.headers ?? {} };
  };
}

test("a connected source survives create, update, remove, saveLogin and importItems", async (t) => {
  const vault = await tempVault(t);
  await vault.setSource({ token: TOKEN, vaultId: VAULT_ID, vaultName: "Work", lastPullAt: "2026-12-19T10:00:00.000Z" });
  const expected = { id: "1password", vaultId: VAULT_ID, vaultName: "Work", lastPullAt: "2026-12-19T10:00:00.000Z" };

  const login = await vault.create({ type: "login", website: "github.com", username: "octo", password: "pw" });
  assert.deepEqual(await vault.sources(), { onepassword: expected }, "create keeps the source");
  await vault.update(login.id, { username: "octo2" });
  assert.deepEqual(await vault.sources(), { onepassword: expected }, "update keeps the source");
  await vault.saveLogin({ website: "gitlab.com", username: "octo", password: "pw2" });
  assert.deepEqual(await vault.sources(), { onepassword: expected }, "saveLogin keeps the source");
  await vault.importItems([{ type: "login", website: "example.com", username: "me", password: "pw3" }]);
  assert.deepEqual(await vault.sources(), { onepassword: expected }, "importItems keeps the source");
  await vault.remove(login.id);
  assert.deepEqual(await vault.sources(), { onepassword: expected }, "remove keeps the source");

  // Everything above is in the file, not just in memory.
  assert.deepEqual(await vault.reopen().sources(), { onepassword: expected });
  assert.equal(await vault.reopen().sourceToken(), TOKEN);
});

test("a partial update keeps the saved token, and disconnect wipes it from the vault file", async (t) => {
  const vault = await tempVault(t);
  await vault.setSource({ token: TOKEN, vaultId: VAULT_ID, vaultName: "Work" });
  assert.deepEqual(await vault.setSource({ lastPullAt: "2026-12-19T11:00:00.000Z" }), { id: "1password", vaultId: VAULT_ID, vaultName: "Work", lastPullAt: "2026-12-19T11:00:00.000Z" });
  assert.equal(await vault.sourceToken(), TOKEN, "a field left out keeps its saved value");

  await vault.create({ type: "login", website: "github.com", username: "octo", password: "pw" });
  assert.deepEqual(await vault.clearSource(), { ok: true });
  assert.deepEqual(await vault.sources(), { onepassword: null });
  assert.equal(await vault.sourceToken(), null);
  assert.deepEqual(await vault.reopen().sources(), { onepassword: null }, "the disconnection is saved");
  assert.equal((await vault.reopen().list()).length, 1, "the logins a source pulled stay after a disconnect");
  assert.ok(!(await readFile(path.join(vault.dir, "vault.enc"), "utf8")).includes(TOKEN));
});

test("reload picks up a vault.enc another node wrote, source included", async (t) => {
  const vault = await tempVault(t);
  await vault.setSource({ token: TOKEN, vaultId: VAULT_ID, vaultName: "Work" });
  assert.equal(await vault.sourceToken(), TOKEN);

  const elsewhere = vault.reopen();
  await elsewhere.setSource({ token: "ops_SYNCEDTOKEN0123456789abcdefgh", vaultId: "vault-synced", vaultName: "Synced" });
  assert.equal(await vault.sourceToken(), TOKEN, "the cached source is served until reload");

  await vault.reload();
  assert.deepEqual(await vault.sources(), { onepassword: { id: "1password", vaultId: "vault-synced", vaultName: "Synced", lastPullAt: null } });
  assert.equal(await vault.sourceToken(), "ops_SYNCEDTOKEN0123456789abcdefgh");
});

test("the source routes answer before the item routes and are never cached", async (t) => {
  const vault = await tempVault(t);
  const call = harness(vault);
  const empty = await call("GET", "/api/vault/sources");
  assert.equal(empty.status, 200, "\"sources\" is not read as an item id");
  assert.deepEqual(empty.body, { onepassword: null });
  assert.equal(empty.headers["cache-control"], "no-store");

  const connected = await call("PUT", "/api/vault/sources/1password", { token: TOKEN, vaultId: VAULT_ID, vaultName: "Work" });
  assert.equal(connected.status, 200);
  assert.deepEqual(connected.body, SUMMARY);
  assert.equal(connected.headers["cache-control"], "no-store");
  assert.ok(!JSON.stringify(connected.body).includes(TOKEN));

  const listed = await call("GET", "/api/vault/sources");
  assert.equal(listed.headers["cache-control"], "no-store");
  assert.deepEqual(listed.body, { onepassword: SUMMARY });
  assert.ok(!JSON.stringify(listed.body).includes(TOKEN), "the app never gets the token back");

  const removed = await call("DELETE", "/api/vault/sources/1password");
  assert.equal(removed.status, 200);
  assert.equal(removed.headers["cache-control"], "no-store");
  assert.deepEqual(removed.body, { ok: true });
  assert.deepEqual((await call("GET", "/api/vault/sources")).body, { onepassword: null });
});

test("the vault picker and a pull use the pasted token, else the saved one", async (t) => {
  const vault = await tempVault(t);
  const used: { token: string; vaultId?: string }[] = [];
  const client: OnePasswordSource = {
    listVaults: async ({ token }) => {
      used.push({ token });
      return [{ id: VAULT_ID, name: "Work" }, { id: "vault-two", name: "Two" }];
    },
    pull: async ({ token, vaultId }) => {
      used.push({ token, vaultId });
      return { items: [{ type: "login", title: "GitHub", websites: ["https://github.com"], username: "octo", password: "gh-secret", hints: "work", botCanRead: false, source: { provider: "1password", vaultId: VAULT_ID, itemId: "item-github" } }], ignored: 3 };
    },
  };
  const call = harness(vault, client);

  const noToken = await call("POST", "/api/vault/1password/vaults", {});
  assert.equal(noToken.status, 400, "nothing to authenticate with yet");
  assert.match(noToken.body.error, /token/i);

  const picker = await call("POST", "/api/vault/1password/vaults", { token: TOKEN });
  assert.equal(picker.status, 200);
  assert.deepEqual(picker.body, { vaults: [{ id: VAULT_ID, name: "Work" }, { id: "vault-two", name: "Two" }] });
  assert.equal(picker.headers["cache-control"], "no-store");
  assert.ok(!JSON.stringify(picker.body).includes(TOKEN), "the picker never echoes the token");

  const noVault = await call("POST", "/api/vault/1password/pull", { token: TOKEN, vaultId: "" });
  assert.equal(noVault.status, 400);

  const pulled = await call("POST", "/api/vault/1password/pull", { token: TOKEN, vaultId: VAULT_ID, vaultName: "Work" });
  assert.equal(pulled.status, 200);
  assert.deepEqual(pulled.body, { added: 1, updated: 0, skipped: 0, ignored: 3, source: { id: "1password", vaultId: VAULT_ID, vaultName: "Work", lastPullAt: pulled.body.source.lastPullAt } });
  assert.equal(pulled.headers["cache-control"], "no-store");
  assert.ok(!JSON.stringify(pulled.body).includes(TOKEN), "a pull's result carries no token");
  assert.deepEqual(used, [{ token: TOKEN }, { token: TOKEN, vaultId: VAULT_ID }]);
  assert.equal((await vault.sources()).onepassword?.vaultName, "Work", "a pull saves the connection");
  assert.equal(await vault.sourceToken(), TOKEN);

  // A later pull with no token pasted reuses the saved one.
  const second = await call("POST", "/api/vault/1password/pull", {});
  assert.equal(second.status, 200);
  assert.deepEqual(used.at(-1), { token: TOKEN, vaultId: VAULT_ID }, "the saved token and vault are reused");
  assert.equal((await vault.list()).length, 1, "a second pull updates instead of adding");
});

test("two pulls fired at the same moment: one runs, the other is refused", async (t) => {
  const vault = await tempVault(t);
  let release = () => {};
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const call = harness(vault, {
    listVaults: async () => [],
    pull: async () => {
      await gate;
      return { items: [], ignored: 0 };
    },
  });
  // Same tick, no await between them: this is the hole a double-click opens.
  const both = Promise.all([
    call("POST", "/api/vault/1password/pull", { token: TOKEN, vaultId: VAULT_ID }),
    call("POST", "/api/vault/1password/pull", { token: TOKEN, vaultId: VAULT_ID }),
  ]);
  await new Promise((resolve) => setTimeout(resolve, 50));
  release();
  const results = await both;
  assert.deepEqual(results.map((result) => result.status).sort(), [200, 409], "only one pull runs");
});

test("a disconnect queued while a pull is running is not undone by it", async (t) => {
  const vault = await tempVault(t);
  await vault.setSource({ token: TOKEN, vaultId: VAULT_ID, vaultName: "Work" });
  let release = () => {};
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const call = harness(vault, {
    listVaults: async () => [],
    pull: async () => {
      await gate;
      return { items: [{ type: "login", title: "Pulled", websites: ["https://pulled.test"], username: "ada", password: "pw", hints: "", botCanRead: false, source: { provider: "1password", vaultId: VAULT_ID, itemId: "item-pulled" } }], ignored: 0 };
    },
  });
  const pending = call("POST", "/api/vault/1password/pull", {});
  await new Promise((resolve) => setTimeout(resolve, 50));
  // Queued behind the pull's own write, not awaited first: this is the ordering that used to restore it.
  const disconnect = call("DELETE", "/api/vault/sources/1password");
  release();
  const done = await pending;
  assert.equal((await disconnect).status, 200);
  assert.equal(done.status, 200);
  assert.equal(done.body.added, 1, "the logins it read still land");
  assert.equal(done.body.source, null);
  assert.deepEqual(await vault.sources(), { onepassword: null }, "the deleted token is not written back");
});

test("a double-click cannot start two pulls at once", async (t) => {
  const vault = await tempVault(t);
  let release = () => {};
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let pulls = 0;
  const call = harness(vault, {
    listVaults: async () => [],
    pull: async () => {
      pulls++;
      await gate;
      return { items: [], ignored: 0 };
    },
  });
  const first = call("POST", "/api/vault/1password/pull", { token: TOKEN, vaultId: VAULT_ID });
  await new Promise((resolve) => setTimeout(resolve, 50));
  const second = await call("POST", "/api/vault/1password/pull", { token: TOKEN, vaultId: VAULT_ID });
  assert.equal(second.status, 409);
  assert.match(second.body.error, /already running/);
  release();
  assert.equal((await first).status, 200);
  assert.equal(pulls, 1, "only one pull ran");
});

test("a failed write leaves the cached source as it was", async (t) => {
  const vault = await tempVault(t);
  const source = { id: "1password", vaultId: VAULT_ID, vaultName: "Work", lastPullAt: null };
  await vault.setSource({ token: TOKEN, vaultId: VAULT_ID, vaultName: "Work" });
  // Turn the vault file into a directory, so the rename the next write needs cannot land.
  await rm(path.join(vault.dir, "vault.enc"));
  await mkdir(path.join(vault.dir, "vault.enc"));
  await assert.rejects(() => vault.clearSource());
  assert.deepEqual(await vault.sources(), { onepassword: source }, "sources are published only once the file is written");
  assert.equal(await vault.sourceToken(), TOKEN);
});

test("a pull that fails answers with no-store, like every other source route", async (t) => {
  const vault = await tempVault(t);
  const call = harness(vault, {
    listVaults: async () => [],
    pull: async () => {
      throw Object.assign(new Error("1Password's read limit for this service account was reached."), { status: 429 });
    },
  });
  const failed = await call("POST", "/api/vault/1password/pull", { token: TOKEN, vaultId: VAULT_ID });
  assert.equal(failed.status, 429);
  assert.equal(failed.headers["cache-control"], "no-store", "an error body is not cacheable either");
  assert.match(failed.body.error, /read limit/);
  assert.ok(!JSON.stringify(failed.body).includes(TOKEN));

  const listFailed = await call("POST", "/api/vault/1password/vaults", {});
  assert.equal(listFailed.status, 400);
  assert.equal(listFailed.headers["cache-control"], "no-store");
});

test("a disconnect during a pull is not undone when that pull finishes", async (t) => {
  const vault = await tempVault(t);
  await vault.setSource({ token: TOKEN, vaultId: VAULT_ID, vaultName: "Work" });
  let release = () => {};
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const call = harness(vault, {
    listVaults: async () => [],
    pull: async () => {
      await gate;
      return { items: [{ type: "login", title: "Pulled", websites: ["https://pulled.test"], username: "ada", password: "pw", hints: "", botCanRead: false, source: { provider: "1password", vaultId: VAULT_ID, itemId: "item-pulled" } }], ignored: 0 };
    },
  });
  const pending = call("POST", "/api/vault/1password/pull", {});
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal((await call("DELETE", "/api/vault/sources/1password")).status, 200);
  release();
  const done = await pending;
  assert.equal(done.status, 200);
  assert.equal(done.body.added, 1, "the logins it read still land");
  assert.equal(done.body.source, null);
  assert.deepEqual(await vault.sources(), { onepassword: null }, "the disconnected token is not saved again");
  assert.equal(await vault.sourceToken(), null);
});

test("a pull in flight never re-saves a token that was swapped underneath it", async (t) => {
  const vault = await tempVault(t);
  await vault.setSource({ token: TOKEN, vaultId: VAULT_ID, vaultName: "Work" });
  let release = () => {};
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const call = harness(vault, {
    listVaults: async () => [],
    pull: async () => {
      await gate;
      return { items: [], ignored: 0 };
    },
  });
  const pending = call("POST", "/api/vault/1password/pull", {});
  await new Promise((resolve) => setTimeout(resolve, 50));
  await vault.setSource({ token: "ops_NEWERTOKEN0123456789abcdef", vaultName: "Newer" });
  release();
  assert.equal((await pending).status, 200);
  assert.equal(await vault.sourceToken(), "ops_NEWERTOKEN0123456789abcdef", "the newer token stays");
});

test("Apple transfer is opt-in, redacted and revision-bound across saves and reopen", async t => {
  const vault = await tempVault(t);
  const call = harness(vault);
  const base = "/api/vault/apple-passwords/";
  const preview = async () => (await call("GET", base + "preview")).body;
  const post = (action: string, body: object) => call("POST", base + action, { confirmed: true, ...body });
  const log = t.mock.method(console, "log", () => {});
  const login = { type: "login", website: "https://site.invalid/path?private", username: "user", password: 'synthetic,"value"', hints: "private note" };
  const { id } = await vault.create(login);
  const excluded = [
    { website: "http://unsafe.invalid" }, { website: "https://user@other.invalid" },
    { website: "https://token.invalid", botCanRead: true }, { username: "" }, { website: "https://empty.invalid", password: "" },
    { website: "https://other.invalid", title: "API key" },
    { website: "https://source.invalid", source: { provider: "1password", vaultId: "v", itemId: "i" } },
  ];
  const hidden = [];
  for (const extra of excluded) hidden.push((await vault.create({ ...login, ...extra })).id);
  await vault.create({ type: "contact", name: "Example" });
  assert.deepEqual(await preview(), { items: [], conflicts: 0, revision: null });
  assert.equal((await post("export", { ids: [id], revision: null })).status, 409);
  assert.equal((await post("enable", { confirmed: false, revision: null })).status, 400);
  const enabled = await post("enable", { revision: null });
  assert.equal(enabled.headers["cache-control"], "no-store");
  const { revision, items } = enabled.body;
  assert.ok(typeof revision === "string");
  assert.deepEqual(items, [{ id, origin: "https://site.invalid", username: "user", stage: "pending" }]);
  const selection = { ids: [id], revision };
  assert.equal((await post("complete", selection)).status, 409);
  for (const ids of [[], [id, id], ...hidden.map(other => [id, other])]) {
    assert.equal((await post("export", { ids, revision })).status, 409);
  }
  assert.equal((await post("export", { ...selection, confirmed: false })).status, 400);
  const csv = await post("export", selection);
  assert.equal(csv.status, 200);
  assert.equal(csv.headers["cache-control"], "no-store");
  assert.ok(csv.body === 'Title,URL,Username,Password,Notes,OTPAuth\r\nsite.invalid,https://site.invalid,user,"synthetic,""value""",,\r\n');
  assert.equal((await post("complete", selection)).status, 409);
  const prepared = await preview();
  assert.equal(prepared.items[0].stage, "prepared");
  const done = await post("complete", { ids: [id], revision: prepared.revision });
  assert.equal(done.status, 200);
  assert.equal((await vault.reopen().applePasswordsPreview()).items[0].stage, "complete");
  await vault.saveLogin({ ...login, password: "changed" });
  assert.equal((await preview()).items[0].stage, "pending");
  await post("export", { ids: [id], revision: (await preview()).revision });
  const before = await preview();
  await vault.importItems([{ ...login, password: "changed again" }]);
  assert.equal((await post("complete", { ids: [id], revision: before.revision })).status, 409);
  assert.equal((await preview()).items[0].stage, "pending");
  await vault.saveLogin({ ...login, website: "new.invalid" });
  assert.equal((await preview()).items.length, 2);
  assert.equal((await post("disable", { revision: (await preview()).revision })).status, 200);
  assert.equal((await vault.reopen().applePasswordsPreview()).revision, null);
  assert.equal(log.mock.callCount(), 0);
});

test("Apple updates require one confirmed, current exact match and preserve aliases and metadata", async t => {
  const vault = await tempVault(t);
  const call = harness(vault);
  const log = t.mock.method(console, "log", () => {});
  const websites = ["https://www.site.invalid/login", "https://alias.invalid"];
  const saved = await vault.create({ type: "login", title: "Example", websites, username: "User", password: "before", hints: "keep" });
  const { revision } = await vault.trackApplePasswords(true, null);
  const entry = { id: saved.id, origin: "https://www.site.invalid", username: "User", password: "after" };
  const update = (extra: object) => call("POST", "/api/vault/apple-passwords/import", { confirmed: true, entry, revision, ...extra });
  assert.equal((await update({ confirmed: false })).status, 400);
  for (const patch of [{ id: "unrelated" }, { origin: "https://site.invalid" }, { origin: websites[1] }, { origin: entry.origin + ":8443" },
    { username: "user" }, { password: "" }, { password: "x".repeat(4001) }]) {
    const result = await update({ entry: { ...entry, ...patch } });
    assert.equal(result.status, 409);
    assert.equal(result.headers["cache-control"], "no-store");
    assert.ok(!JSON.stringify(result.body).includes(entry.password));
  }
  assert.ok((await vault.get(saved.id, { reveal: true }))?.password === "before");
  const result = await update({});
  assert.deepEqual(result.body, { updated: true });
  const changed = await vault.get(saved.id, { reveal: true });
  assert.ok(changed?.password === entry.password);
  assert.deepEqual(changed?.websites, websites);
  assert.equal(changed?.title, saved.title);
  assert.equal(changed?.hints, saved.hints);
  assert.equal((await update({})).status, 409);
  const fresh = await vault.applePasswordsPreview();
  await vault.update(saved.id, { password: "changed locally" });
  assert.equal((await update({ revision: fresh.revision })).status, 409);
  await vault.create({ type: "login", websites: ["other.invalid", "site.invalid"], username: "user", botCanRead: true, password: "excluded" });
  const conflict = await vault.applePasswordsPreview();
  assert.equal(conflict.conflicts, 1);
  assert.equal(conflict.items.length, 0);
  assert.equal((await update({ revision: conflict.revision })).status, 409);
  assert.ok((await vault.get(saved.id, { reveal: true }))?.password === "changed locally");
  assert.equal(log.mock.callCount(), 0);
});

test("an Apple password change completes just that login, while an identical password keeps its stage", async t => {
  const vault = await tempVault(t);
  const login = { type: "login", website: "https://site.invalid", username: "user", password: "original" };
  const { id } = await vault.create(login);
  const other = await vault.create({ ...login, username: "other" });
  const { revision } = await vault.trackApplePasswords(true, null);
  await vault.appleHandoff("export", [id, other.id], revision);
  const entry = { id, origin: login.website, username: login.username, password: login.password };
  const preview = () => vault.applePasswordsPreview();
  const stages = async () => (await vault.reopen().applePasswordsPreview()).items.map(row => row.stage);
  assert.deepEqual(await vault.importApplePassword(entry, (await preview()).revision), { updated: false });
  assert.deepEqual(await stages(), ["prepared", "prepared"]);
  const before = await preview();
  assert.deepEqual(await vault.importApplePassword({ ...entry, password: "replacement" }, before.revision), { updated: true });
  assert.deepEqual(await stages(), ["complete", "prepared"]);
  await assert.rejects(vault.importApplePassword(entry, before.revision), { status: 409 });
  await vault.update(id, { password: "local replacement" });
  assert.deepEqual(await stages(), ["pending", "prepared"]);
});

test("only a local password replacement clears a merged 1Password credential marker", async t => {
  const vault = await tempVault(t);
  const login = { type: "login", website: "https://site.invalid", username: "user", password: "original" };
  const { id } = await vault.create(login);
  await vault.trackApplePasswords(true, null);
  const pull = (password: string) => vault.importItems([{ ...login, password, source: { provider: "1password", vaultId: "v", itemId: "i" } }], { replacePasswords: true });
  const eligible = async () => (await vault.reopen().applePasswordsPreview()).items.map(row => row.id);
  await pull("first");
  await pull("second");
  await vault.update(id, { title: "Website", password: "second" });
  assert.deepEqual(await eligible(), []);
  await vault.update(id, { password: "local" });
  assert.deepEqual(await eligible(), [id]);
  await pull("third");
  await vault.saveLogin({ ...login, password: "third" });
  assert.deepEqual(await eligible(), []);
  await vault.saveLogin({ ...login, password: "new local" });
  assert.deepEqual(await eligible(), [id]);
});

test("Apple stages follow eligibility and exported fields, including conflicts from another login's aliases", async t => {
  const vault = await tempVault(t);
  const login = { type: "login", website: "https://site.invalid", username: "user", password: "original" };
  const { id } = await vault.create(login);
  const other = await vault.create({ ...login, website: "https://other.invalid" });
  await vault.trackApplePasswords(true, null);
  const preview = () => vault.applePasswordsPreview();
  const stage = async () => (await preview()).items.find(row => row.id === id)?.stage;
  const handoff = async (action: "export" | "complete") => vault.appleHandoff(action, [id], (await preview()).revision);
  await handoff("export");
  await vault.update(id, { title: "Site", hints: "local note", websites: [login.website, "alias.invalid"] });
  assert.equal(await stage(), "prepared");
  await handoff("complete");
  await vault.update(id, { title: "New title", hints: "another note", websites: [login.website + "/login"] });
  assert.equal(await stage(), "complete");
  await vault.update(other.id, { websites: ["other.invalid", "site.invalid"] });
  assert.equal(await stage(), undefined);
  await vault.update(other.id, { websites: ["other.invalid"] });
  assert.equal(await stage(), "pending");
  for (const patch of [{ title: "API key" }, { hints: "access token" }, { botCanRead: true }, { username: "token" }]) {
    await handoff("export");
    await vault.update(id, patch);
    assert.equal(await stage(), undefined);
    await vault.update(id, { title: "Site", hints: "", botCanRead: false, username: login.username });
    assert.equal(await stage(), "pending");
  }
  for (const patch of [{ username: "changed" }, { website: "new.invalid" }, { password: "changed" }]) {
    await handoff("export");
    await vault.update(id, patch);
    assert.equal(await stage(), "pending");
  }
});

test("metadata-only and same-password 1Password pulls preserve a prepared local login", async t => {
  const vault = await tempVault(t);
  const login = { type: "login", website: "https://site.invalid", username: "user" };
  const source = { provider: "1password", vaultId: "v", itemId: "i" };
  const { id } = await vault.create({ ...login, password: "local" });
  const { revision } = await vault.trackApplePasswords(true, null);
  await vault.appleHandoff("export", [id], revision);
  const pull = (fields: object) => vault.importItems([{ ...login, source, ...fields }], { replacePasswords: true });
  const stages = async () => (await vault.reopen().applePasswordsPreview()).items.map(row => row.stage);
  await pull({ hints: "New note" });
  assert.deepEqual(await stages(), ["prepared"]);
  await pull({ password: "local", hints: "Revised note" });
  assert.deepEqual(await stages(), ["prepared"]);
  await pull({ password: "from source" });
  assert.deepEqual(await stages(), []);
  await pull({ hints: "Source note" });
  assert.deepEqual(await stages(), []);
  await vault.update(id, { password: "local replacement" });
  assert.deepEqual(await stages(), ["pending"]);
  const linked = await vault.create({ ...login, username: "linked", password: "from source", source });
  await vault.update(linked.id, { password: "another replacement" });
  assert.deepEqual(await stages(), ["pending"]);
});
