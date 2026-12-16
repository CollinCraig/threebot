import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, symlink, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  buildPriorContext,
  createRoutineHandoffStore,
  handoffCommandId,
  handoffGroupId,
  HANDOFF_LIMITS,
  HandoffNotFoundError,
  HandoffValidationError,
  listRoutineHandoffs,
  replyRoutineHandoff,
  routineHandoffsFor,
  safeEvidenceRev,
  safeHandoffKey,
  sendRoutineHandoff,
  type DeliveryOutcome,
} from "./routine-handoffs.mts";

async function makeStore(t: import("node:test").TestContext, start = Date.parse("2026-12-16T10:00:00.000Z")) {
  const root = await mkdtemp(path.join(tmpdir(), "routine-handoffs-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  let clock = start;
  const store = createRoutineHandoffStore({ dir: path.join(root, "state"), now: () => (clock += 1000) });
  return { root, store };
}

const scout = { slug: "scout", name: "Scout", instance: "i-scout" };
const ledger = { slug: "ledger", name: "Ledger", instance: "i-ledger" };
const base = { routineId: "routine-hourly", key: "invoice-1042", message: "Is invoice 1042 approved?" };

function recorder(outcome: DeliveryOutcome = { state: "sent" }) {
  const sent: { text: string; commandId: string }[] = [];
  const deliver = async (text: string, commandId: string) => {
    sent.push({ text, commandId });
    return outcome;
  };
  return { sent, deliver };
}

test("first send wakes the recipient; the same evidence is skipped without waking, new evidence wakes again", async (t) => {
  const { store } = await makeStore(t);
  const { sent, deliver } = recorder();

  const first = await sendRoutineHandoff(store, { origin: scout, recipient: ledger }, { ...base, evidenceRev: "rev-1" }, deliver);
  assert.equal(first.action, "woke");
  assert.equal(first.woke, true);
  assert.equal(first.action === "woke" && first.priorContextIncluded, false);
  assert.equal(sent.length, 1);
  assert.match(sent[0]!.text, /^From Scout: Is invoice 1042 approved\?/u);
  assert.match(sent[0]!.text, /\[Routine handoff\]/u);
  assert.match(sent[0]!.text, /Asked last time: nothing/u);
  assert.match(sent[0]!.text, new RegExp(`routine_handoff_reply \\(handoffId "${first.handoff.id}"\\)`, "u"));
  assert.equal(first.handoff.lastEvidenceRev, "rev-1");
  assert.equal(first.handoff.lastAsked, base.message);
  assert.equal(first.handoff.counts.woke, 1);

  const again = await sendRoutineHandoff(store, { origin: scout, recipient: ledger }, { ...base, evidenceRev: "rev-1" }, deliver);
  assert.equal(again.action, "skipped_unchanged");
  assert.equal(again.woke, false);
  assert.equal(sent.length, 1, "an unchanged ask never reaches T3");
  assert.equal(again.action === "skipped_unchanged" && again.lastAsked, base.message);
  assert.equal(again.handoff.counts.skipped_unchanged, 1);

  await replyRoutineHandoff(store, ledger, { handoffId: first.handoff.id, answer: "Not yet: waiting on finance." }, () => null);

  const changed = await sendRoutineHandoff(
    store,
    { origin: scout, recipient: ledger },
    { ...base, evidenceRev: "rev-2", changeSummary: "Finance replied in the thread." },
    deliver,
  );
  assert.equal(changed.action, "woke");
  assert.equal(changed.action === "woke" && changed.priorContextIncluded, true);
  assert.equal(sent.length, 2);
  assert.match(sent[1]!.text, /Evidence: rev-2 \(last time: rev-1\)/u);
  assert.match(sent[1]!.text, /Asked last time \(2026-12-16 [\d:]+Z\): Is invoice 1042 approved\?/u);
  assert.match(sent[1]!.text, /Your previous answer \([^)]*\): Not yet: waiting on finance\./u);
  assert.match(sent[1]!.text, /What changed: Finance replied in the thread\./u);
  assert.notEqual(sent[0]!.commandId, sent[1]!.commandId);
  assert.deepEqual(changed.handoff.events.map((event) => event.kind), ["woke", "skipped_unchanged", "answered", "woke"]);
  assert.deepEqual(changed.handoff.counts, { woke: 2, skipped_unchanged: 1, record_only: 0, answered: 1, failed: 0 });
});

test("record_only logs the update without waking; a later wake_if_changed for that evidence is skipped", async (t) => {
  const { store } = await makeStore(t);
  const { sent, deliver } = recorder();
  const recorded = await sendRoutineHandoff(
    store,
    { origin: scout, recipient: ledger },
    { ...base, message: "FYI: invoice 1042 was paid.", evidenceRev: "paid-2026-12-16", mode: "record_only", changeSummary: "Paid" },
    deliver,
  );
  assert.equal(recorded.action, "recorded");
  assert.equal(recorded.woke, false);
  assert.equal(sent.length, 0);
  assert.equal(recorded.handoff.lastRecorded, "FYI: invoice 1042 was paid.");
  assert.equal(recorded.handoff.lastEvidenceRev, "paid-2026-12-16");
  assert.equal(recorded.handoff.lastChangeSummary, "Paid");
  assert.equal(recorded.handoff.lastAsked, undefined);
  assert.equal(recorded.handoff.counts.record_only, 1);

  const skip = await sendRoutineHandoff(store, { origin: scout, recipient: ledger }, { ...base, evidenceRev: "paid-2026-12-16" }, deliver);
  assert.equal(skip.action, "skipped_unchanged");
  assert.equal(sent.length, 0);

  // The recipient sees record-only updates in its own list.
  const incoming = await listRoutineHandoffs(store, "ledger", { role: "recipient" });
  assert.equal(incoming.length, 1);
  assert.equal(incoming[0]!.lastRecorded, "FYI: invoice 1042 was paid.");
  assert.deepEqual(await listRoutineHandoffs(store, "ledger", { role: "sender" }), []);
});

test("force_wake delivers the same evidence again with a fresh command id", async (t) => {
  const { store } = await makeStore(t);
  const { sent, deliver } = recorder();
  await sendRoutineHandoff(store, { origin: scout, recipient: ledger }, { ...base, evidenceRev: "rev-1" }, deliver);
  const forced = await sendRoutineHandoff(store, { origin: scout, recipient: ledger }, { ...base, evidenceRev: "rev-1", mode: "force_wake" }, deliver);
  assert.equal(forced.action, "woke");
  assert.equal(sent.length, 2);
  assert.notEqual(sent[0]!.commandId, sent[1]!.commandId);
  assert.equal(forced.handoff.counts.woke, 2);
});

test("a failed or unconfirmed delivery never records the new evidence as delivered, and a retry reuses the command id", async (t) => {
  const { store } = await makeStore(t);
  const ok = recorder();
  await sendRoutineHandoff(store, { origin: scout, recipient: ledger }, { ...base, evidenceRev: "rev-1" }, ok.deliver);

  const failing = recorder({ state: "unconfirmed" });
  const failed = await sendRoutineHandoff(store, { origin: scout, recipient: ledger }, { ...base, evidenceRev: "rev-2" }, failing.deliver);
  assert.equal(failed.action, "not_delivered");
  assert.equal(failed.woke, false);
  assert.equal(failed.handoff.lastEvidenceRev, "rev-1", "the undelivered revision isn't recorded");
  assert.equal(failed.handoff.lastAsked, base.message);
  assert.equal(failed.handoff.counts.failed, 1);
  assert.deepEqual(failed.handoff.lastFailure && { rev: failed.handoff.lastFailure.evidenceRev, reason: failed.handoff.lastFailure.reason }, { rev: "rev-2", reason: "unconfirmed" });

  const thrown = await sendRoutineHandoff(store, { origin: scout, recipient: ledger }, { ...base, evidenceRev: "rev-2" }, async () => {
    throw new Error("T3 timed out");
  });
  assert.equal(thrown.action, "not_delivered");

  const retry = await sendRoutineHandoff(store, { origin: scout, recipient: ledger }, { ...base, evidenceRev: "rev-2" }, ok.deliver);
  assert.equal(retry.action, "woke");
  assert.equal(retry.handoff.lastEvidenceRev, "rev-2");
  assert.equal(retry.handoff.lastFailure, undefined);
  assert.equal(ok.sent.at(-1)!.commandId, failing.sent[0]!.commandId, "T3 dedupes a retried wake by command id");

  const refused = await sendRoutineHandoff(store, { origin: scout, recipient: ledger }, { ...base, evidenceRev: "rev-3" }, recorder({ state: "refused" }).deliver);
  assert.equal(refused.action === "not_delivered" && refused.reason, "refused");
  assert.equal(refused.handoff.lastEvidenceRev, "rev-2");
});

test("concurrent sends for the same evidence wake the recipient once", async (t) => {
  const { store } = await makeStore(t);
  let deliveries = 0;
  const deliver = async (): Promise<DeliveryOutcome> => {
    deliveries += 1;
    await new Promise((resolve) => setTimeout(resolve, 20));
    return { state: "sent" };
  };
  const results = await Promise.all(Array.from({ length: 5 }, () =>
    sendRoutineHandoff(store, { origin: scout, recipient: ledger }, { ...base, evidenceRev: "rev-1" }, deliver)));
  assert.equal(deliveries, 1);
  assert.deepEqual(results.map((result) => result.action).sort(), ["skipped_unchanged", "skipped_unchanged", "skipped_unchanged", "skipped_unchanged", "woke"]);
  // Different groups don't lose each other's writes.
  await Promise.all(Array.from({ length: 8 }, (_, index) =>
    sendRoutineHandoff(store, { origin: scout, recipient: ledger }, { ...base, key: `item-${index}`, evidenceRev: "r" }, deliver)));
  assert.equal((await store.all()).length, 9);
});

test("only the recipient may answer; others get the same not-found", async (t) => {
  const { store } = await makeStore(t);
  const { deliver } = recorder();
  const sent = await sendRoutineHandoff(store, { origin: scout, recipient: ledger }, { ...base, evidenceRev: "rev-1" }, deliver);
  const id = sent.handoff.id;
  const other = { slug: "other", name: "Other" };
  await assert.rejects(() => replyRoutineHandoff(store, scout, { handoffId: id, answer: "spoofed" }, () => null), HandoffNotFoundError);
  await assert.rejects(() => replyRoutineHandoff(store, other, { handoffId: id, answer: "spoofed" }, () => null), HandoffNotFoundError);
  await assert.rejects(() => replyRoutineHandoff(store, { ...ledger, instance: "i-new" }, { handoffId: id, answer: "x" }, () => null), HandoffNotFoundError);
  await assert.rejects(() => replyRoutineHandoff(store, ledger, { handoffId: "h_nope", answer: "x" }, () => null), HandoffValidationError);

  const answered = await replyRoutineHandoff(
    store,
    ledger,
    { fromBot: "Scout", routineId: base.routineId, key: base.key, answer: "Approved." },
    (ref) => (ref.toLowerCase() === "scout" ? scout : null),
  );
  assert.equal(answered.lastAnswer, "Approved.");
  assert.equal(answered.lastAnswerEvidenceRev, "rev-1");
  assert.equal(answered.counts.answered, 1);
  await assert.rejects(() => replyRoutineHandoff(store, ledger, { fromBot: "nobody", routineId: base.routineId, key: base.key, answer: "x" }, () => null), HandoffNotFoundError);
});

test("validation: self-handoff, bad keys and revisions, oversized text, control characters and secrets are refused", async (t) => {
  const { store } = await makeStore(t);
  const { sent, deliver } = recorder();
  const send = (input: Record<string, unknown>, origin = scout, recipient = ledger) =>
    sendRoutineHandoff(store, { origin, recipient }, { ...base, evidenceRev: "rev-1", ...input }, deliver);
  await assert.rejects(() => send({}, scout, scout), /can't hand off to itself/u);
  await assert.rejects(() => send({ key: "../etc" }), HandoffValidationError);
  await assert.rejects(() => send({ key: "" }), HandoffValidationError);
  await assert.rejects(() => send({ evidenceRev: "has space" }), HandoffValidationError);
  await assert.rejects(() => send({ evidenceRev: "x".repeat(HANDOFF_LIMITS.evidenceRev + 1) }), HandoffValidationError);
  await assert.rejects(() => send({ routineId: "bad/id" }), HandoffValidationError);
  await assert.rejects(() => send({ mode: "shout" }), /mode must be one of/u);
  await assert.rejects(() => send({ message: "x".repeat(HANDOFF_LIMITS.message + 1) }), /the limit is/u);
  await assert.rejects(() => send({ message: "bell\u0007" }), /control character/u);
  await assert.rejects(() => send({ message: "use key sk-ant-abcdefghijklmnopqrstuvwxyz123456" }), /Vault/u);
  await assert.rejects(() => send({ changeSummary: "password: hunter2hunter2" }), /Vault/u);
  await assert.rejects(() => send({ message: "   " }), /message is required/u);
  assert.equal(sent.length, 0);
  assert.equal(safeHandoffKey(" pr/418 "), "pr/418");
  assert.equal(safeEvidenceRev("2026-12-16T10:00:00.000Z"), "2026-12-16T10:00:00.000Z");
});

test("a group from an earlier Bot with the same slug is not this pair's history", async (t) => {
  const { store } = await makeStore(t);
  const { sent, deliver } = recorder();
  await sendRoutineHandoff(store, { origin: scout, recipient: ledger }, { ...base, evidenceRev: "rev-1" }, deliver);
  const reborn = { ...ledger, instance: "i-ledger-2" };
  const result = await sendRoutineHandoff(store, { origin: scout, recipient: reborn }, { ...base, evidenceRev: "rev-1" }, deliver);
  assert.equal(result.action, "woke", "a recreated Bot hasn't seen the evidence");
  assert.equal(sent.length, 2);
  assert.equal(result.handoff.recipientInstance, "i-ledger-2");
  assert.equal(result.handoff.counts.woke, 1);
  assert.doesNotMatch(sent[1]!.text, /Asked last time \(/u);
});

test("forgetBot drops a deleted Bot's groups; lists filter by routine, key and role", async (t) => {
  const { store } = await makeStore(t);
  const { deliver } = recorder();
  const atlas = { slug: "atlas", name: "Atlas" };
  await sendRoutineHandoff(store, { origin: scout, recipient: ledger }, { ...base, evidenceRev: "a" }, deliver);
  await sendRoutineHandoff(store, { origin: scout, recipient: atlas }, { ...base, key: "pr/418", evidenceRev: "a" }, deliver);
  await sendRoutineHandoff(store, { origin: atlas, recipient: scout }, { ...base, routineId: "atlas-daily", evidenceRev: "a" }, deliver);
  assert.equal((await listRoutineHandoffs(store, "scout", {})).length, 3);
  assert.equal((await listRoutineHandoffs(store, "scout", { role: "sender" })).length, 2);
  assert.equal((await listRoutineHandoffs(store, "scout", { role: "recipient" })).length, 1);
  assert.equal((await listRoutineHandoffs(store, "scout", { key: "pr/418" })).length, 1);
  assert.equal((await listRoutineHandoffs(store, "scout", { routineId: "atlas-daily" })).length, 1);
  assert.equal((await routineHandoffsFor(store, base.routineId)).length, 2);
  await assert.rejects(() => listRoutineHandoffs(store, "scout", { role: "boss" }), HandoffValidationError);
  await assert.rejects(() => listRoutineHandoffs(store, "scout", { limit: 0 }), HandoffValidationError);

  assert.equal(await store.forgetBot("atlas"), 2);
  assert.equal((await store.all()).length, 1);
  assert.equal(await store.forgetBot("atlas"), 0);
});

test("the ledger is bounded, atomic, and recovers from a corrupt file without trusting it", async (t) => {
  const { root, store } = await makeStore(t);
  const { deliver } = recorder();
  for (let index = 0; index < HANDOFF_LIMITS.maxEvents + 5; index += 1) {
    await sendRoutineHandoff(store, { origin: scout, recipient: ledger }, { ...base, evidenceRev: "same" }, deliver);
  }
  const [group] = await store.all();
  assert.equal(group!.events.length, HANDOFF_LIMITS.maxEvents);
  assert.equal(group!.counts.woke + group!.counts.skipped_unchanged, HANDOFF_LIMITS.maxEvents + 5);
  const names = await readdir(store.dir);
  assert.deepEqual(names, ["ledger.json"], "no temp files are left behind");

  await writeFile(store.file, "{not json");
  assert.deepEqual(await store.all(), []);
  await sendRoutineHandoff(store, { origin: scout, recipient: ledger }, { ...base, evidenceRev: "fresh" }, deliver);
  assert.equal((await store.all()).length, 1);
  assert.ok((await readdir(store.dir)).some((name) => name.startsWith("ledger.json.corrupt-")), "the corrupt ledger is kept aside");

  // A tampered group (id not matching its parts) is dropped on read.
  const raw = JSON.parse(await readFile(store.file, "utf8"));
  raw.groups[0].recipientBotSlug = "someone-else";
  await writeFile(store.file, JSON.stringify(raw));
  assert.deepEqual(await store.all(), []);

  // A symlinked ledger is refused.
  const elsewhere = path.join(root, "elsewhere.json");
  await writeFile(elsewhere, JSON.stringify({ version: 1, groups: [] }));
  await rm(store.file);
  await symlink(elsewhere, store.file);
  await assert.rejects(() => store.all(), /regular file/u);
});

test("groups beyond the limit drop the least recently updated", async (t) => {
  const { store } = await makeStore(t);
  const { deliver } = recorder();
  const dir = path.dirname(store.file);
  await mkdir(dir, { recursive: true });
  const groups = Array.from({ length: HANDOFF_LIMITS.maxGroups }, (_, index) => {
    const key = `k-${index}`;
    const at = new Date(Date.parse("2026-01-01T00:00:00.000Z") + index * 1000).toISOString();
    return { id: handoffGroupId("scout", "r", key, "ledger"), originBotSlug: "scout", recipientBotSlug: "ledger", routineId: "r", key, lastUpdatedAt: at, createdAt: at, counts: {}, events: [] };
  });
  await writeFile(store.file, JSON.stringify({ version: 1, groups }));
  await sendRoutineHandoff(store, { origin: scout, recipient: ledger }, { ...base, evidenceRev: "x" }, deliver);
  const kept = await store.all();
  assert.equal(kept.length, HANDOFF_LIMITS.maxGroups);
  assert.ok(!kept.some((group) => group.key === "k-0"), "the oldest group was dropped");
  assert.ok(kept.some((group) => group.key === base.key));
});

test("prior context and command ids are deterministic", () => {
  const text = buildPriorContext({ origin: scout, routineId: "r1", routineTitle: "Hourly sweep", key: "k", evidenceRev: "e", previous: null, handoffId: "h_0123456789abcdef0123" });
  assert.match(text, /From: Scout \(scout\) · routine "Hourly sweep" \(r1\) · key k/u);
  assert.match(text, /What changed: new request\./u);
  const a = handoffCommandId("h_1", "e", 0, "t");
  assert.equal(a, handoffCommandId("h_1", "e", 0, "t"));
  assert.notEqual(a, handoffCommandId("h_1", "e", 1, "t"));
  assert.match(a, /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u);
});
