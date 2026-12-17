// The Day-1 quickstart's rules, kept apart from its card and dialog so they're easy to test. A new install
// sees one small checklist at the foot of the Bot list (connect T3 Code and an AI account, meet a first Bot,
// give it a first routine) until it's done or dismissed. The routine step is one click: a ready-made
// routine is created for the Bot, posting in its chat, and run once right away so the user sees it work.
// Established installs never see it: more than two Bots, the first Bot older than two weeks, or a routine of
// the user's own already, and it stays away.
import { isLocalBot, routineInput, type RoutineInput } from "./routines";
import type { Bot, ScheduledTask, ThreadShell } from "./types";
import { hasOwnRoutine } from "./valueSignals";

export const QUICKSTART_DISMISSED_KEY = "threebot:quickstart-dismissed";
/** An install whose first Bot is older than this isn't new: no checklist there. */
export const QUICKSTART_FRESH_MS = 14 * 24 * 60 * 60 * 1000;
/** More Bots than this and the user has found their way: no checklist. */
export const QUICKSTART_MAX_BOTS = 2;

export function quickstartDismissed(): boolean {
  try { return localStorage.getItem(QUICKSTART_DISMISSED_KEY) === "1"; } catch { return false; }
}
export function dismissQuickstart() {
  try { localStorage.setItem(QUICKSTART_DISMISSED_KEY, "1"); } catch { /* Private mode: it may show again. */ }
}

export type QuickstartStepId = "connect" | "bot" | "routine";
export type QuickstartStep = { id: QuickstartStepId; label: string; done: boolean };

/** The user's own Bots: hidden ones and archived copies don't count. */
const ownBots = (bots: Record<string, Bot>) => Object.values(bots).filter((bot) => !bot.hidden);

export function quickstartSteps({ connected, bots, tasks }: { connected: boolean; bots: Record<string, Bot>; tasks: readonly ScheduledTask[] }): QuickstartStep[] {
  return [
    { id: "connect", label: "Connect T3 Code and an AI account", done: connected },
    { id: "bot", label: "Meet your first Bot", done: ownBots(bots).length > 0 },
    { id: "routine", label: "Give it a daily routine", done: hasOwnRoutine(bots, tasks) },
  ];
}

/**
 * Whether the checklist shows. Waits for the routine list so it never flashes on a returning user, and stays
 * away for good once every step is done, once dismissed, or on an install that isn't new.
 */
export function quickstartVisible({ bots, tasks, tasksLoaded, dismissed, now = Date.now() }: {
  bots: Record<string, Bot>; tasks: readonly ScheduledTask[]; tasksLoaded: boolean; dismissed: boolean; now?: number;
}): boolean {
  if (dismissed) return false;
  const list = ownBots(bots);
  if (list.length > QUICKSTART_MAX_BOTS) return false;
  if (list.length > 0 && !tasksLoaded) return false;
  const oldest = Math.min(...list.map((bot) => Date.parse(bot.createdAt)).filter(Number.isFinite));
  if (Number.isFinite(oldest) && now - oldest > QUICKSTART_FRESH_MS) return false;
  return !hasOwnRoutine(bots, tasks);
}

// ---------- the starter routines ----------

export type StarterRoutine = {
  id: "morning-briefing" | "news-digest" | "weekly-review";
  title: string;
  blurb: string;
  /** 0 is Sunday; none means every day. */
  weekdays?: number[];
  timeOfDay: string;
  /** Asks for a topic, which the prompt then names. */
  topic?: { label: string; placeholder: string; fallback: string };
  prompt: (topic: string) => string;
};

export const STARTER_ROUTINES: readonly StarterRoutine[] = [
  {
    id: "morning-briefing",
    title: "Morning briefing",
    blurb: "A short plan for your day, every weekday morning.",
    weekdays: [1, 2, 3, 4, 5],
    timeOfDay: "08:00",
    prompt: () => [
      "Write my short morning briefing.",
      "Start with today's date. Then list anything I asked you to remember or follow up on (check your memory and our recent conversation). Then suggest three priorities for today and ask me what my top one is.",
      "Keep it under 150 words. If we haven't talked yet, say hello, tell me in two lines what you can do for me each morning, and ask what I'm working on.",
    ].join("\n\n"),
  },
  {
    id: "news-digest",
    title: "Daily news digest",
    blurb: "The day's top stories on a topic you pick.",
    timeOfDay: "08:30",
    topic: { label: "Topic", placeholder: "AI and technology", fallback: "AI and technology" },
    prompt: (topic) => [
      `Search the web for the five most important news stories about ${topic} from the last 24 hours.`,
      "Give one line per story with its source link, most important first, then one sentence on what it means for me.",
      "Keep it under 200 words. If you can't search the web, say so and tell me how to turn it on.",
    ].join("\n\n"),
  },
  {
    id: "weekly-review",
    title: "Weekly review",
    blurb: "Wrap up the week and plan the next, every Friday.",
    weekdays: [5],
    timeOfDay: "16:00",
    prompt: () => [
      "Help me wrap up the week.",
      "Summarize what we worked on together this week, what's still open, and anything I said I'd do. Then suggest three priorities for next week.",
      "Keep it under 200 words. If we haven't talked much yet, ask me three short questions about my week instead.",
    ].join("\n\n"),
  },
];
export const starterRoutineById = (id: string): StarterRoutine => STARTER_ROUTINES.find((routine) => routine.id === id) ?? STARTER_ROUTINES[0];

/** A Bot a starter routine can go to: it has a project and a chat on this machine. Primary Bots first. */
export function routineReadyBots(bots: Record<string, Bot>, machines?: Parameters<typeof isLocalBot>[1]): Bot[] {
  return ownBots(bots)
    .filter((bot) => !!bot.projectId && !!bot.mainThreadId && isLocalBot(bot, machines))
    .sort((a, b) => Number(b.primary) - Number(a.primary));
}

const RUNTIME_MODES = new Set<RoutineInput["runtimeMode"]>(["approval-required", "auto-accept-edits", "full-access", "auto"]);

/**
 * The routine to save: on, posting in the Bot's chat, on the Bot's chat model and with the same autonomy as
 * its chat (a new routine otherwise waits for approval on every step, which would stall a first run).
 */
export function starterRoutineInput({ starter, bot, thread, timeOfDay, topic, commandId }: {
  starter: StarterRoutine; bot: Bot; thread: ThreadShell | undefined; timeOfDay: string; topic: string; commandId: string;
}): RoutineInput {
  const subject = topic.trim().slice(0, 120) || starter.topic?.fallback || "";
  const title = starter.topic && subject !== starter.topic.fallback ? `${starter.title}: ${subject}` : starter.title;
  const schedule = { type: "fixed_time" as const, timeOfDay, ...(starter.weekdays ? { weekdays: starter.weekdays } : {}) };
  const input = routineInput({ bot, title, prompt: starter.prompt(subject), schedule, commandId });
  const mode = thread?.runtimeMode as RoutineInput["runtimeMode"] | undefined;
  return { ...input, enabled: true, runtimeMode: mode && RUNTIME_MODES.has(mode) ? mode : "auto" };
}
