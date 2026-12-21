// Creating a room's member threads. Each member gets its own ordinary T3 thread in its own
// project, titled `#<room>`, so the Bot's one-to-one conversation is not in the room's context.
import { randomUUID } from "node:crypto";
import { t3CauseHas } from "./t3-transient.mts";
import type { Room, RoomSettings, RoomMember, RoomsStore } from "./rooms.mts";

/** The slice of the T3 client the threads need; a test passes a fake. */
export type RoomRpc = { call(tag: string, payload: object): Promise<unknown> };
export type RoomBot = {
  slug: string;
  name: string;
  projectId: string | null;
  mainThreadId: string | null;
  /** The Bot's own model choice, when it has one. */
  model?: unknown;
};
/** What the app would use for a Bot that has no main thread yet. */
export type LaunchDefaults = { runtimeMode?: string; model?: unknown };

type Projection = { thread?: { runtimeMode?: unknown; modelSelection?: unknown } | null } | null;

/**
 * Reads the Bot's main thread once: a room thread always gets the Bot's own runtime mode (a room
 * never changes what a Bot may do without asking), and its model unless the room pins one.
 * A Bot with no main thread (or an unreadable projection) falls back to the app's defaults.
 */
export async function resolveMemberLaunch({ rpc, bot, settings, defaults }: {
  rpc: RoomRpc;
  bot: RoomBot;
  settings: RoomSettings;
  defaults: LaunchDefaults;
}): Promise<{ runtimeMode: string; modelSelection: unknown }> {
  let projection: Projection = null;
  if (bot.mainThreadId) {
    projection = (await rpc.call("orchestration.getThreadProjection", { threadId: bot.mainThreadId }).catch(() => null)) as Projection;
  }
  const runtimeMode = (typeof projection?.thread?.runtimeMode === "string" && projection.thread.runtimeMode)
    || defaults.runtimeMode
    || "auto";
  const modelSelection = settings.model !== "inherit" && settings.model !== undefined && settings.model !== null
    ? settings.model
    : (projection?.thread?.modelSelection ?? bot.model ?? defaults.model ?? null);
  return { runtimeMode, modelSelection };
}

/** Reserve the same command for route and turn retries. Only publish a confirmed thread. */
export async function launchRoomThread({ rooms, rpc, room, slug, bot, settings, defaults }: {
  rooms: RoomsStore;
  rpc: RoomRpc;
  room: Room;
  slug: string;
  bot: RoomBot;
  settings: RoomSettings;
  defaults: LaunchDefaults;
}): Promise<RoomMember> {
  const member = room.members.find((candidate) => candidate.slug === slug);
  if (member?.threadId) return member;
  const projectId = bot.projectId;
  if (!projectId) throw new Error(`${bot.name} has no T3 project yet`);
  const saved = member?.pendingLaunch;
  const options = saved?.projectId === projectId ? saved : await resolveMemberLaunch({ rpc, bot, settings, defaults });
  const reserved = await rooms.setMember(room.id, slug, (current) => {
    if (current.threadId || current.pendingLaunch?.projectId === projectId) return null;
    return { pendingLaunch: {
      projectId, threadId: randomUUID(), commandId: randomUUID(), title: `#${room.name}`,
      runtimeMode: options.runtimeMode, modelSelection: options.modelSelection,
    } };
  });
  const current = reserved.members.find((candidate) => candidate.slug === slug)!;
  if (current.threadId) return current;
  const launch = current.pendingLaunch!;
  try {
    await rpc.call("orchestration.launchThread", {
      ...launch,
      interactionMode: "default",
      workspaceStrategy: { type: "root" },
    });
  } catch (error) {
    // As in the main-thread provisioner, only a definitive refusal releases the IDs.
    if (t3CauseHas(error, ["OrchestratorCommandPreviouslyRejectedError", "OrchestratorCommandIdConflictError"])) {
      await rooms.setMember(room.id, slug, (latest) =>
        latest.pendingLaunch?.commandId === launch.commandId ? { pendingLaunch: undefined } : null);
    }
    throw error;
  }
  const updated = await rooms.setMember(room.id, slug, (latest) =>
    latest.pendingLaunch?.commandId === launch.commandId
      ? { threadId: launch.threadId, status: "ready", model: launch.modelSelection, runtimeMode: launch.runtimeMode, pendingLaunch: undefined }
      : null);
  return updated.members.find((candidate) => candidate.slug === slug)!;
}
