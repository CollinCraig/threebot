/**
 * The Mac app's menu bar quick compose hands a draft to this page, which sends it exactly as its
 * own composer would (the Bot's main conversation, the outbox while offline, the backup model).
 *
 * The app runs a script in this signed-in page that dispatches a cancelable
 * `threebot:quick-compose` CustomEvent whose detail is `{ action, slug, text, messageId, token, reply }`.
 * The listener cancels it (so the app knows the page understands it) and calls `reply` once with
 * `{ ok: true }` or `{ ok: false, reason, message? }`. A DOM event grants no access to native code,
 * and nothing here does more than the page's own composer already can.
 *
 * `messageId` is the app's id for one draft: it stays the same when the app asks again after an
 * answer it never got, and becomes the message's command id, so T3's receipt for it keeps a retry
 * from delivering twice. The page also joins a retry to a send still in flight under that id, and
 * answers one it already delivered without sending again. Those ids, and the one T3 took in place
 * of an id it refused, live in this tab's sessionStorage, so a reload between the app's tries
 * cannot make a third id for the same draft.
 *
 * While the popover is open the app also asks to `watch` one Bot: the page keeps that Bot's main
 * conversation subscribed and answers with its recent messages and every Bot's live status, either
 * at once when anything changed since the version the app last saw, or when something does (a long
 * poll). The app's `token` names its open popover (`<launch>-<sequence>`, the sequence only
 * grows); `unwatch`, silence past the lease, a sign-out or leaving the page lets the subscription
 * go, so a closed popover costs the page nothing, and no closed opening can take a lease again.
 * A send may carry the same token: once its opening is closed it stops waiting for sign-in and
 * nothing more goes out for it, neither the draft nor a replacement for an id T3 refused.
 * Only text the page already shows leaves it, and only to the app's script, which checks the
 * page's origin first. A send the page could only queue (offline) answers `queued`, not done.
 */
import { withoutRolledBack } from "./rolledBack.ts";
import type { Run } from "./types.ts";

export const QUICK_COMPOSE_EVENT = "threebot:quick-compose";
/** Same ceiling as the Mac app (QuickComposeMessage.maxCharacters). */
export const MAX_QUICK_COMPOSE_TEXT = 32_000;
/** Bounded wait while a cold start is still settling sign-in. */
export const QUICK_COMPOSE_BOOT_WAIT_MS = 4_000;
const MAX_MESSAGE = 160;
/** A live Bot's slug, as BotLink.isShareable allows it. */
const SLUG = /^[A-Za-z0-9][A-Za-z0-9_-]{0,199}$/;
/** The app's message id: a UUID, or anything as plain and as short. */
const MESSAGE_ID = /^[A-Za-z0-9][A-Za-z0-9-]{7,63}$/;
/** Ids remembered for retries whose first answer was lost: delivered ones and replacements. */
const ID_LIMIT = 64;
/** This tab's record of those ids, which outlives a reload. Ids only, never a draft's text. */
export const QUICK_COMPOSE_IDS_KEY = "threebot.quickCompose.ids";
/** How long a watch waits for a change before answering `unchanged`. Under the app's 30 s script timeout. */
export const QUICK_COMPOSE_WATCH_WAIT_MS = 20_000;
/** A watch's subscription outlives its last answer by this much, so the app's next ask finds it warm. */
export const QUICK_COMPOSE_LEASE_MS = 15_000;
/** Changes are gathered this long before answering, so a streaming reply arrives in steps, not per token. */
export const QUICK_COMPOSE_SETTLE_MS = 120;
/** The newest messages a watch carries, and the most text each one does. */
export const QUICK_COMPOSE_HISTORY_LIMIT = 40;
export const QUICK_COMPOSE_HISTORY_TEXT = 4_000;
/** Open popovers at once: one per Mac app, with room for a restart whose old lease has not expired. */
const LEASE_LIMIT = 4;
const VERSION = /^[0-9a-z]{0,16}$/;
/** A watch token: the app launch's id, then this opening's sequence number. */
const TOKEN = /^([A-Za-z0-9]{8,40})-(\d{1,12})$/;

export type QuickComposeAuth = "unknown" | "loading" | "access" | "password" | "error" | "ready";
/** `{ ok: true }`, or `{ ok: false, reason, message? }` (QuickComposeOutcome.parse in the Mac app). */
export type QuickComposeReply = { ok: boolean; queued?: true; reason?: "signedOut" | "unknownBot" | "notReady" | "failed" | "closed"; message?: string };
export type QuickComposeRequest =
  | { action: "send"; slug: string; text: string; messageId?: string; token?: string }
  | { action: "open"; slug: string }
  | { action: "watch"; slug: string; since: string; token: string }
  | { action: "unwatch"; token: string };

/** One chat bubble as the popover shows it: what the person wrote, or what the Bot answered. */
export type QuickComposeMessage = { id: string; role: "user" | "bot"; text: string; at: string; streaming?: true; attachments?: number };
/** A Bot's live state for the switcher: `status` is the page's botStatus, `color` a #rrggbb fill. */
export type QuickComposePresence = { slug: string; status: string; color?: string };
/** A watch's answer: the Bot's recent chat and every Bot's presence, or `unchanged` since `version`. */
export type QuickComposeWatchReply =
  | { ok: true; version: string; unchanged: true }
  | { ok: true; version: string; slug: string; loaded: boolean; failed: boolean; more: boolean; online: boolean; messages: QuickComposeMessage[]; presence: QuickComposePresence[] };

/** The turn items a conversation holds, as far as the popover reads them. */
export type QuickComposeItem = { id: string; type: string; ordinal: number; [field: string]: unknown };
/** A Bot's main conversation in the store, or null when it has none yet. Turns of runs that are
 * `rolled_back` (reverted) leave, as they leave the chat (Chat.tsx). */
export type QuickComposeConversation = { items: readonly QuickComposeItem[]; runs?: Record<string, Run>; loaded: boolean; loadError?: boolean; hasMore?: boolean };

type StoreState = { auth: QuickComposeAuth; bots: Record<string, unknown> };
export type QuickComposeStore<S extends StoreState = StoreState> = {
  getState(): S;
  subscribe(listener: (state: S) => void): () => void;
};

export type QuickComposeOptions<S extends StoreState = StoreState> = {
  store: QuickComposeStore<S>;
  /** Sends as the composer does. `replace` hears a new id when T3 refused `messageId` outright. */
  send: (slug: string, text: string, messageId: string | undefined, replace: (id: string) => void, beforeDispatch: () => void) => Promise<unknown>;
  open: (url: string) => boolean;
  /** The Bot's main conversation key, or null when it has none this page can stream. */
  threadKey?: (state: S, slug: string) => string | null;
  /** Keeps a conversation streaming until the returned function runs. */
  watch?: (key: string) => () => void;
  /** The Bot's main conversation as the store holds it. */
  conversation?: (state: S, slug: string) => QuickComposeConversation | null;
  /** Every listed Bot's live status and color, in any order. */
  presence?: (state: S) => QuickComposePresence[];
  /** The page reaches its gateway; false while offline or its socket is closed. */
  online?: (state: S) => boolean;
  /** A message id still waiting in the outbox (sent while offline) rather than delivered. */
  queued?: (messageId: string) => boolean;
  win?: Window;
  bootWaitMs?: number;
  watchWaitMs?: number;
  leaseMs?: number;
  settleMs?: number;
};

/** The request in an event's detail, or null when anything about it is off. */
export function parseQuickComposeRequest(detail: unknown): QuickComposeRequest | null {
  if (!detail || typeof detail !== "object") return null;
  const record = detail as Record<string, unknown>;
  if (record.action === "unwatch") return typeof record.token === "string" && TOKEN.test(record.token) ? { action: "unwatch", token: record.token } : null;
  if (typeof record.slug !== "string" || !SLUG.test(record.slug)) return null;
  if (record.action === "open") return { action: "open", slug: record.slug };
  if (record.action === "watch") {
    if (typeof record.token !== "string" || !TOKEN.test(record.token)) return null;
    const since = record.since ?? "";
    if (typeof since !== "string" || !VERSION.test(since)) return null;
    return { action: "watch", slug: record.slug, since, token: record.token };
  }
  if (record.action !== "send" || typeof record.text !== "string" || record.text.length > MAX_QUICK_COMPOSE_TEXT) return null;
  // Absent or empty from an app before message ids; anything else must look like one.
  const id = record.messageId;
  if (id !== undefined && id !== "" && (typeof id !== "string" || !MESSAGE_ID.test(id))) return null;
  // The opening it was sent from: absent or empty for none, and nothing but a token otherwise.
  const token = record.token;
  if (token !== undefined && token !== "" && (typeof token !== "string" || !TOKEN.test(token))) return null;
  const text = record.text.trim();
  if (!text) return null;
  return { action: "send", slug: record.slug, text, ...(typeof id === "string" && id ? { messageId: id } : {}), ...(typeof token === "string" && token ? { token } : {}) };
}

/** At most QUICK_COMPOSE_HISTORY_TEXT UTF-16 units with the ellipsis, never half an emoji. */
export function clipHistoryText(text: string): string {
  if (text.length <= QUICK_COMPOSE_HISTORY_TEXT) return text;
  let end = QUICK_COMPOSE_HISTORY_TEXT - 1;
  const last = text.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  return `${text.slice(0, end).trimEnd()}\u2026`;
}
const clip = clipHistoryText;

/**
 * The person's own messages and the Bot's answers, oldest first, newest `limit` only. Messages
 * another thread, a routine or the server sent are left out (the full chat shows them as cards),
 * and so are the attachment links T3 inlines. `more` says older messages were left out.
 */
export function historyMessages(items: readonly QuickComposeItem[], limit = QUICK_COMPOSE_HISTORY_LIMIT): { messages: QuickComposeMessage[]; more: boolean } {
  const sorted = [...items].sort((a, b) => a.ordinal - b.ordinal);
  const messages: QuickComposeMessage[] = [];
  for (const item of sorted) {
    const attachments = Array.isArray(item.attachments) ? item.attachments.length : 0;
    const at = typeof item.startedAt === "string" && item.startedAt ? item.startedAt : typeof item.updatedAt === "string" ? item.updatedAt : "";
    if (item.type === "user_message") {
      if (item.createdBy === "agent" || item.creationSource === "server" || item.senderThreadId || item.linkedSender
        || item.scheduledTaskId || typeof item.idleCompaction === "string") continue;
      const text = String(item.text ?? "").replace(/!\[[^\]]*\]\(t3-context:\/\/[^)]*\)/g, "").trim().replace(/^Ultrathink:\s*/i, "").trim();
      if (!text && !attachments) continue;
      messages.push({ id: item.id, role: "user", text: clip(text), at, ...(attachments ? { attachments } : {}) });
    } else if (item.type === "assistant_message") {
      const text = String(item.text ?? "").trim();
      if (!text && !attachments) continue;
      messages.push({ id: item.id, role: "bot", text: clip(text), at, ...(item.streaming ? { streaming: true as const } : {}), ...(attachments ? { attachments } : {}) });
    }
  }
  const more = messages.length > limit;
  return { messages: more ? messages.slice(-limit) : messages, more };
}

/** A short, stable fingerprint of a watch answer: FNV-1a over its JSON, in base 36. */
export function historyVersion(body: unknown): string {
  const text = JSON.stringify(body);
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return `${hash.toString(36)}${text.length.toString(36)}`.slice(0, 16);
}

/** A wait for sign-in to settle: `token` names the opening it serves, so an unwatch can end it. */
type AuthWait = { token?: string; cancel: () => void };

/** Waits for sign-in to settle. `pending` holds each wait, which `stop()`, leaving the page or an
 * unwatch of its token cancels at once, store listener and timer included. */
function settledAuth(store: QuickComposeStore<any>, win: Window, timeoutMs: number, pending: Set<AuthWait>, token?: string): Promise<QuickComposeAuth> {
  const initial = store.getState().auth;
  if (initial !== "unknown" && initial !== "loading") return Promise.resolve(initial);
  return new Promise((resolve) => {
    let done = false;
    let timer: ReturnType<Window["setTimeout"]> | undefined;
    let unsubscribe = () => {};
    const finish = (auth: QuickComposeAuth) => {
      if (done) return;
      done = true;
      pending.delete(wait);
      if (timer !== undefined) win.clearTimeout(timer);
      unsubscribe();
      resolve(auth);
    };
    const wait: AuthWait = { token, cancel: () => finish("unknown") };
    pending.add(wait);
    unsubscribe = store.subscribe((state) => {
      if (state.auth !== "unknown" && state.auth !== "loading") finish(state.auth);
    });
    if (!done) timer = win.setTimeout(() => finish(store.getState().auth), timeoutMs);
  });
}

type IdRecord = { replaced: Map<string, string>; delivered: Set<string> };

function readIds(win: Window): IdRecord {
  const record: IdRecord = { replaced: new Map(), delivered: new Set() };
  try {
    const saved = JSON.parse(win.sessionStorage.getItem(QUICK_COMPOSE_IDS_KEY) ?? "null") as { replaced?: unknown; delivered?: unknown } | null;
    if (Array.isArray(saved?.replaced)) {
      for (const pair of saved.replaced.slice(-ID_LIMIT)) {
        if (Array.isArray(pair) && typeof pair[0] === "string" && typeof pair[1] === "string" && MESSAGE_ID.test(pair[0]) && MESSAGE_ID.test(pair[1])) record.replaced.set(pair[0], pair[1]);
      }
    }
    if (Array.isArray(saved?.delivered)) {
      for (const id of saved.delivered.slice(-ID_LIMIT)) if (typeof id === "string" && MESSAGE_ID.test(id)) record.delivered.add(id);
    }
  } catch { /* Unreadable or blocked storage: start empty. */ }
  return record;
}

function saveIds(win: Window, { replaced, delivered }: IdRecord) {
  try {
    win.sessionStorage.setItem(QUICK_COMPOSE_IDS_KEY, JSON.stringify({ replaced: [...replaced], delivered: [...delivered] }));
  } catch { /* Blocked storage: the ids still hold until the page reloads. */ }
}

/** Moves `key` to the newest end and drops the oldest past the limit. */
function keepNewest<K>(entries: Map<K, string> | Set<K>, key: K, value?: string) {
  entries.delete(key);
  if (entries instanceof Map) entries.set(key, value as string);
  else entries.add(key);
  if (entries.size > ID_LIMIT) entries.delete(entries.keys().next().value as K);
}

type Answer = QuickComposeReply | QuickComposeWatchReply;
type Waiter = { finish: (reply: Answer) => void };
/** One open popover's hold on a Bot: `key` is the conversation it streams, which follows the Bot. */
type Lease = { slug: string; key: string | null; release: () => void; ended?: true; timer?: ReturnType<Window["setTimeout"]>; waiter?: Waiter };
/** Why an ask may not go on now, or null while it may. */
type Refusal = () => QuickComposeReply | null;
const CLOSED: QuickComposeReply = { ok: false, reason: "closed" };
const noop = () => {};

/** Listens for the Mac app's quick compose requests in a top-level page. Returns a stop function. */
export function installNativeQuickCompose<S extends StoreState>(options: QuickComposeOptions<S>): () => void {
  const win = options.win ?? (typeof window !== "undefined" ? window : undefined);
  if (!win || win.top !== win) return () => {};
  const { store, send, open } = options;
  const bootWaitMs = options.bootWaitMs ?? QUICK_COMPOSE_BOOT_WAIT_MS;
  const watchWaitMs = options.watchWaitMs ?? QUICK_COMPOSE_WATCH_WAIT_MS;
  const leaseMs = options.leaseMs ?? QUICK_COMPOSE_LEASE_MS;
  const settleMs = options.settleMs ?? QUICK_COMPOSE_SETTLE_MS;
  /** Set by stop(): nothing waiting for sign-in may take a lease or answer anything but closed. */
  let stopped = false;
  /** Bumped when the page is left: an ask that started before then answers closed, holding nothing. */
  let generation = 0;
  const authWaits = new Set<AuthWait>();
  const leases = new Map<string, Lease>();
  /** Per app launch, the highest opening the app closed: those at or under it never watch again.
   * Kept for the page's lifetime, never evicted, so no number of closed launches revives one. It
   * holds one number per launch of the app that asked, and each app launch loads this page anew. */
  const closedUpTo = new Map<string, number>();
  let stopStoreWatch: (() => void) | undefined;
  /** `replaced` maps the app's id to the one T3 took instead, after it refused the first outright. */
  const ids = readIds(win);
  const { replaced, delivered } = ids;
  /** Sends on their way. `askers` tells, for each ask that waits on one, why it may not go on. */
  const inFlight = new Map<string, { answer: Promise<QuickComposeReply>; askers: Refusal[] }>();

  const isQueued = (id: string) => options.queued?.(id) === true;
  const sent = (id: string | undefined): QuickComposeReply => (id && isQueued(id) ? { ok: true, queued: true } : { ok: true });

  /** An ask holds while the page stays, its opening is not closed and the page is signed in. */
  const refusalFor = (started: number, token: string | undefined): Refusal => () => {
    if (stopped || generation !== started || (token !== undefined && isClosedToken(token))) return CLOSED;
    const { auth } = store.getState();
    if (auth === "unknown" || auth === "loading") return { ok: false, reason: "notReady" };
    return auth === "ready" ? null : { ok: false, reason: "signedOut" };
  };

  /** A send goes on for as long as one of the asks waiting for it may. */
  const refusalOf = (askers: Refusal[]) => {
    const refusals = askers.map((refusal) => refusal());
    return refusals.includes(null) ? null : refusals[0];
  };

  const deliver = async (slug: string, text: string, messageId: string | undefined, askers: Refusal[]): Promise<QuickComposeReply> => {
    let refused = refusalOf(askers);
    if (refused) return refused;
    try {
      await send(slug, text, messageId ? (replaced.get(messageId) ?? messageId) : undefined, (next) => {
        // T3 refused the first id, maybe long after it went out: a popover closed or an account signed
        // out meanwhile gets no second try. Throwing here keeps the replacement from leaving
        // (deliverCommand in messageDelivery.ts), and nothing is recorded for it.
        refused = refusalOf(askers);
        if (refused) throw new Error("Not sent");
        if (!messageId) return;
        // Saved before the replacement goes out, so a reload meanwhile retries it rather than a new id.
        keepNewest(replaced, messageId, next);
        saveIds(win, ids);
      }, () => {
        // Re-check right after any pre-dispatch async step (such as backupBeforeSend) so a popover
        // closure or sign-out during that window aborts before dispatchMessage runs.
        refused = refusalOf(askers);
        if (refused) throw new Error("Not sent");
      });
    } catch (error) {
      if (refused) return refused;
      const message = error instanceof Error && error.message ? error.message.slice(0, MAX_MESSAGE) : "Could not send.";
      return { ok: false, reason: "failed", message };
    }
    if (!messageId) return { ok: true };
    // Queued in the outbox is still this message under this id: the outbox delivers it, so a retry
    // must not queue a second copy. The answer says it is waiting rather than delivered.
    keepNewest(delivered, messageId);
    saveIds(win, ids);
    return sent(replaced.get(messageId) ?? messageId);
  };

  const isListed = (slug: string) => Object.prototype.hasOwnProperty.call(store.getState().bots, slug);

  const snapshot = (slug: string): QuickComposeWatchReply => {
    const state = store.getState();
    const conversation = options.conversation?.(state, slug) ?? null;
    const items = conversation ? withoutRolledBack(conversation.items as (QuickComposeItem & { runId: string | null })[], conversation.runs) : [];
    const { messages, more } = historyMessages(items);
    const presence = (options.presence?.(state) ?? []).map(({ slug: bot, status, color }) => (color ? { slug: bot, status, color } : { slug: bot, status }));
    const online = options.online ? options.online(state) : true;
    const body = { slug, loaded: conversation?.loaded === true, failed: conversation?.loadError === true, more: more || conversation?.hasMore === true, online, messages, presence };
    return { ok: true, version: historyVersion(body), ...body };
  };

  const letGo = (lease: Lease) => {
    const release = lease.release;
    lease.release = noop;
    try { release(); } catch { /* Already let go. */ }
  };

  /** Streams the conversation the Bot's main thread is now: a new main thread, one that became
   * reachable or not, or a Bot that left moves the subscription instead of leaving the old one open. */
  const followThread = (lease: Lease) => {
    if (lease.ended) return;
    // A Bot no longer listed streams nothing.
    const key = isListed(lease.slug) ? (options.threadKey?.(store.getState(), lease.slug) ?? null) : null;
    if (key === lease.key) return;
    letGo(lease);
    lease.key = key;
    if (!key || !options.watch) return;
    const release = options.watch(key);
    // Subscribing can change the store, which may move or end this lease meanwhile: a subscription
    // that is no longer the lease's goes at once.
    if (lease.ended || lease.key !== key || lease.release !== noop) {
      try { release(); } catch { /* Already let go. */ }
      return;
    }
    lease.release = release;
  };

  const endLease = (token: string, reply: Answer = CLOSED) => {
    const lease = leases.get(token);
    if (!lease) return;
    leases.delete(token);
    lease.ended = true;
    if (lease.timer !== undefined) win.clearTimeout(lease.timer);
    lease.waiter?.finish(reply);
    letGo(lease);
    if (leases.size === 0) {
      stopStoreWatch?.();
      stopStoreWatch = undefined;
    }
  };

  const endAll = (reply: Answer = CLOSED) => {
    for (const token of [...leases.keys()]) endLease(token, reply);
  };

  /** Only while something is watched, between asks too: a sign-out lets every subscription go at
   * once, and a Bot's main thread that changes, or becomes reachable or not, moves its lease's
   * subscription on the same store change rather than at the next ask. */
  const watchStore = () => {
    if (stopStoreWatch) return;
    stopStoreWatch = store.subscribe((state) => {
      if (state.auth !== "ready") return endAll({ ok: false, reason: "signedOut" });
      for (const lease of [...leases.values()]) followThread(lease);
    });
  };

  /** The token's lease on `slug`'s conversation, moved from another Bot or made new, its expiry pushed out. */
  const takeLease = (token: string, slug: string): Lease => {
    let lease = leases.get(token);
    if (lease && lease.slug !== slug) {
      lease.waiter?.finish(CLOSED);
      lease.slug = slug;
    }
    if (!lease) {
      while (leases.size >= LEASE_LIMIT) endLease(leases.keys().next().value as string);
      lease = { slug, key: null, release: noop };
      leases.set(token, lease);
      watchStore();
    }
    followThread(lease);
    if (lease.ended || stopped || isClosedToken(token)) return lease;
    if (lease.timer !== undefined) win.clearTimeout(lease.timer);
    lease.timer = win.setTimeout(() => endLease(token), watchWaitMs + leaseMs);
    return lease;
  };

  const isClosedToken = (token: string) => {
    const [, launch, sequence] = TOKEN.exec(token) ?? [];
    const high = launch === undefined ? undefined : closedUpTo.get(launch);
    return high !== undefined && Number(sequence) <= high;
  };

  const closeToken = (token: string) => {
    const [, launch, sequence] = TOKEN.exec(token) ?? [];
    if (launch === undefined) return;
    const high = Math.max(Number(sequence), closedUpTo.get(launch) ?? 0);
    closedUpTo.set(launch, high);
    // Every older opening of the same launch is closed too, whatever it still held, and so is any
    // of them still waiting for sign-in: it answers closed now, holding nothing.
    for (const open of [...leases.keys()]) if (isClosedToken(open)) endLease(open);
    for (const wait of [...authWaits]) if (wait.token !== undefined && isClosedToken(wait.token)) wait.cancel();
  };

  const watchBot = (token: string, slug: string, since: string): Promise<Answer> => {
    if (stopped || isClosedToken(token)) return Promise.resolve(CLOSED);
    const lease = takeLease(token, slug);
    if (lease.ended || stopped || isClosedToken(token)) {
      return Promise.resolve(store.getState().auth !== "ready" && !stopped && !isClosedToken(token) ? { ok: false, reason: "signedOut" } : CLOSED);
    }
    if (store.getState().auth !== "ready") {
      endLease(token, { ok: false, reason: "signedOut" });
      return Promise.resolve({ ok: false, reason: "signedOut" });
    }
    const first = snapshot(slug);
    if (first.version !== since) return Promise.resolve(first);
    // One answer outstanding per popover: a newer ask answers the older one as unchanged.
    lease.waiter?.finish({ ok: true, version: since, unchanged: true });
    return new Promise((resolve) => {
      let settle: ReturnType<Window["setTimeout"]> | undefined;
      let unsubscribe = noop;
      const waiter: Waiter = {
        finish: (reply) => {
          if (lease.waiter !== waiter) return;
          lease.waiter = undefined;
          win.clearTimeout(timeout);
          if (settle !== undefined) win.clearTimeout(settle);
          unsubscribe();
          resolve(reply);
        },
      };
      lease.waiter = waiter;
      const timeout = win.setTimeout(() => waiter.finish({ ok: true, version: since, unchanged: true }), watchWaitMs);
      unsubscribe = store.subscribe(() => {
        if (settle !== undefined) return;
        settle = win.setTimeout(() => {
          settle = undefined;
          if (!isListed(slug)) return waiter.finish({ ok: false, reason: "unknownBot" });
          followThread(lease);
          const next = snapshot(slug);
          if (next.version !== since) waiter.finish(next);
        }, settleMs);
      });
    });
  };

  const handle = async (request: QuickComposeRequest | null): Promise<Answer> => {
    if (!request) return { ok: false, reason: "failed", message: "Threebot could not read that message." };
    if (request.action === "unwatch") {
      closeToken(request.token);
      endLease(request.token);
      return { ok: true };
    }
    const token = request.action === "open" ? undefined : request.token;
    if (stopped || (token !== undefined && isClosedToken(token))) return CLOSED;
    const refusal = refusalFor(generation, token);
    await settledAuth(store, win, bootWaitMs, authWaits, token);
    // Asked again now, not the value the wait settled on: a sign-out between that and this
    // continuation must not send or take a lease. Everything below runs without yielding.
    const refused = refusal();
    if (refused) return refused;
    if (!isListed(request.slug)) return { ok: false, reason: "unknownBot" };
    if (request.action === "watch") return watchBot(request.token, request.slug, request.since);
    if (request.action === "open") {
      return open(`/?bot=${encodeURIComponent(request.slug)}`) ? { ok: true } : { ok: false, reason: "notReady" };
    }
    const { slug, text, messageId } = request;
    if (!messageId) return deliver(slug, text, undefined, [refusal]);
    if (delivered.has(messageId)) return sent(replaced.get(messageId) ?? messageId);
    const running = inFlight.get(messageId);
    if (running) {
      // The same draft asked for again, perhaps from a newer opening: that one keeps it going.
      running.askers.push(refusal);
      return running.answer;
    }
    const askers = [refusal];
    const answer = deliver(slug, text, messageId, askers).finally(() => inFlight.delete(messageId));
    inFlight.set(messageId, { answer, askers });
    return answer;
  };

  const onEvent = (event: Event) => {
    const detail = (event as CustomEvent<unknown>).detail;
    const reply = detail && typeof detail === "object" ? (detail as { reply?: unknown }).reply : undefined;
    if (typeof reply !== "function") return;
    event.preventDefault();
    void handle(parseQuickComposeRequest(detail)).then((answer) => {
      try { reply(answer); } catch { /* The app stopped waiting. */ }
    });
  };

  // Leaving the page (a reload, a navigation, the back-forward cache) lets every subscription go.
  const onPageHide = () => {
    generation += 1;
    for (const wait of [...authWaits]) wait.cancel();
    endAll();
  };

  win.addEventListener(QUICK_COMPOSE_EVENT, onEvent);
  win.addEventListener("pagehide", onPageHide);
  return () => {
    stopped = true;
    generation += 1;
    win.removeEventListener(QUICK_COMPOSE_EVENT, onEvent);
    win.removeEventListener("pagehide", onPageHide);
    for (const wait of [...authWaits]) wait.cancel();
    endAll();
  };
}
