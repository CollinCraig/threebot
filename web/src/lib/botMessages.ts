import type { TurnItem } from "./types";

export function shortToolName(name: string) {
  return name.split(/__|\./).at(-1) ?? name;
}

function object(value: unknown): Record<string, unknown> | null {
  if (typeof value === "string") {
    try { return object(JSON.parse(value)); } catch { return null; }
  }
  return value !== null && typeof value === "object" && !Array.isArray(value) ? Object.fromEntries(Object.entries(value)) : null;
}

export function resultObject(value: unknown): Record<string, unknown> | null {
  const result = object(value);
  if (!result || result.isError === true || result.error || result._tag === "OrchestratorMcpFailure") return null;
  const structured = object(result.structuredContent);
  if (structured) return structured;
  if (Array.isArray(result.content)) {
    for (const block of result.content) {
      const text = object(block)?.text;
      const decoded = object(text);
      if (decoded) return decoded._tag === "OrchestratorMcpFailure" ? null : decoded;
    }
    return null;
  }
  return result;
}

export type BotDelivery = {
  id: string;
  itemId: string;
  senderThreadId: string;
  recipientThreadId: string;
  text: string;
  at: string;
  runId: string | null;
};

/**
 * A `t3_thread_send` aimed at the thread that made the call, on the same machine: the current chat, never
 * another Bot (#555). An `environmentId` that names another machine (one other than `senderEnvironmentId`)
 * is a different thread there, even with the same id.
 */
export function sendsToSelf(input: unknown, senderThreadId: string | null | undefined, senderEnvironmentId?: string | null): boolean {
  const target = object(input);
  if (!target || !senderThreadId || target.threadId !== senderThreadId) return false;
  const environmentId = typeof target.environmentId === "string" ? target.environmentId.trim() : "";
  return !environmentId || environmentId === "local" || environmentId === senderEnvironmentId;
}

/** T3 marks the message a thread sent itself with its own id as the sender: it isn't from another Bot or thread. */
export function selfSent(item: Pick<TurnItem, "type" | "threadId" | "senderThreadId">): boolean {
  return item.type === "user_message" && typeof item.senderThreadId === "string" && !!item.senderThreadId && item.senderThreadId === item.threadId;
}

/** Only a successful runtime result proves a message was sent. A send to the sender's own thread isn't a Bot delivery. */
export function botDelivery(item: TurnItem, senderEnvironmentId?: string | null): BotDelivery | null {
  if (item.type !== "dynamic_tool" || item.status !== "completed" || shortToolName(String(item.toolName ?? "")) !== "t3_thread_send") return null;
  const input = object(item.input);
  const output = resultObject(item.output);
  if (!input || !output || typeof input.threadId !== "string" || typeof input.message !== "string" || output.threadId !== input.threadId) return null;
  if (sendsToSelf(input, item.threadId, senderEnvironmentId)) return null;
  return {
    id: typeof output.messageId === "string" ? output.messageId : item.id,
    itemId: item.id,
    senderThreadId: item.threadId,
    recipientThreadId: input.threadId,
    text: input.message,
    at: item.completedAt ?? item.updatedAt,
    runId: item.runId,
  };
}

export function stripSender(text: string) {
  return text.replace(/^From [^:\n]{1,80}:\s*/, "");
}

/** The exchange consists of actual Bot messages, never the summaries shown to the user. */
export function botExchange(items: TurnItem[], left: string, right: string): BotDelivery[] {
  // A Bot has no exchange with itself: its own thread is its chat, not a second Bot.
  if (!left || !right || left === right) return [];
  const messages = new Map<string, BotDelivery>();
  const pair = (a: string, b: string) => (a === left && b === right) || (a === right && b === left);
  // Prefer the recipient's message: it retains the dispatch messageId and authoritative timestamp.
  for (const item of items) {
    if (item.type !== "user_message" || typeof item.senderThreadId !== "string" || typeof item.text !== "string" || selfSent(item) || !pair(item.senderThreadId, item.threadId)) continue;
    const id = typeof item.messageId === "string" ? item.messageId : item.id;
    messages.set(id, { id, itemId: item.id, senderThreadId: item.senderThreadId, recipientThreadId: item.threadId, text: stripSender(item.text), at: item.startedAt ?? item.updatedAt, runId: item.runId });
  }
  for (const item of items) {
    const delivery = botDelivery(item);
    if (delivery && pair(delivery.senderThreadId, delivery.recipientThreadId) && !messages.has(delivery.id)) messages.set(delivery.id, { ...delivery, text: stripSender(delivery.text) });
  }
  return [...messages.values()].sort((a, b) => (Date.parse(a.at) || 0) - (Date.parse(b.at) || 0));
}

/** A conservative streak in the available history. A Bot's own summary between sends keeps it going; a human message, a card or an error breaks it. */
export function observedPeerStreak(items: TurnItem[], left: string, right: string): number {
  if (!left || !right || left === right) return 0;
  const ordered = [...items].sort((a, b) => (Date.parse(a.startedAt ?? a.updatedAt) || 0) - (Date.parse(b.startedAt ?? b.updatedAt) || 0) || a.ordinal - b.ordinal);
  const seen = new Set<string>();
  let count = 0;
  for (const item of ordered) {
    const outgoing = botDelivery(item);
    // A message a thread sent itself is neither a peer message nor a human one: it leaves the streak as it is.
    if (selfSent(item)) continue;
    const incoming = item.type === 'user_message' && typeof item.senderThreadId === 'string' && typeof item.text === 'string'
      ? { id: item.messageId || item.id, senderThreadId: item.senderThreadId, recipientThreadId: item.threadId } : null;
    const message = outgoing ?? incoming;
    if (message) {
      if (seen.has(message.id)) continue;
      seen.add(message.id);
      const pair = (message.senderThreadId === left && message.recipientThreadId === right) || (message.senderThreadId === right && message.recipientThreadId === left);
      count = pair ? count + 1 : 0;
    } else if (['user_message', 'approval_request', 'user_input_request', 'error'].includes(item.type)) count = 0;
  }
  return count;
}

/**
 * T3 writes the thread id into the link as it is, not percent-encoded: a delegated task's id already
 * holds `%3A` (`thread:delegated-task:command%3Amcp%3A…`). Decoding it would name a thread T3 doesn't have.
 */
export function parseThreadLink(href: string): { threadId: string; environmentId: string | null } | null {
  const match = /^t3-thread:\/\/(?:v1\/([^\s<>]+)|v2\/([^/\s]+)\/([^\s<>]+))$/.exec(href);
  if (!match) return null;
  try {
    return { threadId: match[3] ?? match[1], environmentId: match[2] ? decodeURIComponent(match[2]) : null };
  } catch { return null; }
}
