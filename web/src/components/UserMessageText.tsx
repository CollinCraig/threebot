import { createElement, memo, useMemo } from "react";
import { mentionSegments } from "../../../server/mention-rules.mts";
import { BotMention } from "./BotMention";
import { optionalView } from "./optionalView";
import type { Bot } from "../lib/types";
import { useApp } from "../store";

// Few messages quote T3 Code, so the citation parser and its inset load on first use. Until then,
// and offline before the chunk is cached, the message shows as plain text.
const Citations = optionalView(() => import("./CitationText").then((module) => module.default));

/**
 * The text of a user's message with `@Bot` mentions drawn as the same chip the rest of the app
 * uses (avatar + name + colour). The user's text deliberately does not go through Markdown: it
 * keeps its literal formatting and only the mentions are replaced. A passage quoted from T3 Code
 * (a `t3-citation://` link) shows as an inset quote with the user's comment under it.
 */
export const UserMessageText = memo(function UserMessageText({ text, muted = false }: { text: string; muted?: boolean }) {
  const bots = useApp((s) => s.bots);
  // Only the names matter for parsing, and polling replaces the Bot objects even when the names
  // have not changed, so the key is built from names.
  const namesKey = useMemo(
    () => Object.values(bots).map((bot) => bot.name).filter((name) => name.trim() !== "").join("\u0000"),
    [bots]
  );
  const segments = useMemo(() => mentionSegments(text, namesKey === "" ? [] : namesKey.split("\u0000")), [text, namesKey]);

  if (text.includes("t3-citation://")) return <Citations text={text} muted={muted} Text={UserMessageText} h={createElement} loading={text} failed={text} />;
  if (!segments.some((segment) => segment.bot !== undefined)) return <>{text}</>;

  const byName = new Map<string, Bot>(Object.values(bots).map((bot) => [bot.name.toLowerCase(), bot]));
  return (
    <>
      {segments.map((segment, index) => {
        const bot = segment.bot === undefined ? undefined : byName.get(segment.bot.toLowerCase());
        return bot ? <BotMention key={`${index}:${bot.slug}`} bot={bot} muted={muted} /> : <span key={index}>{segment.text}</span>;
      })}
    </>
  );
});
