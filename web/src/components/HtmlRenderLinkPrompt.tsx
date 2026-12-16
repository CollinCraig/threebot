import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";
import { ExternalLink, X } from "lucide-react";
import { installHtmlRenderLinkGuard } from "../lib/htmlRenderLinkGuard";
import {
  openConfirmedHtmlRenderLink,
  openHtmlRenderLink,
  type HtmlRenderOpenLinkMessage,
} from "../lib/htmlRenderProtocol";
import "./HtmlRender.css";

const PROMPT_TIMEOUT_MS = 12_000;

/** The full origin (scheme, host and port; punycode for IDNs), never cut short. */
function originOf(url: string): string {
  try {
    return new URL(url).origin;
  } catch {
    return url;
  }
}

/**
 * Opens the links a sandboxed HTML frame asks for. Usually that is immediate; when the request might borrow
 * activation from a click elsewhere in Threebot (see `htmlRenderLinkGuard`), it shows a small prompt and
 * opens from the user's click on it instead. `inline` renders the prompt in place (inside a modal
 * `<dialog>`, which keeps the rest of the page inert); otherwise it goes to `document.body`.
 *
 * The prompt is bound to the request that raised it: while it is up, every other request from the frame
 * is dropped (so a frame cannot swap the destination under the user's click), and it goes away when
 * `resetKey` changes (a new document or viewer), when `clearPrompt` is called (the frame reloaded), on
 * `Escape`, or after a timeout.
 */
export function useHtmlRenderLinks(
  frameRef: RefObject<HTMLIFrameElement | null>,
  options?: { inline?: boolean; resetKey?: unknown },
): {
  openLink: (link: HtmlRenderOpenLinkMessage) => void;
  /** Close the prompt, if one is up; `true` when it was. */
  clearPrompt: () => boolean;
  prompt: ReactNode;
} {
  const [pending, setPendingState] = useState<HtmlRenderOpenLinkMessage | null>(null);
  // Read synchronously: two requests can arrive before React renders the first prompt.
  const pendingRef = useRef<HtmlRenderOpenLinkMessage | null>(null);
  const setPending = useCallback((next: HtmlRenderOpenLinkMessage | null) => {
    pendingRef.current = next;
    setPendingState(next);
  }, []);
  const clearPrompt = useCallback(() => {
    if (!pendingRef.current) return false;
    setPending(null);
    return true;
  }, [setPending]);

  // Also installed when the guard module loads; this covers a window it was not loaded in.
  useEffect(() => installHtmlRenderLinkGuard(window), []);
  const resetKey = options?.resetKey;
  useEffect(() => {
    clearPrompt();
  }, [resetKey, clearPrompt]);
  useEffect(() => {
    if (!pending) return;
    const timer = window.setTimeout(() => setPending(null), PROMPT_TIMEOUT_MS);
    // Escape dismisses the prompt first, before any dialog or sheet around it sees the key.
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      setPending(null);
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [pending, setPending]);

  const openLink = useCallback(
    (link: HtmlRenderOpenLinkMessage) => {
      // Never replace the URL the user is being asked about: drop everything until they answer.
      if (pendingRef.current) return;
      if (openHtmlRenderLink(frameRef.current, link) === "confirm") setPending(link);
    },
    [frameRef, setPending],
  );

  const prompt = pending ? (
    <HtmlRenderLinkPrompt
      url={pending.url}
      onOpen={() => {
        openConfirmedHtmlRenderLink(window, frameRef.current, pending);
        setPending(null);
      }}
      onDismiss={() => setPending(null)}
    />
  ) : null;
  return { openLink, clearPrompt, prompt: prompt && !options?.inline ? createPortal(prompt, document.body) : prompt };
}

export function HtmlRenderLinkPrompt({ url, onOpen, onDismiss }: { url: string; onOpen: () => void; onDismiss: () => void }) {
  const origin = originOf(url);
  const rootRef = useRef<HTMLDivElement>(null);
  const dismissRef = useRef<HTMLButtonElement>(null);
  // Focus Dismiss (the safe choice) when the prompt appears; give focus back when it goes, if it was here.
  useLayoutEffect(() => {
    const root = rootRef.current;
    const doc = root?.ownerDocument ?? document;
    const previous = doc.activeElement;
    dismissRef.current?.focus({ preventScroll: true });
    // Runs before the prompt leaves the DOM, so focus may still be on one of its buttons.
    return () => {
      const active = doc.activeElement;
      const hadFocus = !active || active === doc.body || Boolean(root?.contains(active));
      if (hadFocus && previous instanceof HTMLElement && previous !== doc.body && previous.isConnected) {
        previous.focus({ preventScroll: true });
      }
    };
  }, []);
  return (
    <div ref={rootRef} className="html-render-link-prompt" role="group" aria-label="Open link" data-html-render-link-prompt>
      <span className="html-render-link-prompt-text" role="status">
        Open <strong className="html-render-link-prompt-origin" title={url}>{origin}</strong> in a new tab?
      </span>
      <button type="button" className="html-render-link-prompt-open" onClick={onOpen}>
        Open
        <ExternalLink size={14} aria-hidden="true" />
      </button>
      <button ref={dismissRef} type="button" className="html-render-link-prompt-dismiss" onClick={onDismiss} aria-label="Dismiss">
        <X size={15} aria-hidden="true" />
      </button>
    </div>
  );
}
