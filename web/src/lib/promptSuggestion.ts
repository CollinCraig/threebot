import { workspaceClient } from "./workspaceTransport";

export type PromptSuggestion = { runId: string; text: string };

/**
 * T3 Code suggests the next message on its own side and only while its setting is on. A missing
 * setting (an older T3) reads as off, so Threebot opens no subscription rather than hiding one.
 */
export function promptSuggestionsSetting(settings: unknown) {
  return !!settings && typeof settings === "object" && (settings as Record<string, unknown>).promptSuggestionsEnabled === true;
}

/** A frame is `{ runId, text }` or nothing; a suggestion with no visible text is nothing. */
export function readPromptSuggestion(value: unknown): PromptSuggestion | null {
  if (!value || typeof value !== "object") return null;
  const frame = value as Record<string, unknown>;
  const text = typeof frame.text === "string" ? frame.text.trim() : "";
  if (!text) return null;
  return { runId: typeof frame.runId === "string" ? frame.runId : "", text };
}

type Listener = (suggestion: PromptSuggestion | null) => void;
type Client = ReturnType<typeof workspaceClient>;

type Entry = {
  client: Client;
  threadId: string;
  listeners: Set<Listener>;
  handle?: ReturnType<Client["stream"]>;
  unsubscribeReconnect: () => void;
  /** Bumped on every open and stop, so a frame from a cancelled stream is dropped. */
  generation: number;
  latest: PromptSuggestion | null;
};

/** One stream per open thread, however many composers watch it; the last release cancels it. */
const entries = new Map<string, Entry>();

function open(entry: Entry) {
  const generation = ++entry.generation;
  entry.latest = null;
  entry.handle = entry.client.stream("orchestration.subscribePromptSuggestion", { threadId: entry.threadId }, (frame: unknown) => {
    // A late frame from a stream whose thread was left is nobody's suggestion.
    if (generation !== entry.generation) return;
    const next = readPromptSuggestion(frame);
    entry.latest = next;
    for (const listener of entry.listeners) listener(next);
  });
  // An older T3 rejects the unknown tag: no suggestion, quietly, and never an error in the UI.
  void entry.handle.done.catch(() => {});
}

function stop(entry: Entry) {
  entry.generation++;
  entry.unsubscribeReconnect();
  entry.handle?.cancel();
  entry.handle = undefined;
}

/**
 * The suggestion T3 suggests for an empty composer in this thread, or null. Subscribes once for the
 * thread, restores the stream after a reconnect, and cancels it when the last listener goes.
 */
export function watchPromptSuggestion(threadId: string, listener: Listener) {
  let entry = entries.get(threadId);
  if (!entry) {
    try {
      const created: Entry = {
        client: workspaceClient(threadId),
        threadId,
        listeners: new Set(),
        unsubscribeReconnect: () => {},
        generation: 0,
        latest: null,
      };
      entries.set(threadId, created);
      created.unsubscribeReconnect = created.client.onReconnect(() => open(created));
      open(created);
      entry = created;
    } catch {
      return () => {};
    }
  }
  const owner = entry;
  owner.listeners.add(listener);
  if (owner.latest) listener(owner.latest);
  return () => {
    if (!owner.listeners.delete(listener) || owner.listeners.size) return;
    entries.delete(threadId);
    stop(owner);
  };
}
