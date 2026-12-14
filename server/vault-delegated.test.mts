import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { createVault } from "./vault.mts";
import { createBotTools, type BotToolsDeps, type BrowserTab, type ThreadLineage, type ToolResult } from "./vault-mcp.mts";

// A Bot delegates browser work: the child thread opens the tab under its own thread id. It may
// fill into that tab, on the login's site only, and no thread outside the Bot's tree may.

const PASSWORD = "hunter2-Sup3r$ecret";
const textOf = (result: ToolResult) => result.content.map((c) => c.text).join("\n");

/** T3's thread tree: main-1 (Bot scout) > child-1 > grandchild-1; main-2 (Bot other) > child-2; stray has no Bot. */
const LINEAGE: Record<string, ThreadLineage> = {
  "main-1": { parentThreadId: null, rootThreadId: null },
  "child-1": { parentThreadId: "main-1", rootThreadId: "main-1" },
  "grandchild-1": { parentThreadId: "child-1", rootThreadId: null },
  "main-2": { parentThreadId: null, rootThreadId: null },
  "child-2": { parentThreadId: "main-2", rootThreadId: "main-2" },
  stray: { parentThreadId: null, rootThreadId: null },
  loop: { parentThreadId: "loop", rootThreadId: null },
};
const BOTS: Record<string, { slug: string }> = { "main-1": { slug: "scout" }, "main-2": { slug: "other" } };

async function setup(tabsByThread: Record<string, BrowserTab[]>) {
  const dir = await mkdtemp(path.join(tmpdir(), "threebot-vault-delegated-"));
  const vault = createVault({ file: path.join(dir, "vault.json"), keyFile: path.join(dir, "vault.key") });
  const login = await vault.create({ type: "login", website: "https://github.com", username: "octo", password: PASSWORD });
  const typed: Parameters<BotToolsDeps["typeIntoTab"]>[0][] = [];
  const listed: Array<[string, string | undefined]> = [];
  const tools = createBotTools({
    vault,
    findBotByThread: async (id) => BOTS[id] ?? null,
    listTabs: async (threadId, via) => { listed.push([threadId, via]); return tabsByThread[threadId] ?? []; },
    typeIntoTab: async (input) => { typed.push(input); },
    threadLineage: async (id) => LINEAGE[id] ?? null,
    secretsDir: path.join(dir, "t3-secrets"),
    tokenDir: path.join(dir, "bot-secrets"),
  });
  await tools.ready;
  return { tools, typed, listed, loginId: login.id, cleanup: () => rm(dir, { recursive: true, force: true }) };
}

const scout = { botSlug: "scout", legacy: false };

test("a delegated child fills into its own tab on the login's site, passing the main thread or its own id", async () => {
  const t = await setup({ "child-1": [{ tabId: "tab-c", url: "https://github.com/login" }] });
  try {
    const viaMain = await t.tools.callTool("vault_fill_password", { loginId: t.loginId, threadId: "main-1", tabThreadId: "child-1", tabId: "tab-c" }, scout);
    assert.equal(viaMain.isError, undefined, textOf(viaMain));
    assert.deepEqual(JSON.parse(textOf(viaMain)), { filled: true, field: "password", site: "github.com", tabId: "tab-c" });
    const viaOwn = await t.tools.callTool("vault_fill_username", { loginId: t.loginId, threadId: "child-1" }, scout);
    assert.equal(viaOwn.isError, undefined, textOf(viaOwn));
    assert.ok(!textOf(viaMain).includes(PASSWORD));
    // The tab is looked up and typed into under the child's thread, on the Bot's machine.
    assert.deepEqual(t.listed, [["child-1", "main-1"], ["child-1", "main-1"]]);
    assert.deepEqual(t.typed, [
      { threadId: "child-1", tabId: "tab-c", text: PASSWORD, via: "main-1" },
      { threadId: "child-1", tabId: "tab-c", text: "octo", via: "main-1" },
    ]);
  } finally { await t.cleanup(); }
});

test("a thread a delegated child started again can fill too", async () => {
  const t = await setup({ "grandchild-1": [{ tabId: "tab-g", url: "https://github.com/session" }] });
  try {
    const result = await t.tools.callTool("vault_fill_password", { loginId: t.loginId, threadId: "main-1", tabThreadId: "grandchild-1" }, scout);
    assert.equal(result.isError, undefined, textOf(result));
    assert.deepEqual(t.typed.map((x) => x.threadId), ["grandchild-1"]);
  } finally { await t.cleanup(); }
});

test("a delegated child's tab on a lookalike domain is refused and nothing is typed", async () => {
  const t = await setup({ "child-1": [{ tabId: "tab-c", url: "https://github.com.evil.io/login" }] });
  try {
    for (const args of [{ threadId: "main-1", tabThreadId: "child-1" }, { threadId: "child-1" }]) {
      const result = await t.tools.callTool("vault_fill_password", { loginId: t.loginId, tabId: "tab-c", ...args }, scout);
      assert.equal(result.isError, true);
      assert.match(textOf(result), /Refused: your tab is on github\.com\.evil\.io/);
      assert.ok(!textOf(result).includes(PASSWORD));
    }
    assert.equal(t.typed.length, 0);
  } finally { await t.cleanup(); }
});

test("an unrelated thread can't fill into its tab, nor into a Bot's delegated tab", async () => {
  const tabs = { stray: [{ tabId: "tab-s", url: "https://github.com/login" }], "child-2": [{ tabId: "tab-o", url: "https://github.com/login" }], loop: [{ tabId: "tab-l", url: "https://github.com/login" }] };
  const t = await setup(tabs);
  try {
    const attempts: Array<[Record<string, string>, typeof scout | undefined, RegExp]> = [
      // A thread with no Bot above it names itself as the tab's thread under scout's main thread.
      [{ threadId: "main-1", tabThreadId: "stray" }, scout, /isn't one your main conversation started/],
      // Another Bot's delegated thread, named under scout's main thread.
      [{ threadId: "main-1", tabThreadId: "child-2" }, scout, /isn't one your main conversation started/],
      // Another Bot's delegated thread passing its own id, with scout's token.
      [{ threadId: "child-2" }, scout, /belongs to another Bot/],
      // A thread with no Bot passing its own id, even on the legacy shared token.
      [{ threadId: "stray" }, undefined, /isn't a Bot's main conversation or one it started/],
      // A thread whose lineage loops never reaches the Bot.
      [{ threadId: "main-1", tabThreadId: "loop" }, scout, /isn't one your main conversation started/],
      // A thread T3 doesn't know.
      [{ threadId: "main-1", tabThreadId: "ghost" }, scout, /isn't one your main conversation started/],
    ];
    for (const [args, auth, message] of attempts) {
      const result = await t.tools.callTool("vault_fill_password", { loginId: t.loginId, ...args }, auth);
      assert.equal(result.isError, true, JSON.stringify(args));
      assert.match(textOf(result), message, JSON.stringify(args));
    }
    assert.equal(t.typed.length, 0, "nothing typed for an unrelated thread");
    assert.deepEqual(t.listed, [], "no other thread's tabs are even listed");
  } finally { await t.cleanup(); }
});

test("the main thread's own tab still fills, and a missing tab points at tabThreadId", async () => {
  const t = await setup({ "main-1": [{ tabId: "tab-m", url: "https://github.com/login" }] });
  try {
    const ok = await t.tools.callTool("vault_fill_password", { loginId: t.loginId, threadId: "main-1" }, scout);
    assert.equal(ok.isError, undefined, textOf(ok));
    assert.deepEqual(t.typed, [{ threadId: "main-1", tabId: "tab-m", text: PASSWORD, via: "main-1" }]);
    const missing = await t.tools.callTool("vault_fill_password", { loginId: t.loginId, threadId: "main-1", tabId: "tab-c" }, scout);
    assert.equal(missing.isError, true);
    assert.match(textOf(missing), /pass that thread's id as tabThreadId/);
  } finally { await t.cleanup(); }
});
