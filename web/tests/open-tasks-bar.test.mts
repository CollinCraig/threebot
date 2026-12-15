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
const { createElement: h, act, createRoot, OpenTasksBar, buildResumePrompt, openTasksSaveSignature } = await import(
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
let resumed: Array<{ prompt: string; taskId: string }>;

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
  resumed = [];
  globalThis.fetch = async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = String(input);
    const method = init.method ?? "GET";
    const body = typeof init.body === "string" ? JSON.parse(init.body) : undefined;
    requests.push({ url, method, body });

    if (url === "/api/bots/atlas/open-tasks" && method === "GET") {
      return json({ tasks: serverTasks.filter((t) => t.status === "active" || t.status === "paused") });
    }
    const patchMatch = /^\/api\/bots\/atlas\/open-tasks\/([^/]+)$/u.exec(url);
    if (patchMatch && method === "PATCH") {
      const id = decodeURIComponent(patchMatch[1]!);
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

const render = async (props: Partial<{ botSlug: string; working: boolean; offline: boolean; saveSignal: string }> = {}) =>
  act(async () => {
    root.render(
      h(OpenTasksBar, {
        botSlug: "atlas",
        working: false,
        offline: false,
        saveSignal: "",
        onResume: async (prompt: string, task: MockTask) => {
          resumed.push({ prompt, taskId: task.id });
        },
        ...props,
      }),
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

test("collapses cleanly while working, then surfaces paused task with checkpoint details when turn ends", async () => {
  serverTasks = [samplePaused];
  await render({ working: true });

  const collapsed = host.querySelector("[data-open-tasks-bar]");
  assert.equal(collapsed?.getAttribute("data-open-tasks-bar"), "collapsed");
  assert.match(host.textContent ?? "", /Migrate OAuth callback/);
  assert.equal(buttons("Resume").length, 0);

  // Turn ends -> refreshes and expands automatically
  await render({ working: false });
  const expanded = host.querySelector("[data-open-tasks-bar]");
  assert.equal(expanded?.getAttribute("data-open-tasks-bar"), "expanded");
  assert.match(host.textContent ?? "", /Paused/);
  assert.match(host.textContent ?? "", /Migrate OAuth callback/);
  assert.match(host.textContent ?? "", /Updated staging env vars/);
  assert.match(host.textContent ?? "", /Run callback integration suite/);
  assert.equal(buttons("Resume").length, 1);
  assert.equal(buttons("Done").length, 1);
  assert.equal(buttons("Dismiss").length, 1);
  assert.equal(requests.filter((r) => r.method === "GET").length, 2);
});

test("refreshes when open_tasks_save completes in transcript (saveSignal changes)", async () => {
  serverTasks = [];
  await render({ working: false, saveSignal: "" });
  assert.equal(host.querySelector("[data-open-tasks-bar]"), null);

  serverTasks = [samplePaused];
  await render({ working: false, saveSignal: "item-1:2026-12-15T09:30:00.000Z" });
  assert.ok(host.querySelector("[data-open-tasks-bar]"));
  assert.match(host.textContent ?? "", /Migrate OAuth callback/);

  // Verify openTasksSaveSignature helper matches completed MCP open_tasks_save tool calls only
  const sig = openTasksSaveSignature([
    { id: "a", toolName: "mcp__bot__open_tasks_save", status: "running", completedAt: null, updatedAt: "t1" },
    { id: "b", toolName: "mcp__bot__open_tasks_save", status: "completed", completedAt: "t2", updatedAt: "t2" },
    { id: "c", toolName: "mcp__bot__open_tasks_list", status: "completed", completedAt: "t3", updatedAt: "t3" },
  ]);
  assert.equal(sig, "b:t2");
});

test("Resume marks the task active via PATCH and sends a concise resume message", async () => {
  serverTasks = [samplePaused];
  await render({ working: false });

  await act(async () => {
    buttons("Resume")[0]!.click();
  });

  const patch = requests.find((r) => r.method === "PATCH");
  assert.equal(patch?.url, "/api/bots/atlas/open-tasks/migrate-auth");
  assert.deepEqual(patch?.body, { status: "active" });
  assert.equal(resumed.length, 1);
  assert.equal(resumed[0]?.taskId, "migrate-auth");
  assert.equal(resumed[0]?.prompt, buildResumePrompt(samplePaused));
  assert.match(resumed[0]!.prompt, /Migrate OAuth callback/);
  assert.match(resumed[0]!.prompt, /Run callback integration suite/);
  assert.match(host.textContent ?? "", /In progress/);
});

test("Done marks the task done via PATCH immediately without sending a chat message", async () => {
  serverTasks = [samplePaused];
  await render({ working: false });

  await act(async () => {
    buttons("Done")[0]!.click();
  });

  const patch = requests.find((r) => r.method === "PATCH");
  assert.equal(patch?.url, "/api/bots/atlas/open-tasks/migrate-auth");
  assert.deepEqual(patch?.body, { status: "done" });
  assert.equal(resumed.length, 0);
  assert.equal(host.querySelector("[data-open-tasks-bar]"), null);
});

test("Dismiss marks the task cancelled via PATCH immediately without sending a chat message", async () => {
  serverTasks = [samplePaused];
  await render({ working: false });

  await act(async () => {
    buttons("Dismiss")[0]!.click();
  });

  const patch = requests.find((r) => r.method === "PATCH");
  assert.equal(patch?.url, "/api/bots/atlas/open-tasks/migrate-auth");
  assert.deepEqual(patch?.body, { status: "cancelled" });
  assert.equal(resumed.length, 0);
  assert.equal(host.querySelector("[data-open-tasks-bar]"), null);
});

test("supports multiple open tasks with paused-first priority and expandable list", async () => {
  serverTasks = [sampleActive, samplePaused];
  await render({ working: false });

  // Top task is the paused one; second task is hidden until expanded
  assert.match(host.textContent ?? "", /Migrate OAuth callback/);
  assert.ok(!(host.textContent ?? "").includes("Draft changelog"));

  const expandBtn = [...host.querySelectorAll("button")].find((el) => el.textContent?.includes("+1 more open task"));
  assert.ok(expandBtn, "expected expand toggle for second open task");
  assert.equal(expandBtn!.getAttribute("aria-expanded"), "false");

  await act(async () => {
    expandBtn!.click();
  });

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
});
