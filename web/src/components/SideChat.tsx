import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import clsx from "clsx";
import { MessageCircle, MessageCirclePlus, Plus, Trash2, X } from "lucide-react";
import { useShallow } from "zustand/react/shallow";
import { IconButton } from "./ui";
import { bringBackSideChat, closeSideChat, deleteSideChat, openSideChat, startSideChat, toast, useApp } from "../store";
import { bringBackRun, canStartSideChat, sideChatSignals, sideChatState, sideChatsOf, threadBusy, type SideChatState } from "../lib/sideChats";
import type { Bot, ThreadShell } from "../lib/types";
import { useT, type MessageKey, type TranslateFn } from "../i18n";
import "./SideChat.css";

// A Bot's conversation can have several side chats at once. Every place that shows them (the header
// button, the sheet, the pill over the composer, Bot details) also offers to start another one.

const STATE_KEYS: Record<SideChatState, MessageKey> = {
  "needs-you": "chat.sideChats.state.needsYou",
  working: "chat.sideChats.state.working",
  replied: "chat.sideChats.state.replied",
};
const stateLabel = (t: TranslateFn, thread: ThreadShell) => {
  const state = sideChatState(thread);
  return state ? t(STATE_KEYS[state]) : null;
};

/** Whether this conversation can start side chats: a local, top-level, live thread on a server that has them. */
export function useSideChatsOn(threadId: string | null | undefined) {
  return useApp((s) => {
    const thread = threadId ? s.threads[threadId] : null;
    return !!s.runtimeFeatures.sideChats && canStartSideChat(thread) && !thread?.archivedAt;
  });
}

/** This conversation's side chats, newest first. Re-renders only when one of them changes. */
export function useSideChats(parentThreadId: string) {
  return useApp(useShallow((s) => sideChatsOf(s.threads, parentThreadId)));
}

/** Starts an empty side chat and opens it; `starting` keeps the button from starting two. */
function useNewSideChat(bot: Bot, parentThreadId: string, onStarted?: () => void) {
  const [starting, setStarting] = useState(false);
  const mounted = useRef(true);
  useEffect(() => () => { mounted.current = false; }, []);
  const start = async () => {
    if (starting) return;
    setStarting(true);
    try { if (await startSideChat(bot, parentThreadId)) onStarted?.(); }
    finally { if (mounted.current) setStarting(false); }
  };
  return { starting, start };
}

function NewSideChatButton({ bot, parentThreadId, className, onStarted, variant = "soft" }: { bot: Bot; parentThreadId: string; className?: string; onStarted?: () => void; variant?: "soft" | "primary" | "ghost" }) {
  const t = useT();
  const { starting, start } = useNewSideChat(bot, parentThreadId, onStarted);
  return <button type="button" className={clsx("side-chat-new", className)} data-variant={variant} disabled={starting} aria-busy={starting || undefined} onClick={() => void start()}>
    <Plus size={14} aria-hidden="true" /><span>{t("chat.sideChats.new")}</span>
  </button>;
}

/** The empty state's words: what a side chat is, for someone who has never opened one. */
function SideChatHint({ className }: { className?: string }) {
  const t = useT();
  return <p className={clsx("side-chat-hint-text", className)}>{t("chat.sideChats.empty")}</p>;
}

function SideChatRows({ chats, current, onOpen }: { chats: ThreadShell[]; current?: string | null; onOpen: (thread: ThreadShell) => void }) {
  const t = useT();
  return <ul className="side-chat-rows">
    {chats.map((chat) => {
      const state = stateLabel(t, chat);
      return <li key={chat.id}>
        <button type="button" className="side-chat-row" aria-current={chat.id === current ? "true" : undefined} onClick={() => onOpen(chat)}>
          <MessageCircle size={14} aria-hidden="true" /><span className="truncate">{chat.title}</span>{state && <span className="side-chat-pill-state" data-state={sideChatState(chat) ?? undefined}>{state}</span>}
        </button>
      </li>;
    })}
  </ul>;
}

/**
 * Every side chat of a conversation and a button for a new one, in a small non-modal popover
 * anchored to the control that opened it. Escape or a click elsewhere closes it.
 */
export function SideChatsPopover({ bot, parentThreadId, anchor, id, onClose }: { bot: Bot; parentThreadId: string; anchor: HTMLElement | null; id?: string; onClose: () => void }) {
  const t = useT();
  const chats = useSideChats(parentThreadId);
  const open = useApp((s) => s.sideChat);
  const on = useSideChatsOn(parentThreadId);
  const box = useRef<HTMLDivElement>(null);
  const headingId = useId();
  const [placement, setPlacement] = useState<{ left: number; top: number; width: number } | null>(null);
  const close = useRef(onClose);
  close.current = onClose;

  // Below the anchor, right-aligned with it; above it when there is no room below (the pill over the composer).
  useLayoutEffect(() => {
    const place = () => {
      const rect = anchor?.getBoundingClientRect();
      const width = Math.min(320, window.innerWidth - 16);
      const height = box.current?.offsetHeight ?? 0;
      if (!rect) return setPlacement({ left: 8, top: 8, width });
      const left = Math.max(8, Math.min(rect.right - width, window.innerWidth - width - 8));
      const below = rect.bottom + 6;
      const top = below + height > window.innerHeight - 8 && rect.top - 6 - height >= 8 ? rect.top - 6 - height : below;
      setPlacement({ left, top, width });
    };
    place();
    window.addEventListener("resize", place);
    return () => window.removeEventListener("resize", place);
  }, [anchor, chats.length]);

  useEffect(() => {
    box.current?.querySelector<HTMLButtonElement>("button:not(:disabled)")?.focus({ preventScroll: true });
    const outside = (event: PointerEvent) => {
      const target = event.target;
      if (target instanceof Node && (box.current?.contains(target) || anchor?.contains(target))) return;
      close.current();
    };
    // Escape closes this popover only, not the side-chat sheet listening on the window.
    const escape = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      close.current();
      anchor?.focus({ preventScroll: true });
    };
    window.addEventListener("pointerdown", outside);
    document.addEventListener("keydown", escape, true);
    return () => {
      window.removeEventListener("pointerdown", outside);
      document.removeEventListener("keydown", escape, true);
    };
  }, [anchor]);

  const navigate = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
    event.preventDefault();
    const buttons = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>("button:not(:disabled)"));
    const index = buttons.findIndex((button) => button === document.activeElement);
    const next = event.key === "Home" ? 0 : event.key === "End" ? buttons.length - 1 : (index + (event.key === "ArrowUp" ? -1 : 1) + buttons.length) % buttons.length;
    buttons[next]?.focus();
  };

  return createPortal(
    <div ref={box} id={id} role="dialog" aria-labelledby={headingId} className="side-chats-popover pop-in" style={placement ?? { visibility: "hidden" }} onKeyDown={navigate}>
      <h2 id={headingId} className="side-chats-popover-title">{chats.length ? t("chat.sideChats.titleCount", { count: chats.length }) : t("chat.sideChats.title")}</h2>
      {chats.length
        ? <SideChatRows chats={chats} current={open?.parentThreadId === parentThreadId ? open.threadId : null} onOpen={(chat) => { onClose(); openSideChat(parentThreadId, chat.id); }} />
        : <SideChatHint className="px-2.5 pb-2" />}
      {on && <NewSideChatButton bot={bot} parentThreadId={parentThreadId} variant="primary" className="side-chats-popover-new" onStarted={onClose} />}
    </div>,
    document.body,
  );
}

/** The chat header's Side chats control: a count when there are some, and the list with a New side chat button. */
export function SideChatsButton({ bot, threadId, compact = false }: { bot: Bot; threadId: string; compact?: boolean }) {
  const t = useT();
  const on = useSideChatsOn(threadId);
  const chats = useSideChats(threadId);
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const popoverId = useId();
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
      aria-expanded={open}
      aria-controls={open ? popoverId : undefined}
      onClick={() => setOpen((value) => !value)}
    >
      <MessageCirclePlus size={16} aria-hidden="true" />
      <span className="side-chats-trigger-label" aria-hidden="true">{t("chat.sideChats.title")}</span>
      {chats.length > 0 && <span className="side-chats-count" aria-hidden="true">{chats.length}</span>}
      {news > 0 && <span className="side-chats-news" aria-hidden="true" />}
    </button>
    {open && <SideChatsPopover bot={bot} parentThreadId={threadId} anchor={trigger.current} id={popoverId} onClose={() => setOpen(false)} />}
  </>;
}

/** The conversation itself is the Chat passed as children, embedded over its parent. */
export function SideChatSheet({ bot, parentThreadId, threadId, children }: { bot: Bot; parentThreadId: string; threadId: string; children: ReactNode }) {
  const t = useT();
  const shell = useApp((s) => s.threads[threadId]);
  const parent = useApp((s) => s.threads[parentThreadId]);
  const runs = useApp((s) => s.threadData[threadId]?.runs);
  const chats = useSideChats(parentThreadId);
  const on = useSideChatsOn(parentThreadId);
  const run = bringBackRun(Object.values(runs ?? {}));
  const [working, setWorking] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const blocked = threadBusy(parent) ? `Bring back when ${bot.name} is idle` : !run ? "Bring back after a finished reply" : null;
  const seen = useRef(false);
  const panelId = useId();
  const tabsId = useId();
  // A just-started side chat may reach this device a moment after the sheet opens: keep it in the strip.
  const tabs = shell && !chats.some((chat) => chat.id === threadId) ? [shell, ...chats] : chats;

  useEffect(() => {
    const escape = (event: KeyboardEvent) => { if (event.key === "Escape") closeSideChat(); };
    window.addEventListener("keydown", escape);
    return () => window.removeEventListener("keydown", escape);
  }, []);
  // Deleted here or on another device: nothing is left to show.
  useEffect(() => {
    if (shell) seen.current = true;
    else if (seen.current) closeSideChat();
  }, [shell]);
  // Delete asks again for each side chat.
  useEffect(() => { setConfirming(false); }, [threadId]);

  const act = async (action: () => Promise<void>) => {
    setWorking(true);
    try { await action(); }
    catch (error) { toast(error instanceof Error ? error.message : "That didn't work. Try again."); }
    finally { setWorking(false); }
  };
  // Arrow keys move between tabs; Enter or a click switches, so the chat isn't swapped on every key.
  const moveFocus = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
    event.preventDefault();
    const list = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]'));
    const index = list.findIndex((tab) => tab === document.activeElement);
    const next = event.key === "Home" ? 0 : event.key === "End" ? list.length - 1 : (index + (event.key === "ArrowLeft" ? -1 : 1) + list.length) % list.length;
    list[next]?.focus();
  };
  const activeTabId = `${tabsId}-${threadId}`;
  const showTabs = tabs.length > 1;
  return <aside className="side-chat-sheet" role="dialog" aria-label={t("chat.composer.sideChat")}>
    <header className="side-chat-bar">
      <span className="side-chat-heading">
        <span className="side-chat-title">{shell?.title ?? t("chat.composer.sideChat")}</span>
        <span className="side-chat-hint">{blocked ?? `Goes into your next message to ${bot.name}`}</span>
      </span>
      <button type="button" className="side-chat-back" disabled={!!blocked || !run || working} onClick={() => run && void act(async () => { await bringBackSideChat(threadId, parentThreadId, run.id); toast(`${bot.name} gets this with your next message`); })}>Bring back</button>
      {confirming
        ? <button type="button" className="side-chat-delete" disabled={working} onClick={() => void act(() => deleteSideChat(threadId))}>Delete?</button>
        : <IconButton title="Delete side chat" aria-label="Delete side chat" onClick={() => setConfirming(true)}><Trash2 size={15} /></IconButton>}
      <IconButton title="Close side chat" aria-label="Close side chat" onClick={closeSideChat}><X size={17} /></IconButton>
    </header>
    {(showTabs || on) && <div className="side-chat-strip">
      {showTabs && <div role="tablist" aria-label={t("chat.sideChats.switcher")} className="side-chat-tabs scroll-thin" onKeyDown={moveFocus}>
        {tabs.map((chat) => {
          const active = chat.id === threadId;
          const state = active ? null : stateLabel(t, chat);
          return <button
            key={chat.id}
            id={`${tabsId}-${chat.id}`}
            type="button"
            role="tab"
            aria-selected={active}
            aria-controls={active ? panelId : undefined}
            tabIndex={active ? 0 : -1}
            className="side-chat-tab"
            title={state ? `${chat.title} · ${state}` : chat.title}
            onClick={() => { if (!active) openSideChat(parentThreadId, chat.id); }}
          >
            <span className="truncate">{chat.title}</span>
            {state && <span className="side-chats-news" data-state={sideChatState(chat) ?? undefined} role="img" aria-label={state} />}
          </button>;
        })}
      </div>}
      {on && <NewSideChatButton bot={bot} parentThreadId={parentThreadId} variant="ghost" className="side-chat-strip-new" />}
    </div>}
    <div className="side-chat-body" {...(showTabs ? { id: panelId, role: "tabpanel", "aria-labelledby": activeTabId } : {})}>{children}</div>
  </aside>;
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
  if (open?.parentThreadId === parentThreadId) return null;
  const signals = sideChatSignals(chats);
  const first = signals[0];
  if (!first) return null;
  const firstState = t(STATE_KEYS[first.state]);
  if (signals.length === 1) {
    return <div className="side-chat-pill-row">
      <button type="button" className="side-chat-pill" onClick={() => openSideChat(parentThreadId, first.thread.id)}>
        <MessageCircle size={13} aria-hidden="true" /><span className="truncate">{first.thread.title}</span><span className="side-chat-pill-state">{firstState}</span>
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
      aria-expanded={listOpen}
      aria-controls={listOpen ? popoverId : undefined}
      onClick={() => setListOpen((value) => !value)}
    >
      <MessageCircle size={13} aria-hidden="true" /><span className="truncate">{many}</span><span className="side-chat-pill-state">{firstState}</span>
      <span className="side-chats-count" aria-hidden="true">{signals.length}</span>
    </button>
    {listOpen && <SideChatsPopover bot={bot} parentThreadId={parentThreadId} anchor={pill.current} id={popoverId} onClose={() => setListOpen(false)} />}
  </div>;
}

/** Bot details: every side chat of this conversation, a New side chat button, and what a side chat is when there are none. */
export function SideChatList({ bot, parentThreadId }: { bot: Bot; parentThreadId: string }) {
  const t = useT();
  const chats = useSideChats(parentThreadId);
  const on = useSideChatsOn(parentThreadId);
  const headingId = useId();
  if (!on && !chats.length) return null;
  return <section aria-labelledby={headingId} className="side-chat-list mb-5">
    <div className="mb-2 flex min-h-8 items-center justify-between gap-2 px-1">
      <h3 id={headingId} className="text-[12.5px] text-muted">{chats.length ? t("chat.sideChats.titleCount", { count: chats.length }) : t("chat.sideChats.title")}</h3>
      {on && <NewSideChatButton bot={bot} parentThreadId={parentThreadId} />}
    </div>
    <div className="overflow-hidden rounded-2xl bg-card p-1">
      {chats.length
        ? <SideChatRows chats={chats} onOpen={(chat) => openSideChat(parentThreadId, chat.id)} />
        : <SideChatHint className="px-2.5 py-2" />}
    </div>
  </section>;
}
