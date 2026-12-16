// Routine Bot handoffs: a gateway-owned ledger of structured requests one Bot's routine sends to
// another Bot, grouped by (originating Bot, routine, item key, recipient Bot).
//
// An hourly routine runs in a fresh session each time, so on its own it can't tell that it already
// asked another Bot the same question an hour ago. Every `t3_thread_send` starts a model turn in
// the recipient, and because each run succeeds on its own, the repetition is invisible. The ledger
// remembers, per group, what was asked last, what the answer was, and which evidence revision was
// last delivered. The sender then skips an unchanged ask (`wake_if_changed`) or logs a
// record-only update without waking anyone (`record_only`), and the Routines screen shows all of it.
//
// One JSON file (`<dir>/ledger.json`) inside the gateway's open-tasks state directory, which is
// already kept outside BOTS_ROOT and every adopted Bot folder. Writes are atomic (exclusive temp
// file + rename) and serialized per file; a send is also serialized per group across the T3
// delivery, so two concurrent runs can't both decide "changed" and wake the recipient twice.
// A group only records a new evidence revision as delivered after T3 accepted the message.
import { createHash, randomBytes } from "node:crypto";
import { constants as fsConstants, promises as fs } from "node:fs";
import path from "node:path";
import { redactSecrets } from "../shared/secret-text.mts";
import { withFileLock } from "./file-lock.mts";

export const HANDOFF_MODES = ["wake_if_changed", "record_only", "force_wake"] as const;
export type HandoffMode = (typeof HANDOFF_MODES)[number];
export const HANDOFF_EVENT_KINDS = ["woke", "skipped_unchanged", "record_only", "answered", "failed"] as const;
export type HandoffEventKind = (typeof HANDOFF_EVENT_KINDS)[number];
export const HANDOFF_ROLES = ["sender", "recipient", "all"] as const;
export type HandoffRole = (typeof HANDOFF_ROLES)[number];

/** Limits: small enough that the whole ledger stays a few hundred KB, big enough for a real request. */
export const HANDOFF_LIMITS = {
  key: 120,
  evidenceRev: 128,
  message: 3000,
  changeSummary: 400,
  answer: 2000,
  routineTitle: 160,
  /** Characters of a request or answer an event keeps for the timeline. */
  eventText: 240,
  /** Groups kept in total; the least recently updated go first. */
  maxGroups: 300,
  /** Events kept per group, newest last (a ring). */
  maxEvents: 40,
  maxFileBytes: 4 * 1024 * 1024,
} as const;

const BOT_SLUG = /^[a-z0-9][a-z0-9-]{0,62}$/u;
/** T3's own routine id shape (as routine-progress.mts). */
const ROUTINE_ID = /^[\w:%.-]{1,600}$/u;
const KEY = /^[A-Za-z0-9][A-Za-z0-9._:/#@+-]{0,119}$/u;
const EVIDENCE_REV = /^[A-Za-z0-9][A-Za-z0-9._:/+=@#-]{0,127}$/u;
const HANDOFF_ID = /^h_[a-f0-9]{20}$/u;
const INSTANCE = /^[a-z0-9][a-z0-9_-]{0,63}$/u;
/** Control characters other than tab and newline. */
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u;
const NOFOLLOW = fsConstants.O_NOFOLLOW ?? 0;

export type HandoffEvent = {
  at: string;
  kind: HandoffEventKind;
  evidenceRev?: string;
  /** A short preview: the request, the update, the answer, or why delivery failed. */
  text?: string;
  changeSummary?: string;
};

export type HandoffCounts = Record<HandoffEventKind, number>;

export type HandoffGroup = {
  id: string;
  originBotSlug: string;
  recipientBotSlug: string;
  /** Lifecycle ids of the two Bots when the group was made: a deleted and recreated slug never inherits it. */
  originInstance?: string;
  recipientInstance?: string;
  routineId: string;
  routineTitle?: string;
  key: string;
  /** The last request that woke the recipient, and when. */
  lastAsked?: string;
  lastAskedAt?: string;
  /** The last record-only update, and when. */
  lastRecorded?: string;
  lastRecordedAt?: string;
  /** The recipient's last recorded answer, when, and which evidence it answered. */
  lastAnswer?: string;
  lastAnsweredAt?: string;
  lastAnswerEvidenceRev?: string;
  /** The evidence revision last delivered (woke) or recorded (record_only). Never a failed send's. */
  lastEvidenceRev?: string;
  lastChangeSummary?: string;
  lastWokeAt?: string;
  lastUpdatedAt: string;
  /** Why the last wake attempt wasn't delivered, until a later one is. */
  lastFailure?: { at: string; evidenceRev: string; reason: "refused" | "unconfirmed" };
  counts: HandoffCounts;
  events: HandoffEvent[];
  createdAt: string;
};

type LedgerFile = { version: 1; groups: HandoffGroup[] };

export class HandoffValidationError extends Error {
  readonly status = 400 as const;
  constructor(message: string) {
    super(message);
    this.name = "HandoffValidationError";
  }
}

export class HandoffNotFoundError extends Error {
  readonly status = 404 as const;
  constructor(message: string) {
    super(message);
    this.name = "HandoffNotFoundError";
  }
}

// ---------- validation ----------

function requireString(value: unknown, label: string): string {
  if (typeof value !== "string") throw new HandoffValidationError(`${label} is required.`);
  return value;
}

export function safeHandoffBotSlug(value: unknown, label = "Bot slug"): string {
  if (typeof value !== "string" || !BOT_SLUG.test(value)) throw new HandoffValidationError(`Invalid ${label}.`);
  return value;
}

export function safeHandoffRoutineId(value: unknown): string {
  if (typeof value !== "string" || !ROUTINE_ID.test(value)) {
    throw new HandoffValidationError("routineId must be the routine's id from list_scheduled_tasks.");
  }
  return value;
}

export function safeHandoffKey(value: unknown): string {
  const raw = requireString(value, "key").trim();
  if (!KEY.test(raw)) {
    throw new HandoffValidationError(`key must be 1–${HANDOFF_LIMITS.key} characters: letters, digits and . _ : / # @ + - (for example "invoice-1042" or "pr/418").`);
  }
  assertNoSecret(raw, "key");
  return raw;
}

export function safeEvidenceRev(value: unknown): string {
  const raw = requireString(value, "evidenceRev").trim();
  if (!EVIDENCE_REV.test(raw)) {
    throw new HandoffValidationError(`evidenceRev must be 1–${HANDOFF_LIMITS.evidenceRev} characters (a hash, version, ISO time or id): letters, digits and . _ : / + = @ # -.`);
  }
  assertNoSecret(raw, "evidenceRev");
  return raw;
}

export function safeHandoffId(value: unknown): string {
  if (typeof value !== "string" || !HANDOFF_ID.test(value.trim())) throw new HandoffValidationError("Invalid handoffId.");
  return value.trim();
}

export function safeHandoffMode(value: unknown): HandoffMode {
  if (value === undefined || value === null || value === "") return "wake_if_changed";
  if (typeof value === "string" && (HANDOFF_MODES as readonly string[]).includes(value)) return value as HandoffMode;
  throw new HandoffValidationError(`mode must be one of ${HANDOFF_MODES.join(", ")}.`);
}

export function safeHandoffRole(value: unknown): HandoffRole {
  if (value === undefined || value === null || value === "") return "all";
  if (typeof value === "string" && (HANDOFF_ROLES as readonly string[]).includes(value)) return value as HandoffRole;
  throw new HandoffValidationError(`role must be one of ${HANDOFF_ROLES.join(", ")}.`);
}

function assertNoSecret(value: string, label: string): void {
  if (redactSecrets(value).redacted) {
    throw new HandoffValidationError(`${label} looks like it contains a password, key or token. Keep secrets in the Vault, never in a handoff.`);
  }
}

/** Plain text: no control characters besides newlines and tabs, trimmed, bounded, never a secret. */
export function safeHandoffText(value: unknown, label: string, max: number, { multiline = true, required = true } = {}): string {
  if (value === undefined || value === null) {
    if (required) throw new HandoffValidationError(`${label} is required.`);
    return "";
  }
  if (typeof value !== "string") throw new HandoffValidationError(`${label} must be a string.`);
  if (CONTROL.test(value)) throw new HandoffValidationError(`${label} contains a control character. Send plain text only.`);
  let text = value.replace(/\r\n?/gu, "\n");
  text = multiline ? text.replace(/[ \t]+\n/gu, "\n").replace(/\n{3,}/gu, "\n\n").trim() : text.replace(/\s+/gu, " ").trim();
  if (required && !text) throw new HandoffValidationError(`${label} is required.`);
  if (text.length > max) throw new HandoffValidationError(`${label} is ${text.length} characters; the limit is ${max}. Keep it concise.`);
  assertNoSecret(text, label);
  return text;
}

/** The stable id of a group: the same four parts always name the same group. */
export function handoffGroupId(originBotSlug: string, routineId: string, key: string, recipientBotSlug: string): string {
  const digest = createHash("sha256").update(JSON.stringify([originBotSlug, routineId, key, recipientBotSlug])).digest("hex");
  return `h_${digest.slice(0, 20)}`;
}

/**
 * The T3 command id for one wake. Retrying a send whose delivery wasn't confirmed reuses it, so T3
 * (which keeps one receipt per command id) never delivers the same wake twice; a delivered wake
 * bumps the count, so the next one is a new command.
 */
export function handoffCommandId(groupId: string, evidenceRev: string, wokeCount: number, text: string): string {
  const hex = createHash("sha256").update(JSON.stringify(["routine-handoff", groupId, evidenceRev, wokeCount, text])).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-${((parseInt(hex[16]!, 16) & 0x3) | 0x8).toString(16)}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

function preview(text: string, max: number = HANDOFF_LIMITS.eventText): string {
  const flat = text.replace(/\s+/gu, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1).trimEnd()}…` : flat;
}

function emptyCounts(): HandoffCounts {
  return { woke: 0, skipped_unchanged: 0, record_only: 0, answered: 0, failed: 0 };
}

// ---------- stored-shape checks (lenient reads: a malformed group is dropped, never trusted) ----------

const isIso = (value: unknown): value is string => typeof value === "string" && value.length <= 40 && Number.isFinite(Date.parse(value));
const optionalText = (value: unknown, max: number): string | undefined =>
  typeof value === "string" && value.length <= max && !CONTROL.test(value) ? value : undefined;

function cleanStoredGroup(raw: unknown): HandoffGroup | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const g = raw as Record<string, unknown>;
  if (typeof g.id !== "string" || !HANDOFF_ID.test(g.id)) return null;
  if (typeof g.originBotSlug !== "string" || !BOT_SLUG.test(g.originBotSlug)) return null;
  if (typeof g.recipientBotSlug !== "string" || !BOT_SLUG.test(g.recipientBotSlug)) return null;
  if (typeof g.routineId !== "string" || !ROUTINE_ID.test(g.routineId)) return null;
  if (typeof g.key !== "string" || !KEY.test(g.key)) return null;
  if (g.id !== handoffGroupId(g.originBotSlug, g.routineId, g.key, g.recipientBotSlug)) return null;
  if (!isIso(g.createdAt) || !isIso(g.lastUpdatedAt)) return null;
  const counts = emptyCounts();
  if (g.counts && typeof g.counts === "object") {
    for (const kind of HANDOFF_EVENT_KINDS) {
      const n = (g.counts as Record<string, unknown>)[kind];
      if (typeof n === "number" && Number.isSafeInteger(n) && n >= 0) counts[kind] = n;
    }
  }
  const events: HandoffEvent[] = [];
  if (Array.isArray(g.events)) {
    for (const item of g.events.slice(-HANDOFF_LIMITS.maxEvents)) {
      if (!item || typeof item !== "object") continue;
      const e = item as Record<string, unknown>;
      if (!isIso(e.at) || typeof e.kind !== "string" || !(HANDOFF_EVENT_KINDS as readonly string[]).includes(e.kind)) continue;
      const event: HandoffEvent = { at: e.at, kind: e.kind as HandoffEventKind };
      const rev = typeof e.evidenceRev === "string" && EVIDENCE_REV.test(e.evidenceRev) ? e.evidenceRev : undefined;
      if (rev) event.evidenceRev = rev;
      const text = optionalText(e.text, HANDOFF_LIMITS.eventText);
      if (text) event.text = text;
      const change = optionalText(e.changeSummary, HANDOFF_LIMITS.changeSummary);
      if (change) event.changeSummary = change;
      events.push(event);
    }
  }
  const group: HandoffGroup = {
    id: g.id,
    originBotSlug: g.originBotSlug,
    recipientBotSlug: g.recipientBotSlug,
    routineId: g.routineId,
    key: g.key,
    lastUpdatedAt: g.lastUpdatedAt,
    createdAt: g.createdAt,
    counts,
    events,
  };
  if (typeof g.originInstance === "string" && INSTANCE.test(g.originInstance)) group.originInstance = g.originInstance;
  if (typeof g.recipientInstance === "string" && INSTANCE.test(g.recipientInstance)) group.recipientInstance = g.recipientInstance;
  const title = optionalText(g.routineTitle, HANDOFF_LIMITS.routineTitle);
  if (title) group.routineTitle = title;
  const texts: [keyof HandoffGroup, number][] = [
    ["lastAsked", HANDOFF_LIMITS.message],
    ["lastRecorded", HANDOFF_LIMITS.message],
    ["lastAnswer", HANDOFF_LIMITS.answer],
    ["lastChangeSummary", HANDOFF_LIMITS.changeSummary],
  ];
  for (const [field, max] of texts) {
    const value = optionalText(g[field], max);
    if (value !== undefined) (group as Record<string, unknown>)[field] = value;
  }
  for (const field of ["lastAskedAt", "lastRecordedAt", "lastAnsweredAt", "lastWokeAt"] as const) {
    if (isIso(g[field])) group[field] = g[field] as string;
  }
  for (const field of ["lastEvidenceRev", "lastAnswerEvidenceRev"] as const) {
    const value = g[field];
    if (typeof value === "string" && EVIDENCE_REV.test(value)) group[field] = value;
  }
  const failure = g.lastFailure as Record<string, unknown> | undefined;
  if (failure && isIso(failure.at) && typeof failure.evidenceRev === "string" && EVIDENCE_REV.test(failure.evidenceRev)
    && (failure.reason === "refused" || failure.reason === "unconfirmed")) {
    group.lastFailure = { at: failure.at, evidenceRev: failure.evidenceRev, reason: failure.reason };
  }
  return group;
}

// ---------- the store ----------

export type HandoffStore = ReturnType<typeof createRoutineHandoffStore>;

/**
 * The ledger file under `dir`. `dir` must be gateway-owned (see `resolveRoutineHandoffsDir`): never
 * inside BOTS_ROOT or a Bot's folder, where a Bot could rewrite its own history.
 */
export function createRoutineHandoffStore({
  dir,
  now = () => Date.now(),
  log = (_line: string) => {},
}: {
  dir: string;
  now?: () => number;
  log?: (line: string) => void;
}) {
  const resolvedDir = path.resolve(dir);
  const file = path.join(resolvedDir, "ledger.json");

  /** Monotonic ISO times, so two events in the same millisecond still sort in the order they happened. */
  let lastStamp = 0;
  function stamp(): string {
    const at = Math.max(now(), lastStamp + 1);
    lastStamp = at;
    return new Date(at).toISOString();
  }

  async function readRaw(): Promise<{ kind: "ok" | "missing"; groups: HandoffGroup[] } | { kind: "unreadable"; reason: string }> {
    const dirStat = await fs.lstat(resolvedDir).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    if (!dirStat) return { kind: "missing", groups: [] };
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) throw new Error("The routine handoffs folder isn't a regular directory.");
    let fh: fs.FileHandle;
    try {
      if (NOFOLLOW === 0) {
        const stat = await fs.lstat(file);
        if (stat.isSymbolicLink() || !stat.isFile()) throw new Error("The routine handoffs ledger isn't a regular file.");
      }
      fh = await fs.open(file, fsConstants.O_RDONLY | NOFOLLOW);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT") return { kind: "missing", groups: [] };
      if (code === "ELOOP") throw new Error("The routine handoffs ledger isn't a regular file.");
      throw error;
    }
    let text: string;
    try {
      const stat = await fh.stat();
      if (!stat.isFile()) throw new Error("The routine handoffs ledger isn't a regular file.");
      if (stat.size > HANDOFF_LIMITS.maxFileBytes) return { kind: "unreadable", reason: "too large" };
      text = await fh.readFile("utf8");
    } finally {
      await fh.close().catch(() => {});
    }
    if (Buffer.byteLength(text, "utf8") > HANDOFF_LIMITS.maxFileBytes) return { kind: "unreadable", reason: "too large" };
    let parsed: unknown;
    try { parsed = JSON.parse(text); } catch { return { kind: "unreadable", reason: "invalid JSON" }; }
    const obj = parsed as Partial<LedgerFile> | null;
    if (!obj || typeof obj !== "object" || obj.version !== 1 || !Array.isArray(obj.groups)) return { kind: "unreadable", reason: "unrecognized structure" };
    const seen = new Set<string>();
    const groups: HandoffGroup[] = [];
    for (const raw of obj.groups) {
      const group = cleanStoredGroup(raw);
      if (!group || seen.has(group.id)) continue;
      seen.add(group.id);
      groups.push(group);
    }
    return { kind: "ok", groups };
  }

  async function writeRaw(groups: HandoffGroup[]): Promise<void> {
    // Bounded: the least recently updated groups go first.
    const kept = [...groups].sort((a, b) => Date.parse(b.lastUpdatedAt) - Date.parse(a.lastUpdatedAt)).slice(0, HANDOFF_LIMITS.maxGroups);
    const text = `${JSON.stringify({ version: 1, groups: kept } satisfies LedgerFile)}\n`;
    if (Buffer.byteLength(text, "utf8") > HANDOFF_LIMITS.maxFileBytes) throw new Error("The routine handoffs ledger is full.");
    await fs.mkdir(resolvedDir, { recursive: true, mode: 0o700 });
    const dirStat = await fs.lstat(resolvedDir);
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) throw new Error("The routine handoffs folder isn't a regular directory.");
    const target = await fs.lstat(file).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    if (target && (target.isSymbolicLink() || !target.isFile())) throw new Error("The routine handoffs ledger isn't a regular file.");
    const temporary = `${file}.${randomBytes(8).toString("hex")}.tmp`;
    try {
      const fh = await fs.open(temporary, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | NOFOLLOW, 0o600);
      try {
        await fh.writeFile(text, "utf8");
        await fh.sync().catch(() => {});
      } finally {
        await fh.close().catch(() => {});
      }
      for (let attempt = 1; ; attempt++) {
        try {
          await fs.rename(temporary, file);
          break;
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code;
          if (process.platform !== "win32" || attempt >= 10 || !["EPERM", "EACCES", "EBUSY"].includes(code ?? "")) throw error;
          await new Promise((resolve) => setTimeout(resolve, 20 * attempt));
        }
      }
    } finally {
      await fs.rm(temporary, { force: true }).catch(() => {});
    }
  }

  /** Every group (lenient: a missing, corrupt or oversized ledger reads as empty). */
  async function all(): Promise<HandoffGroup[]> {
    const read = await readRaw();
    return read.kind === "unreadable" ? [] : read.groups;
  }

  /**
   * Read-modify-write under the ledger's lock. A corrupt ledger is moved aside (never silently
   * overwritten) and the ledger starts over, so one bad write can't disable handoffs for good.
   */
  async function mutate<T>(change: (groups: HandoffGroup[]) => { groups: HandoffGroup[]; result: T } | null): Promise<T | null> {
    return withFileLock(file, async () => {
      const read = await readRaw();
      let groups: HandoffGroup[] = [];
      if (read.kind === "unreadable") {
        const aside = `${file}.corrupt-${Date.now()}`;
        await fs.rename(file, aside).catch(() => {});
        log(`routine-handoffs: the ledger was unreadable (${read.reason}); moved it aside and started a new one`);
      } else {
        groups = read.groups;
      }
      const next = change(groups);
      if (!next) return null;
      await writeRaw(next.groups);
      return next.result;
    });
  }

  /** One group's decision and delivery run one at a time, so two runs can't both wake for the same evidence. */
  function withGroupLock<T>(groupId: string, work: () => Promise<T>): Promise<T> {
    return withFileLock(`${file}#${groupId}`, work);
  }

  function pushEvent(group: HandoffGroup, event: HandoffEvent): void {
    group.events = [...group.events, event].slice(-HANDOFF_LIMITS.maxEvents);
    group.counts = { ...group.counts, [event.kind]: (group.counts[event.kind] ?? 0) + 1 };
    group.lastUpdatedAt = event.at;
  }

  /** Remove every group a Bot is part of (it was deleted). Returns how many were removed. */
  async function forgetBot(slug: string): Promise<number> {
    const safe = safeHandoffBotSlug(slug);
    const removed = await mutate((groups) => {
      const kept = groups.filter((group) => group.originBotSlug !== safe && group.recipientBotSlug !== safe);
      return kept.length === groups.length ? null : { groups: kept, result: groups.length - kept.length };
    });
    return removed ?? 0;
  }

  return { file, dir: resolvedDir, all, mutate, withGroupLock, pushEvent, stamp, forgetBot };
}

// ---------- operations ----------

/** A Bot as a handoff sees it: who it is, and which incarnation of the slug. */
export type HandoffBot = { slug: string; name: string; instance?: string };

/** Whether a stored group still belongs to the Bots that hold these slugs now. */
export function groupMatchesBots(group: HandoffGroup, origin: HandoffBot | null | undefined, recipient: HandoffBot | null | undefined): boolean {
  if (!origin || !recipient) return false;
  if (group.originInstance && origin.instance && group.originInstance !== origin.instance) return false;
  if (group.recipientInstance && recipient.instance && group.recipientInstance !== recipient.instance) return false;
  return true;
}

export type DeliveryOutcome = { state: "sent" } | { state: "refused" | "unconfirmed"; error?: string };

export type SendHandoffInput = {
  routineId: unknown;
  routineTitle?: unknown;
  key: unknown;
  evidenceRev: unknown;
  message: unknown;
  changeSummary?: unknown;
  mode?: unknown;
};

export type SendHandoffResult =
  | { action: "recorded"; woke: false; handoff: HandoffGroup }
  | { action: "skipped_unchanged"; woke: false; lastAsked: string | null; lastAskedAt: string | null; lastAnswer: string | null; lastAnsweredAt: string | null; handoff: HandoffGroup }
  | { action: "woke"; woke: true; priorContextIncluded: boolean; handoff: HandoffGroup }
  | { action: "not_delivered"; woke: false; reason: "refused" | "unconfirmed"; handoff: HandoffGroup };

function newGroup(id: string, origin: HandoffBot, recipient: HandoffBot, routineId: string, key: string, at: string): HandoffGroup {
  return {
    id,
    originBotSlug: origin.slug,
    recipientBotSlug: recipient.slug,
    ...(origin.instance ? { originInstance: origin.instance } : {}),
    ...(recipient.instance ? { recipientInstance: recipient.instance } : {}),
    routineId,
    key,
    lastUpdatedAt: at,
    counts: emptyCounts(),
    events: [],
    createdAt: at,
  };
}

const formatAt = (iso: string) => iso.replace(/\.\d{3}Z$/u, "Z").replace("T", " ");

/**
 * The compact block a woken recipient reads before the request: who asked, from which routine and
 * item, what was asked and answered last time, what changed, and how to record its answer.
 */
export function buildPriorContext({
  origin,
  routineId,
  routineTitle,
  key,
  evidenceRev,
  changeSummary,
  previous,
  handoffId,
}: {
  origin: HandoffBot;
  routineId: string;
  routineTitle?: string;
  key: string;
  evidenceRev: string;
  changeSummary?: string;
  previous: HandoffGroup | null;
  handoffId: string;
}): string {
  const routine = routineTitle ? `"${preview(routineTitle, HANDOFF_LIMITS.routineTitle)}" (${routineId})` : routineId;
  const lines = [
    "[Routine handoff]",
    `- From: ${origin.name} (${origin.slug}) · routine ${routine} · key ${key}`,
    `- Evidence: ${evidenceRev}${previous?.lastEvidenceRev && previous.lastEvidenceRev !== evidenceRev ? ` (last time: ${previous.lastEvidenceRev})` : ""}`,
  ];
  if (previous?.lastAsked && previous.lastAskedAt) lines.push(`- Asked last time (${formatAt(previous.lastAskedAt)}): ${preview(previous.lastAsked, 400)}`);
  else lines.push("- Asked last time: nothing (first request for this item).");
  if (previous?.lastRecorded && previous.lastRecordedAt && (!previous.lastAskedAt || previous.lastRecordedAt > previous.lastAskedAt)) {
    lines.push(`- Recorded since, without waking you (${formatAt(previous.lastRecordedAt)}): ${preview(previous.lastRecorded, 300)}`);
  }
  if (previous?.lastAnswer && previous.lastAnsweredAt) lines.push(`- Your previous answer (${formatAt(previous.lastAnsweredAt)}): ${preview(previous.lastAnswer, 400)}`);
  else if (previous?.lastAsked) lines.push("- Your previous answer: none recorded.");
  lines.push(`- What changed: ${changeSummary ? preview(changeSummary, HANDOFF_LIMITS.changeSummary) : previous ? "not stated." : "new request."}`);
  lines.push(`- Handoff id: ${handoffId}. When you've handled it, record a one-line answer with routine_handoff_reply (handoffId "${handoffId}") so later runs can see it instead of asking again.`);
  lines.push("[/Routine handoff]");
  return lines.join("\n");
}

/**
 * Send (or record, or skip) one routine handoff. `deliver` posts the text to the recipient's main
 * thread with the given command id and reports whether T3 accepted it; only an accepted delivery
 * records the new evidence revision, so a failed or unconfirmed one is retried by a later run.
 */
export async function sendRoutineHandoff(
  store: HandoffStore,
  { origin, recipient }: { origin: HandoffBot; recipient: HandoffBot },
  input: SendHandoffInput,
  deliver: (text: string, commandId: string) => Promise<DeliveryOutcome>,
): Promise<SendHandoffResult> {
  const originSlug = safeHandoffBotSlug(origin.slug, "sender");
  const recipientSlug = safeHandoffBotSlug(recipient.slug, "recipient");
  if (originSlug === recipientSlug) throw new HandoffValidationError("A Bot can't hand off to itself. Name another Bot in toBot.");
  const routineId = safeHandoffRoutineId(input.routineId);
  const key = safeHandoffKey(input.key);
  const evidenceRev = safeEvidenceRev(input.evidenceRev);
  const mode = safeHandoffMode(input.mode);
  const message = safeHandoffText(input.message, "message", HANDOFF_LIMITS.message);
  const changeSummary = safeHandoffText(input.changeSummary, "changeSummary", HANDOFF_LIMITS.changeSummary, { multiline: false, required: false }) || undefined;
  const routineTitle = safeHandoffText(input.routineTitle, "routineTitle", HANDOFF_LIMITS.routineTitle, { multiline: false, required: false }) || undefined;
  const id = handoffGroupId(originSlug, routineId, key, recipientSlug);

  return store.withGroupLock(id, async () => {
    const stored = (await store.all()).find((group) => group.id === id) ?? null;
    // A group left by an earlier Bot with one of these slugs is not this pair's history.
    const current = stored && groupMatchesBots(stored, origin, recipient) ? stored : null;
    const base = () => {
      const at = store.stamp();
      const group = current ? structuredClone(current) : newGroup(id, origin, recipient, routineId, key, at);
      if (origin.instance && !group.originInstance) group.originInstance = origin.instance;
      if (recipient.instance && !group.recipientInstance) group.recipientInstance = recipient.instance;
      if (routineTitle) group.routineTitle = routineTitle;
      return { group, at };
    };
    const commit = async (group: HandoffGroup) => {
      await store.mutate((groups) => ({ groups: [...groups.filter((entry) => entry.id !== id), group], result: true }));
      return group;
    };

    if (mode === "record_only") {
      const { group, at } = base();
      group.lastRecorded = message;
      group.lastRecordedAt = at;
      group.lastEvidenceRev = evidenceRev;
      if (changeSummary) group.lastChangeSummary = changeSummary;
      store.pushEvent(group, { at, kind: "record_only", evidenceRev, text: preview(message), ...(changeSummary ? { changeSummary } : {}) });
      return { action: "recorded", woke: false, handoff: await commit(group) };
    }

    if (mode === "wake_if_changed" && current?.lastEvidenceRev === evidenceRev) {
      const { group, at } = base();
      store.pushEvent(group, { at, kind: "skipped_unchanged", evidenceRev, ...(changeSummary ? { changeSummary } : {}) });
      const handoff = await commit(group);
      return {
        action: "skipped_unchanged",
        woke: false,
        lastAsked: handoff.lastAsked ?? null,
        lastAskedAt: handoff.lastAskedAt ?? null,
        lastAnswer: handoff.lastAnswer ?? null,
        lastAnsweredAt: handoff.lastAnsweredAt ?? null,
        handoff,
      };
    }

    const context = buildPriorContext({ origin, routineId, routineTitle: routineTitle ?? current?.routineTitle, key, evidenceRev, changeSummary, previous: current, handoffId: id });
    const text = `From ${origin.name}: ${message}\n\n${context}`;
    const commandId = handoffCommandId(id, evidenceRev, current?.counts.woke ?? 0, text);
    let outcome: DeliveryOutcome;
    try {
      outcome = await deliver(text, commandId);
    } catch (error) {
      outcome = { state: "unconfirmed", error: error instanceof Error ? error.message : String(error) };
    }
    const { group, at } = base();
    if (outcome.state === "sent") {
      group.lastAsked = message;
      group.lastAskedAt = at;
      group.lastEvidenceRev = evidenceRev;
      if (changeSummary) group.lastChangeSummary = changeSummary;
      else delete group.lastChangeSummary;
      group.lastWokeAt = at;
      delete group.lastFailure;
      store.pushEvent(group, { at, kind: "woke", evidenceRev, text: preview(message), ...(changeSummary ? { changeSummary } : {}) });
      return { action: "woke", woke: true, priorContextIncluded: Boolean(current?.lastAsked || current?.lastAnswer || current?.lastRecorded), handoff: await commit(group) };
    }
    // Not delivered: the evidence revision stays what it was, so the next run sends again.
    group.lastFailure = { at, evidenceRev, reason: outcome.state };
    store.pushEvent(group, { at, kind: "failed", evidenceRev, text: preview(outcome.state === "refused" ? "T3 refused the message." : "Delivery wasn't confirmed.") });
    return { action: "not_delivered", woke: false, reason: outcome.state, handoff: await commit(group) };
  });
}

export type ReplyHandoffInput = {
  handoffId?: unknown;
  fromBot?: unknown;
  routineId?: unknown;
  key?: unknown;
  answer: unknown;
  evidenceRev?: unknown;
};

/**
 * Record the recipient's answer. Only the group's recipient may answer: anyone else (the sender
 * included) gets the same "not found" as for a group that doesn't exist, so ids can't be probed.
 */
export async function replyRoutineHandoff(
  store: HandoffStore,
  recipient: HandoffBot,
  input: ReplyHandoffInput,
  resolveSender: (fromBot: string) => HandoffBot | null,
  isLive: (group: HandoffGroup) => boolean = () => true,
): Promise<HandoffGroup> {
  const recipientSlug = safeHandoffBotSlug(recipient.slug, "recipient");
  const answer = safeHandoffText(input.answer, "answer", HANDOFF_LIMITS.answer);
  const evidenceRev = input.evidenceRev === undefined || input.evidenceRev === null || input.evidenceRev === "" ? undefined : safeEvidenceRev(input.evidenceRev);
  let id: string;
  if (input.handoffId !== undefined && input.handoffId !== null && input.handoffId !== "") {
    id = safeHandoffId(input.handoffId);
  } else {
    if (typeof input.fromBot !== "string" || !input.fromBot.trim()) throw new HandoffValidationError("Pass handoffId, or fromBot with routineId and key.");
    const sender = resolveSender(input.fromBot.trim());
    if (!sender) throw new HandoffNotFoundError(`No Bot named "${preview(input.fromBot, 60)}".`);
    id = handoffGroupId(sender.slug, safeHandoffRoutineId(input.routineId), safeHandoffKey(input.key), recipientSlug);
  }
  return store.withGroupLock(id, async () => {
    const updated = await store.mutate((groups) => {
      const found = groups.find((group) => group.id === id);
      if (!found || found.recipientBotSlug !== recipientSlug || !isLive(found)) return null;
      if (found.recipientInstance && recipient.instance && found.recipientInstance !== recipient.instance) return null;
      const group = structuredClone(found);
      const at = store.stamp();
      group.lastAnswer = answer;
      group.lastAnsweredAt = at;
      const answered = evidenceRev ?? group.lastEvidenceRev;
      if (answered) group.lastAnswerEvidenceRev = answered;
      store.pushEvent(group, { at, kind: "answered", ...(answered ? { evidenceRev: answered } : {}), text: preview(answer) });
      return { groups: [...groups.filter((entry) => entry.id !== id), group], result: group };
    });
    if (!updated) throw new HandoffNotFoundError("No handoff sent to you matches that. Check routine_handoff_list with role \"recipient\".");
    return updated;
  });
}

export type ListHandoffsFilter = { role?: unknown; routineId?: unknown; key?: unknown; limit?: unknown };

/** Groups involving `botSlug` (as sender, recipient or either), newest first. */
export async function listRoutineHandoffs(
  store: HandoffStore,
  botSlug: string,
  filter: ListHandoffsFilter,
  isLive: (group: HandoffGroup) => boolean = () => true,
): Promise<HandoffGroup[]> {
  const slug = safeHandoffBotSlug(botSlug);
  const role = safeHandoffRole(filter.role);
  const routineId = filter.routineId === undefined || filter.routineId === null || filter.routineId === "" ? null : safeHandoffRoutineId(filter.routineId);
  const key = filter.key === undefined || filter.key === null || filter.key === "" ? null : safeHandoffKey(filter.key);
  const limit = filter.limit === undefined ? 50 : Number(filter.limit);
  if (!Number.isInteger(limit) || limit < 1 || limit > 200) throw new HandoffValidationError("limit must be a whole number from 1 to 200.");
  return (await store.all())
    .filter((group) =>
      (role === "sender" ? group.originBotSlug === slug : role === "recipient" ? group.recipientBotSlug === slug : group.originBotSlug === slug || group.recipientBotSlug === slug)
      && (!routineId || group.routineId === routineId)
      && (!key || group.key === key)
      && isLive(group))
    .sort((a, b) => Date.parse(b.lastUpdatedAt) - Date.parse(a.lastUpdatedAt))
    .slice(0, limit);
}

/** Groups for one routine (any sender), newest first. */
export async function routineHandoffsFor(store: HandoffStore, routineId: string, isLive: (group: HandoffGroup) => boolean = () => true): Promise<HandoffGroup[]> {
  const id = safeHandoffRoutineId(routineId);
  return (await store.all())
    .filter((group) => group.routineId === id && isLive(group))
    .sort((a, b) => Date.parse(b.lastUpdatedAt) - Date.parse(a.lastUpdatedAt));
}
