import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { Window as HappyWindow } from "happy-dom";
import { domWindow } from "./support.mts";
import type { Run } from "../src/lib/types.ts";
import {
  MAX_QUICK_COMPOSE_TEXT, QUICK_COMPOSE_BOOT_WAIT_MS, QUICK_COMPOSE_EVENT, QUICK_COMPOSE_HISTORY_LIMIT, QUICK_COMPOSE_HISTORY_TEXT, QUICK_COMPOSE_IDS_KEY,
  QUICK_COMPOSE_LEASE_MS, QUICK_COMPOSE_WATCH_WAIT_MS, clipHistoryText, historyMessages, historyVersion, installNativeQuickCompose, parseQuickComposeRequest,
  type QuickComposeAuth, type QuickComposeConversation, type QuickComposeItem, type QuickComposeOptions, type QuickComposeReply, type QuickComposeWatchReply,
} from "../src/lib/nativeQuickCompose.ts";

// The Mac app's quick compose bridge: the event the app's script dispatches, against a stand-in store.

type State = { auth: QuickComposeAuth; bots: Record<string, unknown> };

function fakeStore(initial: State) {
  let state = initial;
  const listeners = new Set<(state: State) => void>();
  return {
    getState: () => state,
    subscribe(listener: (state: State) => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    set(next: Partial<State>) { state = { ...state, ...next }; for (const listener of [...listeners]) listener(state); },
    listeners,
  };
}

/** The refusal's reason and message, or nulls for a success or an older page. */
function refusal(answer: QuickComposeReply | "unsupported") {
  if (answer === "unsupported" || answer.ok) return { reason: null, message: null };
  return { reason: answer.reason ?? null, message: answer.message ?? null };
}

function setup(initial: State = { auth: "ready", bots: { oss: {}, threebot: {} } }, overrides: { send?: QuickComposeOptions["send"]; open?: (url: string) => boolean; bootWaitMs?: number; win?: ReturnType<typeof domWindow> } = {}) {
  const win = overrides.win ?? domWindow(new HappyWindow({ url: "https://bot.example/" }));
  const store = fakeStore(initial);
  const sent: { slug: string; text: string; messageId?: string }[] = [];
  const opened: string[] = [];
  const stop = installNativeQuickCompose({
    store,
    win,
    bootWaitMs: overrides.bootWaitMs ?? 50,
    send: overrides.send ?? (async (slug, text, messageId) => { sent.push(messageId ? { slug, text, messageId } : { slug, text }); }),
    open: overrides.open ?? ((url) => { opened.push(url); return true; }),
  });
  /** What the app's script does: dispatch, and treat an uncancelled event as an older page. */
  const ask = (detail: Record<string, unknown>) => new Promise<QuickComposeReply | "unsupported">((resolve) => {
    let replies = 0;
    const event = new win.CustomEvent(QUICK_COMPOSE_EVENT, {
      cancelable: true,
      detail: { ...detail, reply: (value: QuickComposeReply) => { replies += 1; assert.equal(replies, 1, "replies once"); resolve(value); } },
    });
    if (win.dispatchEvent(event)) resolve("unsupported");
  });
  return { win, store, sent, opened, stop, ask, close: () => { stop(); void win.happyDOM.close(); } };
}

test("a ready page sends the trimmed draft to the Bot", async () => {
  const page = setup();
  assert.deepEqual(await page.ask({ action: "send", slug: "oss", text: "  hello OSS \n" }), { ok: true });
  assert.deepEqual(page.sent, [{ slug: "oss", text: "hello OSS" }]);
  page.close();
});

test("a send that throws reports the reason, bounded", async () => {
  const page = setup(undefined, { send: async () => { throw new Error("x".repeat(500)); } });
  const answer = await page.ask({ action: "send", slug: "oss", text: "hi" });
  assert.equal(refusal(answer).reason, "failed");
  assert.equal(refusal(answer).message?.length, 160);
  page.close();
});

test("a signed out page refuses without sending", async () => {
  for (const auth of ["password", "access", "error"] as const) {
    const page = setup({ auth, bots: { oss: {} } });
    assert.deepEqual(await page.ask({ action: "send", slug: "oss", text: "hi" }), { ok: false, reason: "signedOut" });
    assert.equal(page.sent.length, 0);
    page.close();
  }
});

test("a cold start waits for sign-in to settle, then sends", async () => {
  const page = setup({ auth: "loading", bots: {} }, { bootWaitMs: 1_000 });
  const pending = page.ask({ action: "send", slug: "oss", text: "hi" });
  page.store.set({ bots: { oss: {} } });
  page.store.set({ auth: "ready" });
  assert.deepEqual(await pending, { ok: true });
  assert.equal(page.store.listeners.size, 0, "stops listening once settled");
  page.close();
});

test("a page still loading after the wait says so", async () => {
  const page = setup({ auth: "unknown", bots: {} }, { bootWaitMs: 10 });
  assert.deepEqual(await page.ask({ action: "send", slug: "oss", text: "hi" }), { ok: false, reason: "notReady" });
  assert.equal(page.store.listeners.size, 0);
  page.close();
});

test("an unknown Bot is refused", async () => {
  const page = setup();
  assert.deepEqual(await page.ask({ action: "send", slug: "stranger", text: "hi" }), { ok: false, reason: "unknownBot" });
  assert.deepEqual(await page.ask({ action: "send", slug: "constructor", text: "hi" }), { ok: false, reason: "unknownBot" });
  assert.equal(page.sent.length, 0);
  page.close();
});

test("open switches to the Bot in place", async () => {
  const page = setup();
  assert.deepEqual(await page.ask({ action: "open", slug: "oss", text: "ignored" }), { ok: true });
  assert.deepEqual(page.opened, ["/?bot=oss"]);
  assert.equal(page.sent.length, 0);
  page.close();
});

test("malformed requests are answered, never sent", async () => {
  const page = setup();
  for (const detail of [
    { action: "send", slug: "oss", text: "   " },
    { action: "send", slug: "../oss", text: "hi" },
    { action: "send", slug: "archived:abc", text: "hi" },
    { action: "send", slug: "oss", text: 5 },
    { action: "send", slug: "oss", text: "a".repeat(MAX_QUICK_COMPOSE_TEXT + 1) },
    { action: "delete", slug: "oss" },
  ]) {
    const answer = await page.ask(detail);
    assert.equal(refusal(answer).reason, "failed", JSON.stringify(detail).slice(0, 80));
  }
  assert.equal(page.sent.length, 0);
  page.close();
});

test("an event without a reply function is left alone", () => {
  const page = setup();
  const event = new page.win.CustomEvent(QUICK_COMPOSE_EVENT, { cancelable: true, detail: { action: "send", slug: "oss", text: "hi" } });
  assert.equal(page.win.dispatchEvent(event), true);
  assert.equal(page.sent.length, 0);
  page.close();
});

test("after stop, the app sees an older page", async () => {
  const page = setup();
  page.stop();
  assert.equal(await page.ask({ action: "send", slug: "oss", text: "hi" }), "unsupported");
  page.close();
});

const ID = "3f2b8c1e-5a4d-4e6f-9a1b-2c3d4e5f6a7b";

test("the app's message id becomes the message's id", async () => {
  const page = setup();
  assert.deepEqual(await page.ask({ action: "send", slug: "oss", text: "hi", messageId: ID }), { ok: true });
  assert.deepEqual(page.sent, [{ slug: "oss", text: "hi", messageId: ID }]);
  page.close();
});

test("an ambiguous retry joins the send still in flight and sends once", async () => {
  const calls: (string | undefined)[] = [];
  let finish = () => {};
  const page = setup(undefined, {
    send: (_slug, _text, messageId) => { calls.push(messageId); return new Promise<void>((resolve) => { finish = resolve; }); },
  });
  // The app's script gave up on the first answer and asks again with the same draft and id.
  const first = page.ask({ action: "send", slug: "oss", text: "hi", messageId: ID });
  await new Promise((resolve) => setTimeout(resolve, 0));
  const retry = page.ask({ action: "send", slug: "oss", text: "hi", messageId: ID });
  await new Promise((resolve) => setTimeout(resolve, 0));
  finish();
  assert.deepEqual(await first, { ok: true });
  assert.deepEqual(await retry, { ok: true });
  assert.deepEqual(calls, [ID], "one send for one id");
  page.close();
});

test("a retry after a delivered send is answered without sending again", async () => {
  const page = setup();
  assert.deepEqual(await page.ask({ action: "send", slug: "oss", text: "hi", messageId: ID }), { ok: true });
  assert.deepEqual(await page.ask({ action: "send", slug: "oss", text: "hi", messageId: ID }), { ok: true });
  assert.equal(page.sent.length, 1);
  page.close();
});

test("a retry after a failed send goes out again under the same id", async () => {
  const calls: (string | undefined)[] = [];
  let fail = true;
  const page = setup(undefined, {
    send: async (_slug, _text, messageId) => { calls.push(messageId); if (fail) { fail = false; throw new Error("timed out"); } },
  });
  assert.equal(refusal(await page.ask({ action: "send", slug: "oss", text: "hi", messageId: ID })).reason, "failed");
  assert.deepEqual(await page.ask({ action: "send", slug: "oss", text: "hi", messageId: ID }), { ok: true });
  assert.deepEqual(calls, [ID, ID], "T3's receipt for the id keeps the second from landing twice");
  page.close();
});

test("a retry keeps the id T3 took after refusing the first outright", async () => {
  const calls: (string | undefined)[] = [];
  const page = setup(undefined, {
    send: async (_slug, _text, messageId, replace) => {
      calls.push(messageId);
      if (calls.length === 1) { replace("replacement-0001"); throw new Error("timed out"); }
    },
  });
  assert.equal(refusal(await page.ask({ action: "send", slug: "oss", text: "hi", messageId: ID })).reason, "failed");
  assert.deepEqual(await page.ask({ action: "send", slug: "oss", text: "hi", messageId: ID }), { ok: true });
  assert.deepEqual(calls, [ID, "replacement-0001"]);
  page.close();
});

/** T3 as messageDelivery.ts meets it: a receipt per command id, and one fresh id after an outright refusal. */
function fakeT3(refused: string[]) {
  const landed: string[] = [];
  const fresh: string[] = [];
  const dispatch = (id: string) => {
    if (refused.includes(id)) return false;
    if (!landed.includes(id)) landed.push(id);
    return true;
  };
  /** One send; `hold` keeps the reply from ever arriving, like a page that reloads mid-send. */
  const send = (hold: boolean): QuickComposeOptions["send"] => async (_slug, _text, messageId, replace) => {
    const id = messageId ?? "no-id";
    if (!dispatch(id)) {
      const next = `replacement-${String(fresh.length + 1).padStart(4, "0")}`;
      fresh.push(next);
      replace(next);
      dispatch(next);
    }
    if (hold) await new Promise(() => {});
  };
  return { landed, fresh, send };
}

test("a reload after a replaced send retries the replacement, never a third id", async () => {
  const t3 = fakeT3([ID]);
  // First page: T3 refuses the app's id outright, takes the replacement, and the page reloads before it answers.
  const first = setup(undefined, { send: t3.send(true) });
  void first.ask({ action: "send", slug: "oss", text: "hi", messageId: ID });
  await new Promise((resolve) => setTimeout(resolve, 0));
  first.stop();
  assert.deepEqual(t3.landed, ["replacement-0001"]);
  // The reloaded page in the same tab hears the app ask again with the same draft and id.
  const second = setup(undefined, { send: t3.send(false), win: first.win });
  assert.deepEqual(await second.ask({ action: "send", slug: "oss", text: "hi", messageId: ID }), { ok: true });
  assert.deepEqual(t3.fresh, ["replacement-0001"], "no second replacement id");
  assert.deepEqual(t3.landed, ["replacement-0001"], "one message for one draft");
  // And once more after that answer: delivered, so nothing is sent at all.
  second.stop();
  const third = setup(undefined, { send: async () => { throw new Error("sent again"); }, win: first.win });
  assert.deepEqual(await third.ask({ action: "send", slug: "oss", text: "hi", messageId: ID }), { ok: true });
  third.close();
});

test("a reload after a delivered send answers the retry without sending", async () => {
  const first = setup();
  assert.deepEqual(await first.ask({ action: "send", slug: "oss", text: "hi", messageId: ID }), { ok: true });
  first.stop();
  const second = setup(undefined, { win: first.win });
  assert.deepEqual(await second.ask({ action: "send", slug: "oss", text: "hi", messageId: ID }), { ok: true });
  assert.equal(second.sent.length, 0);
  assert.doesNotMatch(first.win.sessionStorage.getItem(QUICK_COMPOSE_IDS_KEY) ?? "", /hi/, "ids only, never the text");
  second.close();
});

test("the saved ids stay bounded and ignore anything malformed", async () => {
  const win = domWindow(new HappyWindow({ url: "https://bot.example/" }));
  win.sessionStorage.setItem(QUICK_COMPOSE_IDS_KEY, JSON.stringify({ replaced: [["../bad", "replacement-0001"], [ID, 5]], delivered: ["short", 7] }));
  const page = setup(undefined, { win });
  for (let n = 0; n < 70; n += 1) {
    assert.deepEqual(await page.ask({ action: "send", slug: "oss", text: "hi", messageId: `draft-${String(n).padStart(4, "0")}` }), { ok: true });
  }
  const saved = JSON.parse(win.sessionStorage.getItem(QUICK_COMPOSE_IDS_KEY) ?? "null") as { replaced: unknown[]; delivered: string[] };
  assert.deepEqual(saved.replaced, []);
  assert.equal(saved.delivered.length, 64);
  assert.equal(saved.delivered[0], "draft-0006");
  assert.equal(page.sent.length, 70);
  page.close();
});

test("blocked storage still sends, keeping ids in memory", async () => {
  const win = domWindow(new HappyWindow({ url: "https://bot.example/" }));
  Object.defineProperty(win, "sessionStorage", { configurable: true, get() { throw new Error("SecurityError"); } });
  const page = setup(undefined, { win });
  assert.deepEqual(await page.ask({ action: "send", slug: "oss", text: "hi", messageId: ID }), { ok: true });
  assert.deepEqual(await page.ask({ action: "send", slug: "oss", text: "hi", messageId: ID }), { ok: true });
  assert.equal(page.sent.length, 1);
  page.close();
});

test("an app without message ids still sends, with a fresh id each time", async () => {
  const page = setup();
  assert.deepEqual(await page.ask({ action: "send", slug: "oss", text: "hi", messageId: "" }), { ok: true });
  assert.deepEqual(await page.ask({ action: "send", slug: "oss", text: "hi" }), { ok: true });
  assert.deepEqual(page.sent, [{ slug: "oss", text: "hi" }, { slug: "oss", text: "hi" }]);
  page.close();
});

test("a malformed message id is refused", async () => {
  const page = setup();
  for (const messageId of ["short", 7, "x".repeat(80), "../etc/passwd", "-leading-dash"]) {
    assert.equal(refusal(await page.ask({ action: "send", slug: "oss", text: "hi", messageId })).reason, "failed", String(messageId));
  }
  assert.equal(page.sent.length, 0);
  page.close();
});

test("the Mac app waits longer than the page can take to deliver, replacement included", () => {
  const swift = readFileSync(new URL("../../macos/Sources/ThreebotMacCore/QuickCompose.swift", import.meta.url), "utf8");
  const delivery = readFileSync(new URL("../src/lib/messageDelivery.ts", import.meta.url), "utf8");
  const bridge = Number(/timeoutMilliseconds = ([\d_]+)/.exec(swift)?.[1].replaceAll("_", ""));
  const dispatch = Number(/dispatchThread\(\{ \.\.\.value \}, \{ timeoutMs: ([\d_]+) \}\)/.exec(delivery)?.[1].replaceAll("_", ""));
  assert.ok(dispatch > 0 && bridge > 0, "both timeouts found");
  // Sign-in settling, then the first dispatch and, after an outright refusal, the replacement's.
  assert.ok(bridge > QUICK_COMPOSE_BOOT_WAIT_MS + 2 * dispatch, `${bridge} ms must outlast ${QUICK_COMPOSE_BOOT_WAIT_MS} + 2 x ${dispatch} ms`);
});

test("parse keeps only the fields it knows", () => {
  assert.deepEqual(parseQuickComposeRequest({ action: "send", slug: "oss", text: " a ", extra: 1 }), { action: "send", slug: "oss", text: "a" });
  assert.deepEqual(parseQuickComposeRequest({ action: "open", slug: "Career_2" }), { action: "open", slug: "Career_2" });
  assert.deepEqual(parseQuickComposeRequest({ action: "send", slug: "oss", text: "a", messageId: ID }), { action: "send", slug: "oss", text: "a", messageId: ID });
  assert.deepEqual(parseQuickComposeRequest({ action: "open", slug: "oss", messageId: ID, token: TOKEN }), { action: "open", slug: "oss" });
  assert.deepEqual(parseQuickComposeRequest({ action: "send", slug: "oss", text: "a", messageId: ID, token: TOKEN }), { action: "send", slug: "oss", text: "a", messageId: ID, token: TOKEN });
  assert.deepEqual(parseQuickComposeRequest({ action: "send", slug: "oss", text: "a", messageId: "", token: "" }), { action: "send", slug: "oss", text: "a" });
  for (const token of ["nonsense", `${TOKEN}x`, 7, null]) assert.equal(parseQuickComposeRequest({ action: "send", slug: "oss", text: "a", token }), null, String(token));
  assert.equal(parseQuickComposeRequest(null), null);
  assert.equal(parseQuickComposeRequest("send"), null);
});

// The popover's live chat: watch, live updates, leases and their teardown.

type Runs = Record<string, Run>;
type WatchState = State & {
  conversations: Record<string, QuickComposeConversation & { runs?: Runs }>;
  statuses: Record<string, string>;
  /** Each Bot's main thread key; absent or null when it has none the page can stream. */
  keys: Record<string, string | null>;
  offline: boolean;
};
type Answer = QuickComposeReply | QuickComposeWatchReply;
const LAUNCH = "a1b2c3d4e5f60718";
const TOKEN = `${LAUNCH}-1`;
const OTHER_TOKEN = "f0e1d2c3b4a59687-1";

const userItem = (id: string, ordinal: number, text: string, extra: Record<string, unknown> = {}): QuickComposeItem & { runId: string | null } =>
  ({ id, type: "user_message", ordinal, text, runId: null, startedAt: `2026-12-21T10:00:${String(ordinal).padStart(2, "0")}.000Z`, ...extra });
const botItem = (id: string, ordinal: number, text: string, extra: Record<string, unknown> = {}): QuickComposeItem & { runId: string | null } =>
  ({ id, type: "assistant_message", ordinal, text, runId: null, startedAt: `2026-12-21T10:00:${String(ordinal).padStart(2, "0")}.000Z`, ...extra });

function watchSetup(initial: Partial<WatchState> = {}, overrides: { queued?: (id: string) => boolean; send?: QuickComposeOptions["send"]; bootWaitMs?: number; onWatch?: (key: string) => void } = {}) {
  const win = domWindow(new HappyWindow({ url: "https://bot.example/" }));
  let state: WatchState = {
    auth: "ready",
    bots: { oss: {}, threebot: {} },
    conversations: { oss: { items: [userItem("u1", 1, "hi"), botItem("b1", 2, "hello")], loaded: true } },
    statuses: { oss: "idle", threebot: "unread" },
    keys: { oss: "t-oss", threebot: "t-threebot" },
    offline: false,
    ...initial,
  };
  const listeners = new Set<(state: WatchState) => void>();
  const store = {
    getState: () => state,
    subscribe(listener: (state: WatchState) => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
  };
  const set = (next: Partial<WatchState>) => { state = { ...state, ...next }; for (const listener of [...listeners]) listener(state); };
  /** Open subscriptions per conversation key. */
  const watching = new Map<string, number>();
  const sent: string[] = [];
  const stop = installNativeQuickCompose<WatchState>({
    store,
    win,
    bootWaitMs: overrides.bootWaitMs ?? 30,
    watchWaitMs: 80,
    leaseMs: 60,
    settleMs: 5,
    send: overrides.send ?? (async (slug, text) => {
      sent.push(text);
      const conversation = state.conversations[slug];
      set({ conversations: { ...state.conversations, [slug]: { ...conversation, items: [...conversation.items, userItem(`u${conversation.items.length + 1}`, conversation.items.length + 1, text)] } } });
    }),
    open: () => true,
    threadKey: (s, slug) => s.keys[slug] ?? null,
    watch: (key) => {
      watching.set(key, (watching.get(key) ?? 0) + 1);
      overrides.onWatch?.(key);
      let released = false;
      return () => { assert.equal(released, false, "released once"); released = true; watching.set(key, watching.get(key)! - 1); };
    },
    // As main.tsx does: the items and their runs, as the store holds them.
    conversation: (s, slug) => s.conversations[slug] ?? null,
    presence: (s) => Object.keys(s.bots).map((slug) => ({ slug, status: s.statuses[slug] ?? "new", ...(slug === "oss" ? { color: "#14b8a6" } : {}) })),
    online: (s) => !s.offline,
    queued: overrides.queued,
  });
  const ask = (detail: Record<string, unknown>) => new Promise<Answer | "unsupported">((resolve) => {
    const event = new win.CustomEvent(QUICK_COMPOSE_EVENT, { cancelable: true, detail: { ...detail, reply: resolve } });
    if (win.dispatchEvent(event)) resolve("unsupported");
  });
  const snapshot = async (detail: Record<string, unknown>) => {
    const answer = await ask(detail);
    assert.ok(answer !== "unsupported" && answer.ok && "slug" in answer, `a snapshot, got ${JSON.stringify(answer)}`);
    return answer as Extract<QuickComposeWatchReply, { slug: string }>;
  };
  /** Subscriptions still open across every key. */
  const open = () => [...watching.values()].reduce((sum, count) => sum + count, 0);
  return { win, set, state: () => state, watching, open, sent, stop, ask, snapshot, listeners, close: () => { stop(); void win.happyDOM.close(); } };
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const append = (page: ReturnType<typeof watchSetup>, slug: string, item: QuickComposeItem & { runId: string | null }) => {
  const conversation = page.state().conversations[slug];
  page.set({ conversations: { ...page.state().conversations, [slug]: { ...conversation, items: [...conversation.items, item] } } });
};

test("history keeps the person's and the Bot's messages, newest window, clipped", () => {
  const items: QuickComposeItem[] = [
    botItem("b2", 4, "second answer", { streaming: true, attachments: [{}, {}] }),
    userItem("u1", 1, "![shot](t3-context://abc) Ultrathink: look at this"),
    userItem("agent", 2, "From OSS: report", { createdBy: "agent" }),
    userItem("peer", 3, "hello", { senderThreadId: "t-2" }),
    userItem("routine", 5, "run it", { scheduledTaskId: "task-1" }),
    userItem("server", 6, "[Routine handoff]", { creationSource: "server" }),
    userItem("compact", 7, "/compact", { idleCompaction: "auto" }),
    botItem("empty", 8, "   "),
    { id: "tool", type: "dynamic_tool", ordinal: 9 },
  ];
  const { messages, more } = historyMessages(items);
  assert.equal(more, false);
  assert.deepEqual(messages, [
    { id: "u1", role: "user", text: "look at this", at: "2026-12-21T10:00:01.000Z" },
    { id: "b2", role: "bot", text: "second answer", at: "2026-12-21T10:00:04.000Z", streaming: true, attachments: 2 },
  ]);
  const many = Array.from({ length: QUICK_COMPOSE_HISTORY_LIMIT + 5 }, (_, i) => userItem(`m${i}`, i, `n${i}`));
  const windowed = historyMessages(many);
  assert.equal(windowed.more, true);
  assert.equal(windowed.messages.length, QUICK_COMPOSE_HISTORY_LIMIT);
  assert.equal(windowed.messages.at(-1)?.id, `m${QUICK_COMPOSE_HISTORY_LIMIT + 4}`);
  const long = historyMessages([botItem("long", 1, "y".repeat(QUICK_COMPOSE_HISTORY_TEXT + 50))]).messages[0];
  assert.equal(long.text.length, QUICK_COMPOSE_HISTORY_TEXT);
  assert.ok(long.text.endsWith("\u2026"));
  assert.equal(historyVersion({ a: 1 }), historyVersion({ a: 1 }));
  assert.notEqual(historyVersion({ a: 1 }), historyVersion({ a: 2 }));
  assert.match(historyVersion({ a: 1 }), /^[0-9a-z]{1,16}$/);
});

test("clipping never splits an emoji's surrogate pair", () => {
  const lone = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
  for (const lead of ["", "a"]) {
    const clipped = clipHistoryText(lead + "\u{1F600}".repeat(QUICK_COMPOSE_HISTORY_TEXT));
    assert.ok(clipped.length <= QUICK_COMPOSE_HISTORY_TEXT, `${clipped.length}`);
    assert.ok(clipped.endsWith("\u2026"));
    assert.equal(lone.test(clipped), false, `no half emoji with lead ${JSON.stringify(lead)}`);
  }
  assert.equal(clipHistoryText("short"), "short");
});

test("a watch answers with the Bot's chat, every Bot's presence and the connection, subscribing once", async () => {
  const page = watchSetup();
  const first = await page.snapshot({ action: "watch", slug: "oss", since: "", token: TOKEN });
  assert.equal(first.slug, "oss");
  assert.equal(first.loaded, true);
  assert.equal(first.failed, false);
  assert.equal(first.online, true);
  assert.deepEqual(first.messages.map((m) => [m.role, m.text]), [["user", "hi"], ["bot", "hello"]]);
  assert.deepEqual(first.presence, [{ slug: "oss", status: "idle", color: "#14b8a6" }, { slug: "threebot", status: "unread" }]);
  assert.equal(page.watching.get("t-oss"), 1);
  await page.snapshot({ action: "watch", slug: "oss", since: "0", token: TOKEN });
  assert.equal(page.watching.get("t-oss"), 1, "asking again keeps the one subscription");
  page.close();
  assert.equal(page.open(), 0, "stop lets the subscription go");
});

test("a Bot with no conversation loaded yet answers as loading", async () => {
  const page = watchSetup({ conversations: {} });
  const first = await page.snapshot({ action: "watch", slug: "threebot", since: "", token: TOKEN });
  assert.equal(first.loaded, false);
  assert.deepEqual(first.messages, []);
  assert.equal(page.watching.get("t-threebot"), 1, "subscribing is what loads it");
  page.close();
});

test("a watch on the current version waits, and answers when a reply arrives", async () => {
  const page = watchSetup();
  const first = await page.snapshot({ action: "watch", slug: "oss", since: "", token: TOKEN });
  const waiting = page.snapshot({ action: "watch", slug: "oss", since: first.version, token: TOKEN });
  await wait(10);
  append(page, "oss", botItem("b2", 3, "on it", { streaming: true }));
  page.set({ statuses: { oss: "working", threebot: "unread" } });
  const next = await waiting;
  assert.notEqual(next.version, first.version);
  assert.deepEqual(next.messages.at(-1), { id: "b2", role: "bot", text: "on it", at: "2026-12-21T10:00:03.000Z", streaming: true });
  assert.equal(next.presence[0].status, "working");
  page.close();
});

test("a watch with nothing new answers unchanged after its wait", async () => {
  const page = watchSetup();
  const first = await page.snapshot({ action: "watch", slug: "oss", since: "", token: TOKEN });
  page.set({ statuses: { ...page.state().statuses } });
  assert.deepEqual(await page.ask({ action: "watch", slug: "oss", since: first.version, token: TOKEN }), { ok: true, version: first.version, unchanged: true });
  page.close();
});

test("losing the connection answers at once, not after the wait", async () => {
  const page = watchSetup();
  const first = await page.snapshot({ action: "watch", slug: "oss", since: "", token: TOKEN });
  const waiting = page.snapshot({ action: "watch", slug: "oss", since: first.version, token: TOKEN });
  await wait(10);
  const asked = Date.now();
  page.set({ offline: true });
  const next = await waiting;
  assert.equal(next.online, false);
  assert.ok(Date.now() - asked < 60, "well before the 80 ms wait ends");
  assert.deepEqual(next.messages, first.messages, "the last copy still shows");
  page.close();
});

test("a reverted turn leaves the popover at once", async () => {
  const runs: Runs = {
    r1: { id: "r1", ordinal: 1, status: "completed", requestedAt: "", startedAt: null, completedAt: null, modelSelection: { instanceId: "x", model: "y" } },
    r2: { id: "r2", ordinal: 2, status: "completed", requestedAt: "", startedAt: null, completedAt: null, modelSelection: { instanceId: "x", model: "y" } },
  };
  const items = [userItem("u1", 1, "first", { runId: "r1" }), botItem("b1", 2, "one", { runId: "r1" }), userItem("u2", 3, "second", { runId: "r2" }), botItem("b2", 4, "two", { runId: "r2" })];
  const page = watchSetup({ conversations: { oss: { items, loaded: true, runs } } });
  const first = await page.snapshot({ action: "watch", slug: "oss", since: "", token: TOKEN });
  assert.deepEqual(first.messages.map((m) => m.id), ["u1", "b1", "u2", "b2"]);
  const waiting = page.snapshot({ action: "watch", slug: "oss", since: first.version, token: TOKEN });
  await wait(10);
  page.set({ conversations: { oss: { items, loaded: true, runs: { ...runs, r2: { ...runs.r2, status: "rolled_back" } } } } });
  const next = await waiting;
  assert.notEqual(next.version, first.version);
  assert.deepEqual(next.messages.map((m) => m.id), ["u1", "b1"]);
  page.close();
});

test("a Bot whose main thread changes moves the subscription to the new one", async () => {
  const page = watchSetup({ keys: { oss: "a1", threebot: "t-threebot" } });
  const first = await page.snapshot({ action: "watch", slug: "oss", since: "", token: TOKEN });
  assert.equal(page.watching.get("a1"), 1);
  const waiting = page.snapshot({ action: "watch", slug: "oss", since: first.version, token: TOKEN });
  await wait(10);
  page.set({ keys: { oss: "a2", threebot: "t-threebot" }, conversations: { oss: { items: [], loaded: false } } });
  const next = await waiting;
  assert.equal(next.loaded, false, "the new thread is loading");
  assert.equal(page.watching.get("a1"), 0, "the old thread is let go at once");
  assert.equal(page.watching.get("a2"), 1, "and the new one is what streams");
  // Unreachable (linked only) lets go; reachable again subscribes.
  page.set({ keys: { oss: null, threebot: "t-threebot" } });
  await page.snapshot({ action: "watch", slug: "oss", since: "0", token: TOKEN });
  assert.equal(page.open(), 0);
  page.set({ keys: { oss: "a2", threebot: "t-threebot" } });
  await page.snapshot({ action: "watch", slug: "oss", since: "0", token: TOKEN });
  assert.equal(page.watching.get("a2"), 1);
  page.close();
});

test("a send from the popover reaches the watch, and stays idempotent", async () => {
  const page = watchSetup();
  const first = await page.snapshot({ action: "watch", slug: "oss", since: "", token: TOKEN });
  const waiting = page.snapshot({ action: "watch", slug: "oss", since: first.version, token: TOKEN });
  const MESSAGE = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
  assert.deepEqual(await page.ask({ action: "send", slug: "oss", text: "ship it", messageId: MESSAGE }), { ok: true });
  assert.deepEqual(await page.ask({ action: "send", slug: "oss", text: "ship it", messageId: MESSAGE }), { ok: true });
  assert.deepEqual(page.sent, ["ship it"], "the retry was answered without sending");
  assert.equal((await waiting).messages.at(-1)?.text, "ship it");
  page.close();
});

test("a send the page could only queue says so, and a retry never queues it twice", async () => {
  const outbox = new Set<string>();
  const page = watchSetup({}, {
    queued: (id) => outbox.has(id),
    send: async (_slug, text, messageId) => { page.sent.push(text); if (messageId) outbox.add(messageId); },
  });
  const MESSAGE = "bbbbbbbb-bbbb-4ccc-8ddd-eeeeeeeeeeee";
  assert.deepEqual(await page.ask({ action: "send", slug: "oss", text: "later", messageId: MESSAGE }), { ok: true, queued: true });
  assert.deepEqual(await page.ask({ action: "send", slug: "oss", text: "later", messageId: MESSAGE }), { ok: true, queued: true });
  assert.deepEqual(page.sent, ["later"]);
  outbox.delete(MESSAGE);
  assert.deepEqual(await page.ask({ action: "send", slug: "oss", text: "later", messageId: MESSAGE }), { ok: true }, "delivered once the outbox sent it");
  page.close();
});

test("unwatch lets the subscription go and closes the open wait", async () => {
  const page = watchSetup();
  const first = await page.snapshot({ action: "watch", slug: "oss", since: "", token: TOKEN });
  const waiting = page.ask({ action: "watch", slug: "oss", since: first.version, token: TOKEN });
  assert.deepEqual(await page.ask({ action: "unwatch", token: TOKEN }), { ok: true });
  assert.deepEqual(await waiting, { ok: false, reason: "closed" });
  assert.equal(page.open(), 0);
  assert.equal(page.listeners.size, 0, "no store listener is left");
  assert.deepEqual(await page.ask({ action: "unwatch", token: TOKEN }), { ok: true }, "unwatching twice is harmless");
  assert.deepEqual(await page.ask({ action: "watch", slug: "oss", since: "", token: TOKEN }), { ok: false, reason: "closed" }, "a late watch on a closed popover takes no lease");
  assert.equal(page.open(), 0);
  page.close();
});

test("closed openings stay closed however many close after them", async () => {
  const page = watchSetup();
  await page.snapshot({ action: "watch", slug: "oss", since: "", token: `${LAUNCH}-3` });
  for (let sequence = 4; sequence < 40; sequence++) assert.deepEqual(await page.ask({ action: "unwatch", token: `${LAUNCH}-${sequence}` }), { ok: true });
  assert.equal(page.open(), 0, "closing a newer opening closes the older one still holding a lease");
  for (const sequence of [1, 3, 4, 39]) {
    assert.deepEqual(await page.ask({ action: "watch", slug: "oss", since: "", token: `${LAUNCH}-${sequence}` }), { ok: false, reason: "closed" }, `opening ${sequence}`);
  }
  assert.equal(page.open(), 0);
  await page.snapshot({ action: "watch", slug: "oss", since: "", token: `${LAUNCH}-40` });
  assert.equal(page.open(), 1, "the next opening watches");
  page.close();
});

test("switching Bots moves the subscription and closes the old wait", async () => {
  const page = watchSetup();
  const first = await page.snapshot({ action: "watch", slug: "oss", since: "", token: TOKEN });
  const waiting = page.ask({ action: "watch", slug: "oss", since: first.version, token: TOKEN });
  const other = await page.snapshot({ action: "watch", slug: "threebot", since: "", token: TOKEN });
  assert.equal(other.slug, "threebot");
  assert.deepEqual(await waiting, { ok: false, reason: "closed" });
  assert.equal(page.watching.get("t-oss"), 0);
  assert.equal(page.watching.get("t-threebot"), 1);
  page.close();
});

test("a popover that goes quiet loses its lease", async () => {
  const page = watchSetup();
  await page.snapshot({ action: "watch", slug: "oss", since: "", token: TOKEN });
  await page.snapshot({ action: "watch", slug: "threebot", since: "", token: OTHER_TOKEN });
  assert.equal(page.open(), 2);
  await wait(80 + 60 + 40);
  assert.equal(page.open(), 0, "released after the wait and the lease ran out");
  assert.equal(page.listeners.size, 0);
  page.close();
});

test("signing out lets every subscription go at once", async () => {
  const page = watchSetup();
  const first = await page.snapshot({ action: "watch", slug: "oss", since: "", token: TOKEN });
  await page.snapshot({ action: "watch", slug: "threebot", since: "", token: OTHER_TOKEN });
  const waiting = page.ask({ action: "watch", slug: "oss", since: first.version, token: TOKEN });
  await wait(10);
  page.set({ auth: "password" });
  assert.deepEqual(await waiting, { ok: false, reason: "signedOut" });
  assert.equal(page.open(), 0, "nothing waits for a lease to run out");
  assert.equal(page.listeners.size, 0, "no store listener is left");
  page.close();
});

test("leaving the page lets every subscription go", async () => {
  const page = watchSetup();
  const first = await page.snapshot({ action: "watch", slug: "oss", since: "", token: TOKEN });
  const waiting = page.ask({ action: "watch", slug: "oss", since: first.version, token: TOKEN });
  await wait(5);
  page.win.dispatchEvent(new page.win.Event("pagehide"));
  assert.deepEqual(await waiting, { ok: false, reason: "closed" });
  assert.equal(page.open(), 0);
  assert.equal(page.listeners.size, 0);
  // An ask still waiting for sign-in when the page is left never subscribes afterwards.
  page.set({ auth: "loading" });
  const late = page.ask({ action: "watch", slug: "oss", since: "", token: `${LAUNCH}-2` });
  page.win.dispatchEvent(new page.win.Event("pagehide"));
  page.set({ auth: "ready" });
  assert.deepEqual(await late, { ok: false, reason: "closed" });
  assert.equal(page.open(), 0);
  page.close();
});

test("stop while a watch waits for sign-in takes no lease and answers closed", async () => {
  const page = watchSetup({ auth: "loading" }, { bootWaitMs: 1_000 });
  const waiting = page.ask({ action: "watch", slug: "oss", since: "", token: TOKEN });
  await wait(5);
  page.stop();
  assert.deepEqual(await waiting, { ok: false, reason: "closed" });
  page.set({ auth: "ready" });
  await wait(20);
  assert.equal(page.open(), 0, "the settled sign-in did not subscribe after stop");
  assert.equal(page.listeners.size, 0);
  void page.win.happyDOM.close();
});

/** Counts the page's timers still pending on `win`, those the bridge starts after this call. */
function trackTimers(win: ReturnType<typeof domWindow>) {
  const active = new Set<unknown>();
  const target = win as unknown as { setTimeout: (fn: (...args: unknown[]) => void, ms?: number) => unknown; clearTimeout: (id: unknown) => void };
  const set = target.setTimeout.bind(win);
  const clear = target.clearTimeout.bind(win);
  target.setTimeout = (fn, ms) => {
    const id: unknown = set(() => { active.delete(id); fn(); }, ms);
    active.add(id);
    return id;
  };
  target.clearTimeout = (id) => { active.delete(id); clear(id); };
  return () => active.size;
}

test("leaving the page ends every wait for sign-in at once, listener and timer included", async () => {
  const page = watchSetup({ auth: "loading" }, { bootWaitMs: 1_000 });
  const timers = trackTimers(page.win);
  const asked = Date.now();
  const watching = page.ask({ action: "watch", slug: "oss", since: "", token: TOKEN });
  const sending = page.ask({ action: "send", slug: "oss", text: "hi", messageId: "cccccccc-bbbb-4ccc-8ddd-eeeeeeeeeeee" });
  await wait(5);
  assert.equal(page.listeners.size, 2, "each ask waits for sign-in");
  page.win.dispatchEvent(new page.win.Event("pagehide"));
  assert.equal(page.listeners.size, 0, "no store listener is left");
  assert.equal(timers(), 0, "no timer is left");
  assert.deepEqual(await watching, { ok: false, reason: "closed" });
  assert.deepEqual(await sending, { ok: false, reason: "closed" });
  assert.ok(Date.now() - asked < 200, "well before the 1 s sign-in wait");
  page.set({ auth: "ready" });
  await wait(10);
  assert.equal(page.open(), 0);
  assert.deepEqual(page.sent, []);
  page.close();
});

test("unwatch ends its own token's wait for sign-in at once, and only that one", async () => {
  const page = watchSetup({ auth: "loading" }, { bootWaitMs: 1_000 });
  const timers = trackTimers(page.win);
  const asked = Date.now();
  const mine = page.ask({ action: "watch", slug: "oss", since: "", token: TOKEN });
  const other = page.ask({ action: "watch", slug: "threebot", since: "", token: OTHER_TOKEN });
  await wait(5);
  assert.deepEqual(await page.ask({ action: "unwatch", token: TOKEN }), { ok: true });
  assert.deepEqual(await mine, { ok: false, reason: "closed" });
  assert.ok(Date.now() - asked < 200, "not after the sign-in wait");
  assert.equal(page.listeners.size, 1, "only the other opening still waits");
  assert.equal(timers(), 1);
  page.set({ auth: "ready" });
  const answer = await other;
  assert.ok(answer !== "unsupported" && answer.ok && "slug" in answer && answer.slug === "threebot");
  assert.equal(page.watching.get("t-oss") ?? 0, 0, "the closed opening never subscribed");
  assert.equal(page.watching.get("t-threebot"), 1);
  page.close();
});

test("closing the popover ends its send's wait for sign-in, and the draft never goes out", async () => {
  const page = watchSetup({ auth: "loading" }, { bootWaitMs: 1_000 });
  const timers = trackTimers(page.win);
  const asked = Date.now();
  const sending = page.ask({ action: "send", slug: "oss", text: "old draft", messageId: ID, token: TOKEN });
  await wait(5);
  assert.equal(page.listeners.size, 1);
  assert.equal(timers(), 1);
  assert.deepEqual(await page.ask({ action: "unwatch", token: TOKEN }), { ok: true });
  assert.equal(page.listeners.size, 0, "no store listener is left");
  assert.equal(timers(), 0, "no timer is left");
  assert.deepEqual(await sending, { ok: false, reason: "closed" });
  assert.ok(Date.now() - asked < 200, "not after the sign-in wait");
  page.set({ auth: "ready" });
  await wait(10);
  assert.deepEqual(page.sent, []);
  // One the page only gets to after the close goes nowhere either; the next opening's does.
  assert.deepEqual(await page.ask({ action: "send", slug: "oss", text: "old draft", messageId: ID, token: TOKEN }), { ok: false, reason: "closed" });
  assert.deepEqual(page.sent, []);
  assert.deepEqual(await page.ask({ action: "send", slug: "oss", text: "old draft", messageId: ID, token: `${LAUNCH}-2` }), { ok: true });
  assert.deepEqual(page.sent, ["old draft"]);
  page.close();
});

test("closing right as sign-in settles sends nothing", async () => {
  const page = watchSetup({ auth: "loading" }, { bootWaitMs: 1_000 });
  const sending = page.ask({ action: "send", slug: "oss", text: "hi", messageId: ID, token: TOKEN });
  await wait(5);
  // The wait has settled on ready; the popover closes before its continuation runs.
  page.set({ auth: "ready" });
  void page.ask({ action: "unwatch", token: TOKEN });
  assert.deepEqual(await sending, { ok: false, reason: "closed" });
  assert.deepEqual(page.sent, []);
  page.close();
});

/** The page's own delivery (messageDelivery.ts) against a T3 that refuses `ID` for good, once told to. */
function refusingT3() {
  const dispatched: string[] = [];
  let refuse = () => {};
  const refusal = new Promise<void>((resolve) => { refuse = resolve; });
  const send: QuickComposeOptions["send"] = async (_slug, _text, messageId, replace) => {
    dispatched.push(messageId ?? "no-id");
    if (messageId && messageId !== ID) return;
    await refusal;
    replace("replacement-0001");
    dispatched.push("replacement-0001");
  };
  return { dispatched, send, refuse };
}

test("a send refused after a sign-out, a close or a page left gets no replacement", async () => {
  for (const [name, leave, reason] of [
    ["sign-out", (page) => { page.set({ auth: "password" }); }, "signedOut"],
    ["close", (page) => { void page.ask({ action: "unwatch", token: TOKEN }); }, "closed"],
    ["page left", (page) => { page.win.dispatchEvent(new page.win.Event("pagehide")); }, "closed"],
    ["stop", (page) => { page.stop(); }, "closed"],
  ] as [string, (page: ReturnType<typeof watchSetup>) => void, string][]) {
    for (const messageId of [ID, undefined]) {
      const t3 = refusingT3();
      const page = watchSetup({}, { send: t3.send });
      const sending = page.ask({ action: "send", slug: "oss", text: "hi", messageId, token: TOKEN });
      await wait(0);
      assert.deepEqual(t3.dispatched, [messageId ?? "no-id"], name);
      leave(page);
      t3.refuse();
      assert.deepEqual(await sending, { ok: false, reason }, name);
      assert.deepEqual(t3.dispatched, [messageId ?? "no-id"], `${name}: zero replacements went out`);
      assert.equal(page.win.sessionStorage.getItem(QUICK_COMPOSE_IDS_KEY), null, `${name}: nothing was recorded`);
      page.close();
    }
  }
});

test("a send still wanted by a newer opening gets its replacement", async () => {
  const t3 = refusingT3();
  const page = watchSetup({}, { send: t3.send });
  const first = page.ask({ action: "send", slug: "oss", text: "hi", messageId: ID, token: TOKEN });
  await wait(0);
  await page.ask({ action: "unwatch", token: TOKEN });
  // Opened again, and the same draft sent again while T3 has not answered yet.
  const again = page.ask({ action: "send", slug: "oss", text: "hi", messageId: ID, token: `${LAUNCH}-2` });
  await wait(0);
  t3.refuse();
  assert.deepEqual(await again, { ok: true });
  assert.deepEqual(await first, { ok: true });
  assert.deepEqual(t3.dispatched, [ID, "replacement-0001"], "one replacement for both");
  page.close();
});

test("the replacement callback runs before the page's delivery sends one", () => {
  const delivery = readFileSync(new URL("../src/lib/messageDelivery.ts", import.meta.url), "utf8");
  assert.match(delivery, /\n    replace\(next\);\r?\n    await dispatch\(next\);/, "a throw in it keeps the replacement from leaving");
});

test("a sign-out right after sign-in settles neither sends nor takes a lease", async () => {
  const page = watchSetup({ auth: "loading" }, { bootWaitMs: 1_000 });
  const watching = page.ask({ action: "watch", slug: "oss", since: "", token: TOKEN });
  const sending = page.ask({ action: "send", slug: "oss", text: "hi", messageId: "dddddddd-bbbb-4ccc-8ddd-eeeeeeeeeeee" });
  await wait(5);
  // Both waits settle on ready, and the page signs out before their continuations run.
  page.set({ auth: "ready" });
  page.set({ auth: "password" });
  assert.deepEqual(await watching, { ok: false, reason: "signedOut" });
  assert.deepEqual(await sending, { ok: false, reason: "signedOut" });
  assert.deepEqual(page.sent, [], "nothing was sent");
  assert.equal(page.open(), 0, "nothing subscribed");
  assert.equal(page.listeners.size, 0);
  page.close();
});

test("between asks, a main thread that changes or goes moves the subscription on the same change", async () => {
  const page = watchSetup({ keys: { oss: "a1", threebot: "t-threebot" } });
  await page.snapshot({ action: "watch", slug: "oss", since: "", token: TOKEN });
  assert.equal(page.watching.get("a1"), 1);
  // No ask is waiting now: the store change alone moves it, synchronously.
  page.set({ keys: { oss: "a2", threebot: "t-threebot" } });
  assert.equal(page.watching.get("a1"), 0, "the old thread is let go at once");
  assert.equal(page.watching.get("a2"), 1, "the new one streams before the next ask");
  page.set({ keys: { oss: null, threebot: "t-threebot" } });
  assert.equal(page.open(), 0, "unreachable lets go at once");
  page.set({ keys: { oss: "a2", threebot: "t-threebot" } });
  assert.equal(page.watching.get("a2"), 1, "reachable again subscribes at once");
  page.set({ bots: { threebot: {} } });
  assert.equal(page.open(), 0, "a Bot that left lets go at once");
  page.close();
  assert.equal(page.listeners.size, 0);
});

test("a closed launch stays closed however many other launches close after it", async () => {
  const page = watchSetup();
  await page.snapshot({ action: "watch", slug: "oss", since: "", token: TOKEN });
  assert.deepEqual(await page.ask({ action: "unwatch", token: TOKEN }), { ok: true });
  for (let launch = 0; launch < 100; launch++) {
    assert.deepEqual(await page.ask({ action: "unwatch", token: `launch${String(launch).padStart(4, "0")}-1` }), { ok: true });
  }
  assert.deepEqual(await page.ask({ action: "watch", slug: "oss", since: "", token: TOKEN }), { ok: false, reason: "closed" });
  assert.equal(page.open(), 0);
  page.close();
});

test("a previously closed token during auth loading answers closed immediately with no wait or listener", async () => {
  const page = watchSetup({ auth: "loading" });
  assert.deepEqual(await page.ask({ action: "unwatch", token: TOKEN }), { ok: true });
  assert.deepEqual(await page.ask({ action: "watch", slug: "oss", since: "", token: TOKEN }), { ok: false, reason: "closed" });
  assert.equal(page.listeners.size, 0);
  assert.equal(page.open(), 0);
  page.close();
});

test("reentrant teardown inside options.watch leaves no orphaned listeners or timers", async () => {
  let tearDown: (() => void) | undefined;
  const page = watchSetup({}, { onWatch: () => { tearDown?.(); } });
  tearDown = () => page.close();
  assert.deepEqual(await page.ask({ action: "watch", slug: "oss", since: "", token: TOKEN }), { ok: false, reason: "closed" });
  assert.equal(page.listeners.size, 0);
  assert.equal(page.open(), 0);
});

test("closing the popover or signing out before beforeDispatch aborts initial dispatch", async () => {
  for (const scenario of ["close", "signOut"] as const) {
    let releaseBackup: (() => void) | undefined;
    let dispatched = 0;
    const page = watchSetup({}, {
      send: async (_slug, _text, _id, _replace, beforeDispatch) => {
        await new Promise<void>((resolve) => { releaseBackup = resolve; });
        beforeDispatch();
        dispatched += 1;
      },
    });
    const pending = page.ask({ action: "send", slug: "oss", text: "hold on", messageId: "pre-dispatch-1", token: TOKEN });
    await wait(5);
    if (scenario === "close") {
      assert.deepEqual(await page.ask({ action: "unwatch", token: TOKEN }), { ok: true });
    } else {
      page.set({ auth: "password" });
    }
    releaseBackup?.();
    assert.deepEqual(await pending, { ok: false, reason: scenario === "close" ? "closed" : "signedOut" }, scenario);
    assert.equal(dispatched, 0, `${scenario} must abort before dispatch`);
    page.close();
  }
});

test("a watch refuses signed out pages, unknown Bots and malformed asks", async () => {
  const signedOut = watchSetup({ auth: "password" });
  assert.deepEqual(await signedOut.ask({ action: "watch", slug: "oss", since: "", token: TOKEN }), { ok: false, reason: "signedOut" });
  assert.equal(signedOut.open(), 0, "nothing is subscribed for a signed out page");
  signedOut.close();
  const page = watchSetup();
  assert.deepEqual(await page.ask({ action: "watch", slug: "ghost", since: "", token: TOKEN }), { ok: false, reason: "unknownBot" });
  for (const detail of [
    { action: "watch", slug: "oss", since: "", token: "short" },
    { action: "watch", slug: "oss", since: "", token: "11111111-2222-4333-8444-555555555555" },
    { action: "watch", slug: "oss", since: "NOT-A-VERSION", token: TOKEN },
    { action: "watch", slug: "../x", since: "", token: TOKEN },
    { action: "unwatch", token: 7 },
  ]) {
    assert.equal(refusal(await page.ask(detail) as QuickComposeReply).reason, "failed", JSON.stringify(detail));
  }
  assert.equal(page.open(), 0);
  page.close();
});

test("the Mac app's watch timeout outlasts the page's wait", () => {
  const swift = readFileSync(new URL("../../macos/Sources/ThreebotMacCore/QuickCompose.swift", import.meta.url), "utf8");
  const timeout = Number(/watchTimeoutMilliseconds = ([\d_]+)/.exec(swift)?.[1].replaceAll("_", ""));
  assert.ok(timeout > QUICK_COMPOSE_BOOT_WAIT_MS + QUICK_COMPOSE_WATCH_WAIT_MS, `${timeout} ms must outlast the boot wait and the watch`);
  assert.ok(QUICK_COMPOSE_LEASE_MS > 0);
  const limit = Number(/maxMessages = ([\d_]+)/.exec(swift)?.[1].replaceAll("_", ""));
  assert.equal(limit, QUICK_COMPOSE_HISTORY_LIMIT, "the app keeps as many messages as the page sends");
});

test("parse reads watch and unwatch asks", () => {
  assert.deepEqual(parseQuickComposeRequest({ action: "watch", slug: "oss", since: "abc", token: TOKEN, text: "x" }), { action: "watch", slug: "oss", since: "abc", token: TOKEN });
  assert.deepEqual(parseQuickComposeRequest({ action: "watch", slug: "oss", token: TOKEN }), { action: "watch", slug: "oss", since: "", token: TOKEN });
  assert.deepEqual(parseQuickComposeRequest({ action: "unwatch", token: TOKEN, slug: "anything" }), { action: "unwatch", token: TOKEN });
});
