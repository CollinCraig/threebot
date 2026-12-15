import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import type { Bot } from "./main-bot.mts";
import { upsertOpenTask } from "./open-tasks.mts";
import { createOpenTasksTools, OPEN_TASKS_TOOLS } from "./open-tasks-mcp.mts";
import { createOpenTasksRoutes, REMOTE_OPEN_TASKS } from "./routes/open-tasks.mts";
import { createBotTools } from "./vault-mcp.mts";

type ToolResult = { content: { type: "text"; text: string }[]; isError?: boolean };
const textOf = (result: ToolResult) => result.content.map((part) => part.text).join("\n");

async function makeDir(t: import("node:test").TestContext, prefix = "open-tasks-mcp-"): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), prefix));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test("bot MCP server lists open_tasks_list and open_tasks_save and runs CRUD scoped by threadId", async (t) => {
  const alphaDir = await makeDir(t, "open-tasks-alpha-");
  const betaDir = await makeDir(t, "open-tasks-beta-");
  const tools = createBotTools({
    vault: {} as Parameters<typeof createBotTools>[0]["vault"],
    findBotByThread: async (threadId) => {
      if (threadId === "thread-alpha") return { slug: "alpha", workspaceRoot: alphaDir };
      if (threadId === "thread-beta") return { slug: "beta", workspaceRoot: betaDir };
      return null;
    },
    listTabs: async () => [],
    typeIntoTab: async () => {},
    extra: {
      tools: OPEN_TASKS_TOOLS,
      call: createOpenTasksTools(),
      instructions: "Open tasks list too.",
    },
  });

  const list = await tools.handleRpc({ jsonrpc: "2.0", id: 1, method: "tools/list" });
  const listedTools = (list!.result as { tools: Array<{ name: string; annotations?: { readOnlyHint?: boolean } }> }).tools;
  assert.deepEqual(
    listedTools.filter((tool) => tool.name.startsWith("open_tasks_")).map((tool) => tool.name).sort(),
    ["open_tasks_list", "open_tasks_save"],
  );
  assert.equal(listedTools.find((tool) => tool.name === "open_tasks_list")?.annotations?.readOnlyHint, true);

  const init = await tools.handleRpc({ jsonrpc: "2.0", id: 0, method: "initialize", params: {} });
  assert.match((init!.result as { instructions: string }).instructions, /Open tasks list too/u);

  const call = async (name: string, args: Record<string, unknown>, botSlug = "alpha") => {
    const response = await tools.handleRpc(
      { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name, arguments: args } },
      { botSlug, legacy: false },
    );
    return response!.result as ToolResult;
  };

  // Initially empty
  assert.deepEqual(JSON.parse(textOf(await call("open_tasks_list", { threadId: "thread-alpha" }))).tasks, []);

  // Save a task and pause it
  const saved = JSON.parse(
    textOf(
      await call("open_tasks_save", {
        threadId: "thread-alpha",
        id: "audit-dns",
        title: "Audit DNS records",
        status: "paused",
        lastVerified: "Checked MX and SPF",
        nextStep: "Verify DKIM selector",
      }),
    ),
  );
  assert.equal(saved.created, true);
  assert.equal(saved.task.id, "audit-dns");
  assert.equal(saved.task.status, "paused");
  assert.equal(saved.openCount, 1);

  // Alpha sees its own task; Beta sees none
  const alphaList = JSON.parse(textOf(await call("open_tasks_list", { threadId: "thread-alpha" }, "alpha")));
  assert.equal(alphaList.tasks.length, 1);
  assert.equal(alphaList.tasks[0].title, "Audit DNS records");
  const betaList = JSON.parse(textOf(await call("open_tasks_list", { threadId: "thread-beta" }, "beta")));
  assert.deepEqual(betaList.tasks, []);

  // Alpha's bearer cannot access Beta's threadId
  const crossBot = await call("open_tasks_list", { threadId: "thread-beta" }, "alpha");
  assert.equal(crossBot.isError, true);
  assert.match(textOf(crossBot), /belongs to another Bot/u);

  // Mark done -> hidden from default list, visible with includeClosed
  const closed = JSON.parse(
    textOf(await call("open_tasks_save", { threadId: "thread-alpha", id: "audit-dns", title: "Audit DNS records", status: "done" })),
  );
  assert.equal(closed.created, false);
  assert.equal(closed.task.status, "done");
  assert.equal(closed.openCount, 0);
  assert.deepEqual(JSON.parse(textOf(await call("open_tasks_list", { threadId: "thread-alpha" }))).tasks, []);
  const withClosed = JSON.parse(textOf(await call("open_tasks_list", { threadId: "thread-alpha", includeClosed: true })));
  assert.equal(withClosed.tasks.length, 1);
  assert.equal(withClosed.tasks[0].status, "done");
});

test("open_tasks MCP tools refuse unknown threads, bad args, secrets, and missing workspace", async (t) => {
  const botDir = await makeDir(t);
  const call = createOpenTasksTools();
  const context = {
    botFor: async (threadId: unknown) => {
      if (threadId !== "main") throw new Error("That threadId isn't a Bot's main conversation.");
      return { slug: "alpha", workspaceRoot: botDir };
    },
  };

  const refused = await call("open_tasks_list", { threadId: "other" }, context);
  assert.equal(refused.isError, true);
  assert.match(textOf(refused), /main conversation/u);

  const noContext = await call("open_tasks_list", { threadId: "main" }, {});
  assert.equal(noContext.isError, true);
  assert.match(textOf(noContext), /threadId/u);

  const noFolder = await call("open_tasks_list", { threadId: "main" }, { botFor: async () => ({ slug: "alpha" }) });
  assert.equal(noFolder.isError, true);
  assert.match(textOf(noFolder), /no folder/u);

  const badInclude = await call("open_tasks_list", { threadId: "main", includeClosed: "yes" }, context);
  assert.equal(badInclude.isError, true);
  assert.match(textOf(badInclude), /boolean/u);

  const badId = await call("open_tasks_save", { threadId: "main", id: "../evil", title: "Test" }, context);
  assert.equal(badId.isError, true);
  assert.match(textOf(badId), /Task id/u);

  const secret = await call(
    "open_tasks_save",
    { threadId: "main", title: "Deploy", nextStep: "ghp_abcdefghijklmnopqrstuvwxyz0123456789" },
    context,
  );
  assert.equal(secret.isError, true);
  assert.match(textOf(secret), /Vault/u);

  const unknown = await call("open_tasks_delete", { threadId: "main" }, context);
  assert.equal(unknown.isError, true);
  assert.match(textOf(unknown), /Unknown tool/u);
});

test("HTTP open-tasks routes support GET/PATCH and enforce slug, id, auth/JSON, and remote guards", async (t) => {
  const botDir = await makeDir(t, "open-tasks-route-");
  await upsertOpenTask(botDir, {
    id: "sync-docs",
    title: "Sync docs",
    status: "paused",
    lastVerified: "Updated README",
    nextStep: "Run sync-docs check",
  });

  const localBot = { slug: "atlas", workspaceRoot: botDir, environmentId: "local" } as Bot;
  const remoteBot = { slug: "remote-bot", workspaceRoot: "/remote/path", environmentId: "env-other" } as Bot;
  const routes = createOpenTasksRoutes({
    getBot: async (slug) => (slug === "atlas" ? localBot : slug === "remote-bot" ? remoteBot : null),
    localEnvironmentId: async () => "env-local",
    readBody: async (req) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      return JSON.parse(Buffer.concat(chunks).toString("utf8"));
    },
    requireJson: (req) => {
      if (!String(req.headers["content-type"] ?? "").includes("application/json")) {
        throw Object.assign(new Error("Expected application/json"), { status: 415 });
      }
    },
  });

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const handled = await routes.handle(req, res, url);
      if (!handled) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "not found" }));
      }
    } catch (error) {
      const status = (error as { status?: number }).status ?? 500;
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }));
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  // GET active & paused tasks
  const listRes = await fetch(`${base}/api/bots/atlas/open-tasks`);
  assert.equal(listRes.status, 200);
  const listBody = (await listRes.json()) as { tasks: Array<{ id: string; status: string; nextStep?: string }> };
  assert.equal(listBody.tasks.length, 1);
  assert.equal(listBody.tasks[0]?.id, "sync-docs");
  assert.equal(listBody.tasks[0]?.status, "paused");

  // PATCH status + nextStep
  const patchRes = await fetch(`${base}/api/bots/atlas/open-tasks/sync-docs`, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ status: "active", nextStep: "Run tests" }),
  });
  assert.equal(patchRes.status, 200);
  const patchBody = (await patchRes.json()) as { task: { status: string; nextStep: string }; tasks: unknown[] };
  assert.equal(patchBody.task.status, "active");
  assert.equal(patchBody.task.nextStep, "Run tests");
  assert.equal(patchBody.tasks.length, 1);

  // PATCH done clears it from open list immediately
  const doneRes = await fetch(`${base}/api/bots/atlas/open-tasks/sync-docs`, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ status: "done" }),
  });
  assert.equal(doneRes.status, 200);
  const doneBody = (await doneRes.json()) as { task: { status: string }; tasks: unknown[] };
  assert.equal(doneBody.task.status, "done");
  assert.deepEqual(doneBody.tasks, []);

  // Validation & security checks
  assert.equal((await fetch(`${base}/api/bots/..%2Fetc/open-tasks`)).status, 400);
  assert.equal((await fetch(`${base}/api/bots/atlas/open-tasks/..%2Fbot.json`, { method: "PATCH", headers: { "content-type": "application/json" }, body: '{"status":"done"}' })).status, 400);
  assert.equal((await fetch(`${base}/api/bots/missing/open-tasks`)).status, 404);
  assert.equal((await fetch(`${base}/api/bots/atlas/open-tasks/missing`, { method: "PATCH", headers: { "content-type": "application/json" }, body: '{"status":"done"}' })).status, 404);
  assert.equal((await fetch(`${base}/api/bots/atlas/open-tasks/sync-docs`, { method: "PATCH", headers: { "content-type": "application/json" }, body: '{"status":"bogus"}' })).status, 400);
  assert.equal((await fetch(`${base}/api/bots/atlas/open-tasks/sync-docs`, { method: "PATCH", headers: { "content-type": "text/plain" }, body: '{"status":"done"}' })).status, 415);
  assert.equal((await fetch(`${base}/api/bots/atlas/open-tasks`, { method: "POST" })).status, 405);
  assert.equal((await fetch(`${base}/api/bots/atlas/open-tasks/sync-docs`, { method: "DELETE" })).status, 405);

  // Remote bot never reads local disk
  const remoteGet = await fetch(`${base}/api/bots/remote-bot/open-tasks`);
  assert.equal(remoteGet.status, 200);
  assert.deepEqual(await remoteGet.json(), { tasks: [], available: false, reason: "remote" });

  const remotePatch = await fetch(`${base}/api/bots/remote-bot/open-tasks/sync-docs`, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ status: "done" }),
  });
  assert.equal(remotePatch.status, 409);
  assert.deepEqual(await remotePatch.json(), { code: "remote", error: REMOTE_OPEN_TASKS });
});
