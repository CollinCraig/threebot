import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { after, afterEach, beforeEach, test } from "node:test";
import { MessageChannel } from "node:worker_threads";
import { Window } from "happy-dom";
import { buildOnce, domWindow, entryChunk } from "./support.mts";

// Work's run timing (start, end, duration, elapsed), its status words and the Idle section, with the real
// store and React DOM. Clock times are checked in UTC; the page's clock is pinned for the render.
process.env.TZ = "UTC";
const channels = [];
globalThis.MessageChannel = class extends MessageChannel { constructor() { super(); channels.push(this); } };
const window = domWindow(new Window({ url: "http://work-timing.test", width: 390, height: 800 }));
for (const key of ["window", "document", "navigator", "HTMLElement", "Element", "Node", "Event", "MouseEvent", "PointerEvent", "KeyboardEvent", "localStorage", "location", "requestAnimationFrame", "cancelAnimationFrame", "MutationObserver", "IntersectionObserver", "ResizeObserver"]) Object.defineProperty(globalThis, key, { configurable: true, value: window[key] });
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
globalThis.getComputedStyle = (element) => window.getComputedStyle(element);
window.HTMLElement.prototype.getClientRects = () => [{ width: 32, height: 32 }] as unknown as DOMRectList;
const src = fileURLToPath(new URL("../src/", import.meta.url));
const bundle = await buildOnce({
  configFile: false, logLevel: "silent", define: { "process.env.NODE_ENV": '"development"' },
  plugins: [{ name: "work-timing-test-entry", resolveId: (id) => id.endsWith("virtual:work-timing") ? "\0work-timing" : undefined,
    load: (id) => id === "\0work-timing" ? `
      export { createElement, act } from "react";
      export { createRoot } from "react-dom/client";
      export { WorkPage } from ${JSON.stringify(`${src}components/Work.tsx`)};
      export { WorkRows } from ${JSON.stringify(`${src}components/useWorkOverview.ts`)};
      export { useApp } from ${JSON.stringify(`${src}store.ts`)};
      export { t3 } from ${JSON.stringify(`${src}lib/t3.ts`)};` : undefined }],
  ssr: { noExternal: true }, build: { ssr: "virtual:work-timing", write: false, rollupOptions: { output: { codeSplitting: false } } },
});
const dir = await mkdtemp(join(tmpdir(), "bot-work-timing-"));
const file = join(dir, "entry.mjs");
await writeFile(file, entryChunk(bundle).code);
const { createElement: h, act, createRoot, WorkPage, WorkRows, useApp, t3 } = await import(pathToFileURL(file).href);
after(async () => { for (const c of channels) { c.port1.close(); c.port2.close(); } await window.happyDOM.close(); await rm(dir, { recursive: true, force: true }); });

const NOW = Date.parse("2026-11-28T12:00:00.000Z");
const minutesAgo = (minutes: number) => new Date(NOW - minutes * 60_000).toISOString();
const bot = (slug: string, extra = {}) => ({ slug, name: slug[0].toUpperCase() + slug.slice(1), projectId: slug, mainThreadId: `${slug}-main`, shape: "blob", color: "blue", createdAt: "2026-01-01", workspaceRoot: `/${slug}`, hidden: false, ...extra });
const lab = bot("lab");
const quiet = bot("quiet");
const fresh = bot("fresh");
const shy = bot("shy", { hidden: true });
const row = (id: string, extra) => ({ id, bot: lab, title: id, inApp: true, ...extra });
const midnightStart = "2026-11-27T23:50:00.000Z";
const midnightEnd = "2026-11-28T00:20:00.000Z";
const rows = [
  row("Ask", { group: "needs", status: "Needs you", request: { kind: "linked" }, at: minutesAgo(1), startedAt: minutesAgo(20), endedAt: null }),
  row("Broken", { group: "needs", status: "Failed", request: null, at: minutesAgo(10), startedAt: minutesAgo(25), endedAt: minutesAgo(10) }),
  row("Busy", { group: "working", status: "Working", at: minutesAgo(65), startedAt: minutesAgo(65), endedAt: null }),
  row("Shipped", { group: "done", status: "Completed", at: minutesAgo(30), startedAt: minutesAgo(60), endedAt: minutesAgo(30) }),
  row("Overnight", { group: "done", status: "Completed", at: midnightEnd, startedAt: midnightStart, endedAt: midnightEnd }),
  row("Halted", { group: "done", status: "Stopped", at: minutesAgo(20), startedAt: null, endedAt: minutesAgo(20) }),
  // Older than a day: off Work's lists, but it is when Quiet was last at work.
  { ...row("Old", { group: "done", status: "Failed", at: minutesAgo(3 * 24 * 60), startedAt: null, endedAt: minutesAgo(3 * 24 * 60) }), bot: quiet },
];

let root, host;
const realNow = Date.now;
beforeEach(() => {
  t3.call = async () => ({ sequence: 1 });
  t3.dispatch = async () => ({ sequence: 1 });
  t3.stream = () => ({ cancel() {}, live: () => true, done: new Promise(() => {}) });
  useApp.setState({ bots: { lab, quiet, fresh, shy }, threads: {}, threadData: {}, settings: { sections: [] }, selected: null, selectedThreadId: null, page: "work", dialog: null, toast: null, tasks: [], quietRuns: {}, previews: {}, historicalBots: {}, archivedThreads: {} });
  host = document.createElement("main"); document.body.append(host); root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); document.body.replaceChildren(); Date.now = realNow; });
const render = async (value) => {
  Date.now = () => NOW;
  await act(async () => root.render(h(WorkRows.Provider, { value }, h(WorkPage, {}))));
};
const text = (el: Element | null | undefined) => (el?.textContent ?? "").replace(/\s+/g, " ").trim();
const item = (title: string) => [...document.querySelectorAll("[data-work-row]")].find((el) => text(el.querySelector(".break-words")) === title);
const button = (name: string) => [...document.querySelectorAll("button")].find((el) => text(el) === name);
const click = async (el) => { assert.ok(el, "control exists"); await act(async () => el.click()); };

test("each row says plainly whether it is working, waiting, completed, failed or stopped", async () => {
  await render(rows);
  const statuses = [...document.querySelectorAll("[data-work-row] [data-work-status]")].map((el) => [text(el.closest("[data-work-row]").querySelector(".break-words")), el.getAttribute("data-work-status"), text(el)]);
  assert.deepEqual(statuses, [
    ["Ask", "Needs you", "Needs you"], ["Broken", "Failed", "Failed"], ["Busy", "Working", "Working"],
    ["Shipped", "Completed", "Completed"], ["Overnight", "Completed", "Completed"], ["Halted", "Stopped", "Stopped"],
    ["Quiet", "Idle", "Idle"], ["Fresh", "Idle", "Idle"],
  ]);
});

test("a working run shows when it started and how long it has been going", async () => {
  await render(rows);
  const busy = item("Busy");
  const started = busy.querySelector("[data-work-timing]");
  assert.equal(text(started), "Started 10:55 AM");
  assert.equal(started.tagName, "TIME");
  assert.equal(started.getAttribute("dateTime"), minutesAgo(65));
  assert.match(started.getAttribute("title"), /Saturday, November 28, 2026/);
  const elapsed = [...busy.querySelectorAll("time")].find((el) => el.getAttribute("dateTime") === "PT1H5M");
  assert.equal(text(elapsed), "1h 5m");
  assert.equal(elapsed.getAttribute("title"), "Running for 1h 5m");
  assert.ok(elapsed.classList.contains("tabular-nums"));
  // A request inside a running turn keeps its start, without an end.
  assert.equal(text(item("Ask").querySelector("[data-work-timing]")), "Started 11:40 AM");
});

test("a finished run shows its start-to-stop range, how long it ran and how long ago it ended", async () => {
  await render(rows);
  const shipped = item("Shipped");
  assert.equal(text(shipped.querySelector("[data-work-timing]")), "11:00 AM–11:30 AM · 30m");
  assert.deepEqual([...shipped.querySelectorAll("[data-work-timing] time")].map((el) => el.getAttribute("dateTime")), [minutesAgo(60), minutesAgo(30), "PT30M"]);
  assert.match(shipped.querySelector("[data-work-timing] [title]").getAttribute("title"), /^Saturday, November 28, 2026 at 11:00 AM to Saturday, November 28, 2026 at 11:30 AM$/);
  assert.match(text(shipped), /30m ago/);
  // A failure waiting on the user shows its range too.
  assert.equal(text(item("Broken").querySelector("[data-work-timing]")), "11:35 AM–11:50 AM · 15m");
  // Across midnight both ends carry their date.
  assert.equal(text(item("Overnight").querySelector("[data-work-timing]")), "Nov 27, 11:50 PM–Nov 28, 12:20 AM · 30m");
  // An older shell with no start shows when the run ended.
  const halted = item("Halted").querySelector("[data-work-timing]");
  assert.equal(text(halted), "Ended 11:40 AM");
  assert.equal(halted.getAttribute("dateTime"), minutesAgo(20));
  // Rows from before timing existed still render.
  await render([row("Legacy", { group: "done", status: "Completed", at: minutesAgo(5) })]);
  assert.equal(item("Legacy").querySelector("[data-work-timing]"), null);
  assert.match(text(item("Legacy")), /Completed/);
});

test("Idle lists visible Bots with nothing current, with their last activity, behind its own filter", async () => {
  await render(rows);
  const pills = [...document.querySelectorAll("[aria-label=Show] button")].map((el) => [text(el), el.getAttribute("aria-pressed")]);
  assert.deepEqual(pills, [["All 8", "true"], ["Needs you 2", "false"], ["Working 1", "false"], ["Done 3", "false"], ["Idle 2", "false"]]);
  const idle = document.querySelector("[data-work-idle]");
  assert.equal(text(idle.querySelector("h2")), "Idle");
  assert.deepEqual([...idle.querySelectorAll("[data-idle-bot]")].map((el) => el.getAttribute("data-idle-bot")), ["quiet", "fresh"], "the hidden Bot and the busy one stay out");
  const quietRow = idle.querySelector("[data-idle-bot=quiet]");
  assert.equal(text(quietRow.querySelector("[data-work-timing]")), "Last active Nov 25, 12:00 PM");
  assert.match(text(quietRow), /Last run failed/);
  assert.match(text(quietRow), /3d ago/);
  assert.equal(text(idle.querySelector("[data-idle-bot=fresh] [data-work-timing]")), "No recent activity");

  await click(button("Idle 2"));
  assert.deepEqual([...document.querySelectorAll("[data-work-row]")].map((el) => el.getAttribute("data-idle-bot")), ["quiet", "fresh"]);
  assert.ok(document.querySelector("#work-idle").classList.contains("sr-only"));
  // j/k reach idle Bots too, and opening one goes to its conversation.
  await act(async () => { window.dispatchEvent(new window.KeyboardEvent("keydown", { key: "j", bubbles: true, cancelable: true })); });
  await act(async () => { window.dispatchEvent(new window.KeyboardEvent("keydown", { key: "j", bubbles: true, cancelable: true })); });
  assert.equal(document.activeElement?.getAttribute("data-idle-bot"), "fresh");
  await act(async () => (document.activeElement as HTMLElement).click());
  assert.equal(useApp.getState().selected, "fresh");
  assert.equal(useApp.getState().selectedThreadId, null);

  // Every visible Bot busy: the Idle filter says so.
  await act(async () => useApp.setState({ page: "work", bots: { lab } }));
  await render(rows.slice(0, 3));
  await click(button("Idle 0"));
  assert.match(text(host), /No idle Bots\./);
});
