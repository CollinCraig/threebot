import { useEffect, useMemo, useState } from "react";
import { Square } from "lucide-react";
import { forceStopThread, selectThread, useApp, watchThread } from "../store";
import { optionalView } from "./optionalView";
import { RetryableCard } from "./ChatRows";
import { askedHere, cardState } from "../lib/t3Cards";
import { IconButton, Pill } from "./ui";
import { buildEntries, isActiveRun, type Entry } from "../lib/transcript";
import { isUserFacingPendingRuntimeRequest, requestStatus, secretStatus } from "../lib/runtimeRequests";
import { shellPendingRequestIds } from "../lib/workOverview";
import { runtimeBusy, useRuntimeBusy, useRuntimeWork, useWorkCommand, type WorkCommand } from "../lib/runtimeApi";
import { useDoubleEsc } from "../lib/doubleEsc";
import { WorkFeedback } from "./QueuedWork";
import { threadTarget } from "../lib/t3";
import type { Bot, RuntimeRequest, ThreadShell, TurnItem } from "../lib/types";

// Approval, question, secret, and T3 request cards load only when a child or pending thread has one.
const loadCards = () => import("./Cards");
const loadT3Cards = () => import("./T3Cards");
const ApprovalCard = optionalView(() => loadCards().then((module) => module.ApprovalCard));
const QuestionCard = optionalView(() => loadCards().then((module) => module.QuestionCard));
const SecretCard = optionalView(() => loadCards().then((module) => module.SecretCard));
const RequestCard = optionalView(() => loadT3Cards().then((module) => module.RequestCard));

/** Questions and sign-in refreshes stay in the child; everything else is an approval. */
export function asksForApproval(thread: ThreadShell) {
  const kind = thread.pendingRuntimeRequest?.kind;
  return !!kind && kind !== "user_input" && kind !== "auth_refresh";
}

/** Direct children (subagents and delegated threads) waiting on an approval. Side chats have their own sheet. */
export function childrenAwaitingApproval(threads: Record<string, ThreadShell>, parentThreadId: string) {
  return Object.values(threads)
    .filter((t) => t.lineage?.parentThreadId === parentThreadId && t.lineage.sideChat !== true && !t.archivedAt && asksForApproval(t))
    .sort((a, b) => a.id.localeCompare(b.id));
}

/** A child's approval, answered from the parent conversation. */
export function ChildApprovals({ bot, threadId }: { bot: Bot; threadId: string }) {
  const threads = useApp((s) => s.threads);
  const children = useMemo(() => childrenAwaitingApproval(threads, threadId), [threads, threadId]);
  if (!children.length) return null;
  return <>{children.map((child) => <ChildApproval key={child.id} bot={bot} child={child} />)}</>;
}

function ChildApproval({ bot, child }: { bot: Bot; child: ThreadShell }) {
  useEffect(() => {
    void loadCards().catch(() => {});
    return watchThread(child.id);
  }, [child.id]);
  const data = useApp((s) => s.threadData[child.id]);
  const approvals = useMemo(() => {
    const items = Object.values(data?.items ?? {}).filter((item: TurnItem) => item.type === "approval_request");
    const requests = data?.requests ?? {};
    return buildEntries(items, { bot, botsByThread: new Map(), tasks: [], requests }).filter(
      (entry): entry is Extract<Entry, { kind: "approval" }> => entry.kind === "approval" && requestStatus(entry.item, entry.request) === "pending",
    );
  }, [data?.items, data?.requests, bot]);
  if (!approvals.length) return null;
  const name = child.title || "Subagent";
  return <div aria-label={`Approval from ${name}`} className="my-1">
    <button onClick={() => selectThread(bot, child.id)} className="px-2.5 pt-1 text-left text-[12.5px] text-muted hover:underline">From {name}</button>
    {approvals.map((entry) => (
      <RetryableCard key={entry.id}>
        {({ key, loading, failed }) => <ApprovalCard key={key} loading={loading} failed={failed} entry={entry} threadId={child.id} />}
      </RetryableCard>
    ))}
  </div>;
}

export type PendingThreadEntry =
  | Extract<Entry, { kind: "approval" }>
  | Extract<Entry, { kind: "question" }>
  | Extract<Entry, { kind: "secret" }>
  | Extract<Entry, { kind: "card" }>;

/** Canonical pending identifier for a rendered pending entry. */
export function pendingEntryRequestId(entry: PendingThreadEntry): string {
  if (entry.kind === "secret" || entry.kind === "card") return entry.item.id;
  return entry.request?.id ?? (typeof entry.item.requestId === "string" && entry.item.requestId ? entry.item.requestId : entry.item.id);
}

/** All currently pending interactive request entries for a thread, deduplicated in chronological order. */
export function pendingThreadEntries(
  items: readonly TurnItem[],
  requests: Record<string, RuntimeRequest>,
  bot: Bot,
  threadId: string,
): PendingThreadEntry[] {
  const targetThreadId = threadTarget(threadId).threadId;
  const entries = buildEntries([...items], {
    bot,
    botsByThread: new Map(),
    tasks: [],
    requests,
    threadId: targetThreadId,
  });
  const pending: PendingThreadEntry[] = [];
  const seenKeys = new Set<string>();
  for (const entry of entries) {
    if (entry.kind === "secret") {
      if ((entry.item.threadId && !askedHere(entry.item, targetThreadId)) || secretStatus(entry.item) !== "pending") continue;
      const key = `secret:${entry.item.id}`;
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);
      pending.push(entry);
      continue;
    }
    if (entry.kind === "card") {
      if (cardState(entry.item, askedHere(entry.item, targetThreadId)).kind !== "pending") continue;
      const key = `card:${entry.item.id}`;
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);
      pending.push(entry);
      continue;
    }
    if (entry.kind === "approval" || entry.kind === "question") {
      if ((entry.item.threadId && !askedHere(entry.item, targetThreadId)) || requestStatus(entry.item, entry.request) !== "pending") continue;
      const canonicalId = entry.request?.id ?? (typeof entry.item.requestId === "string" && entry.item.requestId ? entry.item.requestId : entry.item.id);
      const key = `${entry.kind}:${canonicalId}`;
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);
      pending.push(entry);
    }
  }
  return pending.sort((a, b) => (a.item.ordinal ?? 0) - (b.item.ordinal ?? 0) || a.id.localeCompare(b.id));
}

type PendingProjectionLike = { items: Record<string, TurnItem>; requests: Record<string, RuntimeRequest> };
const pendingEntriesCache = new WeakMap<Record<string, TurnItem>, WeakMap<Record<string, RuntimeRequest>, Map<string, PendingThreadEntry[]>>>();

/** Memoized pending entry extraction per `(items, requests, threadId)` so unrelated store updates don't rebuild the transcript. */
export function pendingThreadEntriesFor(data: PendingProjectionLike | undefined, bot: Bot, threadId: string): PendingThreadEntry[] {
  if (!data) return [];
  let byRequests = pendingEntriesCache.get(data.items);
  if (!byRequests) {
    byRequests = new WeakMap();
    pendingEntriesCache.set(data.items, byRequests);
  }
  let byThread = byRequests.get(data.requests);
  if (!byThread) {
    byThread = new Map();
    byRequests.set(data.requests, byThread);
  }
  const cacheKey = `${bot.slug}:${threadId}`;
  const cached = byThread.get(cacheKey);
  if (cached) return cached;
  const computed = pendingThreadEntries(Object.values(data.items), data.requests, bot, threadId);
  byThread.set(cacheKey, computed);
  return computed;
}

/** Reconcile all known pending user-facing IDs across shell, loaded runtime requests, and rendered entries. */
export function reconcilePendingRequestIds(
  shell: ThreadShell | undefined,
  data: (PendingProjectionLike & { loaded?: boolean; stale?: boolean }) | undefined,
  entries: readonly PendingThreadEntry[],
): Set<string> {
  const renderedIds = new Set<string>();
  const renderedItemRequestIds = new Set<string>();
  const ids = new Set<string>();
  for (const entry of entries) {
    const id = pendingEntryRequestId(entry);
    renderedIds.add(id);
    ids.add(id);
    if (entry.kind === "approval" || entry.kind === "question") {
      if (typeof entry.item.requestId === "string" && entry.item.requestId) renderedItemRequestIds.add(entry.item.requestId);
    }
  }
  const alreadyCovered = (id: string) => renderedIds.has(id) || renderedItemRequestIds.has(id);
  const requests = data?.loaded && !data.stale ? data.requests : undefined;
  if (requests) {
    for (const req of Object.values(requests)) {
      if (isUserFacingPendingRuntimeRequest(req) && req.id && !alreadyCovered(req.id)) ids.add(req.id);
    }
  }
  for (const id of shellPendingRequestIds(shell)) {
    // If loaded projection authoritatively resolved this runtime request, do not double-count it.
    if (requests && id in requests && !isUserFacingPendingRuntimeRequest(requests[id])) continue;
    if (!alreadyCovered(id)) ids.add(id);
  }
  return ids;
}

export function PendingThreadCards({ bot, threadId, requestId }: { bot: Bot; threadId: string; requestId?: string }) {
  useEffect(() => {
    void loadCards().catch(() => {});
    void loadT3Cards().catch(() => {});
    return watchThread(threadId);
  }, [threadId]);
  const data = useApp((s) => s.threadData[threadId]);
  const shell = useApp((s) => s.threads[threadId]);
  const { cards, unmatched } = useMemo(() => {
    if (!data?.loaded || data.stale) return { cards: [] as ReturnType<typeof RetryableCard>[], unmatched: 0 };
    const entries = pendingThreadEntriesFor(data, bot, threadId);
    const renderedIds = new Set<string>();
    for (const entry of entries) {
      renderedIds.add(pendingEntryRequestId(entry));
      if ((entry.kind === "approval" || entry.kind === "question") && typeof entry.item.requestId === "string" && entry.item.requestId) {
        renderedIds.add(entry.item.requestId);
      }
    }
    const known = reconcilePendingRequestIds(shell, data, entries);
    if (requestId && !renderedIds.has(requestId) && !(requestId in data.requests && !isUserFacingPendingRuntimeRequest(data.requests[requestId]))) {
      known.add(requestId);
    }
    let unmatchedCount = 0;
    for (const id of known) if (!renderedIds.has(id)) unmatchedCount += 1;
    const rendered = entries.map((entry) => {
      if (entry.kind === "secret") {
        return <RetryableCard key={entry.id}>{({ key, loading, failed }) => <SecretCard key={key} loading={loading} failed={failed} entry={entry} threadId={threadId} />}</RetryableCard>;
      }
      if (entry.kind === "card") {
        return <RetryableCard key={entry.id}>{({ key, loading, failed }) => <RequestCard key={key} loading={loading} failed={failed} entry={entry} threadId={threadId} />}</RetryableCard>;
      }
      if (entry.kind === "approval") {
        return <RetryableCard key={entry.id}>{({ key, loading, failed }) => <ApprovalCard key={key} loading={loading} failed={failed} entry={entry} threadId={threadId} />}</RetryableCard>;
      }
      return <RetryableCard key={entry.id}>{({ key, loading, failed }) => <QuestionCard key={key} loading={loading} failed={failed} entry={entry} threadId={threadId} />}</RetryableCard>;
    });
    return { cards: rendered, unmatched: unmatchedCount };
  }, [bot, data, requestId, shell, threadId]);
  if (cards.length) {
    return <div data-pending-cards={cards.length} className="min-w-0 px-2 pb-1 [overflow-wrap:anywhere]">
      {cards}
      {unmatched > 0 && <p data-pending-unmatched={unmatched} className="px-1 pt-1 pb-2 text-[13px] text-muted">Open the thread for this request.</p>}
    </div>;
  }
  return <p className="px-3 pb-3 text-[13px] text-muted">{data?.loaded && !data.stale ? "Open the thread for this request." : "Loading request…"}</p>;
}

/** The latest Stop the agent didn't confirm, while its run is still going. */
export function unresponsiveStop(items: TurnItem[], runs: Record<string, { status: string } | undefined>) {
  const stop = items
    .filter((item) => item.type === "run_interrupt_request" && typeof item.unresponsiveAt === "string" && item.runId)
    .sort((a, b) => b.ordinal - a.ordinal)[0];
  return stop && isActiveRun(runs[stop.runId!] as never) ? { runId: stop.runId! } : null;
}

export function ForceStop({ threadId, items, readOnly }: { threadId: string; items: TurnItem[]; readOnly: boolean }) {
  const supported = useApp((s) => s.runtimeFeatures.threadForceStop) && !threadTarget(threadId).environmentId;
  const runs = useApp((s) => s.threadData[threadId]?.runs);
  const stop = useMemo(() => unresponsiveStop(items, runs ?? {}), [items, runs]);
  const [state, setState] = useState<"idle" | "sending" | "error">("idle");
  const [error, setError] = useState("");
  useEffect(() => { setState("idle"); setError(""); }, [stop?.runId]);
  if (!stop || readOnly) return null;
  const send = async () => {
    if (state === "sending") return;
    setState("sending"); setError("");
    try { await forceStopThread(threadId, stop.runId); setState("idle"); }
    catch (cause) { setState("error"); setError(cause instanceof Error ? cause.message : "Couldn't force stop the agent"); }
  };
  return <div role="status" className="my-2 flex flex-wrap items-center gap-2 rounded-[14px] bg-card px-3.5 py-2.5 text-[13px]">
    <span className="min-w-0 flex-1">{supported ? "The agent isn’t responding to Stop." : "The agent isn’t responding to Stop. Force stop it from T3 Code."}</span>
    {supported && <Pill variant="soft" disabled={state === "sending"} onClick={() => void send()}>{state === "sending" ? "Stopping…" : "Force stop"}</Pill>}
    {error && <p role="alert" className="w-full break-words text-[12px] text-danger">{error}</p>}
  </div>;
}

/** Both the Stop button and double-Esc dispatch this exact command and share its errors. */
export function stopThreadCommand(threadId: string): WorkCommand {
  return { type: "thread.stop", threadId, stopDelegatedTasks: true };
}

function shellBusy(shell?: ThreadShell) {
  const status = shell?.activityRunStatus ?? shell?.status;
  return !!shell?.activeRunId || !!shell?.pendingRuntimeRequest || ["preparing", "starting", "running", "waiting"].includes(status ?? "");
}

export function useThreadRunning(threadId: string | null, working: boolean) {
  const busy = useRuntimeBusy(threadId);
  const shellRunning = useApp((s) => !!threadId && shellBusy(s.threads[threadId]));
  return working || busy || shellRunning;
}

/** The composer's Stop button, its error feedback, and Esc twice, all through one command. */
export function StopAllButton({ threadId, working }: { threadId: string; working: boolean }) {
  const state = useRuntimeWork(threadId);
  const shell = useApp((s) => s.threads[threadId]);
  const running = working || shellBusy(shell) || runtimeBusy(state);
  const action = useWorkCommand(`${threadId}:${shell?.activeRunId}:${shell?.pendingRuntimeRequest?.id}:${state.runs.filter((run) => ["preparing", "running", "starting", "waiting"].includes(run.status)).map((run) => `${run.id}:${run.status}`).join(",")}:${state.background}`);
  const stop = () => { if (!action.disabled) void action.send(stopThreadCommand(threadId)); };
  const armed = useDoubleEsc({ threadId, running, blocked: action.disabled, onStop: stop });
  return <div className="composer-stop relative">
    {armed && <p role="status" aria-live="polite" className="composer-stop-hint">Press Esc again to stop</p>}
    <IconButton disabled={action.disabled} onClick={stop} className="size-9 bg-pill text-pill-fg hover:bg-pill hover:text-pill-fg hover:opacity-90" title="Stop" aria-label="Stop"><Square size={13} fill="currentColor" /></IconButton>
    {action.state === "error" && <div className="absolute right-0 bottom-full z-20 w-52 rounded-xl bg-elevated p-2 shadow-lg"><WorkFeedback action={action} /></div>}
  </div>;
}
