import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import type { Bot } from "./main-bot.mts";
import { createRoutineHandoffStore, type DeliveryOutcome } from "./routine-handoffs.mts";
import { createRoutineHandoffTools, findHandoffBot, ROUTINE_HANDOFF_TOOLS, type HandoffAudit, type HandoffBotRecord } from "./routine-handoffs-mcp.mts";
import { createRoutineHandoffRoutes } from "./routes/routine-handoffs.mts";
import { createBotTools } from "./vault-mcp.mts";

type ToolResult = { content: { type: "text"; text: string }[]; isError?: boolean };
const json = (result: ToolResult) => JSON.parse(result.content[0]!.text);

function fixture(t: import("node:test").TestContext, outcome: () => DeliveryOutcome = () => ({ state: "sent" })) {
  const state = { dir: "" };
  const bots: (HandoffBotRecord & Partial<Bot>)[] = [
    { slug: "scout", name: "Scout", mainThreadId: "thread-scout", environmentId: "local", color: "teal", shape: "sphere" },
    { slug: "ledger", name: "Ledger", mainThreadId: "thread-ledger", environmentId: "local", color: "amber", shape: "blob" },
    { slug: "atlas", name: "Atlas", mainThreadId: "thread-atlas", environmentId: "env-remote", color: "violet", shape: "star" },
    { slug: "quiet", name: "Quiet", mainThreadId: null, environmentId: "local", color: "teal", shape: "sphere" },
  ];
  const instances = new Map(bots.map((bot) => [bot.slug, `i-${bot.slug}`]));
  const deliveries: { sender: string; recipient: string; text: string; commandId: string }[] = [];
  const audits: HandoffAudit[] = [];
  const logs: string[] = [];
  return {
    bots,
    instances,
    deliveries,
    audits,
    logs,
    state,
    async setup() {
      state.dir = await mkdtemp(path.join(tmpdir(), "routine-handoffs-mcp-"));
      t.after(() => rm(state.dir, { recursive: true, force: true }));
      const store = createRoutineHandoffStore({ dir: state.dir });
      const call = createRoutineHandoffTools({
        store,
        listBots: async () => bots,
        instanceOf: (slug) => instances.get(slug),
        routineTitle: async (routineId) => (routineId === "routine-hourly" ? "Hourly inbox sweep" : null),
        deliver: async ({ sender, recipient, text, commandId }) => {
          deliveries.push({ sender: sender.slug, recipient: recipient.slug, text, commandId });
          return outcome();
        },
        audit: (entry) => audits.push(entry),
        log: (line) => logs.push(line),
      });
      return { store, call };
    },
  };
}

const botFor = async (threadId: unknown) => {
  const slug = { "thread-scout": "scout", "thread-ledger": "ledger", "thread-atlas": "atlas" }[String(threadId)];
  if (!slug) throw new Error("That threadId isn't a Bot's main conversation.");
  return { slug };
};
const as = (slug: string) => ({ botFor, auth: { botSlug: slug, legacy: false } });
const send = { threadId: "thread-scout", routineId: "routine-hourly", toBot: "Ledger", key: "invoice-1042", evidenceRev: "rev-1", message: "Is invoice 1042 approved?" };

test("the bot MCP server lists the handoff tools beside the others, list read-only", async (t) => {
  const f = fixture(t);
  const { call } = await f.setup();
  const tools = createBotTools({
    vault: {} as Parameters<typeof createBotTools>[0]["vault"],
    findBotByThread: async (threadId) => ({ "thread-scout": { slug: "scout" }, "thread-ledger": { slug: "ledger" } } as Record<string, { slug: string }>)[threadId] ?? null,
    listTabs: async () => [],
    typeIntoTab: async () => {},
    extra: { tools: ROUTINE_HANDOFF_TOOLS, call, instructions: "Routine handoffs." },
  });
  const list = await tools.handleRpc({ jsonrpc: "2.0", id: 1, method: "tools/list" });
  const listed = (list!.result as { tools: { name: string; annotations?: { readOnlyHint?: boolean } }[] }).tools;
  assert.deepEqual(listed.filter((tool) => tool.name.startsWith("routine_handoff_")).map((tool) => tool.name).sort(), ["routine_handoff_list", "routine_handoff_reply", "routine_handoff_send"]);
  assert.equal(listed.find((tool) => tool.name === "routine_handoff_list")?.annotations?.readOnlyHint, true);

  // Over JSON-RPC with a Bot's own scoped bearer.
  const rpc = await tools.handleRpc(
    { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "routine_handoff_send", arguments: send } },
    { botSlug: "scout", legacy: false },
  );
  const result = json(rpc!.result as ToolResult);
  assert.equal(result.action, "woke");
  // The legacy shared bearer is refused.
  const legacy = await tools.handleRpc(
    { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "routine_handoff_list", arguments: { threadId: "thread-scout" } } },
    { botSlug: null, legacy: true },
  );
  assert.equal((legacy!.result as ToolResult).isError, true);
  assert.match((legacy!.result as ToolResult).content[0]!.text, /Bot's own MCP credentials/u);
});

test("send wakes, skips unchanged, records audit on both sides, and keeps caller text out of logs", async (t) => {
  const f = fixture(t);
  const { call } = await f.setup();
  const woke = json(await call("routine_handoff_send", send, as("scout")));
  assert.equal(woke.action, "woke");
  assert.equal(woke.woke, true);
  assert.equal(woke.handoff.originBotName, "Scout");
  assert.equal(woke.handoff.recipientBotName, "Ledger");
  assert.equal(woke.handoff.routineTitle, "Hourly inbox sweep", "T3's title wins over a caller-supplied one");
  assert.equal(woke.handoff.originInstance, undefined, "lifecycle ids stay internal");
  assert.equal(f.deliveries.length, 1);
  assert.equal(f.deliveries[0]!.recipient, "ledger");
  assert.match(f.deliveries[0]!.text, /routine "Hourly inbox sweep" \(routine-hourly\)/u);

  const skipped = json(await call("routine_handoff_send", send, as("scout")));
  assert.equal(skipped.action, "skipped_unchanged");
  assert.equal(skipped.lastAsked, send.message);
  assert.equal(skipped.lastAnswer, null);
  assert.equal(f.deliveries.length, 1);

  const recorded = json(await call("routine_handoff_send", { ...send, evidenceRev: "rev-2", mode: "record_only", message: "Paid, no reply needed." }, as("scout")));
  assert.equal(recorded.action, "recorded");
  assert.equal(f.deliveries.length, 1);

  assert.deepEqual(f.audits.map((entry) => [entry.botSlug, entry.action, entry.target]), [
    ["scout", "routine.handoff.woke", "→ ledger"],
    ["ledger", "routine.handoff.received", "← scout"],
    ["scout", "routine.handoff.skipped_unchanged", "→ ledger"],
    ["scout", "routine.handoff.recorded", "→ ledger"],
    ["ledger", "routine.handoff.recorded", "← scout"],
  ]);
  for (const line of f.logs) {
    assert.doesNotMatch(line, /invoice|rev-|approved|Paid/u);
  }
});

test("a failed delivery is an error result and records nothing as delivered", async (t) => {
  let state: DeliveryOutcome = { state: "refused" };
  const f = fixture(t, () => state);
  const { call } = await f.setup();
  const failed = await call("routine_handoff_send", send, as("scout"));
  assert.equal(failed.isError, true);
  const body = json(failed);
  assert.equal(body.action, "not_delivered");
  assert.equal(body.reason, "refused");
  assert.equal(body.handoff.lastEvidenceRev, undefined);
  assert.equal(f.audits[0]!.status, "error");
  state = { state: "sent" };
  assert.equal(json(await call("routine_handoff_send", send, as("scout"))).action, "woke", "the next run retries");
});

test("auth: unscoped, legacy and mismatched credentials are refused; toBot can't be self, unknown or threadless", async (t) => {
  const f = fixture(t);
  const { call } = await f.setup();
  assert.match((await call("routine_handoff_send", send, { botFor, auth: { botSlug: null, legacy: true } })).content[0]!.text, /own MCP credentials/u);
  assert.match((await call("routine_handoff_send", send, { botFor, auth: { botSlug: null, legacy: false } })).content[0]!.text, /own MCP credentials/u);
  assert.match((await call("routine_handoff_send", send, { botFor })).content[0]!.text, /own MCP credentials/u);
  assert.match((await call("routine_handoff_send", send, {})).content[0]!.text, /threadId/u);
  assert.match((await call("routine_handoff_send", send, as("ledger"))).content[0]!.text, /another Bot/u, "a Bot can't send with another Bot's thread");
  assert.match((await call("routine_handoff_send", { ...send, toBot: "scout" }, as("scout"))).content[0]!.text, /itself/u);
  assert.match((await call("routine_handoff_send", { ...send, toBot: "nobody" }, as("scout"))).content[0]!.text, /No single Bot/u);
  assert.match((await call("routine_handoff_send", { ...send, toBot: "quiet" }, as("scout"))).content[0]!.text, /no main conversation/u);
  assert.match((await call("routine_handoff_send", { ...send, toBot: "" }, as("scout"))).content[0]!.text, /toBot is required/u);
  assert.match((await call("routine_handoff_nope", send, as("scout"))).content[0]!.text, /Unknown tool/u);
  // A caller-supplied fromBot is ignored for sending: the sender is always the caller.
  const body = json(await call("routine_handoff_send", { ...send, fromBot: "atlas" }, as("scout")));
  assert.equal(body.handoff.originBotSlug, "scout");
  assert.equal(f.deliveries.length, 1);
});

test("list returns only groups the caller sent or received; reply is the recipient's alone", async (t) => {
  const f = fixture(t);
  const { call } = await f.setup();
  const woke = json(await call("routine_handoff_send", send, as("scout")));
  await call("routine_handoff_send", { ...send, threadId: "thread-atlas", toBot: "ledger", routineId: "atlas-daily" }, as("atlas"));

  const scoutList = json(await call("routine_handoff_list", { threadId: "thread-scout" }, as("scout")));
  assert.equal(scoutList.handoffs.length, 1, "Scout never sees Atlas → Ledger");
  assert.equal(scoutList.handoffs[0].events, undefined);
  const withEvents = json(await call("routine_handoff_list", { threadId: "thread-scout", includeEvents: true }, as("scout")));
  assert.equal(withEvents.handoffs[0].events.length, 1);
  const ledgerIncoming = json(await call("routine_handoff_list", { threadId: "thread-ledger", role: "recipient" }, as("ledger")));
  assert.equal(ledgerIncoming.handoffs.length, 2);
  assert.equal(json(await call("routine_handoff_list", { threadId: "thread-ledger", role: "sender" }, as("ledger"))).handoffs.length, 0);
  assert.equal((await call("routine_handoff_list", { threadId: "thread-ledger", includeEvents: "yes" }, as("ledger"))).isError, true);

  // The sender, or a third Bot, can't answer.
  assert.match((await call("routine_handoff_reply", { threadId: "thread-scout", handoffId: woke.handoff.id, answer: "spoof" }, as("scout"))).content[0]!.text, /No handoff sent to you/u);
  assert.match((await call("routine_handoff_reply", { threadId: "thread-atlas", handoffId: woke.handoff.id, answer: "spoof" }, as("atlas"))).content[0]!.text, /No handoff sent to you/u);

  const answered = json(await call("routine_handoff_reply", { threadId: "thread-ledger", handoffId: woke.handoff.id, answer: "Approved by finance." }, as("ledger")));
  assert.equal(answered.answered, true);
  assert.equal(answered.handoff.lastAnswer, "Approved by finance.");
  const byName = json(await call("routine_handoff_reply", { threadId: "thread-ledger", fromBot: "Atlas", routineId: "atlas-daily", key: send.key, answer: "Done." }, as("ledger")));
  assert.equal(byName.handoff.originBotSlug, "atlas");
  assert.ok(f.audits.some((entry) => entry.botSlug === "scout" && entry.action === "routine.handoff.answer"));

  // The sender's next skipped run sees the answer.
  const skipped = json(await call("routine_handoff_send", send, as("scout")));
  assert.equal(skipped.lastAnswer, "Approved by finance.");

  // A recreated recipient (new lifecycle id) no longer sees the old group.
  f.instances.set("ledger", "i-ledger-2");
  assert.equal(json(await call("routine_handoff_list", { threadId: "thread-ledger" }, as("ledger"))).handoffs.length, 0);
});

test("findHandoffBot matches a slug or a unique exact name", () => {
  const bots = [{ slug: "a", name: "Same" }, { slug: "b", name: "Same" }, { slug: "c", name: "Cleo" }];
  assert.equal(findHandoffBot(bots, "A")?.slug, "a");
  assert.equal(findHandoffBot(bots, "cleo")?.slug, "c");
  assert.equal(findHandoffBot(bots, "Same"), null);
  assert.equal(findHandoffBot(bots, " "), null);
});

test("GET /api/routine-handoffs answers by routine and by Bot with safe Bot metadata", async (t) => {
  const f = fixture(t);
  const { store, call } = await f.setup();
  await call("routine_handoff_send", send, as("scout"));
  await call("routine_handoff_send", { ...send, threadId: "thread-atlas", routineId: "atlas-daily" }, as("atlas"));
  const routes = createRoutineHandoffRoutes({
    store,
    listBots: async () => f.bots.map((bot) => ({ ...bot, workspaceRoot: "/secret/path", vaultHint: "nope" }) as unknown as Bot),
    instanceOf: (slug) => f.instances.get(slug),
  });
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url!, "http://x");
    if (!(await routes.handle(req, res, url))) { res.writeHead(404); res.end(); }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const get = async (query: string, init?: RequestInit) => {
    const res = await fetch(`${base}/api/routine-handoffs${query}`, init);
    return { status: res.status, body: await res.json().catch(() => null) };
  };

  const byRoutine = await get("?routineId=routine-hourly");
  assert.equal(byRoutine.status, 200);
  assert.equal(byRoutine.body.handoffs.length, 1);
  assert.equal(byRoutine.body.handoffs[0].originInstance, undefined);
  assert.deepEqual(Object.keys(byRoutine.body.bots).sort(), ["ledger", "scout"]);
  assert.equal(byRoutine.body.bots.scout.name, "Scout");
  assert.equal(byRoutine.body.bots.scout.mainThreadId, "thread-scout");
  assert.equal(byRoutine.body.bots.scout.workspaceRoot, undefined, "no folders or settings leak");
  assert.equal(byRoutine.body.bots.scout.vaultHint, undefined);

  const byBot = await get("?bot=ledger");
  assert.equal(byBot.body.handoffs.length, 2, "both sides: Ledger received two");
  assert.equal((await get("?bot=ledger&routineId=atlas-daily")).body.handoffs.length, 1);
  assert.equal((await get("?bot=ghost")).status, 404);
  assert.equal((await get("?bot=../x")).status, 400);
  assert.equal((await get("?routineId=bad/id")).status, 400);
  assert.equal((await get("")).status, 400);
  assert.equal((await get("?bot=ledger", { method: "POST" })).status, 405);

  // A deleted Bot's groups disappear from every answer.
  f.bots.splice(f.bots.findIndex((bot) => bot.slug === "atlas"), 1);
  assert.equal((await get("?bot=ledger")).body.handoffs.length, 1);
});
