// Routine Bot handoffs as tools on the Bots' own MCP server ("bot"): routine_handoff_send,
// routine_handoff_list and routine_handoff_reply. Like open_tasks_* and memory_search, they need a
// Bot's own scoped MCP credentials, and the caller is always the Bot that owns `threadId`
// (`context.botFor`), never a caller-supplied sender: one Bot can't send as another, read handoffs it
// isn't part of, or answer a handoff that wasn't sent to it.
import {
  HANDOFF_LIMITS,
  HANDOFF_MODES,
  HANDOFF_ROLES,
  groupMatchesBots,
  listRoutineHandoffs,
  replyRoutineHandoff,
  sendRoutineHandoff,
  type DeliveryOutcome,
  type HandoffBot,
  type HandoffGroup,
  type HandoffStore,
} from "./routine-handoffs.mts";
import type { BotRef, McpAuth } from "./vault-mcp.mts";

type ToolResult = { content: { type: "text"; text: string }[]; isError?: boolean };
type ToolArgs = Record<string, unknown>;

/** The parts of a Bot the handoff tools use. */
export type HandoffBotRecord = {
  slug: string;
  name: string;
  mainThreadId?: string | null;
  environmentId?: string | null;
  activeEnvironmentId?: string | null;
};

export type HandoffAudit = {
  botSlug: string;
  action: string;
  target: string | null;
  status: "ok" | "error";
  details: Record<string, unknown>;
};

const threadIdProp = { type: "string", description: "Your main conversation's T3 thread id (in AGENTS.md, or mainThreadId in .bot/bot.json)." };
const routineIdProp = { type: "string", description: "The id of the routine this run belongs to, from T3's list_scheduled_tasks." };
const keyProp = { type: "string", description: "A stable id for the item this handoff is about, the same every run (for example \"invoice-1042\" or \"pr/418\"). Letters, digits and . _ : / # @ + -." };

/** The handoff tools, listed beside Routine Progress and Open Tasks on the same server. */
export const ROUTINE_HANDOFF_TOOLS = [
  {
    name: "routine_handoff_send",
    title: "Send a routine handoff to another Bot",
    description:
      "From a routine run, ask or update another Bot about one item, without waking it again for evidence it has already seen. "
      + "mode \"wake_if_changed\" (default) delivers the message to the other Bot's main thread only when evidenceRev differs from the last one delivered or recorded for this routine, key and Bot; otherwise it wakes no one and returns the last request and answer. "
      + "\"record_only\" logs an update it can read later with routine_handoff_list, without waking it (use it when no reply is needed). "
      + "\"force_wake\" always delivers: only for an explicit request from the user, due monitoring, or verifying an uncertain write. "
      + "A delivered message starts with what was asked and answered last time and what changed. Never put passwords, keys or tokens in it. For anything outside a routine, use t3_thread_send.",
    inputSchema: {
      type: "object",
      properties: {
        threadId: threadIdProp,
        routineId: routineIdProp,
        toBot: { type: "string", description: "The other Bot's slug (its folder name) or exact name." },
        key: keyProp,
        evidenceRev: { type: "string", description: "A token that changes whenever the evidence behind this request changes: a content hash, an updatedAt time, a version or a last event id. The same evidence must give the same value every run." },
        message: { type: "string", description: `The request or update, at most ${HANDOFF_LIMITS.message} characters. Write it so it stands on its own.` },
        changeSummary: { type: "string", description: `What changed since the last handoff for this item, in one line (at most ${HANDOFF_LIMITS.changeSummary} characters).` },
        mode: { type: "string", enum: [...HANDOFF_MODES], description: "wake_if_changed (default), record_only or force_wake." },
        routineTitle: { type: "string", description: "The routine's name, used only if T3 can't be asked for it." },
      },
      required: ["threadId", "routineId", "toBot", "key", "evidenceRev", "message"],
    },
  },
  {
    name: "routine_handoff_list",
    title: "List routine handoffs",
    description:
      "List routine handoffs you sent or received, newest first: what was asked last, the last answer, the evidence revision, what changed, and counts of wakes, skipped unchanged asks, record-only updates and answers. "
      + "As a sender, check it before asking again; as a recipient, it shows record-only updates that didn't wake you.",
    inputSchema: {
      type: "object",
      properties: {
        threadId: threadIdProp,
        role: { type: "string", enum: [...HANDOFF_ROLES], description: "sender (sent by you), recipient (sent to you) or all (default)." },
        routineId: { type: "string", description: "Only this routine's handoffs." },
        key: { type: "string", description: "Only handoffs about this item key." },
        limit: { type: "number", description: "At most this many (1–200, default 50)." },
        includeEvents: { type: "boolean", description: "Also return each handoff's recent events. Defaults to false." },
      },
      required: ["threadId"],
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: "routine_handoff_reply",
    title: "Record your answer to a routine handoff",
    description:
      "Record your concise answer to a routine handoff sent to you, so the sender's later runs see it instead of asking again. "
      + "Pass the handoffId from the handoff message, or fromBot with routineId and key. Only the Bot a handoff was sent to can answer it. "
      + "This records the answer; it doesn't message the sender.",
    inputSchema: {
      type: "object",
      properties: {
        threadId: threadIdProp,
        handoffId: { type: "string", description: "The handoff id from the message (h_…)." },
        fromBot: { type: "string", description: "The sending Bot's slug or name, when no handoffId is at hand." },
        routineId: { type: "string", description: "With fromBot: the sender's routine id." },
        key: { type: "string", description: "With fromBot: the item key." },
        answer: { type: "string", description: `Your answer in a line or two, at most ${HANDOFF_LIMITS.answer} characters.` },
        evidenceRev: { type: "string", description: "The evidence revision you answered, if not the latest one sent." },
      },
      required: ["threadId", "answer"],
    },
  },
];

const toolJson = (value: unknown, isError = false): ToolResult => ({ content: [{ type: "text", text: JSON.stringify(value) }], ...(isError ? { isError: true } : {}) });
const toolError = (text: string): ToolResult => ({ content: [{ type: "text", text }], isError: true });

/** A Bot by slug, or by its exact name (case-insensitive) when that name is unique. */
export function findHandoffBot<T extends HandoffBotRecord>(bots: readonly T[], ref: string): T | null {
  const wanted = ref.trim();
  if (!wanted) return null;
  const bySlug = bots.find((bot) => bot.slug === wanted.toLowerCase());
  if (bySlug) return bySlug;
  const byName = bots.filter((bot) => bot.name.trim().toLowerCase() === wanted.toLowerCase());
  return byName.length === 1 ? byName[0]! : null;
}

/** A group as a Bot reads it: names next to slugs, the timeline only when asked. */
function view(group: HandoffGroup, names: Map<string, string>, includeEvents = true) {
  const { originInstance: _o, recipientInstance: _r, events, ...rest } = group;
  return {
    ...rest,
    originBotName: names.get(group.originBotSlug) ?? group.originBotSlug,
    recipientBotName: names.get(group.recipientBotSlug) ?? group.recipientBotSlug,
    ...(includeEvents ? { events } : {}),
  };
}

export function createRoutineHandoffTools({
  store,
  listBots,
  instanceOf,
  deliver,
  routineTitle,
  audit = () => {},
  log = (_line: string) => {},
}: {
  store: HandoffStore;
  listBots: () => Promise<HandoffBotRecord[]>;
  /** The Bot's lifecycle id (rotated when a slug is deleted or reused). */
  instanceOf?: (slug: string) => string | undefined;
  /** Post `text` to the recipient's main thread; never throws for a refusal. */
  deliver: (input: { sender: HandoffBotRecord; recipient: HandoffBotRecord; text: string; commandId: string }) => Promise<DeliveryOutcome>;
  /** The routine's title as T3 knows it, or null. */
  routineTitle?: (routineId: string, sender: HandoffBotRecord) => Promise<string | null>;
  audit?: (entry: HandoffAudit) => void;
  log?: (line: string) => void;
}) {
  const identity = (bot: HandoffBotRecord): HandoffBot => {
    const instance = instanceOf?.(bot.slug);
    return { slug: bot.slug, name: bot.name, ...(instance ? { instance } : {}) };
  };

  return async function callRoutineHandoffTool(
    name: string,
    args: ToolArgs = {},
    context: { botFor?: (threadId: unknown) => Promise<BotRef>; auth?: McpAuth } = {},
  ): Promise<ToolResult> {
    try {
      if (!ROUTINE_HANDOFF_TOOLS.some((tool) => tool.name === name)) return toolError(`Unknown tool ${name}`);
      if (!context.botFor) return toolError("Routine handoffs need a Bot's threadId.");
      // Mirror memory_search and open_tasks: refuse the legacy shared bearer and unscoped tokens.
      if (!context.auth || context.auth.legacy || !context.auth.botSlug) {
        return toolError("routine_handoff tools require a Bot's own MCP credentials.");
      }
      const caller = await context.botFor(args.threadId);
      if (caller.slug !== context.auth.botSlug) {
        return toolError("That threadId belongs to another Bot. Use your own main thread id from AGENTS.md.");
      }
      const bots = await listBots();
      const me = bots.find((bot) => bot.slug === caller.slug);
      if (!me) return toolError("This Bot isn't registered with Threebot.");
      const bySlug = new Map(bots.map((bot) => [bot.slug, bot]));
      const names = new Map(bots.map((bot) => [bot.slug, bot.name]));
      const isLive = (group: HandoffGroup) => {
        const origin = bySlug.get(group.originBotSlug);
        const recipient = bySlug.get(group.recipientBotSlug);
        return groupMatchesBots(group, origin ? identity(origin) : null, recipient ? identity(recipient) : null);
      };

      switch (name) {
        case "routine_handoff_send": {
          if (typeof args.toBot !== "string" || !args.toBot.trim()) return toolError("toBot is required: the other Bot's slug or name.");
          const recipient = findHandoffBot(bots, args.toBot);
          if (!recipient) return toolError(`No single Bot is called "${args.toBot.slice(0, 60)}". Use its slug (its folder name).`);
          if (recipient.slug === me.slug) return toolError("A Bot can't hand off to itself. Name another Bot in toBot.");
          if (!recipient.mainThreadId) return toolError(`${recipient.name} has no main conversation to deliver to yet.`);
          const known = typeof args.routineId === "string" && routineTitle
            ? await routineTitle(args.routineId, me).catch(() => null)
            : null;
          const result = await sendRoutineHandoff(
            store,
            { origin: identity(me), recipient: identity(recipient) },
            {
              routineId: args.routineId,
              routineTitle: known ?? args.routineTitle,
              key: args.key,
              evidenceRev: args.evidenceRev,
              message: args.message,
              changeSummary: args.changeSummary,
              mode: args.mode,
            },
            (text, commandId) => deliver({ sender: me, recipient, text, commandId }),
          );
          const details = { handoffId: result.handoff.id, routineId: result.handoff.routineId, key: result.handoff.key, evidenceRev: result.handoff.events.at(-1)?.evidenceRev ?? null, mode: args.mode ?? "wake_if_changed" };
          const ok = result.action !== "not_delivered";
          audit({ botSlug: me.slug, action: `routine.handoff.${result.action}`, target: `→ ${recipient.slug}`, status: ok ? "ok" : "error", details });
          // The recipient's own Activity shows what arrived, including updates that didn't wake it.
          if (result.action === "woke" || result.action === "recorded") {
            audit({ botSlug: recipient.slug, action: `routine.handoff.${result.action === "woke" ? "received" : "recorded"}`, target: `← ${me.slug}`, status: "ok", details });
          }
          // Never log the message, key or evidence into the gateway log.
          log(`routine-handoffs: ${me.slug} → ${recipient.slug}: ${result.action}`);
          const handoff = view(result.handoff, names, false);
          switch (result.action) {
            case "woke":
              return toolJson({ action: "woke", woke: true, priorContextIncluded: result.priorContextIncluded, handoff });
            case "recorded":
              return toolJson({ action: "recorded", woke: false, handoff });
            case "skipped_unchanged":
              return toolJson({
                action: "skipped_unchanged",
                woke: false,
                note: `${recipient.name} already has this evidence (${result.handoff.lastEvidenceRev}); it wasn't woken again.`,
                lastAsked: result.lastAsked,
                lastAskedAt: result.lastAskedAt,
                lastAnswer: result.lastAnswer,
                lastAnsweredAt: result.lastAnsweredAt,
                handoff,
              });
            case "not_delivered":
              return toolJson({
                action: "not_delivered",
                woke: false,
                reason: result.reason,
                error: result.reason === "refused"
                  ? `${recipient.name}'s conversation refused the message (it may be archived or deleted). Nothing was recorded as delivered.`
                  : `Delivery to ${recipient.name} wasn't confirmed. Nothing was recorded as delivered; sending again with the same evidence retries without a duplicate.`,
                handoff,
              }, true);
          }
          return toolError("Unexpected handoff result.");
        }
        case "routine_handoff_list": {
          if (args.includeEvents !== undefined && typeof args.includeEvents !== "boolean") return toolError("includeEvents must be a boolean.");
          const groups = await listRoutineHandoffs(store, me.slug, { role: args.role, routineId: args.routineId, key: args.key, limit: args.limit }, isLive);
          return toolJson({ handoffs: groups.map((group) => view(group, names, args.includeEvents === true)) });
        }
        case "routine_handoff_reply": {
          const answered = await replyRoutineHandoff(
            store,
            identity(me),
            { handoffId: args.handoffId, fromBot: args.fromBot, routineId: args.routineId, key: args.key, answer: args.answer, evidenceRev: args.evidenceRev },
            (ref) => {
              const sender = findHandoffBot(bots, ref);
              return sender ? identity(sender) : null;
            },
            isLive,
          );
          const details = { handoffId: answered.id, routineId: answered.routineId, key: answered.key, evidenceRev: answered.lastAnswerEvidenceRev ?? null };
          audit({ botSlug: me.slug, action: "routine.handoff.answered", target: `→ ${answered.originBotSlug}`, status: "ok", details });
          audit({ botSlug: answered.originBotSlug, action: "routine.handoff.answer", target: `← ${me.slug}`, status: "ok", details });
          log(`routine-handoffs: ${me.slug} answered a handoff from ${answered.originBotSlug}`);
          return toolJson({ answered: true, handoff: view(answered, names, false) });
        }
      }
      return toolError(`Unknown tool ${name}`);
    } catch (error) {
      return toolError(String((error as { message?: unknown } | null | undefined)?.message ?? error));
    }
  };
}
