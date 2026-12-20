import { useEffect, useState } from "react";
import { installChunkRetry } from "./chunkRetry";

installChunkRetry();

/** The tool activity view and its parser: one optional chunk, loaded only while Settings shows tool activity. */
export type ToolActivity = typeof import("../components/ToolCallGroup");

export type ToolActivityState = {
  module: ToolActivity | null;
  /** True while enabled and the chunk has neither settled nor exceeded the first-paint wait budget. */
  pending: boolean;
};

/**
 * Maximum time an already-loaded transcript waits for the optional tool-activity chunk before
 * falling back to painting messages. Cached/fast loads resolve well within this window so tool
 * rows paint together with zero flash, while a stalled response never hides local history.
 */
export const TOOL_ACTIVITY_PAINT_WAIT_MS = 1200;

let loaded: ToolActivity | null = null;
let pending: Promise<ToolActivity> | null = null;

/** The chunk once it has loaded, else null. */
export const loadedToolActivity = (): ToolActivity | null => loaded;

// Kept separate from the `.then()` cleanup below so Vite's CSS preload helper wraps only the
// dynamic import, never swallowing `pending = null` or reconnect retries if CSS preload fails.
const importToolActivityChunk = () => import("../components/ToolCallGroup");

/** Load (once) the tool activity chunk; a failed load is retried immediately if `online` fired in flight, or on the next call. */
export function loadToolActivity(): Promise<ToolActivity> {
  if (loaded) return Promise.resolve(loaded);
  if (pending) return pending;
  let reconnected = false;
  const onOnline = () => { reconnected = true; };
  if (typeof window !== "undefined") window.addEventListener("online", onOnline);
  const clear = () => { if (typeof window !== "undefined") window.removeEventListener("online", onOnline); };
  pending = importToolActivityChunk().then(
    (module) => { clear(); return (loaded = module); },
    (error: unknown) => {
      clear();
      pending = null;
      if (reconnected) return loadToolActivity();
      throw error;
    },
  );
  return pending;
}

/**
 * The tool activity chunk while `enabled`, loading it on first use. Subscribes to `online` before
 * starting the import so a reconnect during an in-flight failure always retries; while offline or
 * stalled beyond `TOOL_ACTIVITY_PAINT_WAIT_MS` before the chunk is cached, `pending` clears so the
 * chat renders its messages without tool rows, and restores to `true` while a reconnect retry runs
 * so a newly opened conversation waits cleanly.
 */
export function useToolActivity(enabled: boolean): ToolActivityState {
  const [module, setModule] = useState(loadedToolActivity);
  const [failed, setFailed] = useState(false);
  const [timedOut, setTimedOut] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const active = module ?? loadedToolActivity();

  useEffect(() => {
    if (!enabled) {
      setFailed(false);
      setTimedOut(false);
      return;
    }
    if (active) return;
    let live = true;
    let settled = false;
    let onlineDuringLoad = false;
    const waitTimer = window.setTimeout(() => {
      if (live && !settled) setTimedOut(true);
    }, TOOL_ACTIVITY_PAINT_WAIT_MS);
    const onOnline = () => {
      if (!live) return;
      if (settled) {
        setFailed(false);
        setTimedOut(false);
        setAttempt((value) => value + 1);
      } else {
        onlineDuringLoad = true;
      }
    };
    window.addEventListener("online", onOnline);
    loadToolActivity().then(
      (next) => {
        settled = true;
        window.clearTimeout(waitTimer);
        if (live) {
          setModule(next);
          setFailed(false);
          setTimedOut(false);
        }
      },
      () => {
        settled = true;
        window.clearTimeout(waitTimer);
        if (!live) return;
        if (onlineDuringLoad) {
          onlineDuringLoad = false;
          setFailed(false);
          setTimedOut(false);
          setAttempt((value) => value + 1);
        } else {
          setFailed(true);
        }
      },
    );
    return () => {
      live = false;
      window.clearTimeout(waitTimer);
      window.removeEventListener("online", onOnline);
    };
  }, [enabled, active, attempt]);

  return {
    module: enabled ? active : null,
    pending: enabled && !active && !failed && !timedOut,
  };
}
