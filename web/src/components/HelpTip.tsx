// A small "?" (or "What's this?") button that opens a plain-English explanation with an optional link to
// the matching docs section. Non-modal: focus stays on the button, Escape closes it and returns focus, and
// a click or tap anywhere else closes it. The popover is fixed-positioned and clamped to the viewport, so it
// escapes clipped settings cards and never runs off a phone screen.
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import clsx from "clsx";
import { CircleHelp, ExternalLink } from "lucide-react";
import { HELP, type HelpTopicId } from "../lib/remoteSetup";

const GAP = 6;
const MARGIN = 8;
const MAX_WIDTH = 320;

type Box = { left: number; top: number; right: number; bottom: number; width: number; height: number };

/**
 * Where the popover goes: below the button when it fits, else above, centred on the button and kept
 * `MARGIN` px inside the viewport on every side.
 */
export function placePopover(anchor: Box, size: { width: number; height: number }, viewport: { width: number; height: number }) {
  const width = Math.min(size.width, viewport.width - MARGIN * 2);
  const left = Math.max(MARGIN, Math.min(anchor.left + anchor.width / 2 - width / 2, viewport.width - width - MARGIN));
  const below = anchor.bottom + GAP;
  const above = anchor.top - GAP - size.height;
  const fitsBelow = below + size.height <= viewport.height - MARGIN;
  const placement: "below" | "above" = fitsBelow || above < MARGIN ? "below" : "above";
  const top = placement === "below" ? Math.max(MARGIN, Math.min(below, viewport.height - size.height - MARGIN)) : above;
  return { left, top, width, placement };
}

export function HelpTip({ topic, title, children, href, variant = "icon", label, className }: {
  /** A shared entry from HELP; `title`, `children` and `href` override its parts. */
  topic?: HelpTopicId;
  title?: string;
  children?: ReactNode;
  href?: string;
  /** `icon` is a small "?" button; `link` reads "What's this?" (or `label`). */
  variant?: "icon" | "link";
  label?: string;
  className?: string;
}) {
  const entry = topic ? HELP[topic] : undefined;
  const heading = title ?? entry?.title ?? "What's this?";
  const body = children ?? entry?.body;
  const link = href ?? (entry && "href" in entry ? entry.href : undefined);
  const [open, setOpen] = useState(false);
  const [style, setStyle] = useState<CSSProperties>({ left: MARGIN, top: MARGIN, visibility: "hidden" });
  const wrap = useRef<HTMLSpanElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const popover = useRef<HTMLSpanElement>(null);
  const id = useId();
  const popoverId = `help-${id}`;
  const titleId = `help-title-${id}`;

  const close = useCallback((refocus: boolean) => {
    setOpen(false);
    if (refocus) button.current?.focus({ preventScroll: true });
  }, []);

  const place = useCallback(() => {
    const anchor = button.current?.getBoundingClientRect();
    const box = popover.current;
    if (!anchor || !box) return;
    const width = Math.min(MAX_WIDTH, window.innerWidth - MARGIN * 2);
    const { left, top } = placePopover(anchor, { width, height: box.offsetHeight }, { width: window.innerWidth, height: window.innerHeight });
    // A transformed ancestor moves a fixed box with it; measure where it really landed and correct by the difference.
    box.style.left = `${left}px`;
    box.style.top = `${top}px`;
    const landed = box.getBoundingClientRect();
    const dx = landed.width ? landed.left - left : 0;
    const dy = landed.height ? landed.top - top : 0;
    setStyle({ left: left - dx, top: top - dy, width, visibility: "visible" });
  }, []);

  useLayoutEffect(() => {
    if (!open) return;
    place();
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    return () => {
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
    };
  }, [open, place]);

  useEffect(() => {
    if (!open) return;
    // Capture phase, so Escape closes only this popover and not the dialog or side chat around it.
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopImmediatePropagation();
      close(true);
    };
    const onPointer = (event: PointerEvent | MouseEvent) => {
      if (event.target instanceof Node && wrap.current?.contains(event.target)) return;
      close(false);
    };
    window.addEventListener("keydown", onKey, true);
    document.addEventListener("pointerdown", onPointer, true);
    document.addEventListener("mousedown", onPointer, true);
    return () => {
      window.removeEventListener("keydown", onKey, true);
      document.removeEventListener("pointerdown", onPointer, true);
      document.removeEventListener("mousedown", onPointer, true);
    };
  }, [open, close]);

  return <span ref={wrap} className={clsx("help-tip inline-flex align-middle", className)} data-help-topic={topic}
    onBlur={(event) => {
      // Tabbing away closes it; a blur to nothing (a new tab from the docs link, a tap on blank space) doesn't.
      const next = event.relatedTarget;
      if (open && next instanceof Node && !wrap.current?.contains(next)) close(false);
    }}>
    <button ref={button} type="button" aria-expanded={open} aria-controls={popoverId} aria-haspopup="dialog"
      aria-label={variant === "icon" ? `What's this? ${heading}` : undefined}
      title={variant === "icon" ? `What's this? ${heading}` : undefined}
      onClick={(event) => { event.stopPropagation(); event.preventDefault(); setOpen((value) => !value); }}
      className={clsx(variant === "icon"
        ? "help-tip-button ms-1 grid size-5 shrink-0 place-items-center rounded-full text-faint transition-colors hover:bg-hover hover:text-fg focus-visible:text-fg"
        : "help-tip-link inline-flex items-center gap-1 text-[12.5px] text-accent underline-offset-2 hover:underline",
      open && "text-fg")}>
      {variant === "icon" ? <CircleHelp size={14} aria-hidden="true" /> : <><CircleHelp size={13} aria-hidden="true" />{label ?? "What's this?"}</>}
    </button>
    {open && <span ref={popover} id={popoverId} role="dialog" aria-modal="false" aria-labelledby={titleId} style={style}
      onClick={(event) => event.stopPropagation()}
      className="help-tip-popover fixed z-[70] block whitespace-normal max-w-[calc(100vw-16px)] rounded-xl border border-line bg-elevated p-3.5 text-left text-[12.5px] font-normal leading-5 text-fg shadow-[var(--shadow-pop)]">
      <span id={titleId} className="mb-1 block text-[13px] font-semibold">{heading}</span>
      {body && <span className="block whitespace-normal break-words text-muted">{body}</span>}
      {link && <a href={link} target="_blank" rel="noreferrer" className="mt-2 inline-flex items-center gap-1 text-accent underline-offset-2 hover:underline">
        Read the guide<ExternalLink size={12} aria-hidden="true" />
      </a>}
    </span>}
  </span>;
}

/** A Row or Group title followed by its "?" HelpTip. */
export function TitleWithHelp({ children, topic, ...rest }: { children: ReactNode; topic: HelpTopicId; title?: string; href?: string }) {
  return <span className="inline-flex flex-wrap items-center">{children}<HelpTip topic={topic} {...rest} /></span>;
}
