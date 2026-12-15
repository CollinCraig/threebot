import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  OPEN_TASK_FIELD_MAX,
  OPEN_TASK_TITLE_MAX,
  OPEN_TASKS_MAX_CLOSED,
  OPEN_TASKS_MAX_FILE_BYTES,
  OPEN_TASKS_MAX_OPEN,
  openTasksFile,
  patchOpenTask,
  pruneOldClosedTasks,
  readOpenTasks,
  safeOpenTaskId,
  updateOpenTaskStatus,
  upsertOpenTask,
} from "./open-tasks.mts";

async function makeBotDir(t: import("node:test").TestContext): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "threebot-open-tasks-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test("readOpenTasks returns empty list for missing, empty, corrupt, or oversized files", async (t) => {
  const botDir = await makeBotDir(t);
  assert.deepEqual(await readOpenTasks(botDir), []);

  const file = openTasksFile(botDir);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, "{not valid json");
  assert.deepEqual(await readOpenTasks(botDir), []);

  await writeFile(file, JSON.stringify({ version: 1, tasks: "wrong" }));
  assert.deepEqual(await readOpenTasks(botDir), []);

  await writeFile(file, " ".repeat(OPEN_TASKS_MAX_FILE_BYTES + 10));
  assert.deepEqual(await readOpenTasks(botDir), []);
});

test("CRUD lifecycle: create, update, pause, resume, close, and sort order", async (t) => {
  const botDir = await makeBotDir(t);
  let clock = Date.parse("2026-12-15T10:00:00.000Z");
  const now = () => {
    clock += 1000;
    return clock;
  };

  // Auto-generated id on create
  const created = await upsertOpenTask(
    botDir,
    { title: "Migrate OAuth clients", lastVerified: "Audited 3 apps", nextStep: "Update redirect URIs" },
    { now },
  );
  assert.equal(created.created, true);
  assert.match(created.task.id, /^migrate-oauth-clients-[0-9a-f]{8}$/u);
  assert.equal(created.task.status, "active");
  assert.equal(created.task.lastVerified, "Audited 3 apps");
  assert.equal(created.task.nextStep, "Update redirect URIs");

  // Explicit id + paused status
  const paused = await upsertOpenTask(
    botDir,
    { id: "release-notes", title: "Draft v0.2 release notes", status: "paused", nextStep: "Summarize PR #400" },
    { now },
  );
  assert.equal(paused.created, true);
  assert.equal(paused.task.id, "release-notes");
  assert.equal(paused.task.status, "paused");

  // Sorting: active before paused
  const list1 = await readOpenTasks(botDir);
  assert.deepEqual(list1.map((x) => x.id), [created.task.id, "release-notes"]);

  // Update existing task preserves createdAt, advances updatedAt, allows clearing note with empty string
  const updated = await upsertOpenTask(
    botDir,
    { id: created.task.id, status: "paused", lastVerified: "", nextStep: "Deploy staging build" },
    { now },
  );
  assert.equal(updated.created, false);
  assert.equal(updated.task.createdAt, created.task.createdAt);
  assert.notEqual(updated.task.updatedAt, created.task.updatedAt);
  assert.equal(updated.task.title, "Migrate OAuth clients");
  assert.equal(updated.task.status, "paused");
  assert.equal(updated.task.lastVerified, undefined);
  assert.equal(updated.task.nextStep, "Deploy staging build");

  // Both paused: newest updatedAt first
  const list2 = await readOpenTasks(botDir);
  assert.deepEqual(list2.map((x) => x.id), [created.task.id, "release-notes"]);

  // updateOpenTaskStatus marks task done and removes it from default open list
  const done = await updateOpenTaskStatus(botDir, "release-notes", "done", { now });
  assert.equal(done?.status, "done");
  assert.deepEqual((await readOpenTasks(botDir)).map((x) => x.id), [created.task.id]);
  assert.deepEqual((await readOpenTasks(botDir, { includeClosed: true })).map((x) => x.id), [created.task.id, "release-notes"]);

  // patchOpenTask returns null for missing id
  assert.equal(await patchOpenTask(botDir, "nonexistent", { status: "cancelled" }), null);

  // Atomic writes leave no .tmp debris
  const dotEntries = await readdir(path.join(botDir, ".bot"));
  assert.deepEqual(dotEntries, ["open-tasks.json"]);
  const raw = JSON.parse(await readFile(openTasksFile(botDir), "utf8"));
  assert.equal(raw.version, 1);
  assert.equal(raw.tasks.length, 2);
});

test("enforces max 20 open tasks and prunes old closed tasks cleanly", async (t) => {
  const botDir = await makeBotDir(t);
  let clock = Date.parse("2026-12-15T10:00:00.000Z");
  const now = () => {
    clock += 1000;
    return clock;
  };

  for (let i = 1; i <= OPEN_TASKS_MAX_OPEN; i++) {
    await upsertOpenTask(botDir, { id: `task-${i}`, title: `Task ${i}` }, { now });
  }
  assert.equal((await readOpenTasks(botDir)).length, OPEN_TASKS_MAX_OPEN);

  // 21st open task is refused
  await assert.rejects(
    () => upsertOpenTask(botDir, { id: "task-21", title: "One too many" }, { now }),
    /Too many open tasks/u,
  );

  // Updating an existing open task at the cap still succeeds
  const edited = await upsertOpenTask(botDir, { id: "task-1", status: "paused", nextStep: "Wait for CI" }, { now });
  assert.equal(edited.task.status, "paused");

  // Closing one frees a slot
  await updateOpenTaskStatus(botDir, "task-1", "done", { now });
  const added = await upsertOpenTask(botDir, { id: "task-21", title: "Now fits" }, { now });
  assert.equal(added.task.id, "task-21");

  // Pruning trims closed tasks beyond maxClosed and drops expired closed entries while keeping all open tasks
  const baseTime = Date.parse("2026-12-15T12:00:00.000Z");
  const manyClosed = Array.from({ length: OPEN_TASKS_MAX_CLOSED + 5 }, (_, i) => ({
    id: `closed-${i}`,
    title: `Closed ${i}`,
    status: "done" as const,
    createdAt: new Date(baseTime - (i + 1) * 60_000).toISOString(),
    updatedAt: new Date(baseTime - (i + 1) * 60_000).toISOString(),
  }));
  const staleClosed = {
    id: "ancient",
    title: "Very old closed task",
    status: "cancelled" as const,
    createdAt: new Date(baseTime - 30 * 24 * 60 * 60 * 1000).toISOString(),
    updatedAt: new Date(baseTime - 30 * 24 * 60 * 60 * 1000).toISOString(),
  };
  const openOne = {
    id: "still-open",
    title: "Still open",
    status: "paused" as const,
    createdAt: new Date(baseTime - 60 * 24 * 60 * 60 * 1000).toISOString(),
    updatedAt: new Date(baseTime - 60 * 24 * 60 * 60 * 1000).toISOString(),
  };
  const pruned = pruneOldClosedTasks([openOne, staleClosed, ...manyClosed], { now: baseTime });
  assert.equal(pruned.filter((x) => x.status === "paused").length, 1);
  assert.equal(pruned.filter((x) => x.status === "done" || x.status === "cancelled").length, OPEN_TASKS_MAX_CLOSED);
  assert.ok(!pruned.some((x) => x.id === "ancient"));
});

test("rejects invalid ids, field bounds, control characters, secrets, and symlinks", async (t) => {
  const botDir = await makeBotDir(t);

  assert.throws(() => safeOpenTaskId("../escape"), /Task id/u);
  assert.throws(() => safeOpenTaskId(""), /Task id/u);
  assert.throws(() => safeOpenTaskId("a/b"), /Task id/u);

  await assert.rejects(() => upsertOpenTask(botDir, { title: "   " }), /title is required/u);
  await assert.rejects(() => upsertOpenTask(botDir, { title: "x".repeat(OPEN_TASK_TITLE_MAX + 1) }), /limit is/u);
  await assert.rejects(() => upsertOpenTask(botDir, { title: "Ok", nextStep: "x".repeat(OPEN_TASK_FIELD_MAX + 1) }), /limit is/u);
  await assert.rejects(() => upsertOpenTask(botDir, { title: "Bad\u0007bell" }), /control character/u);
  await assert.rejects(
    () => upsertOpenTask(botDir, { title: "Use token", lastVerified: "ghp_abcdefghijklmnopqrstuvwxyz0123456789" }),
    /Vault/u,
  );
  await assert.rejects(
    () => upsertOpenTask(botDir, { title: "Key", nextStep: "sk-proj-abcdefghijklmnopqrstuvwxyz123456" }),
    /Vault/u,
  );
  await assert.rejects(
    () => upsertOpenTask(botDir, { title: "Auth", lastVerified: "Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0In0.sig1234567890" }),
    /Vault/u,
  );

  // Symlink escape refusal
  const outside = await mkdtemp(path.join(tmpdir(), "threebot-outside-"));
  t.after(() => rm(outside, { recursive: true, force: true }));
  await symlink(outside, path.join(botDir, ".bot"));
  await assert.rejects(() => upsertOpenTask(botDir, { title: "Should fail" }), /links outside/u);
});

test("serializes concurrent upserts without losing entries", async (t) => {
  const botDir = await makeBotDir(t);
  await Promise.all(
    Array.from({ length: 8 }, (_, i) =>
      upsertOpenTask(botDir, { id: `concurrent-${i}`, title: `Concurrent task ${i}` }),
    ),
  );
  const tasks = await readOpenTasks(botDir);
  assert.equal(tasks.length, 8);
});
