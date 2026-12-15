import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import clsx from "clsx";
import { Check, ChevronDown, ListTodo, Pause, Play, X } from "lucide-react";
import { api, type OpenTask } from "../lib/api";
import { shortToolName } from "../lib/botMessages";
import type { TurnItem } from "../lib/types";
import { Pill, Spinner } from "./ui";

export type OpenTasksBarProps = {
  botSlug: string;
  working: boolean;
  offline?: boolean;
  /** Changes whenever an `open_tasks_save` tool call completes in the transcript. */
  saveSignal?: string;
  /** Sends a concise message to the Bot to continue a task. */
  onResume: (prompt: string, task: OpenTask) => Promise<void> | void;
  className?: string;
};

/** Builds a clean, concise message to resume an open task from its next step. */
export function buildResumePrompt(task: Pick<OpenTask, "title" | "nextStep">): string {
  const next = task.nextStep?.trim();
  if (next) return `Continue "${task.title}": ${next}`;
  return `Continue "${task.title}" from where we left off.`;
}

/**
 * Stable signature of completed `open_tasks_save` tool calls in a transcript so `OpenTasksBar`
 * refreshes immediately when the Bot saves a task without refetching on unrelated streaming items.
 */
export function openTasksSaveSignature(items: readonly TurnItem[]): string {
  const hits: string[] = [];
  for (const item of items) {
    if (shortToolName(String(item.toolName ?? "")) !== "open_tasks_save") continue;
    const done = item.status === "completed" || item.status === "succeeded" || Boolean(item.completedAt);
    if (!done) continue;
    hits.push(`${item.id}:${item.completedAt ?? item.updatedAt ?? ""}`);
  }
  return hits.join("|");
}

/** Surface paused tasks first when a turn ends, then active tasks, newest updated first within each. */
function orderForDisplay(tasks: readonly OpenTask[]): OpenTask[] {
  return tasks
    .filter((task) => task.status === "paused" || task.status === "active")
    .sort((a, b) => {
      if (a.status !== b.status) return a.status === "paused" ? -1 : 1;
      const diff = Date.parse(b.updatedAt) - Date.parse(a.updatedAt);
      if (Number.isFinite(diff) && diff !== 0) return diff;
      return a.id.localeCompare(b.id);
    });
}

function StatusBadge({ status }: { status: OpenTask["status"] }) {
  const paused = status === "paused";
  return (
    <span
      data-task-status={status}
      className={clsx(
        "inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium",
        paused
          ? "bg-amber-500/15 text-amber-600 dark:text-amber-400"
          : "bg-pill-soft text-muted",
      )}
    >
      {paused ? <Pause size={10} aria-hidden="true" /> : <ListTodo size={10} aria-hidden="true" />}
      {paused ? "Paused" : "In progress"}
    </span>
  );
}

function TaskRow({
  task,
  busyAction,
  disabled,
  resumeDisabled,
  onResume,
  onDone,
  onDismiss,
}: {
  task: OpenTask;
  busyAction: "resume" | "done" | "dismiss" | null;
  disabled: boolean;
  resumeDisabled: boolean;
  onResume: (task: OpenTask) => void;
  onDone: (task: OpenTask) => void;
  onDismiss: (task: OpenTask) => void;
}) {
  return (
    <div data-open-task-id={task.id} className="flex flex-wrap items-start justify-between gap-2.5">
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-1.5">
          <StatusBadge status={task.status} />
          <span className="min-w-0 truncate text-[13px] font-medium text-fg" title={task.title}>
            {task.title}
          </span>
        </div>
        {task.lastVerified && (
          <p className="mt-0.5 line-clamp-2 text-[12px] leading-snug text-muted">
            <span className="font-medium text-fg/70">Last verified:</span> {task.lastVerified}
          </p>
        )}
        {task.nextStep && (
          <p className="mt-0.5 line-clamp-2 text-[12px] leading-snug text-fg/85">
            <span className="font-medium text-muted">Next:</span> {task.nextStep}
          </p>
        )}
      </div>

      <div className="flex shrink-0 items-center gap-1.5">
        <Pill
          variant="primary"
          disabled={resumeDisabled || disabled}
          aria-busy={busyAction === "resume" || undefined}
          onClick={() => onResume(task)}
          className="h-7 px-2.5 text-[12px]"
        >
          {busyAction === "resume" ? <Spinner size={11} /> : <Play size={11} aria-hidden="true" />}
          Resume
        </Pill>
        <Pill
          variant="soft"
          disabled={disabled}
          aria-busy={busyAction === "done" || undefined}
          onClick={() => onDone(task)}
          className="h-7 px-2.5 text-[12px]"
        >
          {busyAction === "done" ? <Spinner size={11} /> : <Check size={12} aria-hidden="true" />}
          Done
        </Pill>
        <Pill
          variant="ghost"
          disabled={disabled}
          aria-busy={busyAction === "dismiss" || undefined}
          onClick={() => onDismiss(task)}
          className="h-7 px-2 text-[12px] text-muted hover:text-fg"
        >
          {busyAction === "dismiss" ? <Spinner size={11} /> : <X size={12} aria-hidden="true" />}
          Dismiss
        </Pill>
      </div>
    </div>
  );
}

/**
 * Compact, unobtrusive open-tasks strip shown right above the chat composer when the Bot has
 * active or paused multi-step work. Renders nothing when the Bot has no open tasks, collapses
 * cleanly while the Bot is working, and surfaces paused/active tasks when a turn ends.
 */
export function OpenTasksBar({
  botSlug,
  working,
  offline = false,
  saveSignal = "",
  onResume,
  className,
}: OpenTasksBarProps) {
  const [tasks, setTasks] = useState<OpenTask[]>([]);
  const [listExpanded, setListExpanded] = useState(false);
  const [peekWhileWorking, setPeekWhileWorking] = useState(false);
  const [busy, setBusy] = useState<{ id: string; action: "resume" | "done" | "dismiss" } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const inFlight = useRef(false);
  const prevWorking = useRef(working);

  // Reset UI state when switching Bots.
  useEffect(() => {
    setTasks([]);
    setListExpanded(false);
    setPeekWhileWorking(false);
    setBusy(null);
    setError(null);
  }, [botSlug]);

  // Collapse peek state when a new turn starts, and clear it cleanly when the turn finishes.
  useEffect(() => {
    if (working && !prevWorking.current) setPeekWhileWorking(false);
    prevWorking.current = working;
  }, [working]);

  const fetchTasks = useCallback(
    async (signal?: AbortSignal) => {
      if (offline || typeof fetch !== "function") return;
      try {
        const res = await api.openTasks(botSlug, signal);
        if (signal?.aborted) return;
        if (Array.isArray(res?.tasks)) setTasks(orderForDisplay(res.tasks));
      } catch {
        // Older gateways or offline/mocked environments without /open-tasks silently skip.
      }
    },
    [botSlug, offline],
  );

  // Fetch on mount / bot switch, whenever a turn finishes (`!working`), or when `open_tasks_save` completes.
  useEffect(() => {
    if (offline) return;
    const controller = new AbortController();
    void fetchTasks(controller.signal);
    return () => controller.abort();
  }, [botSlug, working, offline, saveSignal, fetchTasks]);

  const openTasks = useMemo(() => orderForDisplay(tasks), [tasks]);

  if (openTasks.length === 0) return null;

  const top = openTasks[0]!;
  const rest = openTasks.slice(1);
  const collapsed = working && !peekWhileWorking;

  const updateStatus = async (task: OpenTask, status: "done" | "cancelled", action: "done" | "dismiss") => {
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy({ id: task.id, action });
    setError(null);
    try {
      const res = await api.updateOpenTask(botSlug, task.id, { status });
      setTasks(orderForDisplay(res.tasks));
    } catch (cause) {
      setError(cause instanceof Error && cause.message ? cause.message : `Couldn't update "${task.title}".`);
    } finally {
      inFlight.current = false;
      setBusy(null);
    }
  };

  const handleResume = async (task: OpenTask) => {
    if (inFlight.current || working || offline) return;
    inFlight.current = true;
    setBusy({ id: task.id, action: "resume" });
    setError(null);
    try {
      const res = await api.updateOpenTask(botSlug, task.id, { status: "active" });
      const updated = res.task ?? { ...task, status: "active" as const };
      setTasks(orderForDisplay(res.tasks));
      await onResume(buildResumePrompt(updated), updated);
    } catch (cause) {
      setError(cause instanceof Error && cause.message ? cause.message : `Couldn't resume "${task.title}".`);
    } finally {
      inFlight.current = false;
      setBusy(null);
    }
  };

  return (
    <div className={clsx("shrink-0 px-5 pb-2", className)}>
      <aside
        role="region"
        aria-label="Open tasks"
        data-open-tasks-bar={collapsed ? "collapsed" : "expanded"}
        className="mx-auto w-full max-w-[820px] rounded-2xl border border-line bg-elevated px-3.5 py-2.5"
      >
        {collapsed ? (
          <div className="flex items-center justify-between gap-2 text-[12.5px]">
            <div className="flex min-w-0 items-center gap-2">
              <StatusBadge status={top.status} />
              <span className="truncate font-medium text-fg" title={top.title}>
                {top.title}
              </span>
              {rest.length > 0 && (
                <span className="shrink-0 text-[11.5px] text-muted">+{rest.length} more</span>
              )}
            </div>
            <button
              type="button"
              onClick={() => setPeekWhileWorking(true)}
              aria-expanded={false}
              className="inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-[11.5px] text-muted hover:bg-hover hover:text-fg"
            >
              Show
              <ChevronDown size={12} aria-hidden="true" />
            </button>
          </div>
        ) : (
          <div className="flex flex-col gap-2">
            <TaskRow
              task={top}
              busyAction={busy?.id === top.id ? busy.action : null}
              disabled={busy !== null}
              resumeDisabled={working || offline}
              onResume={(item) => void handleResume(item)}
              onDone={(item) => void updateStatus(item, "done", "done")}
              onDismiss={(item) => void updateStatus(item, "cancelled", "dismiss")}
            />

            {rest.length > 0 && (
              <>
                {listExpanded && (
                  <div className="flex flex-col gap-2 border-t border-line pt-2" data-open-tasks-extra="">
                    {rest.map((task) => (
                      <TaskRow
                        key={task.id}
                        task={task}
                        busyAction={busy?.id === task.id ? busy.action : null}
                        disabled={busy !== null}
                        resumeDisabled={working || offline}
                        onResume={(item) => void handleResume(item)}
                        onDone={(item) => void updateStatus(item, "done", "done")}
                        onDismiss={(item) => void updateStatus(item, "cancelled", "dismiss")}
                      />
                    ))}
                  </div>
                )}
                <div className="flex items-center justify-between border-t border-line/60 pt-1.5">
                  <button
                    type="button"
                    aria-expanded={listExpanded}
                    onClick={() => setListExpanded((open) => !open)}
                    className="inline-flex items-center gap-1 rounded-md px-1 py-0.5 text-[12px] text-muted hover:text-fg"
                  >
                    <ChevronDown
                      size={13}
                      aria-hidden="true"
                      className={clsx("transition-transform", listExpanded && "rotate-180")}
                    />
                    {listExpanded ? "Show fewer open tasks" : `+${rest.length} more open ${rest.length === 1 ? "task" : "tasks"}`}
                  </button>
                  {working && (
                    <button
                      type="button"
                      onClick={() => setPeekWhileWorking(false)}
                      className="rounded-md px-1.5 py-0.5 text-[11.5px] text-muted hover:text-fg"
                    >
                      Collapse
                    </button>
                  )}
                </div>
              </>
            )}

            {rest.length === 0 && working && (
              <div className="flex justify-end">
                <button
                  type="button"
                  onClick={() => setPeekWhileWorking(false)}
                  className="rounded-md px-1.5 py-0.5 text-[11.5px] text-muted hover:text-fg"
                >
                  Collapse
                </button>
              </div>
            )}

            {error && (
              <p role="alert" className="text-[12px] text-danger">
                {error}
              </p>
            )}
          </div>
        )}
      </aside>
    </div>
  );
}
