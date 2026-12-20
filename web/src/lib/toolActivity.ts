import { useEffect, useState } from "react";

/** The tool activity view and its parser: one optional chunk, loaded only while Settings shows tool activity. */
export type ToolActivity = typeof import("../components/ToolCallGroup");

let loaded: ToolActivity | null = null;
let pending: Promise<ToolActivity> | null = null;

/** The chunk once it has loaded, else null. */
export const loadedToolActivity = (): ToolActivity | null => loaded;

/** Load (once) the tool activity chunk; a failed load (offline, not yet cached) is tried again next call. */
export function loadToolActivity(): Promise<ToolActivity> {
  pending ??= import("../components/ToolCallGroup").then(
    (module) => (loaded = module),
    (error: unknown) => { pending = null; throw error; },
  );
  return pending;
}

/**
 * The tool activity chunk while `enabled`, loading it on first use. Null while it loads or when it
 * can't (offline before it was ever cached): tool rows then stay hidden and load when back online.
 */
export function useToolActivity(enabled: boolean): ToolActivity | null {
  const [module, setModule] = useState(loadedToolActivity);
  const [attempt, setAttempt] = useState(0);
  const active = module ?? loadedToolActivity();
  useEffect(() => {
    if (!enabled || active) return;
    let live = true;
    const retry = () => setAttempt((value) => value + 1);
    loadToolActivity().then(
      (next) => { if (live) setModule(next); },
      () => { if (live) window.addEventListener("online", retry, { once: true }); },
    );
    return () => { live = false; window.removeEventListener("online", retry); };
  }, [enabled, active, attempt]);
  return enabled ? active : null;
}
