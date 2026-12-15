import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  OPEN_TASK_FIELD_MAX,
  OPEN_TASK_TITLE_MAX,
  OPEN_TASKS_CLOSED_MAX_AGE_MS,
  OPEN_TASKS_MAX_CLOSED,
  OPEN_TASKS_MAX_FILE_BYTES,
  OPEN_TASKS_MAX_OPEN,
  OpenTaskConflictError,
  OpenTaskStorageError,
  OpenTaskValidationError,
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

test("readOpenTasks returns empty list for missing, corrupt, or oversized files while writes refuse to overwrite unreadable files", async (t) => {
  const botDir = await makeBotDir(t);
  assert.deepEqual(await readOpenTasks(botDir), []);

  const file = openTasksFile(botDir);
  await mkdir(path.dirname(file), { recursive: true });

  // Corrupt JSON: readOpenTasks returns [], but upsert/patch refuse to wipe the file
  await writeFile(file, "{not valid json");
  assert.deepEqual(await readOpenTasks(botDir), []);
  await assert.rejects(
    () => upsertOpenTask(botDir, { title: "Must not wipe" }),
    (error: unknown) => error instanceof OpenTaskStorageError && /invalid JSON/u.test(error.message),
  );
  assert.equal(await readFile(file, "utf8"), "{not valid json");

  // Unrecognized shape
  await writeFile(file, JSON.stringify({ version: 1, tasks: "wrong" }));
  assert.deepEqual(await readOpenTasks(botDir), []);
  await assert.rejects(
    () => patchOpenTask(botDir, "any", { status: "done" }),
    (error: unknown) => error instanceof OpenTaskStorageError && /unrecognized structure/u.test(error.message),
  );

  // Oversized file: readOpenTasks returns [], write refuses to overwrite
  const oversized = " ".repeat(OPEN_TASKS_MAX_FILE_BYTES + 10);
  await writeFile(file, oversized);
  assert.deepEqual(await readOpenTasks(botDir), []);
  await assert.rejects(
    () => upsertOpenTask(botDir, { title: "Must not wipe oversized" }),
    (error: unknown) => error instanceof OpenTaskStorageError && /exceeds/u.test(error.message),
  );
  assert.equal((await readFile(file, "utf8")).length, oversized.length);
});

test("CRUD lifecycle: create, update, pause, close, sort order, and serialized byte limit check before commit", async (t) => {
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

  // Serialized byte cap checked before commit, leaving existing file intact
  const beforeBytes = await readFile(openTasksFile(botDir), "utf8");
  await assert.rejects(
    () => upsertOpenTask(botDir, { id: "too-big", title: "Exceeds tight byte cap" }, { now, maxFileBytes: beforeBytes.length + 10 }),
    (error: unknown) => error instanceof OpenTaskValidationError && /limit is/u.test(error.message),
  );
  assert.equal(await readFile(openTasksFile(botDir), "utf8"), beforeBytes);

  // updateOpenTaskStatus marks task done and removes it from default open list
  const done = await updateOpenTaskStatus(botDir, "release-notes", "done", { now });
  assert.equal(done?.status, "done");
  assert.deepEqual((await readOpenTasks(botDir)).map((x) => x.id), [created.task.id]);
  assert.deepEqual((await readOpenTasks(botDir, { includeClosed: true, now: clock })).map((x) => x.id), [created.task.id, "release-notes"]);

  // patchOpenTask returns null for missing id
  assert.equal(await patchOpenTask(botDir, "nonexistent", { status: "cancelled" }), null);

  // Atomic writes leave no .tmp debris
  const dotEntries = await readdir(path.join(botDir, ".bot"));
  assert.deepEqual(dotEntries, ["open-tasks.json"]);
  const raw = JSON.parse(await readFile(openTasksFile(botDir), "utf8"));
  assert.equal(raw.version, 1);
  assert.equal(raw.tasks.length, 2);
});

test("prevents stale updates from silently reopening done or cancelled tasks unless reopen: true is passed", async (t) => {
  const botDir = await makeBotDir(t);
  let clock = Date.parse("2026-12-15T10:00:00.000Z");
  const now = () => {
    clock += 1000;
    return clock;
  };

  await upsertOpenTask(botDir, { id: "ship-pr", title: "Ship PR #405", status: "paused" }, { now });
  await updateOpenTaskStatus(botDir, "ship-pr", "done", { now });

  // Stale upsert attempting to set active or paused without reopen: true throws OpenTaskConflictError
  await assert.rejects(
    () => upsertOpenTask(botDir, { id: "ship-pr", title: "Ship PR #405", status: "active" }, { now }),
    (error: unknown) => error instanceof OpenTaskConflictError && error.status === 409 && /reopen: true/u.test(error.message),
  );
  await assert.rejects(
    () => patchOpenTask(botDir, "ship-pr", { status: "paused" }, { now }),
    (error: unknown) => error instanceof OpenTaskConflictError && error.code === "closed_task",
  );

  // Explicit reopen: true succeeds
  const reopened = await upsertOpenTask(
    botDir,
    { id: "ship-pr", title: "Ship PR #405", status: "active", reopen: true },
    { now },
  );
  assert.equal(reopened.task.status, "active");

  // Same protection for cancelled tasks
  await updateOpenTaskStatus(botDir, "ship-pr", "cancelled", { now });
  await assert.rejects(
    () => patchOpenTask(botDir, "ship-pr", { status: "active" }, { now }),
    (error: unknown) => error instanceof OpenTaskConflictError,
  );
  const reopenedCancelled = await patchOpenTask(botDir, "ship-pr", { status: "paused", reopen: true }, { now });
  assert.equal(reopenedCancelled?.task.status, "paused");
});

test("enforces max 20 open tasks, prunes closed tasks on write, and applies 14-day closed retention on read", async (t) => {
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

  // Read-time 14-day retention filter drops expired closed entries without waiting for the next write
  const readDir = await makeBotDir(t);
  const baseTime = Date.parse("2026-12-15T12:00:00.000Z");
  const freshClosed = {
    id: "recent-done",
    title: "Finished yesterday",
    status: "done" as const,
    createdAt: new Date(baseTime - 86_400_000).toISOString(),
    updatedAt: new Date(baseTime - 86_400_000).toISOString(),
  };
  const expiredClosed = {
    id: "expired-done",
    title: "Finished 15 days ago",
    status: "done" as const,
    createdAt: new Date(baseTime - OPEN_TASKS_CLOSED_MAX_AGE_MS - 86_400_000).toISOString(),
    updatedAt: new Date(baseTime - OPEN_TASKS_CLOSED_MAX_AGE_MS - 86_400_000).toISOString(),
  };
  const oldPaused = {
    id: "old-paused",
    title: "Old paused task stays visible",
    status: "paused" as const,
    createdAt: new Date(baseTime - 60 * 86_400_000).toISOString(),
    updatedAt: new Date(baseTime - 60 * 86_400_000).toISOString(),
  };
  await mkdir(path.join(readDir, ".bot"), { recursive: true });
  await writeFile(openTasksFile(readDir), JSON.stringify({ version: 1, tasks: [oldPaused, freshClosed, expiredClosed] }));
  const included = await readOpenTasks(readDir, { includeClosed: true, now: baseTime });
  assert.deepEqual(included.map((x) => x.id), ["old-paused", "recent-done"]);

  // Direct pruneOldClosedTasks check
  const manyClosed = Array.from({ length: OPEN_TASKS_MAX_CLOSED + 5 }, (_, i) => ({
    id: `closed-${i}`,
    title: `Closed ${i}`,
    status: "done" as const,
    createdAt: new Date(baseTime - (i + 1) * 60_000).toISOString(),
    updatedAt: new Date(baseTime - (i + 1) * 60_000).toISOString(),
  }));
  const pruned = pruneOldClosedTasks([oldPaused, expiredClosed, ...manyClosed], { now: baseTime });
  assert.equal(pruned.filter((x) => x.status === "paused").length, 1);
  assert.equal(pruned.filter((x) => x.status === "done" || x.status === "cancelled").length, OPEN_TASKS_MAX_CLOSED);
  assert.ok(!pruned.some((x) => x.id === "expired-done"));
});

test("rejects invalid ids, secret-shaped raw ids, field bounds, control chars, secrets, and symlinks on both dir and file", async (t) => {
  const botDir = await makeBotDir(t);

  assert.throws(() => safeOpenTaskId("../escape"), /Task id/u);
  assert.throws(() => safeOpenTaskId(""), /Task id/u);
  assert.throws(() => safeOpenTaskId("a/b"), /Task id/u);
  // Raw caller-provided id screened for secrets BEFORE lowercasing/normalization
  assert.throws(() => safeOpenTaskId("ghp_abcdefghijklmnopqrstuvwxyz0123456789"), /Vault/u);
  assert.throws(() => safeOpenTaskId("AKIAIOSFODNN7EXAMPLE"), /Vault/u);
  assert.throws(() => safeOpenTaskId("sk-proj-abcdefghijklmnopqrstuvwxyz123456"), /Vault/u);
  assert.throws(() => safeOpenTaskId("bad\u0007id"), /control character/u);

  await assert.rejects(() => upsertOpenTask(botDir, { title: "   " }), /title is required/u);
  await assert.rejects(() => upsertOpenTask(botDir, { title: "x".repeat(OPEN_TASK_TITLE_MAX + 1) }), /limit is/u);
  await assert.rejects(() => upsertOpenTask(botDir, { title: "Ok", nextStep: "x".repeat(OPEN_TASK_FIELD_MAX + 1) }), /limit is/u);
  await assert.rejects(() => upsertOpenTask(botDir, { title: "Bad\u0007bell" }), /control character/u);
  await assert.rejects(() => upsertOpenTask(botDir, { title: "Bad\u000bvtab" }), /control character/u);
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

  // Symlink directly at .bot/open-tasks.json is refused on both read and write (O_NOFOLLOW / lstat)
  const outside = await mkdtemp(path.join(tmpdir(), "threebot-outside-"));
  t.after(() => rm(outside, { recursive: true, force: true }));
  const outsideFile = path.join(outside, "target.json");
  await writeFile(outsideFile, JSON.stringify({ version: 1, tasks: [] }));
  await mkdir(path.join(botDir, ".bot"), { recursive: true });
  await symlink(outsideFile, openTasksFile(botDir));
  await assert.rejects(() => readOpenTasks(botDir), /regular file/u);
  await assert.rejects(() => upsertOpenTask(botDir, { title: "Must not follow file symlink" }), /regular file/u);

  // Symlink at .bot directory is also refused on read and write
  const botDir2 = await makeBotDir(t);
  await symlink(outside, path.join(botDir2, ".bot"));
  await assert.rejects(() => readOpenTasks(botDir2), /links outside/u);
  await assert.rejects(() => upsertOpenTask(botDir2, { title: "Should fail" }), /links outside/u);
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
