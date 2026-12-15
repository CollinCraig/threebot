import assert from "node:assert/strict";
import { after, afterEach, beforeEach, test } from "node:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { MessageChannel } from "node:worker_threads";
import { Window } from "happy-dom";
import { buildOnce, domWindow, entryChunk } from "./support.mts";

const channels: MessageChannel[] = [];
globalThis.MessageChannel = class extends MessageChannel {
  constructor() {
    super();
    channels.push(this);
  }
};

const window = domWindow(new Window({ url: "http://open-tasks.test" }));
for (const key of [
  "window",
  "document",
  "navigator",
  "HTMLElement",
  "Element",
  "Node",
  "Event",
  "MouseEvent",
  "localStorage",
  "requestAnimationFrame",
  "cancelAnimationFrame",
]) {
  Object.defineProperty(globalThis, key, { configurable: true, value: window[key] });
}
globalThis.getComputedStyle = window.getComputedStyle.bind(window);
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const webRoot = fileURLToPath(new URL("..", import.meta.url));
const src = fileURLToPath(new URL("../src/", import.meta.url));
const bundle = await buildOnce({
  root: webRoot,
  configFile: false,
  logLevel: "silent",
  define: { "process.env.NODE_ENV": '"development"' },
  plugins: [
    {
      name: "open-tasks-bar-tests",
      resolveId: (id) => (id.endsWith("virtual:open-tasks-bar") ? "\0open-tasks-bar" : undefined),
      load: (id) =>
        id === "\0open-tasks-bar"
          ? `export { createElement, act } from 'react';
             export { createRoot } from 'react-dom/client';
             export { I18nProvider } from ${JSON.stringify(src + "i18n/index.tsx")};
             export { default as esCatalog } from ${JSON.stringify(join(webRoot, "../shared/i18n/locales/es.mts"))};
             export { OpenTasksBar, buildResumePrompt, openTasksSaveSignature } from ${JSON.stringify(src + "components/OpenTasksBar.tsx")};`
          : undefined,
    },
  ],
  ssr: { noExternal: true },
  build: {
    ssr: "virtual:open-tasks-bar",
    write: false,
    rollupOptions: { output: { codeSplitting: false } },
  },
});

const temp = await mkdtemp(join(tmpdir(), "bot-open-tasks-bar-tests-"));
const file = join(temp, "test.mjs");
await writeFile(file, entryChunk(bundle).code);
const { createElement: h, act, createRoot, I18nProvider, esCatalog, OpenTasksBar, buildResumePrompt, openTasksSaveSignature } = await import(
  pathToFileURL(file).href
);

after(async () => {
  for (const c of channels) {
    c.port1.close();
    c.port2.close();
  }
  await window.happyDOM.close();
  await rm(temp, { recursive: true, force: true });
});

type MockTask = {
  id: string;
  title: string;
  status: "active" | "paused" | "done" | "cancelled";
  lastVerified?: string;
  nextStep?: string;
  createdAt: string;
  updatedAt: string;
};

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

let root: ReturnType<typeof createRoot>;
let host: HTMLElement;
let serverTasks: MockTask[];
let requests: Array<{ url: string; method: string; body?: unknown }>;
let events: string[];
let resumed: Array<{ prompt: string; taskId: string; messageId: string }>;
let onResumeImpl: (prompt: string, task: MockTask, messageId: string) => Promise<void>;
let getInterceptor: ((url: string) => Promise<Response> | null) | null;

const samplePaused: MockTask = {
  id: "migrate-auth",
  title: "Migrate OAuth callback",
  status: "paused",
  lastVerified: "Updated staging env vars",
  nextStep: "Run callback integration suite",
  createdAt: "2026-12-15T09:00:00.000Z",
  updatedAt: "2026-12-15T09:30:00.000Z",
};

const sampleActive: MockTask = {
  id: "draft-notes",
  title: "Draft changelog",
  status: "active",
  lastVerified: "Collected merged PRs",
  nextStep: "Group highlights by area",
  createdAt: "2026-12-15T09:40:00.000Z",
  updatedAt: "2026-12-15T09:45:00.000Z",
};

beforeEach(() => {
  serverTasks = [];
  requests = [];
  events = [];
  resumed = [];
  getInterceptor = null;
  onResumeImpl = async (prompt, task, messageId) => {
    events.push(`send:${task.id}`);
    resumed.push({ prompt, taskId: task.id, messageId });
  };
  globalThis.fetch = async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = String(input);
    const method = init.method ?? "GET";
    const body = typeof init.body === "string" ? JSON.parse(init.body) : undefined;
    requests.push({ url, method, body });

    if (url === "/api/bots/atlas/open-tasks" && method === "GET") {
      if (getInterceptor) {
        const custom = getInterceptor(url);
        if (custom) return custom;
      }
      return json({ tasks: serverTasks.filter((t) => t.status === "active" || t.status === "paused") });
    }
    const patchMatch = /^\/api\/bots\/atlas\/open-tasks\/([^/]+)$/u.exec(url);
    if (patchMatch && method === "PATCH") {
      const id = decodeURIComponent(patchMatch[1]!);
      events.push(`patch:${id}:${body?.status ?? ""}`);
      const index = serverTasks.findIndex((t) => t.id === id);
      if (index === -1) return json({ error: "Task not found" }, 404);
      const updated: MockTask = { ...serverTasks[index]!, ...body, updatedAt: "2026-12-15T10:00:00.000Z" };
      serverTasks = serverTasks.map((t, i) => (i === index ? updated : t));
      return json({ task: updated, tasks: serverTasks.filter((t) => t.status === "active" || t.status === "paused") });
    }
    return json({ error: "not found" }, 404);
  };
  host = document.createElement("main");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  document.body.replaceChildren();
});

const render = async (
  props: Partial<{ botSlug: string; working: boolean; offline: boolean; saveSignal: string }> = {},
  i18n?: { locale: string; catalog: Record<string, string> },
) =>
  act(async () => {
    const bar = h(OpenTasksBar, {
      botSlug: "atlas",
      working: false,
      offline: false,
      saveSignal: "",
      onResume: (prompt: string, task: MockTask, messageId: string) => onResumeImpl(prompt, task, messageId),
      ...props,
    });
    root.render(
      i18n
        ? h(
            I18nProvider,
            {
              initialLocale: i18n.locale,
              loaders: { [i18n.locale]: async () => ({ default: i18n.catalog }) },
              persist: false,
              syncDocument: false,
            },
            bar,
          )
        : bar,
    );
  });

const buttons = (label: string) =>
  [...host.querySelectorAll("button")].filter((el) => el.textContent?.trim() === label);

test("renders nothing when the Bot has no open tasks", async () => {
  serverTasks = [];
  await render({ working: false });
  assert.equal(host.querySelector("[data-open-tasks-bar]"), null);
  assert.equal(host.textContent?.trim(), "");
});

test("does not refetch when a turn starts, collapses while working, and refreshes + expands when the turn finishes", async () => {
  serverTasks = [samplePaused];
  await render({ working: false });
  assert.equal(requests.filter((r) => r.method === "GET").length, 1);
  assert.equal(host.querySelector("[data-open-tasks-bar]")?.getAttribute("data-open-tasks-bar"), "expanded");

  // Starting a turn (!working -> working) collapses cleanly without an extra GET
  await render({ working: true });
  assert.equal(requests.filter((r) => r.method === "GET").length, 1);
  assert.equal(host.querySelector("[data-open-tasks-bar]")?.getAttribute("data-open-tasks-bar"), "collapsed");
  assert.match(host.textContent ?? "", /Migrate OAuth callback/);
  assert.equal(buttons("Resume").length, 0);

  // Turn finishes (working -> !working) -> refreshes and expands automatically
  await render({ working: false });
  assert.equal(requests.filter((r) => r.method === "GET").length, 2);
  assert.equal(host.querySelector("[data-open-tasks-bar]")?.getAttribute("data-open-tasks-bar"), "expanded");
  assert.match(host.textContent ?? "", /Paused/);
  assert.match(host.textContent ?? "", /Updated staging env vars/);
  assert.match(host.textContent ?? "", /Run callback integration suite/);
  assert.equal(buttons("Resume").length, 1);
  assert.equal(buttons("Done").length, 1);
  assert.equal(buttons("Dismiss").length, 1);
});

test("refreshes when open_tasks_save completes in transcript (saveSignal changes)", async () => {
  serverTasks = [];
  await render({ working: false, saveSignal: "" });
  assert.equal(host.querySelector("[data-open-tasks-bar]"), null);

  serverTasks = [samplePaused];
  await render({ working: false, saveSignal: "item-1:2026-12-15T09:30:00.000Z" });
  assert.ok(host.querySelector("[data-open-tasks-bar]"));
  assert.match(host.textContent ?? "", /Migrate OAuth callback/);

  const sig = openTasksSaveSignature([
    { id: "a", toolName: "mcp__bot__open_tasks_save", status: "running", completedAt: null, updatedAt: "t1" },
    { id: "b", toolName: "mcp__bot__open_tasks_save", status: "completed", completedAt: "t2", updatedAt: "t2" },
    { id: "c", toolName: "mcp__bot__open_tasks_list", status: "completed", completedAt: "t3", updatedAt: "t3" },
  ]);
  assert.equal(sig, "b:t2");
});

test("Resume sends the chat message first, reuses a stable messageId on retry, and only persists active after send succeeds", async () => {
  serverTasks = [samplePaused];
  await render({ working: false });

  // First attempt fails during chat send -> no PATCH, task stays paused, error shown
  const seenIds: string[] = [];
  onResumeImpl = async (_prompt, _task, messageId) => {
    seenIds.push(messageId);
    throw new Error("Gateway timeout");
  };
  await act(async () => {
    buttons("Resume")[0]!.click();
  });

  assert.equal(requests.filter((r) => r.method === "PATCH").length, 0, "must not flip task active when send fails");
  assert.match(host.querySelector('[role="alert"]')?.textContent ?? "", /Gateway timeout/);
  assert.match(host.textContent ?? "", /Paused/);

  // Retry succeeds -> reuses exact same messageId and persists active AFTER send completes
  onResumeImpl = async (prompt, task, messageId) => {
    seenIds.push(messageId);
    events.push(`send:${task.id}`);
    resumed.push({ prompt, taskId: task.id, messageId });
  };
  await act(async () => {
    buttons("Resume")[0]!.click();
  });

  assert.equal(seenIds.length, 2);
  assert.equal(seenIds[0], seenIds[1], "retry must reuse the exact same idempotency messageId");
  assert.deepEqual(events, ["send:migrate-auth", "patch:migrate-auth:active"]);
  assert.equal(resumed[0]?.prompt, buildResumePrompt(samplePaused));
  assert.match(host.textContent ?? "", /In progress/);
});

test("discards a late in-flight GET so it never overwrites a newer PATCH", async () => {
  serverTasks = [samplePaused];
  await render({ working: false });
  assert.ok(host.querySelector("[data-open-tasks-bar]"));

  // Kick off a slow GET (e.g. from saveSignal) that resolves AFTER Done PATCH finishes
  let resolveSlowGet!: (res: Response) => void;
  getInterceptor = () =>
    new Promise<Response>((resolve) => {
      resolveSlowGet = resolve;
    });
  await render({ working: false, saveSignal: "item-slow:t1" });
  getInterceptor = null;

  // User clicks Done while slow GET is still in flight
  await act(async () => {
    buttons("Done")[0]!.click();
  });
  assert.equal(host.querySelector("[data-open-tasks-bar]"), null);

  // Now the stale GET resolves with the old paused task -> must be ignored!
  await act(async () => {
    resolveSlowGet(json({ tasks: [samplePaused] }));
    await Promise.resolve();
  });
  assert.equal(host.querySelector("[data-open-tasks-bar]"), null, "stale GET must not resurrect completed task");
});

test("Done and Dismiss update via PATCH immediately without sending a chat message", async () => {
  serverTasks = [samplePaused];
  await render({ working: false });

  await act(async () => {
    buttons("Done")[0]!.click();
  });
  assert.deepEqual(requests.find((r) => r.method === "PATCH")?.body, { status: "done" });
  assert.equal(resumed.length, 0);
  assert.equal(host.querySelector("[data-open-tasks-bar]"), null);

  // Dismiss marks cancelled
  serverTasks = [sampleActive];
  await render({ working: false, saveSignal: "item-2:t2" });
  await act(async () => {
    buttons("Dismiss")[0]!.click();
  });
  assert.deepEqual(requests.filter((r) => r.method === "PATCH").at(-1)?.body, { status: "cancelled" });
  assert.equal(resumed.length, 0);
  assert.equal(host.querySelector("[data-open-tasks-bar]"), null);
});

test("supports multiple open tasks with paused-first priority, bounded scroll container, and i18n copy", async () => {
  serverTasks = [sampleActive, samplePaused];
  await render({ working: false });

  assert.match(host.textContent ?? "", /Migrate OAuth callback/);
  assert.ok(!(host.textContent ?? "").includes("Draft changelog"));

  const expandBtn = [...host.querySelectorAll("button")].find((el) => el.textContent?.includes("+1 more open task"));
  assert.ok(expandBtn, "expected expand toggle for second open task");
  assert.equal(expandBtn!.getAttribute("aria-expanded"), "false");

  await act(async () => {
    expandBtn!.click();
  });

  const extra = host.querySelector("[data-open-tasks-extra]");
  assert.ok(extra, "expected expanded list container");
  assert.match(extra!.className, /max-h-\[40vh\]/);
  assert.match(extra!.className, /overflow-y-auto/);
  assert.match(host.textContent ?? "", /Draft changelog/);
  assert.match(host.textContent ?? "", /In progress/);
  assert.equal(buttons("Done").length, 2);

  // Completing the second task leaves only the top task and removes the expand toggle
  await act(async () => {
    buttons("Done")[1]!.click();
  });
  assert.ok(!(host.textContent ?? "").includes("Draft changelog"));
  assert.match(host.textContent ?? "", /Migrate OAuth callback/);
  assert.equal(host.querySelector("[data-open-tasks-extra]"), null);

  // Verify i18n wiring renders localized labels via useT()
  await render({ working: false }, { locale: "es", catalog: esCatalog });
  assert.equal(host.querySelector("[data-open-tasks-bar]")?.getAttribute("aria-label"), "Tareas abiertas");
  assert.match(host.textContent ?? "", /En pausa/);
  assert.equal(buttons("Reanudar").length, 1);
  assert.equal(buttons("Hecho").length, 1);
  assert.equal(buttons("Descartar").length, 1);
});
