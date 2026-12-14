// T3 Code quotes a passage of an assistant message as a Markdown link with its own scheme:
//
//   [Assistant quote](t3-citation://v1/<environment>/<thread>/<message>?text=…&start=…&end=…&prefix=…&suffix=…&comment=…)
//
// A user message that carries one arrives with that whole link as its text. This splits the text
// into plain parts and quotes, so the bubble shows the quoted passage and the user's comment
// instead of the raw URL. Everything here is data for React text nodes: nothing becomes HTML.

export type CitationPart =
  | { kind: "text"; text: string }
  | { kind: "citation"; text: string; comment: string; threadId: string | null };

/** The quoted passage is clamped in the bubble; this only bounds what a pathological link can carry. */
const MAX_FIELD = 4_000;
const OPENER = /\[([^\]\n]{1,80})\]\(t3-citation:\/\//g;

/**
 * The URL of a citation link that starts at `from` (just after `](`), and where the link ends.
 * T3 encodes its fields with encodeURIComponent, which leaves `(`, `)` and `'` as they are but
 * always encodes whitespace, `[` and `]`. So the URL runs to the first whitespace; inside that run
 * it ends at the `)` before the next link's `[`, or at the last `)`.
 */
function linkEnd(text: string, from: number): { url: string; end: number } | null {
  const space = text.slice(from).search(/\s/);
  const run = space < 0 ? text.slice(from) : text.slice(from, from + space);
  const next = run.indexOf(")[");
  const close = next >= 0 ? next : run.lastIndexOf(")");
  if (close <= 0) return null;
  return { url: run.slice(0, close), end: from + close + 1 };
}

/** One citation's fields, or null when the URL isn't a well-formed v1 citation with a passage. */
export function parseCitationUrl(raw: string): Extract<CitationPart, { kind: "citation" }> | null {
  let url: URL;
  try { url = new URL(raw); } catch { return null; }
  if (url.protocol !== "t3-citation:" || url.host !== "v1") return null;
  // URLSearchParams decodes percent escapes (a malformed one is kept literally, never thrown).
  const text = (url.searchParams.get("text") ?? "").trim();
  if (!text) return null;
  const comment = (url.searchParams.get("comment") ?? "").trim();
  const segments = url.pathname.split("/").filter(Boolean);
  let threadId: string | null = null;
  try { threadId = segments[1] ? decodeURIComponent(segments[1]) : null; } catch { threadId = null; }
  return { kind: "citation", text: text.slice(0, MAX_FIELD), comment: comment.slice(0, MAX_FIELD), threadId };
}

/**
 * The message as plain parts and citations, in order. A link that doesn't parse stays as the text
 * it was. Whitespace between a citation and the next part is dropped, since the quote is a block.
 */
export function splitCitations(text: string): CitationPart[] {
  if (!text.includes("t3-citation://")) return [{ kind: "text", text }];
  const parts: CitationPart[] = [];
  let cursor = 0;
  const pushText = (value: string) => {
    if (!value.trim()) return;
    const last = parts.at(-1);
    if (last?.kind === "text") last.text += value;
    else parts.push({ kind: "text", text: value });
  };
  OPENER.lastIndex = 0;
  for (let match = OPENER.exec(text); match; match = OPENER.exec(text)) {
    const urlStart = match.index + match[0].length - "t3-citation://".length;
    const link = linkEnd(text, urlStart);
    const citation = link && parseCitationUrl(link.url);
    if (!link || !citation) continue;
    pushText(text.slice(cursor, match.index).replace(/\s+$/u, ""));
    parts.push(citation);
    cursor = link.end;
    OPENER.lastIndex = link.end;
  }
  pushText(text.slice(cursor).replace(/^\s+/u, ""));
  return parts.length ? parts : [{ kind: "text", text }];
}
