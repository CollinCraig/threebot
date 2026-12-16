import assert from "node:assert/strict";
import { test } from "node:test";
import type { Bot, ScheduledTask, Subagent, ThreadShell } from "../src/lib/types.ts";
import { compareWork, idleBots, isoDuration, isRecentWork, needsYouCount, recentWork, routineWorkRoots, runMinutes, sameLocalDay, workOwner, workRoots, workState, WORK_DAY, type WorkRow } from "../src/lib/workOverview.ts";

const at = "2026-11-28T12:00:00.000Z";
const model = { instanceId: "fixture", model: "fixture" };
const shell = (id: string, overrides: Partial<ThreadShell> = {}): ThreadShell => ({
  id, title: id, projectId: "shared", status: "idle", latestRunId: null, activeRunId: null,
  pendingRuntimeRequest: null, latestVisibleMessage: null, latestUserMessageAt: null, lastVisitedAt: null,
  modelSelection: model, runtimeMode: "auto", lineage: { parentThreadId: null, rootThreadId: id, relationshipToParent: null },
  createdAt: at, updatedAt: at, archivedAt: null, ...overrides,
});

test("Bot work follows ancestry and delegation without adopting unrelated project threads", () => {
  const alpha: Bot = { slug: "alpha", name: "Alpha", shape: "sphere", color: "blue", mainThreadId: "main", projectId: "shared", adopted: true, workspaceRoot: "/sample", label: "", section: null, pinned: false, hidden: false, primary: true, notifications: false, createdAt: at };
  const task: ScheduledTask = { id: "task", title: "Task", prompt: "", enabled: true, projectId: "shared", threadId: null, schedule: { type: "interval", everyMs: 60_000 } };
  const { roots, unbound } = workRoots([alpha], [task], { task: { bot: "alpha" } });
  assert.equal(unbound.get("task"), alpha);
  const key = (environmentId: string, threadId: string) => environmentId === "local" ? threadId : `${environmentId}:${threadId}`;
  const remote = key("other", "delegate");
  const threads = {
    main: shell("main"),
    side: shell("side", { lineage: { rootThreadId: "main", parentThreadId: "main", relationshipToParent: "fork", sideChat: true } }),
    nested: shell("nested", { lineage: { rootThreadId: "main", parentThreadId: "side", relationshipToParent: "subagent" } }),
    [remote]: shell(remote, { delegatedFrom: { environmentId: "local", threadId: "nested" } }),
    [key("other", "old-delegate")]: shell(key("other", "old-delegate")),
    [key("other", "old-delegate-child")]: shell(key("other", "old-delegate-child"), { lineage: { rootThreadId: key("other", "old-delegate"), parentThreadId: key("other", "old-delegate"), relationshipToParent: "fork" } }),
    personal: shell("personal"),
  };
  const ancestry = { threads, environmentKey: key, delegates: new Map([[key("other", "old-delegate"), "nested"]]) };
  assert.equal(workOwner("nested", ancestry, roots), alpha);
  assert.equal(workOwner(remote, ancestry, roots), alpha);
  assert.equal(workOwner("personal", ancestry, roots), undefined);
  assert.equal(workOwner(key("other", "old-delegate-child"), ancestry, roots), alpha);
  const routine = shell("routine", { latestRunId: "old-routine", latestRunCompletedAt: "2026-11-26T12:00:00.000Z", status: "completed" });
  const routineChild = shell("routine-child", { status: "running", lineage: { rootThreadId: routine.id, parentThreadId: routine.id, relationshipToParent: "subagent" } });
  const roster = workRoots([alpha], [task], { task: { bot: "alpha" } });
  assert.deepEqual(routineWorkRoots({ ...ancestry, threads: { routine, [routineChild.id]: routineChild } }, roster, Date.parse(at), [], false), [{ thread: routine, recent: true }]);
  const linkedEdge = { ...ancestry, threads: { routine }, delegates: new Map([[remote, routine.id]]) };
  assert.deepEqual(routineWorkRoots(linkedEdge, roster, Date.parse(at), [remote], true), [{ thread: routine, recent: true }]);
  assert.deepEqual(routineWorkRoots(linkedEdge, roster, Date.parse(at), [], true), [{ thread: routine, recent: false }]);
  const farChild = shell(remote, { environmentId: "other", status: "running", delegatedFrom: { environmentId: "local", threadId: routine.id } });
  assert.deepEqual(routineWorkRoots({ ...ancestry, threads: { routine, [remote]: farChild } }, roster, Date.parse(at), [], false), [{ thread: routine, recent: true }]);
});

test("a request takes priority over working, and Done uses the run's finish time", () => {
  const running = shell("alpha", { status: "completed", activityRunStatus: "running", activityRunStartedAt: at, activeRunId: "r" });
  const pending = { ...running, pendingRuntimeRequest: { id: "q", kind: "user_input", blocking: true } };
  assert.equal(workState(pending)?.group, "needs");
  assert.deepEqual(workState(running), { group: "working", status: "Working", at, startedAt: at, endedAt: null });
  const stopped = shell("beta", { status: "interrupted", latestRunCompletedAt: at, updatedAt: "2026-11-29T12:00:00.000Z" });
  assert.deepEqual(recentWork(stopped, Date.parse(at) + WORK_DAY), { group: "done", status: "Stopped", at, startedAt: null, endedAt: at });
  assert.equal(recentWork(stopped, Date.parse(at) + WORK_DAY + 1), undefined);
  assert.equal(workState(shell("old", { status: "failed" }))?.group, "done");
  assert.equal(workState(shell("explicitly-unfinished", { status: "failed", latestRunCompletedAt: null })), undefined);
});

test("a native child without a run takes the parent task's actual outcome", () => {
  const agent: Subagent = { id: "native", title: "Review", status: "failed", childThreadId: "child", startedAt: at, completedAt: at, updatedAt: at, result: null };
  assert.deepEqual(workState(shell("child"), agent), { group: "done", status: "Failed", at, startedAt: at, endedAt: at });
  assert.equal(workState(undefined, { ...agent, status: "running", remoteChild: { threadId: "remote", environmentId: "other", stoppedThere: true } }), undefined);
  const stale = shell("child", { latestRunId: "earlier", status: "completed", latestRunCompletedAt: "2026-11-27T12:00:00.000Z", updatedAt: "2026-11-29T12:00:00.000Z" });
  assert.deepEqual(workState(stale, { ...agent, status: "running" }), { group: "working", status: "Working", at, startedAt: at, endedAt: null });
});

test("Needs you covers requests on main and child threads, then unseen recent failures, in that order", () => {
  const alpha: Bot = { slug: "alpha", name: "Alpha", shape: "sphere", color: "blue", mainThreadId: "main", projectId: "shared", adopted: true, workspaceRoot: "/sample", label: "", section: null, pinned: false, hidden: false, primary: true, notifications: false, createdAt: at };
  const { roots } = workRoots([alpha], [], {});
  const now = Date.parse(at) + 60_000;
  const later = "2026-11-28T12:00:30.000Z";
  const threads = {
    main: shell("main", { status: "running", activeRunId: "r", pendingRuntimeRequest: { id: "secret", kind: "secret", blocking: true } }),
    child: shell("child", { status: "running", activeRunId: "c", updatedAt: later, pendingRuntimeRequest: { id: "approve", kind: "command", blocking: true },
      lineage: { rootThreadId: "main", parentThreadId: "main", relationshipToParent: "subagent" } }),
    failed: shell("failed", { status: "failed", latestRunId: "f", latestRunCompletedAt: later, lastVisitedAt: at, lineage: { rootThreadId: "main", parentThreadId: "main", relationshipToParent: "subagent" } }),
    errored: shell("errored", { status: "completed", latestRunId: "e", latestRunCompletedAt: at, lastErrorClass: "provider_error", lineage: { rootThreadId: "main", parentThreadId: "main", relationshipToParent: "subagent" } }),
    seen: shell("seen", { status: "failed", latestRunId: "s", latestRunCompletedAt: at, lastVisitedAt: later }),
    stale: shell("stale", { status: "failed", latestRunId: "o", latestRunCompletedAt: "2026-11-26T12:00:00.000Z" }),
    working: shell("working", { status: "running", activeRunId: "w", activityRunStartedAt: later }),
  };
  const ancestry = { threads, environmentKey: (_: string, id: string) => id, delegates: new Map<string, string>() };
  assert.equal(workOwner("child", ancestry, roots), alpha);
  const rows = Object.values(threads).flatMap((thread) => {
    const state = workState(thread, undefined, now);
    return state ? [{ id: thread.id, ...state }] : [];
  }).sort(compareWork);
  assert.deepEqual(rows.map((row) => [row.id, row.status]), [
    ["child", "Needs you"], ["main", "Needs you"], ["failed", "Failed"], ["errored", "Failed"],
    ["working", "Working"], ["seen", "Failed"], ["stale", "Failed"],
  ]);
  assert.deepEqual(rows.map((row) => row.group), ["needs", "needs", "needs", "needs", "working", "done", "done"]);
  assert.deepEqual(rows[0], { id: "child", group: "needs", status: "Needs you", request: { kind: "inline", id: "approve" }, at: later, startedAt: null, endedAt: null });
  assert.equal(new Set(rows.map((row) => row.id)).size, rows.length, "one row per thread");
  assert.equal(needsYouCount(rows), 4);
  // Archived threads have no dot, so they wait on nobody; an error stays a failure once seen.
  assert.deepEqual(workState({ ...threads.failed, archivedAt: later }, undefined, now), { group: "done", status: "Failed", at: later, startedAt: null, endedAt: later });
  assert.deepEqual(workState({ ...threads.errored, lastVisitedAt: later }, undefined, now), { group: "done", status: "Failed", at, startedAt: null, endedAt: at });
  // Opening the failed thread settles it into Done.
  assert.equal(workState({ ...threads.failed, lastVisitedAt: "2026-11-28T12:01:00.000Z" }, undefined, now)?.group, "done");
  // A native child's failure is the parent agent's to handle, so it stays in Done.
  const agent: Subagent = { id: "native", title: "Review", status: "failed", childThreadId: "kid", startedAt: at, completedAt: at, updatedAt: at, result: null };
  assert.equal(workState(undefined, agent, now)?.group, "done");
});

const bot = (slug: string, extra: Partial<Bot> = {}): Bot => ({ slug, name: slug[0].toUpperCase() + slug.slice(1), shape: "sphere", color: "blue", mainThreadId: `${slug}-main`, projectId: slug, workspaceRoot: `/${slug}`, label: "", section: null, pinned: false, hidden: false, primary: false, notifications: false, createdAt: at, ...extra });

test("an active run carries when it started, from the activity run first, and no end", () => {
  const requested = "2026-11-28T11:58:00.000Z";
  const started = "2026-11-28T11:59:00.000Z";
  const activity = "2026-11-28T12:00:00.000Z";
  const base = { status: "running" as const, activeRunId: "r", latestRunRequestedAt: requested };
  assert.deepEqual(workState(shell("a", { ...base, latestRunStartedAt: started, activityRunStartedAt: activity })), { group: "working", status: "Working", at: activity, startedAt: activity, endedAt: null });
  assert.deepEqual(workState(shell("b", { ...base, latestRunStartedAt: started })), { group: "working", status: "Working", at: started, startedAt: started, endedAt: null });
  assert.equal(workState(shell("c", base))?.startedAt, requested, "a queued run counts from its request");
  // Sorting may fall back to the last message, but the shown start never guesses.
  const guessed = workState(shell("d", { status: "running", activeRunId: "r", latestUserMessageAt: at }));
  assert.equal(guessed?.at, at);
  assert.equal(guessed?.startedAt, null);
  assert.equal(workState(shell("e", { ...base, latestRunRequestedAt: "not a time" }))?.startedAt, null, "an unreadable start is dropped");
  // A subagent without a shell run uses the parent's record of when it started.
  const agent: Subagent = { id: "native", title: "Review", status: "running", childThreadId: "kid", startedAt: started, completedAt: null, updatedAt: activity, result: null };
  assert.deepEqual(workState(undefined, agent), { group: "working", status: "Working", at: started, startedAt: started, endedAt: null });
  // A request waiting inside a running turn keeps that turn's start.
  const asking = workState(shell("f", { ...base, latestRunStartedAt: started, pendingRuntimeRequest: { id: "q", kind: "user_input", blocking: true } }));
  assert.equal(asking?.status, "Needs you");
  assert.equal(asking?.startedAt, started);
  assert.equal(asking?.endedAt, null);
  // Elapsed time for the live clock.
  assert.equal(runMinutes(started, Date.parse(started) + 65 * 60_000 + 30_000), 65);
  assert.equal(isoDuration(65), "PT1H5M");
  assert.equal(isoDuration(7), "PT7M");
});

test("a finished run carries its start and end, across midnight, and degrades without a start", () => {
  const started = "2026-11-27T23:50:00.000Z";
  const ended = "2026-11-28T00:20:00.000Z";
  const done = workState(shell("late", { status: "completed", latestRunId: "r", latestRunRequestedAt: "2026-11-27T23:49:00.000Z", latestRunStartedAt: started, latestRunCompletedAt: ended, lastVisitedAt: ended }));
  assert.deepEqual(done, { group: "done", status: "Completed", at: ended, startedAt: started, endedAt: ended });
  assert.equal(runMinutes(done?.startedAt, done?.endedAt), 30);
  assert.equal(sameLocalDay(started, started), true);
  assert.equal(sameLocalDay("2026-11-27T12:00:00.000Z", "2026-11-29T12:00:00.000Z"), false, "a range two days apart always shows both dates");
  // Only a request time on an older shell: the run is counted from it.
  assert.equal(workState(shell("requested", { status: "completed", latestRunId: "r", latestRunRequestedAt: started, latestRunCompletedAt: ended }))?.startedAt, started);
  // Older shells say nothing of the start: the end alone is kept.
  const old = workState(shell("old", { status: "completed", latestRunId: "r", latestRunCompletedAt: ended }));
  assert.equal(old?.startedAt, null);
  assert.equal(old?.endedAt, ended);
  assert.equal(runMinutes(old?.startedAt, old?.endedAt), null);
  // A start after the end (a newer run's start with an older end) never makes a backwards range.
  assert.equal(workState(shell("odd", { status: "completed", latestRunId: "r", latestRunStartedAt: "2026-11-28T01:00:00.000Z", latestRunCompletedAt: ended }))?.startedAt, null);
  // A native child's range comes from its parent's record.
  const agent: Subagent = { id: "native", title: "Review", status: "completed", childThreadId: "kid", startedAt: started, completedAt: ended, updatedAt: ended, result: null };
  assert.deepEqual(workState(undefined, agent), { group: "done", status: "Completed", at: ended, startedAt: started, endedAt: ended });
  // An unseen failure still waits on the user, with its range.
  const failed = workState(shell("failed", { status: "failed", latestRunId: "f", latestRunStartedAt: started, latestRunCompletedAt: ended }), undefined, Date.parse(ended) + 60_000);
  assert.deepEqual(failed, { group: "needs", status: "Failed", request: null, at: ended, startedAt: started, endedAt: ended });
});

test("interrupted, cancelled and rolled back runs read Stopped, apart from Completed and Failed", () => {
  const ended = at;
  const outcome = (status: ThreadShell["status"]) => workState(shell(status, { status, latestRunId: "r", latestRunCompletedAt: ended, lastVisitedAt: ended }))?.status;
  assert.deepEqual(["completed", "failed", "interrupted", "cancelled", "rolled_back"].map((status) => outcome(status as ThreadShell["status"])), ["Completed", "Failed", "Stopped", "Stopped", "Stopped"]);
  assert.equal(workState(shell("running", { status: "running", activeRunId: "r" }))?.status, "Working");
  assert.equal(workState(shell("asking", { pendingRuntimeRequest: { id: "q", kind: "user_input", blocking: true } }))?.status, "Needs you");
  const agent: Subagent = { id: "native", title: "Review", status: "cancelled", childThreadId: "kid", startedAt: at, completedAt: at, updatedAt: at, result: null };
  assert.equal(workState(undefined, agent)?.status, "Stopped");
});

test("idle Bots are the visible ones with nothing needing them, running or finished in the last day", () => {
  const now = Date.parse(at);
  const [alpha, beta, gamma, delta, eps, ghost] = ["alpha", "beta", "gamma", "delta", "eps", "ghost"].map((slug) => bot(slug, slug === "ghost" ? { hidden: true } : {}));
  const row = (id: string, owner: Bot, state: Partial<WorkRow>): WorkRow => ({ id, title: id, bot: owner, inApp: true, group: "done", status: "Completed", at, startedAt: null, endedAt: at, ...state } as WorkRow);
  const old = new Date(now - 2 * WORK_DAY).toISOString();
  const older = new Date(now - 3 * WORK_DAY).toISOString();
  const rows: WorkRow[] = [
    row("a", alpha, { group: "working", status: "Working", at, endedAt: null }),
    row("b", beta, { group: "done", status: "Completed", at: new Date(now - 60_000).toISOString() }),
    row("g1", gamma, { group: "done", status: "Failed", at: old, endedAt: old }),
    row("g2", gamma, { group: "done", status: "Completed", at: older, endedAt: older }),
    row("d", delta, { group: "done", status: "Stopped", at: older, endedAt: older }),
  ];
  assert.equal(isRecentWork(rows[1], now), true);
  assert.equal(isRecentWork(rows[2], now), false);
  const idle = idleBots([alpha, beta, gamma, delta, eps, ghost], rows, now);
  assert.deepEqual(idle.map((entry) => [entry.bot.slug, entry.lastActiveAt, entry.lastStatus]), [
    ["gamma", old, "Failed"],
    ["delta", older, "Stopped"],
    ["eps", null, null],
  ], "most recent first, the latest run's outcome kept; working, recent and hidden Bots stay out");
  // A request makes a Bot busy no matter how old.
  assert.deepEqual(idleBots([gamma], [row("q", gamma, { group: "needs", status: "Needs you", request: { kind: "inline", id: "q" }, at: older, endedAt: null })], now), []);
});
