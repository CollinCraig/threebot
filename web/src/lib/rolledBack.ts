// Its own module, with no runtime imports, so the Mac quick compose bridge and its tests share it.
import type { Run } from "./types.ts";

/** Rolled-back turns stay in T3's history but are no longer part of the conversation. */
export function withoutRolledBack<T extends { runId: string | null }>(items: T[], runs: Record<string, Run> | undefined): T[] {
  if (!runs) return items;
  const hidden = new Set(Object.values(runs).flatMap((run) => (run.status === "rolled_back" ? [run.id] : [])));
  return hidden.size ? items.filter((item) => !item.runId || !hidden.has(item.runId)) : items;
}
