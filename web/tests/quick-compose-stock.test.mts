import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

// The Mac app's quick compose on a gateway whose page has no bridge: the very script the app runs in
// the signed-in page (QuickComposeStockScript.source), against a stand-in socket and clock.

const swift = readFileSync(new URL("../../macos/Sources/ThreebotMacCore/QuickComposeStock.swift", import.meta.url), "utf8").replaceAll("\r\n", "\n");
const number = (name: string) => Number(new RegExp(`static let ${name} = ([\\d_]+)`).exec(swift)?.[1].replaceAll("_", ""));
const botsSource = /public static let script = """\n([\s\S]*?)\n    """/.exec(swift)![1];
const source = /public static let source = """\n([\s\S]*?)\n    """/.exec(swift)![1].replace(/\\\((\w+)\)/g, (_, name: string) => String(number(name)));

type Answer = { ok: boolean; reason?: string; frames?: string };
type Args = { action: string; link?: string; environment?: string; frames?: unknown[]; threads?: string[]; origin?: string };

const ORIGIN = "https://bot.example";
const AsyncFunction = (async () => {}).constructor as new (...args: string[]) => (...args: unknown[]) => Promise<any>;

function page(origin = ORIGIN) {
  let now = 0;
  let timers: { at: number; every?: number; run: () => void }[] = [];
  const later = (run: () => void, ms: number, every?: number) => { const timer = { at: now + ms, every, run }; timers.push(timer); return timer; };
  const cancel = (timer: unknown) => { timers = timers.filter((entry) => entry !== timer); };
  const sockets: Socket[] = [];
  class Socket {
    static OPEN = 1;
    readyState = 0;
    sent: any[] = [];
    onopen: (() => void) | null = null;
    onclose: (() => void) | null = null;
    onmessage: ((event: { data: string }) => void) | null = null;
    url: string;
    constructor(url: string) { this.url = url; sockets.push(this); }
    send(text: string) { assert.equal(this.readyState, 1, "sends only on an open socket"); this.sent.push(JSON.parse(text)); }
    close() { this.readyState = 3; }
    open() { this.readyState = 1; this.onopen?.(); }
    say(...frames: unknown[]) { this.onmessage?.({ data: JSON.stringify(frames.length === 1 ? frames[0] : frames) }); }
    drop() { this.readyState = 3; this.onclose?.(); }
  }
  const leaving: (() => void)[] = [];
  const world = {
    quickComposeLinks: undefined as undefined | { open: Map<number, { news: string[] }>; sends: Map<number, unknown> },
    addEventListener: (type: string, run: () => void) => { assert.equal(type, "pagehide"); leaving.push(run); },
  };
  const names = ["globalThis", "location", "WebSocket", "setTimeout", "clearTimeout", "setInterval", "clearInterval", "action", "origin", "link", "environment", "frames", "threads"];
  const script: (...args: unknown[]) => Promise<Answer> = new AsyncFunction(...names, source);
  const url = new URL(origin);
  const run = ({ action, link = "1", environment = "", frames = [], threads = [], origin: expected = ORIGIN }: Args) =>
    script(world, { origin: url.origin, protocol: url.protocol, host: url.host }, Socket, later, cancel, (tick: () => void, ms: number) => later(tick, ms, ms), cancel,
      action, expected, link, environment, JSON.stringify(frames.map((frame) => JSON.stringify(frame))), JSON.stringify(threads));
  const settle = async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); };
  /** Lets `ms` pass, timer by timer. */
  const pass = async (ms: number) => {
    const until = now + ms;
    for (;;) {
      await settle();
      const next = timers.filter((timer) => timer.at <= until).sort((a, b) => a.at - b.at)[0];
      if (!next) break;
      now = next.at;
      if (next.every) next.at += next.every; else cancel(next);
      next.run();
    }
    now = until;
    await settle();
  };
  const live = () => sockets.filter((socket) => socket.readyState < 2).length;
  const entries = () => (world.quickComposeLinks?.open.size ?? 0) + (world.quickComposeLinks?.sends.size ?? 0);
  /** Nothing at all is left behind: no socket, no timer, no link or send in the page. */
  const assertEmpty = (when: string) => {
    assert.deepEqual({ sockets: live(), timers: timers.length, entries: entries() }, { sockets: 0, timers: 0, entries: 0 }, when);
    for (const socket of sockets) assert.deepEqual([socket.onopen, socket.onclose, socket.onmessage], [null, null, null], `${when}: handlers`);
  };
  /** The page is left. */
  const hide = () => { assert.equal(leaving.length, 1, "one listener, however often the script ran"); leaving[0](); };
  return { run, pass, settle, sockets, live, timers: () => timers.length, entries, hide, assertEmpty };
}

const SHELL = { _tag: "Request", id: "1", tag: "orchestration.subscribeShell" };
const THREAD = { _tag: "Request", id: "2", tag: "orchestration.subscribeThread" };
const COMMAND = { _tag: "Request", id: "1", tag: "orchestration.dispatchCommand", payload: { text: "hi" } };
const chunk = (requestId: string, ...values: unknown[]) => ({ _tag: "Chunk", requestId, values });
const news = (answer: Answer) => { assert.equal(answer.ok, true); return JSON.parse(answer.frames!) as any[]; };
const TEXT = (text: string) => chunk("2", { kind: "event", event: { type: "turn-item.updated", payload: item("a", text) } });
const item = (id: string, text: string, extra: object = {}) => ({ id, type: "assistant_message", ordinal: 1, runId: "r", threadId: "t", status: "done", text, ...extra });

test("another origin gets no socket and no draft", async () => {
  const elsewhere = page("https://sign-in.example");
  for (const action of ["read", "dispatch"]) assert.deepEqual(await elsewhere.run({ action, frames: [SHELL] }), { ok: false, reason: "notReady" });
  assert.deepEqual(await elsewhere.run({ action: "close", origin: "" }), { ok: true });
  assert.equal(elsewhere.sockets.length, 0);
});

test("a read opens the gateway's own socket, acknowledges and passes on only what the popover shows", async () => {
  const tab = page();
  const reading = tab.run({ action: "read", frames: [SHELL, THREAD], threads: ["t"] });
  const [socket] = tab.sockets;
  assert.equal(socket.url, "wss://bot.example/t3/ws");
  assert.deepEqual(socket.sent, []);
  socket.open();
  assert.deepEqual(socket.sent, [SHELL, THREAD]);
  socket.say(chunk("1", { kind: "snapshot", snapshot: { projects: [{ id: "p" }], threads: [
    { id: "t", title: "Private title", status: "running", latestRunId: "r", latestRunCompletedAt: null, pendingRuntimeRequest: null, latestVisibleMessage: { id: "m", role: "assistant", text: "x", updatedAt: "u" } },
    { id: "other", title: "Someone else's", status: "running" },
  ] } }), chunk("2", { kind: "snapshot", snapshotSequence: 3, hasMoreHistory: true, projection: {
    thread: { id: "t" }, visibleTurnItems: [], runs: [{ id: "r", status: "completed", modelSelection: {} }],
    turnItems: [item("a", "hello", { attachments: [{ id: "file", name: "secret.pdf" }] }), { id: "tool", type: "command_execution", output: "ls" }],
  } }));
  await tab.pass(200);
  assert.deepEqual(socket.sent.slice(2), [{ _tag: "Ack", requestId: "1" }, { _tag: "Ack", requestId: "2" }]);
  assert.deepEqual(news(await reading), [
    chunk("1", { kind: "snapshot", snapshot: { threads: [{ id: "t", status: "running", latestRunId: "r", latestRunCompletedAt: null, latestVisibleMessage: { role: "assistant", text: "x", updatedAt: "u" } }] } }),
    chunk("2", { kind: "snapshot", hasMoreHistory: true, projection: { turnItems: [{ id: "a", type: "assistant_message", ordinal: 1, runId: "r", text: "hello", attachments: [0] }], runs: [{ id: "r", status: "completed" }] } }),
  ]);
  assert.equal(tab.sockets.length, 1);
});

test("live changes are gathered into one answer, and noise wakes nobody", async () => {
  const tab = page();
  const first = tab.run({ action: "read", frames: [THREAD], threads: ["t"] });
  const [socket] = tab.sockets;
  socket.open();
  const event = (type: string, payload: unknown) => chunk("2", { kind: "event", sequence: 1, event: { type, payload } });
  socket.say(event("turn-item.updated", { id: "tool", type: "command_execution" }));
  socket.say(chunk("1", { kind: "thread.updated", thread: { id: "other" } }), chunk("1", { kind: "snapshot", resolvedRepositoryIdentityRoots: [], snapshot: { threads: [], projects: [] } }), { _tag: "Pong" });
  await tab.pass(1_000);
  assert.equal(socket.sent.filter((frame) => frame._tag === "Ack").length, 3, "acknowledged all the same");
  socket.say(event("turn-item.updated", item("a", "H", { streaming: true })));
  await tab.pass(50);
  socket.say(event("turn-item.updated", item("a", "Hello", { streaming: true })), event("run.updated", { id: "r", status: "rolled_back", error: "x" }));
  await tab.pass(200);
  assert.deepEqual(news(await first).map((frame) => frame.values[0].event), [
    { type: "turn-item.updated", payload: { id: "a", type: "assistant_message", ordinal: 1, runId: "r", text: "H", streaming: true } },
    { type: "turn-item.updated", payload: { id: "a", type: "assistant_message", ordinal: 1, runId: "r", text: "Hello", streaming: true } },
    { type: "run.updated", payload: { id: "r", status: "rolled_back" } },
  ]);
  const quiet = tab.run({ action: "read" });
  await tab.pass(number("readMilliseconds"));
  assert.deepEqual(news(await quiet), []);
});

test("a newer read takes over, writes its frames and gets the news", async () => {
  const tab = page();
  const old = tab.run({ action: "read", frames: [SHELL, THREAD], threads: ["t"] });
  const [socket] = tab.sockets;
  socket.open();
  await tab.pass(10);
  const next = tab.run({ action: "read", frames: [{ _tag: "Interrupt", requestId: "2" }], threads: ["t"] });
  assert.deepEqual(news(await old), []);
  assert.deepEqual(socket.sent.at(-1), { _tag: "Interrupt", requestId: "2" });
  socket.say(chunk("3", { kind: "event", event: { type: "run.created", payload: { id: "r2", status: "queued" } } }));
  await tab.pass(200);
  assert.equal(news(await next).length, 1);
  assert.equal(tab.sockets.length, 1);
});

test("closing leaves no socket and no timer, and nothing late opens one", async () => {
  const tab = page();
  const reading = tab.run({ action: "read", link: "4", frames: [SHELL] });
  tab.sockets[0].open();
  await tab.run({ action: "close", link: "4", origin: "" });
  assert.deepEqual(await reading, { ok: false, reason: "closed" });
  tab.assertEmpty("closed");
  for (const link of ["4", "3"]) assert.deepEqual(await tab.run({ action: "read", link, frames: [SHELL] }), { ok: false, reason: "closed" });
  assert.equal(tab.sockets.length, 1);
  void tab.run({ action: "read", link: "5", frames: [SHELL] });
  assert.equal(tab.live(), 1, "the next opening is its own");
});

test("a lost, silent or never opened socket says so after its last news", async () => {
  const lost = page();
  const first = lost.run({ action: "read", frames: [THREAD] });
  lost.sockets[0].open();
  lost.sockets[0].say(chunk("2", { kind: "event", event: { type: "turn-item.updated", payload: item("a", "last words") } }));
  lost.sockets[0].drop();
  assert.equal(news(await first)[0].values[0].event.payload.text, "last words");
  assert.deepEqual(await lost.run({ action: "read" }), { ok: false, reason: "failed" });
  assert.equal(lost.sockets.length, 1, "the app decides when to connect again");
  lost.assertEmpty("reported once, and gone");
  await lost.run({ action: "close" });
  lost.assertEmpty("closed after that");

  const never = page();
  const opening = never.run({ action: "read", frames: [THREAD] });
  await never.pass(number("openMilliseconds"));
  assert.deepEqual(await opening, { ok: false, reason: "failed" });
  never.assertEmpty("never opened");

  const silent = page();
  const waiting = silent.run({ action: "read", frames: [THREAD] });
  silent.sockets[0].open();
  await silent.pass(15_000);
  assert.deepEqual(silent.sockets[0].sent.at(-1), { _tag: "Ping" });
  silent.sockets[0].say({ _tag: "Pong" });
  await silent.pass(5_000);
  assert.deepEqual(news(await waiting), []);
  const again = silent.run({ action: "read" });
  await silent.pass(25_000);
  assert.deepEqual(news(await again).length, 0);
  assert.equal(silent.live(), 0, "no answer to the second ping");
});

test("a link the app forgot closes itself and leaves nothing", async () => {
  const tab = page();
  const reading = tab.run({ action: "read", frames: [THREAD] });
  const [socket] = tab.sockets;
  socket.open();
  const chat = setLively(socket);
  await tab.pass(number("readMilliseconds"));
  await reading;
  assert.equal(tab.live(), 1);
  // News nobody comes for goes with it.
  socket.say(TEXT("unread"));
  await tab.pass(number("leaseMilliseconds") - 1);
  assert.equal(tab.entries(), 1);
  await tab.pass(1);
  tab.assertEmpty("lease over");
  chat.stop();
  assert.deepEqual(await tab.run({ action: "read" }), { ok: false, reason: "closed" }, "a late read opens nothing");
  tab.assertEmpty("late read");
});

test("a lost link nobody asks about keeps its last news no longer than the lease", async () => {
  const tab = page();
  const reading = tab.run({ action: "read", frames: [THREAD] });
  tab.sockets[0].open();
  tab.sockets[0].say(TEXT("one"));
  await tab.pass(number("settleMilliseconds"));
  assert.equal(news(await reading).length, 1);
  tab.sockets[0].say(TEXT("two"));
  tab.sockets[0].drop();
  assert.equal(tab.live(), 0);
  assert.equal(tab.entries(), 1);
  await tab.pass(number("leaseMilliseconds"));
  tab.assertEmpty("lease over after the loss");
});

test("closing while news is gathered ends the wait at once", async () => {
  for (const how of ["close", "end", "pagehide"]) {
    const tab = page();
    const reading = tab.run({ action: "read", frames: [THREAD] });
    tab.sockets[0].open();
    tab.sockets[0].say(TEXT("half"));
    await tab.pass(number("settleMilliseconds") / 2);
    assert.equal(tab.live(), 1);
    if (how === "pagehide") tab.hide(); else await tab.run({ action: how });
    // No clock moves here: the gathering is cancelled, not waited out.
    tab.assertEmpty(how);
    assert.deepEqual(await reading, { ok: false, reason: "closed" }, how);
    tab.assertEmpty(`${how}, answered`);
  }
});

test("leaving the page ends every link and send, connecting or open", async () => {
  const tab = page();
  const waiting = tab.run({ action: "read", link: "1", frames: [SHELL] });
  const connecting = tab.run({ action: "dispatch", link: "2", frames: [COMMAND] });
  const sent = tab.run({ action: "dispatch", link: "3", frames: [COMMAND] });
  tab.sockets[0].open();
  tab.sockets[2].open();
  assert.equal(tab.live(), 3);
  assert.equal(tab.entries(), 3);
  tab.hide();
  tab.assertEmpty("pagehide");
  assert.deepEqual(await waiting, { ok: false, reason: "closed" });
  assert.deepEqual(await connecting, { ok: false, reason: "closed" });
  assert.deepEqual(await sent, { ok: false, reason: "unconfirmed" });
  assert.deepEqual(tab.sockets[1].sent, []);
  // Back from the page cache: the old numbers stay closed, new ones work.
  for (const [action, link] of [["read", "1"], ["dispatch", "3"]]) assert.deepEqual(await tab.run({ action, link }), { ok: false, reason: "closed" });
  tab.assertEmpty("still closed");
  void tab.run({ action: "read", link: "4", frames: [SHELL] });
  assert.equal(tab.live(), 1);
  tab.hide();
  tab.assertEmpty("left again");
});

test("ending closes a send that is connecting or waiting for T3, for good", async () => {
  const connecting = page();
  const early = connecting.run({ action: "dispatch", link: "2", frames: [COMMAND] });
  assert.equal(connecting.live(), 1);
  await connecting.run({ action: "end", link: "2", origin: "" });
  connecting.assertEmpty("connecting send");
  assert.deepEqual(await early, { ok: false, reason: "closed" }, "it never left");
  assert.deepEqual(connecting.sockets[0].sent, []);

  const waiting = page();
  const late = waiting.run({ action: "dispatch", link: "2", frames: [COMMAND] });
  waiting.sockets[0].open();
  await waiting.run({ action: "end", link: "2", origin: "" });
  waiting.assertEmpty("send in flight");
  assert.deepEqual(await late, { ok: false, reason: "unconfirmed" }, "it may have arrived");

  // One the page only gets to after the close.
  const ended = page();
  await ended.run({ action: "end", link: "5", origin: "" });
  assert.deepEqual(await ended.run({ action: "dispatch", link: "5", frames: [COMMAND] }), { ok: false, reason: "closed" });
  assert.equal(ended.sockets.length, 0);
});

/** Answers pings, as a healthy gateway does. */
function setLively(socket: { send: (text: string) => void; say: (frame: unknown) => void }) {
  const send = socket.send.bind(socket);
  socket.send = (text) => { send(text); if (text.includes("Ping")) queueMicrotask(() => socket.say({ _tag: "Pong" })); };
  return { stop: () => { socket.send = send; } };
}

test("a send has its own socket, which a chat that only moves on leaves alone", async () => {
  const tab = page();
  void tab.run({ action: "read", link: "1", frames: [SHELL] });
  const sending = tab.run({ action: "dispatch", link: "2", environment: "lap-top_1", frames: [COMMAND] });
  const socket = tab.sockets[1];
  assert.equal(socket.url, "wss://bot.example/t3/environments/lap-top_1/ws");
  socket.open();
  await tab.run({ action: "close", link: "3" });
  assert.equal(tab.live(), 1);
  assert.deepEqual(socket.sent, [COMMAND]);
  socket.say({ _tag: "Pong" }, { _tag: "Exit", requestId: "1", exit: { _tag: "Success", value: { sequence: 2 } } });
  assert.deepEqual(news(await sending), [{ _tag: "Exit", requestId: "1", exit: { _tag: "Success", value: { sequence: 2 } } }]);
  tab.assertEmpty("answered");
});

test("only a machine id the gateway takes reaches the path", async () => {
  const accepted = /environments\\\/\((\[[^)]+)\)/.exec(readFileSync(new URL("../../server/environment-routes.mts", import.meta.url), "utf8"))![1];
  assert.ok(source.includes(`/^${accepted}$/.test(environment)`), accepted);
  const tab = page();
  for (const environment of ["lap/top", "..", "a?b", "a#b", "a%2Fb", "a b", "a\n", "\u00e9", "x".repeat(129)])
    for (const action of ["read", "dispatch"]) assert.deepEqual(await tab.run({ action, environment, frames: [COMMAND] }), { ok: false, reason: "failed" }, environment);
  assert.equal(tab.sockets.length, 0);
  tab.assertEmpty("refused");
});

test("the page's own Bot list never follows a redirect", async () => {
  const script = new AsyncFunction("location", "fetch", "origin", "limit", botsSource);
  let asked: unknown[] = [];
  let read = 0;
  const ask = (answer: object, at = ORIGIN) => {
    asked = [];
    read = 0;
    return script({ origin: at }, async (...args: unknown[]) => {
      asked = args;
      return { type: "basic", status: 200, ok: true, redirected: false, url: `${ORIGIN}/api/bots`, text: async () => { read += 1; return "[]"; }, ...answer };
    }, ORIGIN, 6_000);
  };
  assert.deepEqual(await ask({}), { redirected: false, status: 200, body: "[]" });
  const [path, { signal, ...options }] = asked as [string, RequestInit];
  assert.deepEqual([path, options], ["/api/bots", { cache: "no-store", redirect: "manual" }]);
  assert.equal(signal?.aborted, false);
  assert.deepEqual(await ask({ type: "opaqueredirect", status: 0, ok: false, url: "" }), { redirected: true, status: 0, body: "" });
  for (const answer of [{ status: 302, ok: false }, { redirected: true, url: `${ORIGIN}/login` }, { url: "https://sign-in.example/" }]) {
    assert.equal((await ask(answer)).redirected, true);
    assert.equal(read, 0, "a sign-in page's words stay there");
  }
  assert.deepEqual(await ask({ status: 401, ok: false }), { redirected: false, status: 401, body: "" });
  assert.deepEqual(await ask({}, "https://sign-in.example"), { redirected: true });
  assert.deepEqual(asked, [], "another page is asked for nothing");
});

test("a Bot list that never comes is given up in time, and leaves no timer", async () => {
  let timers: { ms: number; run: () => void }[] = [];
  const later = (run: () => void, ms: number) => { const timer = { ms, run }; timers.push(timer); return timer; };
  const cancel = (timer: unknown) => { timers = timers.filter((entry) => entry !== timer); };
  const script = new AsyncFunction("location", "fetch", "setTimeout", "clearTimeout", "origin", "limit", botsSource);
  const never = (signal: AbortSignal) => new Promise<never>((_, reject) => signal.addEventListener("abort", () => reject(signal.reason)));
  const answer = { type: "basic", status: 200, ok: true, redirected: false, url: `${ORIGIN}/api/bots` };
  const cases = {
    "no answer": async (_: string, { signal }: { signal: AbortSignal }) => never(signal),
    "an answer without its body": async (_: string, { signal }: { signal: AbortSignal }) => ({ ...answer, text: () => never(signal) }),
  };
  for (const [name, fetch] of Object.entries(cases)) {
    const asked = script({ origin: ORIGIN }, fetch, later, cancel, ORIGIN, 1_500);
    let over = false;
    const ended = assert.rejects(asked, { name: "AbortError" }, name).then(() => { over = true; });
    for (let i = 0; i < 20; i++) await Promise.resolve();
    assert.equal(over, false, name);
    assert.deepEqual(timers.map((timer) => timer.ms), [1_500], name);
    timers[0].run();
    await ended;
    assert.equal(timers.length, 0, name);
  }
  assert.equal((await script({ origin: ORIGIN }, async () => ({ ...answer, text: async () => "[]" }), later, cancel, ORIGIN, 1_500)).body, "[]");
  assert.equal(timers.length, 0, "answered");
  await assert.rejects(script({ origin: ORIGIN }, async () => { throw new TypeError("offline"); }, later, cancel, ORIGIN, 1_500), TypeError);
  assert.equal(timers.length, 0, "offline");
});

test("a send says whether the draft may have left", async () => {
  const tab = page();
  const command = COMMAND;
  const offline = tab.run({ action: "dispatch", frames: [command] });
  tab.sockets[0].drop();
  assert.deepEqual(await offline, { ok: false, reason: "offline" });
  assert.deepEqual(tab.sockets[0].sent, []);
  const dropped = tab.run({ action: "dispatch", frames: [command] });
  tab.sockets[1].open();
  tab.sockets[1].drop();
  assert.deepEqual(await dropped, { ok: false, reason: "unconfirmed" });
  const slow = tab.run({ action: "dispatch", frames: [command] });
  tab.sockets[2].open();
  await tab.pass(number("dispatchMilliseconds"));
  assert.deepEqual(await slow, { ok: false, reason: "unconfirmed" });
  tab.assertEmpty("answered");
});

test("the app sends what the page's own composer sends", () => {
  const delivery = readFileSync(new URL("../src/lib/messageDelivery.ts", import.meta.url), "utf8");
  for (const [field, value] of [["type", "message.dispatch"], ["createdBy", "user"], ["creationSource", "web"]]) {
    assert.ok(delivery.includes(`${field}: "${value}"`), field);
    assert.ok(swift.includes(`"${field}": "${value}"`), field);
  }
  assert.match(delivery, /"steer", "start_immediately"\)/);
  assert.match(swift, /"deliveryIntent": "steer", "dispatchMode": \["type": "start_immediately"\]/);
  assert.equal(number("dispatchMilliseconds"), Number(/timeoutMs: ([\d_]+)/.exec(delivery)![1].replaceAll("_", "")));
});
