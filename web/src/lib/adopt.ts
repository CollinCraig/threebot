import type { ThreadShell } from "./types";

/**
 * The threads a Bot made from a project could take as its main conversation: the project's top-level,
 * unarchived threads in the project's own folder (or a child folder inside it, such as a Scratch project's
 * per-thread folders), newest first. Threads in a separate worktree outside the project folder are excluded.
 */
export function mainThreadChoices(threads: ThreadShell[], projectId: string, workspaceRoot?: string) {
  const strip = (p: string) => p.replace(/[\\/]+$/, "");
  const inProject = (worktreePath: string) => {
    if (workspaceRoot === undefined) return false;
    const wt = strip(worktreePath);
    const root = strip(workspaceRoot);
    if (wt === root) return true;
    if (!wt.startsWith(`${root}/`) && !wt.startsWith(`${root}\\`)) return false;
    const rel = wt.slice(root.length + 1);
    return !rel.split(/[\\/]/).includes("..");
  };
  return threads
    .filter((thread) => thread.projectId === projectId && !thread.archivedAt && (!thread.worktreePath || inProject(thread.worktreePath)) && !thread.lineage?.parentThreadId && !thread.lineage?.sideChat)
    .sort((a, b) => (b.latestUserMessageAt ?? b.updatedAt ?? "").localeCompare(a.latestUserMessageAt ?? a.updatedAt ?? ""));
}
