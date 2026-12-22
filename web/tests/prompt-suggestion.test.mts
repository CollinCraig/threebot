import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { after, afterEach, beforeEach, test } from "node:test";
import { MessageChannel } from "node:worker_threads";
import { Window } from "happy-dom";
import { buildOnce, domWindow, entryChunk } from "./support.mts";
import { fileURLToPath } from "node:url";

const channels: any[] = [];
globalThis.MessageChannel = class extends MessageChannel {
  constructor() {
    super();
    channels.push(this);
  }
} as any;

const window = domWindow(new Window({ url: "http://prompt-suggestion.test", width: 800, height: 600 }));
for (const key of [
  "window", "document", "navigator", "HTMLElement", "Element", "Node",
  "Event", "MouseEvent", "KeyboardEvent", "ResizeObserver", "IntersectionObserver",
  "localStorage", "requestAnimationFrame", "cancelAnimationFrame",
]) {
  Object.defineProperty(globalThis, key, { configurable: true, value: (window as any)[key] });
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
globalThis.getComputedStyle = window.getComputedStyle.bind(window);

// happy-dom does not implement comma-separated media queries; resolve the app's mobile query
// against the actual window width so the same DOM can be either a desktop or a phone.
const matchMedia = window.matchMedia.bind(window);
type MediaListener = (event: { matches: boolean; media: string }) => void;
const mediaLists = new Set<{ media: string; matches: boolean; listeners: Set<MediaListener> }>();
const evalQuery = (query: string) => matchMedia(query === "(max-width: 760px), (pointer: coarse)" ? "(max-width: 760px)" : query).matches;
window.matchMedia = ((query: string) => {
  const listeners = new Set<MediaListener>();
  const list = { media: query, matches: evalQuery(query), listeners,
    addEventListener(type: string, listener: MediaListener) { if (type === "change") listeners.add(listener); },
    removeEventListener(type: string, listener: MediaListener) { if (type === "change") listeners.delete(listener); },
  };
  mediaLists.add(list);
  return list as unknown as MediaQueryList;
}) as typeof window.matchMedia;
function resizeWindow(width: number, height: number) {
  window.happyDOM.setWindowSize({ width, height });
  for (const list of mediaLists) {
    const next = evalQuery(list.media);
    if (next === list.matches) continue;
    list.matches = next;
    for (const listener of list.listeners) listener({ matches: next, media: list.media });
  }
}

const src = fileURLToPath(new URL("../src/", import.meta.url));
const bundle = await buildOnce({
  configFile: false,
  logLevel: "silent",
  define: { "process.env.NODE_ENV": '"development"' },
  plugins: [{
    name: "prompt-suggestion-test",
    resolveId: (id) => (id.endsWith("virtual:prompt-suggestion") ? "\0prompt-suggestion" : undefined),
    load: (id) =>
      id === "\0prompt-suggestion"
        ? `
      export { createElement, act } from "react";
      export { createRoot } from "react-dom/client";
      export { ChatComposer as Composer } from ${JSON.stringify(`${src}components/ChatComposer.tsx`)};
      export { useApp } from ${JSON.stringify(`${src}store.ts`)};
      export { t3 } from ${JSON.stringify(`${src}lib/t3.ts`)};`
        : undefined,
  }],
  ssr: { noExternal: true },
  build: { ssr: "virtual:prompt-suggestion", write: false },
});

const entry = entryChunk(bundle);
assert.ok(entry);
const directory = await mkdtemp(join(tmpdir(), "bot-prompt-suggestion-"));
const filename = join(directory, "components.mjs");
await writeFile(filename, entry.code);

type StreamCall = { tag: string; payload: any; onItem: (frame: any) => void; cancelled: number };

let runtime: any, root: any, host: HTMLElement, bot: any, serial = 0;
let streams: StreamCall[] = [], sends: any[] = [];
const load = () => import(`${pathToFileURL(filename).href}?instance=${serial++}`);

const THREAD = () => bot.mainThreadId;
const OTHER_THREAD = () => `${bot.mainThreadId}-other`;

beforeEach(async () => {
  localStorage.clear();
  streams = [];
  sends = [];
  resizeWindow(800, 600);
  bot = { slug: `cur-${serial}`, name: "CurrentBot", mainThreadId: `thread-cur-${serial}`, color: "teal", shape: "sphere", projectId: null };

  runtime = await load();
  runtime.useApp.setState({
    bots: { [bot.slug]: bot },
    threads: { [bot.mainThreadId]: { id: bot.mainThreadId, status: "idle" } },
    projects: {},
    runtimeFeatures: { sideChats: false },
    promptSuggestions: true,
  });

  runtime.t3.stream = (tag: string, payload: any, onItem: (frame: any) => void) => {
    const call: StreamCall = { tag, payload, onItem, cancelled: 0 };
    streams.push(call);
    return { done: new Promise<void>(() => {}), live: () => true, cancel: () => { call.cancelled += 1; } };
  };
  runtime.t3.dispatch = (command: any) => {
    sends.push(command);
    return Promise.resolve();
  };

  host = document.createElement("main");
  document.body.append(host);
  root = runtime.createRoot(host);
});

afterEach(async () => {
  await runtime.act(async () => root.unmount());
  document.body.replaceChildren();
});

after(async () => {
  for (const ch of channels) {
    ch.port1.close();
    ch.port2.close();
  }
  await (window as any).happyDOM.close();
  await rm(directory, { recursive: true });
});

const element = (threadId: string = THREAD(), working = false) =>
  runtime.createElement(runtime.Composer, {
    bot,
    threadId,
    working,
    embedded: false,
    inVoiceChat: false,
    onVoiceChat: () => {},
  });

const render = async (threadId: string = THREAD(), working = false) =>
  runtime.act(async () => { root.render(element(threadId, working)); });

const textarea = () => host.querySelector("textarea") as HTMLTextAreaElement;
const chip = () => host.querySelector(".composer-suggestion") as HTMLElement | null;
const suggestionStreams = () => streams.filter((call) => call.tag === "orchestration.subscribePromptSuggestion");

const type = async (value: string) => {
  await runtime.act(async () => {
    const el = textarea();
    el.focus();
    Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")!.set.call(el, value);
    el.setSelectionRange(value.length, value.length);
    el.dispatchEvent(new window.Event("input", { bubbles: true }));
  });
};

const keyDown = async (key: string, init: any = {}) => {
  await runtime.act(async () => {
    const el = textarea();
    el.dispatchEvent(new (window as any).KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init }));
  });
};

/** Deliver one frame on a recorded stream, as T3 would. */
const emit = async (call: StreamCall, frame: any) => {
  await runtime.act(async () => { call.onItem(frame); });
};

const DEFAULT_PLACEHOLDER = "Ask CurrentBot";

test("shows the streamed suggestion as faint placeholder text in an empty composer", async () => {
  await render();
  assert.equal(suggestionStreams().length, 1, "one subscription for the open thread");
  assert.deepEqual(suggestionStreams()[0].payload, { threadId: THREAD() });
  assert.equal(textarea().placeholder, DEFAULT_PLACEHOLDER);

  await emit(suggestionStreams()[0], { runId: "run-1", text: "Summarize what changed in the parser" });
  assert.equal(textarea().placeholder, "Summarize what changed in the parser");
});

test("hides the suggestion as soon as the user types", async () => {
  await render();
  await emit(suggestionStreams()[0], { runId: "run-1", text: "Run the tests again" });
  assert.equal(textarea().placeholder, "Run the tests again");

  await type("Something of my own");
  assert.equal(textarea().placeholder, DEFAULT_PLACEHOLDER, "typing takes the composer back");
});

test("hides the suggestion when a new run starts", async () => {
  await render();
  await emit(suggestionStreams()[0], { runId: "run-1", text: "Next, write the changelog" });
  assert.equal(textarea().placeholder, "Next, write the changelog");

  await render(THREAD(), true);
  assert.equal(textarea().placeholder, DEFAULT_PLACEHOLDER, "a new run clears the turn's suggestion");
});

test("Tab accepts the suggestion and fills the draft without sending", async () => {
  await render();
  await emit(suggestionStreams()[0], { runId: "run-1", text: "Fix the failing gateway test" });
  await runtime.act(async () => { textarea().focus(); });

  await keyDown("Tab");
  assert.equal(textarea().value, "Fix the failing gateway test");
  assert.equal(textarea().placeholder, DEFAULT_PLACEHOLDER, "the placeholder is gone once the draft has text");
  assert.equal(sends.length, 0, "accepting never sends");
  assert.equal(suggestionStreams().length, 1, "accepting reuses the thread's stream");
});

test("Shift+Tab leaves the keyboard's normal focus move alone", async () => {
  await render();
  await emit(suggestionStreams()[0], { runId: "run-1", text: "Fix the failing gateway test" });
  await runtime.act(async () => { textarea().focus(); });

  await keyDown("Tab", { shiftKey: true });
  assert.equal(textarea().value, "");
});

test("a disabled setting opens no subscription at all", async () => {
  runtime.useApp.setState({ promptSuggestions: false });
  await render();
  assert.equal(suggestionStreams().length, 0, "off means no stream, not a hidden view");
  assert.equal(textarea().placeholder, DEFAULT_PLACEHOLDER);
  assert.equal(chip() === null, true);
});

test("a thread switch cancels the previous stream and drops its late frame", async () => {
  await render();
  const first = suggestionStreams()[0];
  assert.equal(first.cancelled, 0);

  await render(OTHER_THREAD());
  assert.equal(first.cancelled, 1, "the stream for the thread that was left is cancelled");
  const second = suggestionStreams()[1];
  assert.deepEqual(second.payload, { threadId: OTHER_THREAD() });
  assert.equal(suggestionStreams().length, 2, "one stream per thread, never two for the same one");

  await emit(first, { runId: "run-1", text: "A suggestion for the thread nobody is reading" });
  assert.equal(textarea().placeholder, DEFAULT_PLACEHOLDER, "a frame from a cancelled stream is ignored");

  await emit(second, { runId: "run-2", text: "A suggestion for this thread" });
  assert.equal(textarea().placeholder, "A suggestion for this thread");
});

test("a whitespace or missing suggestion reads as none", async () => {
  await render();
  await emit(suggestionStreams()[0], { runId: "run-1", text: "   " });
  assert.equal(textarea().placeholder, DEFAULT_PLACEHOLDER);
  await emit(suggestionStreams()[0], null);
  assert.equal(textarea().placeholder, DEFAULT_PLACEHOLDER);
});

test("a phone gets a tappable suggestion where Tab cannot exist", async () => {
  resizeWindow(390, 844);
  await render();
  await emit(suggestionStreams()[0], { runId: "run-1", text: "Check the build log" });

  const button = chip();
  assert.ok(button, "the suggestion is a button on a phone");
  assert.equal(button!.textContent?.includes("Check the build log"), true);
  assert.equal(textarea().placeholder, DEFAULT_PLACEHOLDER, "the phone keeps its normal placeholder");

  await runtime.act(async () => { button!.click(); });
  assert.equal(textarea().value, "Check the build log");
  assert.equal(sends.length, 0, "tapping accepts without sending");
});

test("one stream serves every composer on a thread, and the last one leaving cancels it", async () => {
  await render();
  const other = document.createElement("main");
  document.body.append(other);
  const otherRoot = runtime.createRoot(other);
  await runtime.act(async () => { otherRoot.render(element()); });

  assert.equal(suggestionStreams().length, 1, "two composers, one subscription");
  await runtime.act(async () => { otherRoot.unmount(); });
  assert.equal(suggestionStreams()[0].cancelled, 0, "the composer still on screen keeps it");

  await runtime.act(async () => { root.unmount(); });
  assert.equal(suggestionStreams()[0].cancelled, 1, "unmounting the last reader cancels the stream");
  root = runtime.createRoot(host);
  other.remove();
});
