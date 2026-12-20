import { useEffect, useState } from "react";

/** The tool activity view and its parser: one optional chunk, loaded only while Settings shows tool activity. */
export type ToolActivity = typeof import("../components/ToolCallGroup");

export type ToolActivityState = {
  module: ToolActivity | null;
  /** True while enabled and the chunk has neither resolved nor failed its current attempt. */
  pending: boolean;
};

const TOOL_ITEM_TYPES = new Set([
  "file_change",
  "dynamic_tool",
  "tool_call",
  "mcp_tool_call",
  "command_execution",
  "file_search",
  "web_search",
]);

/** Whether a thread's items include any tool/command items that can produce grouped tool rows. */
export const hasToolActivityItems = (items: readonly { type: string }[]) =>
  items.some((item) => TOOL_ITEM_TYPES.has(item.type));

let loaded: ToolActivity | null = null;
let pending: Promise<ToolActivity> | null = null;

/** The chunk once it has loaded, else null. */
export const loadedToolActivity = (): ToolActivity | null => loaded;

/** Load (once) the tool activity chunk; a failed load is retried immediately if `online` fired in flight, or on the next call. */
export function loadToolActivity(): Promise<ToolActivity> {
  if (loaded) return Promise.resolve(loaded);
  if (pending) return pending;
  let reconnected = false;
  const onOnline = () => { reconnected = true; };
  if (typeof window !== "undefined") window.addEventListener("online", onOnline);
  const clear = () => { if (typeof window !== "undefined") window.removeEventListener("online", onOnline); };
  pending = import("../components/ToolCallGroup").then(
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
 * starting the import so a reconnect during an in-flight failure always retries; while offline before
 * the chunk was ever cached, `pending` clears so the chat renders its messages without tool rows.
 */
export function useToolActivity(enabled: boolean): ToolActivityState {
  const [module, setModule] = useState(loadedToolActivity);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const active = module ?? loadedToolActivity();

  useEffect(() => {
    if (!enabled) { setFailed(false); return; }
    if (active) return;
    let live = true;
    let settled = false;
    let onlineDuringLoad = false;
    const onOnline = () => {
      if (!live) return;
      if (settled) setAttempt((value) => value + 1);
      else onlineDuringLoad = true;
    };
    window.addEventListener("online", onOnline);
    loadToolActivity().then(
      (next) => {
        settled = true;
        if (live) {
          setModule(next);
          setFailed(false);
        }
      },
      () => {
        settled = true;
        if (!live) return;
        if (onlineDuringLoad) {
          onlineDuringLoad = false;
          setAttempt((value) => value + 1);
        } else {
          setFailed(true);
        }
      },
    );
    return () => {
      live = false;
      window.removeEventListener("online", onOnline);
    };
  }, [enabled, active, attempt]);

  return {
    module: enabled ? active : null,
    pending: enabled && !active && !failed,
  };
}
