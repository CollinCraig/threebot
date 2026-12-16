// Routine Bot handoffs as the app reads them (see server/routine-handoffs.mts): what one Bot's routine
// asked another Bot about an item, the last answer, which evidence was last delivered, and every
// wake, skipped unchanged ask, record-only update and answer across runs.
import { useEffect, useState } from "react";

export type HandoffEventKind = "woke" | "skipped_unchanged" | "record_only" | "answered" | "failed";

export type HandoffEvent = {
  at: string;
  kind: HandoffEventKind;
  evidenceRev?: string;
  text?: string;
  changeSummary?: string;
};

export type RoutineHandoff = {
  id: string;
  originBotSlug: string;
  recipientBotSlug: string;
  routineId: string;
  routineTitle?: string;
  key: string;
  lastAsked?: string;
  lastAskedAt?: string;
  lastRecorded?: string;
  lastRecordedAt?: string;
  lastAnswer?: string;
  lastAnsweredAt?: string;
  lastAnswerEvidenceRev?: string;
  lastEvidenceRev?: string;
  lastChangeSummary?: string;
  lastWokeAt?: string;
  lastUpdatedAt: string;
  lastFailure?: { at: string; evidenceRev: string; reason: "refused" | "unconfirmed" };
  counts: Record<HandoffEventKind, number>;
  events: HandoffEvent[];
  createdAt: string;
};

/** A Bot as the handoff route describes it: enough to draw and link it. */
export type HandoffBotInfo = {
  slug: string;
  name: string;
  color?: string;
  shape?: string;
  material?: string;
  avatarImage?: string;
  avatarPetdex?: string;
  avatarAnimation?: string;
  mainThreadId?: string | null;
  environmentId?: string;
};

export type RoutineHandoffRead = { handoffs: RoutineHandoff[]; bots: Record<string, HandoffBotInfo> };

const EVENT_KINDS: readonly HandoffEventKind[] = ["woke", "skipped_unchanged", "record_only", "answered", "failed"];
const str = (value: unknown): value is string => typeof value === "string";

function cleanHandoff(raw: unknown): RoutineHandoff | null {
  if (!raw || typeof raw !== "object") return null;
  const g = raw as Record<string, unknown>;
  if (!str(g.id) || !str(g.originBotSlug) || !str(g.recipientBotSlug) || !str(g.routineId) || !str(g.key) || !str(g.lastUpdatedAt)) return null;
  const counts = Object.fromEntries(EVENT_KINDS.map((kind) => {
    const n = (g.counts as Record<string, unknown> | undefined)?.[kind];
    return [kind, typeof n === "number" && n >= 0 ? n : 0];
  })) as Record<HandoffEventKind, number>;
  const events = Array.isArray(g.events)
    ? g.events.filter((event): event is HandoffEvent => !!event && typeof event === "object" && str((event as HandoffEvent).at) && EVENT_KINDS.includes((event as HandoffEvent).kind))
    : [];
  return { ...(g as unknown as RoutineHandoff), counts, events };
}

/**
 * One routine's handoffs (`routineId`), or the ones a Bot sent or received (`bot`). An older gateway
 * without the route answers 404: that reads as no handoffs, never as an error.
 */
export async function readRoutineHandoffs(query: { routineId?: string; bot?: string }, signal?: AbortSignal): Promise<RoutineHandoffRead> {
  const params = new URLSearchParams();
  if (query.routineId) params.set("routineId", query.routineId);
  if (query.bot) params.set("bot", query.bot);
  const response = await fetch(`/api/routine-handoffs?${params}`, { signal, cache: "no-store" });
  if (response.status === 404) return { handoffs: [], bots: {} };
  const body = await response.json().catch(() => null) as { handoffs?: unknown; bots?: unknown; error?: unknown } | null;
  if (!response.ok || !body || !Array.isArray(body.handoffs)) throw new Error(str(body?.error) ? body.error : "Couldn't load routine handoffs.");
  return {
    handoffs: body.handoffs.map(cleanHandoff).filter((handoff): handoff is RoutineHandoff => !!handoff),
    bots: body.bots && typeof body.bots === "object" ? body.bots as Record<string, HandoffBotInfo> : {},
  };
}

export type HandoffsState = { data: RoutineHandoffRead | null; loading: boolean; failed: boolean; reload: () => void };

/** Handoffs for a query, refetched when `refreshKey` changes (a new run) or on `reload()`. */
export function useRoutineHandoffs(query: { routineId?: string; bot?: string } | null, refreshKey = ""): HandoffsState {
  const [data, setData] = useState<RoutineHandoffRead | null>(null);
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);
  const [revision, setRevision] = useState(0);
  const routineId = query?.routineId;
  const bot = query?.bot;
  useEffect(() => { setData(null); }, [routineId, bot]);
  useEffect(() => {
    if (!routineId && !bot) return;
    const controller = new AbortController();
    setLoading(true);
    readRoutineHandoffs({ routineId, bot }, controller.signal)
      .then((result) => { if (!controller.signal.aborted) { setData(result); setFailed(false); } })
      .catch(() => { if (!controller.signal.aborted) setFailed(true); })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [routineId, bot, refreshKey, revision]);
  return { data, loading, failed, reload: () => setRevision((value) => value + 1) };
}

/** A routine row's badge: how many items it hands off, and how many wakes it saved across runs. */
export function routineHandoffSummary(handoffs: readonly RoutineHandoff[], routineId: string, originBotSlug: string) {
  const own = handoffs.filter((handoff) => handoff.routineId === routineId && handoff.originBotSlug === originBotSlug);
  return {
    groups: own.length,
    skipped: own.reduce((sum, handoff) => sum + handoff.counts.skipped_unchanged + handoff.counts.record_only, 0),
    waiting: own.filter((handoff) => handoff.lastAsked && (!handoff.lastAnsweredAt || (handoff.lastAskedAt ?? "") > handoff.lastAnsweredAt)).length,
    failed: own.filter((handoff) => handoff.lastFailure).length,
  };
}

/** Where a group stands now, newest fact first. */
export function handoffStatus(handoff: RoutineHandoff): "failed" | "answered" | "waiting" | "recorded" {
  if (handoff.lastFailure) return "failed";
  if (handoff.lastAnsweredAt && (!handoff.lastAskedAt || handoff.lastAnsweredAt >= handoff.lastAskedAt)) return "answered";
  if (handoff.lastAskedAt) return "waiting";
  return "recorded";
}

/** The DOM id of a group's card, so a link can bring it into view. */
export const handoffAnchor = (id: string) => `routine-handoff-${id}`;
