import { memo, useEffect, useId, useLayoutEffect, useRef, useState, type FocusEvent as ReactFocusEvent } from "react";
import { ChevronRight } from "lucide-react";
import { MachineBadge } from "./MachineBadge";
import { threadKey } from "../lib/t3";
import clsx from "clsx";
import { ActivityAvatar } from "./ActivityAvatar";
import { isSideChat } from "../lib/sideChats";
import { botReferenceKey, botThreadStatus, loadThreadFamily, selectThread, useApp } from "../store";
import { effectiveSubagentRecord, effectiveSubagentStatus, HISTORY_LIMIT, localAncestors, orderSubagentEntries, sameTaskBot, subagentDisplayStatus, subagentStatusKey, subagentTarget, subagentTaskKey, supplementSubagents, threadIdentity, threadLink, variantShape, type SubagentOrderEntry, type ThreadTarget } from "../lib/threadFamily";
import type { Bot, ThreadShell, TurnItem } from "../lib/types";
import { useWorkCommand } from "../lib/runtimeApi";
import { WorkFeedback } from "./QueuedWork";
import { shellWithCard } from "../lib/t3Cards";
import { useT } from "../i18n";

// Claude's placeholder when a subagent's report went to the parent as a message. Not a result.
const HANDBACK_NOTE = /^This agent's report was delivered to you as a message\b/;

export const SubagentRow = memo(function SubagentRow({ bot, parentThreadId, item }: { bot: Bot; parentThreadId: string; item: TurnItem }) {
  const update = useApp((s) => s.threadData[parentThreadId]?.subagents?.[item.subagentId]);
  const t = useT();
  const agent = effectiveSubagentRecord(item, update);
  const target = subagentTarget(agent);
  const childTitle = useApp(s => target?.kind === "local" ? s.threads[target.threadId]?.title : undefined);
  const status = useApp(s => effectiveSubagentStatus(agent, target?.kind === "local" ? shellWithCard(s, target.threadId) : undefined));
  const threads = useApp.getState().threads;
  const archived = useApp(s => s.bots[bot.slug]?.mainThreadId !== bot.mainThreadId);
  const action = useWorkCommand(`${agent.id}:${agent.status}:${agent.updatedAt}`);
  const parent = threadIdentity(bot, parentThreadId, threads);
  const identity = target?.kind === "local" && threads[target.threadId]
    ? threadIdentity(bot, target.threadId, threads)
    : { shape: variantShape(parent.shape, target ? target.kind === "remote" ? `${target.environmentId}:${target.threadId}` : target.threadId : item.subagentId || item.id), color: parent.color };
  const subagentId = typeof item.subagentId === "string" ? item.subagentId : update?.id;
  const stopTarget = typeof agent.runId === "string" && subagentId ? { runId: agent.runId, subagentId } : null;
  const cancellable = !archived && ["pending", "running", "waiting"].includes(status) && stopTarget !== null;
  const result = typeof agent.result === "string" && agent.result && !HANDBACK_NOTE.test(agent.result) ? agent.result : undefined;
  const description = typeof agent.progress === "string" && ["pending", "running", "waiting"].includes(status) ? agent.progress : result;
  const displayTitle = agent.title || childTitle || t("threadFamily.subagent");
  // Only a thread's own identity carries the Bot's look; a variant row just gets its shape and colour.
  const look = "avatarImage" in identity ? { avatarImage: identity.avatarImage, avatarPetdex: identity.avatarPetdex, avatarAnimation: identity.avatarAnimation } : {};
  return <div><ThreadRow bot={bot} target={target} shape={identity.shape} color={identity.color} {...look} title={displayTitle} status={status} parked={agent.parked === true} description={description} />
    {cancellable && stopTarget && <div className="px-3 pb-1.5 text-[12px] text-muted"><button type="button" aria-label={t("threadFamily.stopTaskAria", { title: displayTitle })} disabled={action.disabled} onClick={() => void action.send({ type: "subagent.stop", threadId: parentThreadId, ...stopTarget })} className="-mx-2 min-h-9 rounded-md px-2 text-left focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent disabled:opacity-50 max-sm:min-h-11 pointer-coarse:min-h-11">{t("threadFamily.stopTask")}</button></div>}
    {!target && result && <details className="px-3 pb-1.5 text-[12px] text-muted"><summary className="-mx-1 flex min-h-11 cursor-pointer items-center rounded-md px-1 focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent">{t("threadFamily.taskResult")}</summary><p className="mt-2 max-h-60 overflow-auto whitespace-pre-wrap [overflow-wrap:anywhere]">{result}</p></details>}
    <div className="px-3 pb-1"><WorkFeedback action={action} /></div>
  </div>;
}, (previous, next) => previous.item === next.item && previous.parentThreadId === next.parentThreadId && sameTaskBot(previous.bot, next.bot));

function ThreadRow({ bot, target, shape, color, avatarImage, avatarPetdex, avatarAnimation, title, status, parked = false, current = false, description }: {
  bot: Bot; target: ThreadTarget | null; shape: string; color: string; avatarImage?: string | null; avatarPetdex?: string | null; avatarAnimation?: string | null; title: string; status: string; parked?: boolean; current?: boolean; description?: string;
}) {
  const t = useT();
  const displayStatus = subagentDisplayStatus(status, parked);
  const working = ["pending", "preparing", "starting", "running", "queued"].includes(status);
  const machine = useApp((s) => target?.kind === "remote" ? s.machines?.find((candidate) => candidate.environmentId === target.environmentId) : undefined);
  // The library default label stays untranslated in its contract; localize it at render.
  const machineLabel = target?.kind === "remote" ? (target.label === "Another machine" ? t("threadFamily.anotherMachine") : target.label) : "";
  const content = <>
    <ActivityAvatar threadId={target?.kind === "local" ? target.threadId : null} status={status} shape={shape} color={color} picture={avatarImage} petdex={avatarPetdex} animation={avatarAnimation} size={24} />
    <span className="min-w-0 flex-1">
      <span className="block truncate text-[14px] leading-5" title={title}>{title}</span>
      {description && <span className="block truncate text-[12px] leading-4 text-muted" title={description}>{description}</span>}
    </span>
    {target?.kind === "remote" && <MachineBadge environmentId={target.environmentId} fallback={machineLabel} />}
    <span className={clsx("inline-flex shrink-0 items-center gap-1.5 text-[12px]", status === "completed" ? "text-success" : status === "failed" ? "text-danger" : status === "waiting" ? "text-attention" : "text-muted")}><span aria-hidden="true" className={clsx("size-1.5 shrink-0 rounded-full bg-current", working && "animate-pulse")} />{t(subagentStatusKey(displayStatus))}</span>
    {target && <ChevronRight size={14} className="shrink-0 text-muted" />}
  </>;
  const className = clsx("flex min-h-11 w-full min-w-0 items-center gap-2.5 rounded-[12px] px-2.5 py-1.5 text-left", current ? "bg-active" : target ? "hover:bg-hover focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent" : "");
  // Threads on machines the gateway reaches (Settings → Machines) open inside the app; others hand off to T3.
  const inApp = target?.kind === "local" || (!!machine && machine.route !== "none");
  const key = target ? target.kind === "remote" ? threadKey({ environmentId: target.environmentId, threadId: target.threadId }) : target.threadId : null;
  const href = target?.kind === "local" ? `?bot=${encodeURIComponent(botReferenceKey(bot))}&thread=${encodeURIComponent(target.threadId)}`
    : target && inApp ? `?bot=${encodeURIComponent(botReferenceKey(bot))}&environment=${encodeURIComponent(target.environmentId)}&thread=${encodeURIComponent(target.threadId)}` : target ? threadLink(target) : undefined;
  return target ? <a className={className} href={href} target={inApp ? undefined : "_blank"} rel={inApp ? undefined : "noreferrer"} aria-current={current ? "page" : undefined} onClick={(e) => {
    if (inApp && key && e.button === 0 && !e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey) { e.preventDefault(); selectThread(bot, key); }
  }} title={target.kind === "remote" ? t("threadFamily.openRemoteThread", { title, machine: machineLabel }) : t("threadFamily.openThread", { title })} data-thread-id={target.threadId} data-subagent-status={displayStatus} data-avatar-shape={shape} data-avatar-color={color}>{content}</a>
    : <div className={className} data-subagent-status={displayStatus} data-avatar-shape={shape} data-avatar-color={color}>{content}</div>;
}

type LineageEntry = SubagentOrderEntry & (
  | { kind: "item"; item: TurnItem }
  | { kind: "descendant"; thread: ThreadShell }
);

export function ThreadFamily({ bot, threadId }: { bot: Bot; threadId: string }) {
  const t = useT();
  const threads = useApp((s) => s.threads);
  const data = useApp((s) => s.threadData);
  const previews = useApp((s) => s.previews);
  useEffect(() => { loadThreadFamily(threadId); }, [threadId]);
  const [expandedThreadId, setExpandedThreadId] = useState<string | null>(null);
  const [focused, setFocused] = useState<{ threadId: string; key: string } | null>(null);
  const [hovered, setHovered] = useState<{ threadId: string; key: string } | null>(null);
  const toggleRef = useRef<HTMLButtonElement>(null);
  const wrapperRefs = useRef(new Map<string, HTMLDivElement>());
  const refCallbacks = useRef(new Map<string, (el: HTMLDivElement | null) => void>());
  const focusedElementRef = useRef<HTMLElement | null>(null);
  const [prevThreadId, setPrevThreadId] = useState(threadId);
  if (prevThreadId !== threadId) {
    // A new thread starts with clean interaction state, in the same render: no stale
    // focus/hover can resurrect when the user returns, and no effect needs to chase it.
    setPrevThreadId(threadId);
    setFocused(null);
    setHovered(null);
    focusedElementRef.current = null;
  }
  // Focus recovery only at the instant the focused control itself disappears (Stop
  // unmounts on completion without a blur): the tracked element must be disconnected
  // while its row stays mounted in this thread. Anything else leaves focus alone.
  useLayoutEffect(() => {
    if (!focused || focused.threadId !== threadId) return;
    const gone = focusedElementRef.current;
    if (!gone || gone.isConnected) return;
    focusedElementRef.current = null;
    if (typeof document === "undefined" || !document.activeElement || document.activeElement !== document.body) return;
    const control = wrapperRefs.current.get(focused.key)?.querySelector<HTMLElement>("a[href], button:not([disabled]), summary");
    if (control) control.focus();
    else {
      toggleRef.current?.focus();
      setFocused((prev) => prev?.threadId === threadId && prev.key === focused.key ? null : prev);
    }
  }, [focused, threadId, threads, data, previews]);
  useEffect(() => {
    for (const key of refCallbacks.current.keys()) {
      if (!wrapperRefs.current.has(key)) refCallbacks.current.delete(key);
    }
  }, [threadId, threads, data, expandedThreadId]);
  const rawId = useId().replace(/[^a-zA-Z0-9_-]/g, "");
  const headingId = `${rawId}-lineage-heading`;
  const subagentsId = `${rawId}-lineage-subagents`;
  const expanded = expandedThreadId === threadId;

  const parents = localAncestors(threadId, threads);
  const parentIds = new Set(parents.map((t) => t.id));
  const current = threads[threadId];
  const fallbackThread = bot.mainThreadId && threadId !== bot.mainThreadId && !parentIds.has(bot.mainThreadId) ? threads[bot.mainThreadId] : undefined;
  const rows = parents.map((t) => ({ thread: t, relation: "Parent" }));
  if (fallbackThread) rows.unshift({ thread: fallbackThread, relation: "Bot" });
  if (current) rows.push({ thread: current, relation: "Current" });

  const parentData = data[threadId];
  const items = supplementSubagents(Object.values(parentData?.items ?? {}), Object.values(parentData?.subagents ?? {}), threadId).filter((i) => i.type === "subagent");
  const snapshot = { threads, threadData: data, previews };
  // Effective claimants by local target: a stale item whose newer update moved its
  // destination no longer claims that child (for dedupe or for the child's status).
  const effectiveByLocalThread = new Map<string, TurnItem>();
  const entries: LineageEntry[] = [];
  for (const item of items) {
    const agent = effectiveSubagentRecord(item, parentData?.subagents?.[item.subagentId]);
    const target = subagentTarget(agent);
    if (target?.kind === "local") {
      const claimed = effectiveByLocalThread.get(target.threadId);
      if (!claimed || agent.updatedAt >= claimed.updatedAt) effectiveByLocalThread.set(target.threadId, agent);
    }
    entries.push({
      kind: "item", item,
      key: subagentTaskKey(threadId, item),
      status: effectiveSubagentStatus(agent, target?.kind === "local" ? shellWithCard(snapshot, target.threadId) : undefined),
      startedAt: typeof agent.startedAt === "string" ? agent.startedAt : null,
      completedAt: typeof agent.completedAt === "string" ? agent.completedAt : null,
      updatedAt: agent.updatedAt,
      ordinal: typeof item.ordinal === "number" ? item.ordinal : undefined,
    });
  }
  const descendants = Object.values(threads).filter((t) => t.lineage.parentThreadId === threadId && !isSideChat(t));
  for (const thread of descendants) {
    if (effectiveByLocalThread.has(thread.id)) continue;
    entries.push({
      kind: "descendant", thread,
      key: `thread:${thread.id}`,
      // Pure descendants have no effective claimant by construction, so their status
      // resolves from their own live shell; a stale item must not lend them its status.
      status: effectiveSubagentStatus(effectiveByLocalThread.get(thread.id), shellWithCard(snapshot, thread.id)),
      startedAt: thread.latestRunStartedAt ?? thread.activityRunStartedAt ?? thread.createdAt ?? null,
      completedAt: thread.latestRunCompletedAt ?? thread.settledAt ?? null,
      updatedAt: thread.updatedAt,
    });
  }

  // A parent the thread itself declares is a known relation even while its shell is
  // still loading (or the family load failed): never hide on incomplete knowledge.
  const hasRelations = parents.length > 0 || Boolean(current?.lineage.parentThreadId) || !!fallbackThread || items.length > 0 || descendants.length > 0;
  if (!hasRelations) return null;

  const { active, history } = orderSubagentEntries(entries);
  const retainedKeys = new Set<string>();
  if (focused?.threadId === threadId) retainedKeys.add(focused.key);
  if (hovered?.threadId === threadId) retainedKeys.add(hovered.key);
  const visibleHistory = expanded ? history : history.filter((entry, index) => index < HISTORY_LIMIT || retainedKeys.has(entry.key));
  const hiddenCount = history.length - visibleHistory.length;
  const showToggle = history.length > HISTORY_LIMIT;
  const toggleCount = hiddenCount > 0 ? hiddenCount : history.length - HISTORY_LIMIT;

  const trackFocus = (key: string, element: EventTarget | null) => {
    if (element instanceof HTMLElement) focusedElementRef.current = element;
    setFocused((prev) => prev?.threadId === threadId && prev.key === key ? prev : { threadId, key });
  };
  const trackBlur = (key: string) => (event: ReactFocusEvent<HTMLDivElement>) => {
    if (event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget)) return;
    focusedElementRef.current = null;
    setFocused((prev) => prev?.threadId === threadId && prev.key === key ? null : prev);
  };
  const trackHover = (key: string) => setHovered((prev) => prev?.threadId === threadId && prev.key === key ? prev : { threadId, key });
  const trackLeave = (key: string) => setHovered((prev) => prev?.threadId === threadId && prev.key === key ? null : prev);
  // Pointer only, mouse only: touch compatibility mouse events stick in some browsers
  // and must never pin hover retention (same filter as BotMap/Sidebar).
  const wrapHandlers = (key: string) => ({
    onFocusCapture: (event: ReactFocusEvent<HTMLDivElement>) => trackFocus(key, event.target),
    onBlurCapture: trackBlur(key),
    onPointerEnter: (event: React.PointerEvent<HTMLDivElement>) => { if (event.pointerType === "mouse") trackHover(key); },
    onPointerLeave: (event: React.PointerEvent<HTMLDivElement>) => { if (event.pointerType === "mouse") trackLeave(key); },
  });
  // Stable callback identity per row (preserved across StrictMode simulated unmount/remount):
  // detach clears sticky focus/hover; dead callback entries are pruned in the commit effect above.
  const wrapperRefFor = (key: string) => {
    let callback = refCallbacks.current.get(key);
    if (!callback) {
      callback = (el) => {
        if (el) wrapperRefs.current.set(key, el);
        else {
          wrapperRefs.current.delete(key);
          setFocused((prev) => prev?.key === key ? null : prev);
          setHovered((prev) => prev?.key === key ? null : prev);
          if (focusedElementRef.current && !focusedElementRef.current.isConnected) focusedElementRef.current = null;
        }
      };
      refCallbacks.current.set(key, callback);
    }
    return callback;
  };

  const renderEntry = (entry: LineageEntry) => {
    if (entry.kind === "item") return <SubagentRow bot={bot} parentThreadId={threadId} item={entry.item} />;
    const identity = threadIdentity(bot, entry.thread.id, threads);
    return <ThreadRow bot={bot} target={{ kind: "local", threadId: entry.thread.id }} {...identity} title={entry.thread.title || t("threadFamily.subagent")} status={entry.status} />;
  };
  const toggleHistory = () => {
    if (expanded) {
      setExpandedThreadId(null);
      toggleRef.current?.focus();
    } else {
      setExpandedThreadId(threadId);
    }
  };

  return <section aria-labelledby={headingId} className="mb-5">
    <h3 id={headingId} className="mb-2 px-1 text-[12.5px] text-muted">{t("threadFamily.title")}</h3>
    <div className="rounded-2xl bg-card p-1">
      {rows.map(({ thread, relation }) => {
        const identity = threadIdentity(bot, thread.id, threads);
        const rowTitle = thread.id === bot.mainThreadId ? bot.name : thread.title || t("threadFamily.subagent");
        return <div key={thread.id} className={relation !== "Current" ? "border-b border-line" : ""}>
          <ThreadRow bot={bot} target={{ kind: "local", threadId: thread.id }} {...identity} title={rowTitle} status={botThreadStatus(bot, thread.id)} current={thread.id === threadId} />
        </div>;
      })}
      {entries.length > 0 && <div className="px-3 pt-3 pb-1 text-[12px] text-muted">{t("threadFamily.subagents")}</div>}
      {/* One list for both groups: a row crossing from active to history keeps its DOM node (and focus) under the same key. */}
      {entries.length > 0 && <div id={subagentsId}>
        {[...active, ...visibleHistory].map((entry) => <div key={entry.key} ref={wrapperRefFor(entry.key)} {...wrapHandlers(entry.key)}>{renderEntry(entry)}</div>)}
      </div>}
      {showToggle && <div className="px-1 pb-1"><button ref={toggleRef} type="button" aria-expanded={expanded} aria-controls={subagentsId} onClick={toggleHistory} className="min-h-11 w-full rounded-[12px] px-2.5 text-left text-[12.5px] text-muted hover:text-fg focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent">{expanded ? t("threadFamily.showLess") : t("threadFamily.showMore", { count: toggleCount })}</button></div>}
    </div>
  </section>;
}
