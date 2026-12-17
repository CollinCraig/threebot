import { useCallback, useEffect, useRef, useState } from "react";
import { RefreshCw } from "lucide-react";
import { api, type SetupStatus } from "../lib/api";
import { shouldCheckT3Health, t3Problem, T3_HEALTH_GRACE_MS, T3_HEALTH_POLL_MS } from "../lib/t3Health";
import { completeT3Setup, useApp } from "../store";
import { Spinner } from "./ui";

/** How often the banner reads the one-click setup's progress while it runs. */
const TASK_POLL_MS = 1_500;

/**
 * One line at the top of the app when T3 Code stops answering after setup: says why (stopped, missing, or no
 * longer accepting Threebot's token) and fixes it in one click with the same setup the first run uses. Shown
 * only after the T3 connection has been down a few seconds and the gateway confirms a T3 problem; a phone
 * that's simply offline keeps the existing offline state instead. Leaves on its own once T3 Code is back.
 */
export function T3HealthBanner({ suppressed = false, graceMs = T3_HEALTH_GRACE_MS, pollMs = T3_HEALTH_POLL_MS, taskPollMs = TASK_POLL_MS }: {
  suppressed?: boolean; graceMs?: number; pollMs?: number; taskPollMs?: number;
}) {
  const needsT3Setup = useApp((s) => s.needsT3Setup);
  const connection = useApp((s) => s.connection);
  const browserOnline = typeof navigator === "undefined" || navigator.onLine !== false;
  const watching = shouldCheckT3Health({ needsT3Setup, connection, browserOnline });
  const [status, setStatus] = useState<SetupStatus | null>(null);
  const [fixing, setFixing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const live = useRef(true);
  useEffect(() => () => { live.current = false; }, []);

  const recovered = useCallback(() => {
    setStatus(null);
    setError(null);
    completeT3Setup();
  }, []);

  useEffect(() => {
    if (!watching) {
      setStatus(null);
      setError(null);
      return;
    }
    let active = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const ask = async () => {
      try {
        const next = await api.setupStatus();
        if (!active) return;
        if (next.t3Health === "ready") { recovered(); return; }
        setStatus(next);
      } catch {
        // The gateway itself didn't answer: that's the app's offline state, not a T3 problem to explain.
        if (active) setStatus(null);
      }
      if (active) timer = setTimeout(() => void ask(), pollMs);
    };
    timer = setTimeout(() => void ask(), graceMs);
    return () => { active = false; clearTimeout(timer); };
  }, [watching, recovered, graceMs, pollMs]);

  const fix = async () => {
    if (fixing) return;
    setFixing(true);
    setError(null);
    try {
      let next = await api.setupT3();
      while (live.current && next.task.state === "running") {
        await new Promise((resolve) => setTimeout(resolve, taskPollMs));
        next = await api.setupStatus();
      }
      if (!live.current) return;
      if (next.task.state === "error") setError(next.task.error ?? "T3 Code didn't start. Try again, or run `t3 serve` on this machine.");
      else if (next.task.warning) setError(next.task.warning);
      else if (next.t3Health === "ready" || next.task.state === "done") recovered();
      else setStatus(next);
    } catch (cause) {
      if (live.current) setError(cause instanceof Error ? cause.message : "Couldn't reach Threebot. Try again.");
    } finally {
      if (live.current) setFixing(false);
    }
  };

  const recheck = async () => {
    setError(null);
    try {
      const next = await api.setupStatus();
      if (next.t3Health === "ready") recovered(); else setStatus(next);
    } catch { /* Still unreachable: keep what's shown. */ }
  };

  const problem = t3Problem(status);
  if (suppressed || !watching || !problem) return null;
  const message = fixing ? status?.task.message ?? "Fixing T3 Code…" : null;
  return (
    <div
      role="status"
      data-t3-health={problem.health}
      className="t3-health-banner flex w-full shrink-0 flex-wrap items-center gap-x-3 gap-y-1.5 border-b border-line bg-sidebar px-3 py-1.5 text-[12.5px] leading-4 text-fg sm:justify-center"
    >
      <div className="flex min-w-0 flex-1 items-center gap-2 sm:flex-initial">
        <span className="size-1.5 shrink-0 rounded-full bg-amber-400" aria-hidden="true" />
        <span className="min-w-0">
          <span className="font-medium">{problem.title}.</span>{" "}
          <span className="text-muted">{message ?? (problem.action ? problem.detail : "Open Threebot on the machine running it to fix this, or run `threebot up` there.")}</span>
        </span>
      </div>
      <div className="flex shrink-0 items-center gap-1.5">
        {problem.action && (
          <button
            type="button"
            onClick={() => void fix()}
            disabled={fixing}
            className="inline-flex h-7 shrink-0 items-center gap-1.5 rounded-full bg-pill px-3 text-[12px] font-medium whitespace-nowrap text-pill-fg transition-opacity hover:opacity-90 disabled:opacity-60"
          >
            {fixing && <Spinner size={12} />}
            {problem.action}
          </button>
        )}
        <button
          type="button"
          onClick={() => void recheck()}
          disabled={fixing}
          aria-label="Check again"
          title="Check again"
          className="grid size-7 shrink-0 place-items-center rounded-full text-muted hover:bg-hover hover:text-fg disabled:opacity-50"
        >
          <RefreshCw size={13} aria-hidden="true" />
        </button>
      </div>
      {error && <p role="alert" className="w-full text-[12px] text-danger sm:text-center">{error}</p>}
    </div>
  );
}
