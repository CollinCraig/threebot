import { useCallback, useEffect, useId, useRef, useState, type RefObject } from "react";
import clsx from "clsx";
import { MessageCircle, MessageCirclePlus } from "lucide-react";
import { useShallow } from "zustand/react/shallow";
import { openSideChat, toast, useApp } from "../store";
import { canStartSideChat, DEFAULT_SIDE_CHAT_TITLE, isArchivedBot, sideChatSignals, sideChatState, sideChatsOf, type SideChatState } from "../lib/sideChats";
import { disarmDoubleEsc } from "../lib/doubleEsc";
import type { Bot, ThreadShell } from "../lib/types";
import { useT, type MessageKey, type TranslateFn } from "../i18n";
import { optionalView } from "./optionalView";
import "./SideChat.css";

// A Bot's conversation can have several side chats at once. Every place that shows them (the header
// button, the sheet, the pill over the composer, Bot details) also offers to start another one.
// The header control and the pill are here; the popover, sheet and list they open load on first use
// (SideChatPanels), so the core shell carries only what a closed side chat shows.
const SideChatsPopover = optionalView(() => import("./SideChatPanels").then((module) => module.SideChatsPopover));

export const STATE_KEYS: Record<SideChatState, MessageKey> = {
  "needs-you": "chat.sideChats.state.needsYou",
  working: "chat.sideChats.state.working",
  replied: "chat.sideChats.state.replied",
};
export const stateLabel = (t: TranslateFn, thread: ThreadShell) => {
  const state = sideChatState(thread);
  return state ? t(STATE_KEYS[state]) : null;
};

/** Localizes the stored default `"Side chat"` title while leaving custom titles untouched. */
export const displayTitle = (t: TranslateFn, title?: string | null) => {
  const trimmed = title?.trim();
  return !trimmed || trimmed === DEFAULT_SIDE_CHAT_TITLE ? t("chat.composer.sideChat") : title!;
};

/** Whether this conversation can start side chats: a local, top-level, live thread on a live Bot. */
export function useSideChatsOn(threadId: string | null | undefined, bot?: Pick<Bot, "slug" | "mainThreadId">, archived = false) {
  return useApp((s) => {
    if (archived) return false;
    if (bot && isArchivedBot(s.bots, bot)) return false;
    const thread = threadId ? s.threads[threadId] : null;
    return !!s.runtimeFeatures.sideChats && canStartSideChat(thread) && !thread?.archivedAt;
  });
}

/** This conversation's side chats, newest first. Re-renders only when one of them changes. */
export function useSideChats(parentThreadId: string) {
  return useApp(useShallow((s) => sideChatsOf(s.threads, parentThreadId, s.deletingSideChats)));
}

/**
 * Tracks whether a lazily loaded popover dialog actually exists in the DOM, and lets Escape or an
 * outside click cancel while its chunk is still in flight so a late popover never steals focus.
 */
function useLazyPopover(open: boolean, setOpen: (value: boolean) => void, anchor: RefObject<HTMLElement | null>) {
  const [ready, setReady] = useState(false);
  const dialog = useApp((s) => s.dialog);
  useEffect(() => { if (!open) setReady(false); }, [open]);
  useEffect(() => { if (dialog) setOpen(false); }, [dialog, setOpen]);
  useEffect(() => {
    if (!open || ready) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (target instanceof Node && anchor.current?.contains(target)) return;
      setOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || document.querySelector('[data-bot-modal], [aria-modal="true"]')) return;
      event.preventDefault();
      event.stopPropagation();
      disarmDoubleEsc();
      setOpen(false);
      anchor.current?.focus({ preventScroll: true });
    };
    window.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown, true);
    };
  }, [open, ready, anchor, setOpen]);
  const onReady = useCallback(() => setReady(true), []);
  return { expanded: open && ready, loading: open && !ready, onReady };
}

/** The chat header's Side chats control: a count when there are some, and the list with a New side chat button. */
export function SideChatsButton({ bot, threadId, compact = false }: { bot: Bot; threadId: string; compact?: boolean }) {
  const t = useT();
  const on = useSideChatsOn(threadId, bot);
  const chats = useSideChats(threadId);
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const popoverId = useId();
  const popover = useLazyPopover(open, setOpen, trigger);
  useEffect(() => { setOpen(false); }, [threadId]);
  useEffect(() => { if (!on) setOpen(false); }, [on]);
  if (!on) return null;
  const news = sideChatSignals(chats).length;
  const label = [t("chat.sideChats.buttonLabel", { count: chats.length }), news ? t("chat.sideChats.news", { count: news }) : null].filter(Boolean).join(", ");
  return <>
    <button
      ref={trigger}
      type="button"
      className={clsx("side-chats-trigger", compact && "side-chats-trigger-compact")}
      aria-label={label}
      title={label}
      aria-haspopup="dialog"
      aria-expanded={popover.expanded}
      aria-controls={popover.expanded ? popoverId : undefined}
      aria-busy={popover.loading || undefined}
      onClick={() => setOpen((value) => !value)}
    >
      <MessageCirclePlus size={16} aria-hidden="true" />
      <span className="side-chats-trigger-label" aria-hidden="true">{t("chat.sideChats.title")}</span>
      {chats.length > 0 && <span className="side-chats-count" aria-hidden="true">{chats.length}</span>}
      {news > 0 && <span className="side-chats-news" aria-hidden="true" />}
    </button>
    {open && <SideChatsPopover bot={bot} parentThreadId={threadId} anchor={trigger.current} id={popoverId} onReady={popover.onReady} onClose={() => setOpen(false)} onFail={() => { toast(t("chat.needsConnection")); setOpen(false); }} />}
  </>;
}

/**
 * Closed side chats that have something to say. One opens straight away; several show how many and
 * open the list, so none is hidden behind the first.
 */
export function SideChatPill({ bot, parentThreadId }: { bot: Bot; parentThreadId: string }) {
  const t = useT();
  const chats = useSideChats(parentThreadId);
  const open = useApp((s) => s.sideChat);
  const [listOpen, setListOpen] = useState(false);
  const pill = useRef<HTMLButtonElement>(null);
  const popoverId = useId();
  const popover = useLazyPopover(listOpen, setListOpen, pill);
  const hidden = open?.parentThreadId === parentThreadId;
  const signals = hidden ? [] : sideChatSignals(chats);
  const multi = signals.length > 1;
  useEffect(() => { setListOpen(false); }, [parentThreadId]);
  useEffect(() => { if (!multi) setListOpen(false); }, [multi]);
  const first = signals[0];
  if (!first) return null;
  const firstState = t(STATE_KEYS[first.state]);
  if (!multi) {
    return <div className="side-chat-pill-row">
      <button type="button" className="side-chat-pill" onClick={() => openSideChat(parentThreadId, first.thread.id)}>
        <MessageCircle size={13} aria-hidden="true" /><span className="truncate">{displayTitle(t, first.thread.title)}</span><span className="side-chat-pill-state">{firstState}</span>
      </button>
    </div>;
  }
  const many = t("chat.sideChats.pillMany", { count: signals.length });
  return <div className="side-chat-pill-row">
    <button
      ref={pill}
      type="button"
      className="side-chat-pill"
      aria-label={`${t("chat.sideChats.showAll")}: ${many}, ${firstState}`}
      aria-haspopup="dialog"
      aria-expanded={popover.expanded}
      aria-controls={popover.expanded ? popoverId : undefined}
      aria-busy={popover.loading || undefined}
      onClick={() => setListOpen((value) => !value)}
    >
      <MessageCircle size={13} aria-hidden="true" /><span className="truncate">{many}</span><span className="side-chat-pill-state">{firstState}</span>
      <span className="side-chats-count" aria-hidden="true">{signals.length}</span>
    </button>
    {listOpen && <SideChatsPopover bot={bot} parentThreadId={parentThreadId} anchor={pill.current} id={popoverId} onReady={popover.onReady} onClose={() => setListOpen(false)} onFail={() => { toast(t("chat.needsConnection")); setListOpen(false); }} />}
  </div>;
}
