import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import clsx from "clsx";
import { MessageCircle, MessageCirclePlus, Plus, Trash2, X } from "lucide-react";
import { useShallow } from "zustand/react/shallow";
import { IconButton } from "./ui";
import { HelpTip } from "./HelpTip";
import { bringBackSideChat, closeSideChat, deleteSideChat, openSideChat, startSideChat, toast, useApp } from "../store";
import { bringBackRun, canStartSideChat, DEFAULT_SIDE_CHAT_TITLE, isArchivedBot, sideChatSignals, sideChatState, sideChatsOf, threadBusy, type SideChatState } from "../lib/sideChats";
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

/** Localizes the stored default `"Side chat"` title while leaving custom titles untouched. */
const displayTitle = (t: TranslateFn, title?: string | null) => {
  const trimmed = title?.trim();
  return !trimmed || trimmed === DEFAULT_SIDE_CHAT_TITLE ? t("chat.composer.sideChat") : title!;
};

const POPOVER_MARGIN = 8;
const POPOVER_GAP = 6;
const POPOVER_MAX_WIDTH = 320;
const POPOVER_MAX_HEIGHT = 420;
const MIN_USABLE_POPOVER_HEIGHT = 120;

/** Places a popover above or below its anchor and clamps `maxHeight` to the available visual viewport space. */
export function computePopoverPlacement(
  rect: Pick<DOMRect, "top" | "bottom" | "right"> | null | undefined,
  viewport: { width: number; height: number; offsetTop?: number; offsetLeft?: number },
  naturalHeight: number,
): { left: number; top: number; width: number; maxHeight: number } {
  const offsetTop = viewport.offsetTop ?? 0;
  const offsetLeft = viewport.offsetLeft ?? 0;
  const minTop = offsetTop + POPOVER_MARGIN;
  const maxBottom = offsetTop + viewport.height - POPOVER_MARGIN;
  const minLeft = offsetLeft + POPOVER_MARGIN;
  const width = Math.max(0, Math.min(POPOVER_MAX_WIDTH, viewport.width - POPOVER_MARGIN * 2));
  const viewportCap = Math.max(0, Math.min(POPOVER_MAX_HEIGHT, viewport.height - POPOVER_MARGIN * 2));
  if (!rect) return { left: minLeft, top: minTop, width, maxHeight: viewportCap };
  const left = Math.max(minLeft, Math.min(rect.right - width, offsetLeft + viewport.width - width - POPOVER_MARGIN));
  const spaceBelow = Math.max(0, maxBottom - (rect.bottom + POPOVER_GAP));
  const spaceAbove = Math.max(0, rect.top - POPOVER_GAP - minTop);
  // When neither side fits a usable popover (e.g. a very short mobile visual viewport with keyboard open),
  // overlap the anchor so the New side chat footer stays reachable instead of clipping to ~40px.
  if (Math.max(spaceAbove, spaceBelow) < MIN_USABLE_POPOVER_HEIGHT) {
    return { left, top: minTop, width, maxHeight: viewportCap };
  }
  const desired = naturalHeight > 0 ? Math.min(naturalHeight, viewportCap) : viewportCap;
  // Prefer below when it fits; otherwise above when it fits; when neither fits fully, pick the roomier side.
  const openAbove = desired > spaceBelow && (desired <= spaceAbove || spaceAbove > spaceBelow);
  const maxHeight = Math.min(viewportCap, openAbove ? spaceAbove : spaceBelow);
  const renderedHeight = naturalHeight > 0 ? Math.min(naturalHeight, maxHeight) : maxHeight;
  const maxTop = Math.max(minTop, maxBottom - renderedHeight);
  const rawTop = openAbove ? rect.top - POPOVER_GAP - renderedHeight : rect.bottom + POPOVER_GAP;
  const top = Math.max(minTop, Math.min(rawTop, maxTop));
  return { left, top, width, maxHeight };
}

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

/** Starts an empty side chat and opens it; `starting` keeps the button from starting two. */
function useNewSideChat(bot: Bot, parentThreadId: string, onStarted?: () => void) {
  const [starting, setStarting] = useState(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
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
  return <ul className="side-chat-rows scroll-thin">
    {chats.map((chat) => {
      const state = stateLabel(t, chat);
      return <li key={chat.id}>
        <button type="button" className="side-chat-row" aria-current={chat.id === current ? "true" : undefined} onClick={() => onOpen(chat)}>
          <MessageCircle size={14} aria-hidden="true" /><span className="truncate">{displayTitle(t, chat.title)}</span>{state && <span className="side-chat-pill-state" data-state={sideChatState(chat) ?? undefined}>{state}</span>}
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
  const on = useSideChatsOn(parentThreadId, bot);
  const box = useRef<HTMLDivElement>(null);
  const headingId = useId();
  const [placement, setPlacement] = useState<{ left: number; top: number; width: number; maxHeight: number } | null>(null);
  const close = useRef(onClose);
  close.current = onClose;

  // Below the anchor, right-aligned with it; above it when there is no room below (the pill over the composer).
  useLayoutEffect(() => {
    let raf = 0;
    const place = () => {
      const boxEl = box.current;
      const rowsEl = boxEl?.querySelector<HTMLElement>(".side-chat-rows");
      const naturalHeight = boxEl
        ? boxEl.offsetHeight + (rowsEl ? Math.max(0, rowsEl.scrollHeight - rowsEl.clientHeight) : 0)
        : 0;
      const vv = window.visualViewport;
      const viewport = {
        width: vv?.width ?? window.innerWidth,
        height: vv?.height ?? window.innerHeight,
        offsetTop: vv?.offsetTop ?? 0,
        offsetLeft: vv?.offsetLeft ?? 0,
      };
      setPlacement(computePopoverPlacement(anchor?.getBoundingClientRect(), viewport, naturalHeight));
    };
    const onViewportChange = () => {
      place();
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(place);
    };
    place();
    window.addEventListener("resize", onViewportChange);
    const vv = window.visualViewport;
    vv?.addEventListener("resize", onViewportChange);
    vv?.addEventListener("scroll", onViewportChange);
    return () => {
      cancelAnimationFrame(raf);
      window.removeEventListener("resize", onViewportChange);
      vv?.removeEventListener("resize", onViewportChange);
      vv?.removeEventListener("scroll", onViewportChange);
    };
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
  const on = useSideChatsOn(threadId, bot);
  const chats = useSideChats(threadId);
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const popoverId = useId();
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
  const forkPending = useApp((s) => Boolean(s.pendingSideChatForks[threadId]));
  const runs = useApp((s) => s.threadData[threadId]?.runs);
  const chats = useSideChats(parentThreadId);
  const on = useSideChatsOn(parentThreadId, bot);
  const run = bringBackRun(Object.values(runs ?? {}));
  const [working, setWorking] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const blocked = threadBusy(parent) ? `Bring back when ${bot.name} is idle` : !run ? "Bring back after a finished reply" : null;
  const seenThread = useRef<string | null>(null);
  const panelId = useId();
  const tabsId = useId();
  // A just-started side chat may reach this device a moment after the sheet opens: keep it in the strip.
  const tabs = shell && !chats.some((chat) => chat.id === threadId) ? [shell, ...chats] : chats;

  useEffect(() => {
    const escape = (event: KeyboardEvent) => { if (event.key === "Escape") closeSideChat(); };
    window.addEventListener("keydown", escape);
    return () => window.removeEventListener("keydown", escape);
  }, []);
  // Deleted here or on another device (even while the parent chat was unmounted):
  // switch to a surviving side chat for this parent, or close if none remain.
  useEffect(() => {
    if (shell) {
      seenThread.current = threadId;
      return;
    }
    if (seenThread.current === threadId || (parent && !forkPending)) {
      const state = useApp.getState();
      const next = sideChatsOf(state.threads, parentThreadId, state.deletingSideChats).find((chat) => chat.id !== threadId);
      if (next) openSideChat(parentThreadId, next.id);
      else closeSideChat();
    }
  }, [shell, parent, forkPending, threadId, parentThreadId]);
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
        <span className="flex min-w-0 items-center"><span className="side-chat-title">{displayTitle(t, shell?.title)}</span><HelpTip topic="sideChat" /></span>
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
          const title = displayTitle(t, chat.title);
          return <button
            key={chat.id}
            id={`${tabsId}-${chat.id}`}
            type="button"
            role="tab"
            aria-selected={active}
            aria-controls={active ? panelId : undefined}
            tabIndex={active ? 0 : -1}
            className="side-chat-tab"
            title={state ? `${title} · ${state}` : title}
            onClick={() => { if (!active) openSideChat(parentThreadId, chat.id); }}
          >
            <span className="truncate">{title}</span>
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
export function SideChatList({ bot, parentThreadId, archived = false }: { bot: Bot; parentThreadId: string; archived?: boolean }) {
  const t = useT();
  const chats = useSideChats(parentThreadId);
  const on = useSideChatsOn(parentThreadId, bot, archived);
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
