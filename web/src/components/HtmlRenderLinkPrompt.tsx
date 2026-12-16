import { useCallback, useEffect, useState, type ReactNode, type RefObject } from "react";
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

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

/**
 * Opens the links a sandboxed HTML frame asks for. Usually that is immediate; when the request might borrow
 * activation from a click elsewhere in Threebot (see `htmlRenderLinkGuard`), it shows a small prompt and
 * opens from the user's click on it instead. `inline` renders the prompt in place (inside a modal
 * `<dialog>`, which keeps the rest of the page inert); otherwise it goes to `document.body`.
 */
export function useHtmlRenderLinks(
  frameRef: RefObject<HTMLIFrameElement | null>,
  options?: { inline?: boolean },
): { openLink: (link: HtmlRenderOpenLinkMessage) => void; prompt: ReactNode } {
  const [pending, setPending] = useState<HtmlRenderOpenLinkMessage | null>(null);
  // Watch interactions from the first card on, so a request can be judged against what came before it.
  useEffect(() => installHtmlRenderLinkGuard(window), []);
  useEffect(() => {
    if (!pending) return;
    const timer = window.setTimeout(() => setPending(null), PROMPT_TIMEOUT_MS);
    return () => window.clearTimeout(timer);
  }, [pending]);

  const openLink = useCallback(
    (link: HtmlRenderOpenLinkMessage) => {
      if (openHtmlRenderLink(frameRef.current, link) === "confirm") setPending(link);
    },
    [frameRef],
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
  return { openLink, prompt: prompt && !options?.inline ? createPortal(prompt, document.body) : prompt };
}

export function HtmlRenderLinkPrompt({ url, onOpen, onDismiss }: { url: string; onOpen: () => void; onDismiss: () => void }) {
  const host = hostOf(url);
  return (
    <div className="html-render-link-prompt" role="group" aria-label="Open link" data-html-render-link-prompt>
      <span className="html-render-link-prompt-text" role="status">
        Open <strong title={url}>{host}</strong> in a new tab?
      </span>
      <button type="button" className="html-render-link-prompt-open" onClick={onOpen}>
        Open
        <ExternalLink size={14} aria-hidden="true" />
      </button>
      <button type="button" className="html-render-link-prompt-dismiss" onClick={onDismiss} aria-label="Dismiss">
        <X size={15} aria-hidden="true" />
      </button>
    </div>
  );
}
