import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, beforeEach, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { MessageChannel } from "node:worker_threads";
import { Window } from "happy-dom";
import { buildOnce, domWindow, entryChunk } from "./support.mts";

const channels: MessageChannel[] = [];
globalThis.MessageChannel = class extends MessageChannel {
  constructor() { super(); channels.push(this); }
};
const window = domWindow(new Window({ url: "http://projects-nav.test" }));
for (const key of ["window", "document", "navigator", "localStorage", "HTMLElement", "Event", "ResizeObserver"]) {
  Object.defineProperty(globalThis, key, { configurable: true, value: window[key] });
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

// A stand-in EventSource, to see whether the sidebar follows the board.
class FakeEventSource {
  url: string; closed = false;
  constructor(url: string) { this.url = url; sources.push(this); }
  addEventListener() {}
  close() { this.closed = true; }
}
const sources: FakeEventSource[] = [];
globalThis.EventSource = FakeEventSource as unknown as typeof EventSource;

const stamp = "2026-11-03T09:00:00.000Z";
const item = (fields: Record<string, unknown>) => ({ fields: {}, links: [], pinned: false, archived: false, createdAt: stamp, updatedAt: stamp, createdBy: { type: "user" }, updatedBy: { type: "user" }, ...fields });
const board = [
  item({ id: "proj0001", kind: "project", title: "Threebot", status: "active" }),
  item({ id: "task0001", kind: "task", title: "Ship the page", status: "doing" }),
  item({ id: "task0002", kind: "task", title: "Book movers", status: "todo" }),
  item({ id: "task0003", kind: "task", title: "Old", status: "done" }),
  item({ id: "task0004", kind: "task", title: "Shelved", status: "todo", archived: true }),
];
const fetched: string[] = [];
globalThis.fetch = (async (url: RequestInfo | URL) => {
  fetched.push(String(url));
  if (String(url) === "/api/projects") return new Response(JSON.stringify({ version: 1, items: board, activity: [] }), { status: 200 });
  return new Response("{}", { status: 404 });
}) as typeof fetch;

const src = fileURLToPath(new URL("../src/", import.meta.url));
const bundle = await buildOnce({
  configFile: false, logLevel: "silent", define: { "process.env.NODE_ENV": '"development"' },
  plugins: [{
    name: "projects-nav-test",
    resolveId: (id) => id.endsWith("virtual:projects-nav") ? "\0projects-nav" : undefined,
    load: (id) => id === "\0projects-nav" ? `
      export { createElement, act } from "react";
      export { createRoot } from "react-dom/client";
      export { t3 } from ${JSON.stringify(join(src, "lib/t3.ts"))};
      export { useBoard } from ${JSON.stringify(join(src, "lib/projects.ts"))};
      export { Sidebar } from ${JSON.stringify(join(src, "components/Sidebar.tsx"))};
      export { useApp } from ${JSON.stringify(join(src, "store.ts"))};` : undefined,
  }],
  ssr: { noExternal: true }, build: { ssr: "virtual:projects-nav", write: false },
});
const directory = await mkdtemp(join(tmpdir(), "projects-nav-test-"));
const file = join(directory, "sidebar.mjs");
await writeFile(file, entryChunk(bundle).code);
const { createElement: h, act, createRoot, Sidebar, t3, useApp, useBoard } = await import(pathToFileURL(file).href);
after(async () => {
  for (const channel of channels) { channel.port1.close(); channel.port2.close(); }
  await window.happyDOM.close();
  await rm(directory, { recursive: true });
});

type Layout = "full" | "compact" | "mobile";
const layouts: Layout[] = ["full", "compact", "mobile"];
let root: ReturnType<typeof createRoot>;
beforeEach(() => {
  t3.call = async () => ({});
  sources.length = 0;
  fetched.length = 0;
  useBoard.setState({ status: "idle", error: null, version: 0, items: {}, activity: [], live: false, flashes: {} });
  root = createRoot(document.body.appendChild(document.createElement("div")));
});
afterEach(async () => {
  await act(async () => root.unmount());
  document.body.replaceChildren();
});

const settle = () => act(async () => { for (let i = 0; i < 5; i++) await new Promise((resolve) => setTimeout(resolve, 0)); });
async function show(layout: Layout, projects: boolean, page: string | null = null) {
  await act(async () => {
    useApp.setState({ settings: { sections: [], beta: { projects } }, page, sidebarCompact: layout === "compact" });
    root.render(h(Sidebar, { wide: layout === "mobile" }));
  });
  await settle();
}
const entries = () => [...document.querySelectorAll<HTMLButtonElement>('button[aria-label="Projects"]')];

test("with Labs Projects off, no layout shows Projects or follows the board", async () => {
  for (const layout of layouts) {
    await show(layout, false);
    assert.ok(document.querySelector('[aria-label="Work"]'), `${layout}: Work is still there`);
    assert.equal(entries().length, 0, `${layout}: no Projects entry`);
    assert.equal(document.querySelector("[data-projects-nav]"), null);
  }
  assert.equal(sources.length, 0, "no /api/projects/events stream");
  assert.ok(!fetched.includes("/api/projects"), "the board is not loaded");
});

test("with Labs Projects on, each layout has one Projects entry that opens the board", async () => {
  for (const layout of layouts) {
    await act(async () => root.render(null));
    useBoard.setState({ status: "idle", items: {} });
    await show(layout, true);
    const found = entries();
    assert.equal(found.length, 1, `${layout}: one Projects entry`);
    const [entry] = found;
    if (layout === "mobile") assert.ok(entry.closest(".mobile-home-toolbar"), "on mobile it sits in the bottom toolbar, next to Apps");
    else {
      const work = document.querySelector<HTMLButtonElement>('[aria-label="Work"]')!;
      assert.equal(work.nextElementSibling, entry, `${layout}: right under Work`);
    }
    if (layout === "compact") assert.equal(entry.title, "Projects");
    else assert.match(entry.textContent ?? "", /Projects/);
    assert.equal(entry.getAttribute("aria-current"), null);
    // Two open to-dos: done and archived ones don't count.
    assert.equal(entry.getAttribute("aria-description"), "2 open to-dos");
    assert.match(entry.textContent ?? "", /2/);
    await act(async () => entry.click());
    assert.equal(useApp.getState().page, "projects");
    assert.equal(entries()[0].getAttribute("aria-current"), "page");
    assert.equal(document.querySelector('[aria-label="Work"]')!.getAttribute("aria-current"), null);
  }
});

test("the Projects entry follows the board only while it is on screen", async () => {
  await show("full", true);
  assert.equal(sources.length, 1);
  assert.equal(sources[0].url, "/api/projects/events");
  assert.equal(sources[0].closed, false);
  await show("full", false);
  assert.equal(sources[0].closed, true, "switching Projects off stops following the board");
  assert.equal(sources.length, 1);
});

test("before the board loads, the entry describes Projects without a count", async () => {
  const served = globalThis.fetch;
  globalThis.fetch = (async () => new Promise<Response>(() => {})) as typeof fetch;
  try {
    await show("full", true, "projects");
    const [entry] = entries();
    assert.equal(entry.getAttribute("aria-current"), "page");
    assert.equal(entry.getAttribute("aria-description"), "To-dos, machines, what's running");
    assert.equal(entry.textContent, "Projects");
  } finally {
    globalThis.fetch = served;
  }
});
