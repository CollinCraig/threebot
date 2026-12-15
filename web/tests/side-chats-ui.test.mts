import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { after, afterEach, beforeEach, mock, test } from "node:test";
import { MessageChannel } from "node:worker_threads";
import { Window } from "happy-dom";
import { buildOnce, domWindow, entryChunk } from "./support.mts";
import { en, validateCatalog, type LocaleCode, type MessageCatalog } from "../../shared/i18n/index.mts";

// Issue #401: several side chats per conversation, and an obvious way to start another one. The real
// side-chat components, store and React DOM; only the T3 transport is mocked.
const channels: MessageChannel[] = [];
globalThis.MessageChannel = class extends MessageChannel { constructor() { super(); channels.push(this); } };
const window = domWindow(new Window({ url: "http://side-chats-ui.test", width: 1400, height: 900 }));
for (const key of ["window", "document", "navigator", "HTMLElement", "HTMLButtonElement", "Element", "Node", "Event", "MouseEvent", "PointerEvent", "KeyboardEvent", "localStorage", "requestAnimationFrame", "cancelAnimationFrame", "IntersectionObserver"]) {
  Object.defineProperty(globalThis, key, { configurable: true, value: window[key as keyof typeof window] });
}
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
globalThis.getComputedStyle = (element) => window.getComputedStyle(element);
const src = fileURLToPath(new URL("../src/", import.meta.url));
const bundle = await buildOnce({
  configFile: false, logLevel: "silent", define: { "process.env.NODE_ENV": '"development"' },
  plugins: [{
    name: "side-chats-ui-test-entry",
    resolveId: (id) => id.endsWith("virtual:side-chats-ui") ? "\0side-chats-ui" : undefined,
    load: (id) => id === "\0side-chats-ui" ? `
      export { createElement, act } from "react";
      export { createRoot } from "react-dom/client";
      export * from ${JSON.stringify(`${src}components/SideChat.tsx`)};
      export { sideChatSignals, sideChatState } from ${JSON.stringify(`${src}lib/sideChats.ts`)};
      export { I18nProvider } from ${JSON.stringify(`${src}i18n/index.tsx`)};
      export { useApp } from ${JSON.stringify(`${src}store.ts`)};
      export { t3 } from ${JSON.stringify(`${src}lib/t3.ts`)};` : undefined,
  }],
  ssr: { noExternal: true }, build: { ssr: "virtual:side-chats-ui", write: false },
});
const dir = await mkdtemp(join(tmpdir(), "side-chats-ui-"));
const file = join(dir, "entry.mjs");
await writeFile(file, entryChunk(bundle).code);
const {
  createElement: h, act, createRoot, I18nProvider, useApp, t3,
  SideChatsButton, SideChatSheet, SideChatPill, SideChatList, sideChatSignals, sideChatState,
} = await import(pathToFileURL(file).href);
after(async () => {
  for (const channel of channels) { channel.port1.close(); channel.port2.close(); }
  await window.happyDOM.close();
  await rm(dir, { recursive: true, force: true });
});

const at = "2026-12-01T10:00:00.000Z";
const later = "2026-12-01T11:00:00.000Z";
const bot = { slug: "roka", name: "Roka", projectId: "project", mainThreadId: "main", shape: "blob", color: "blue" };
type Patch = Record<string, unknown>;
const shell = (id: string, extra: Patch = {}) => ({ id, projectId: "project", title: id, status: "idle", activeRunId: null, latestRunId: null, pendingRuntimeRequest: null, archivedAt: null, lastVisitedAt: null, latestRunCompletedAt: null, lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: id }, createdAt: at, updatedAt: at, ...extra });
const side = (id: string, extra: Patch = {}) => shell(id, { lineage: { parentThreadId: "main", relationshipToParent: "fork", rootThreadId: "main", sideChat: true }, ...extra });
const replied = { latestRunCompletedAt: later };
const working = { status: "running", activeRunId: "r" };
const needsYou = { pendingRuntimeRequest: { id: "q" } };

type Command = { type: string; targetThreadId?: string; threadId?: string; onlyIfUnused?: boolean };
let sent: Command[] = [];
let roots: { unmount: () => void }[] = [];
beforeEach(() => {
  sent = [];
  mock.method(t3, "dispatch", async (command: Command) => {
    sent.push(command);
    if (command.type === "thread.fork" && command.targetThreadId) {
      const id = command.targetThreadId;
      useApp.setState((s: { threads: Record<string, unknown> }) => ({ threads: { ...s.threads, [id]: side(id, { title: "Side chat", updatedAt: "2026-12-02T00:00:00.000Z" }) } }));
    }
    return { sequence: 1 };
  });
  mock.method(t3, "call", async () => ({}));
  useApp.setState({ runtimeFeatures: { sideChats: true }, threads: { main: shell("main") }, threadData: {}, bots: { roka: bot }, sideChat: null });
});
afterEach(async () => {
  for (const root of roots) await act(async () => { root.unmount(); });
  roots = [];
  document.body.innerHTML = "";
  mock.restoreAll();
});

async function render(node: unknown) {
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  roots.push(root);
  await act(async () => { root.render(h(I18nProvider, { initialLocale: "en", persist: false }, node)); });
  return container;
}
const setThreads = (threads: Record<string, unknown>) => act(async () => { useApp.setState({ threads: { main: shell("main"), ...threads } }); });
const click = (element: Element | null | undefined) => act(async () => { assert.ok(element, "the element is there"); (element as HTMLElement).click(); });
const key = (target: Element | Document, name: string) => act(async () => { target.dispatchEvent(new window.KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true })); });
const byText = (root: ParentNode, selector: string, text: string) => Array.from(root.querySelectorAll(selector)).find((element) => element.textContent?.includes(text));
const settle = () => act(async () => { for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve)); });
const popover = () => document.querySelector<HTMLElement>(".side-chats-popover");

test("signals put what needs you first, then fresh replies, then work still going", () => {
  const chats = [side("a", working), side("b", replied), side("c"), side("d", needsYou)];
  assert.deepEqual(sideChatSignals(chats).map((signal: { thread: { id: string } }) => signal.thread.id), ["d", "b", "a"]);
  assert.equal(sideChatState(side("e", { ...replied, lastVisitedAt: "2026-12-01T12:00:00.000Z" })), null);
});

test("the header control is there with no side chats, and its popover explains them and starts one", async () => {
  const container = await render(h(SideChatsButton, { bot, threadId: "main" }));
  const trigger = container.querySelector<HTMLButtonElement>(".side-chats-trigger")!;
  assert.ok(trigger, "the Side chats control shows in the header");
  assert.equal(trigger.getAttribute("aria-label"), "Side chats");
  assert.equal(trigger.getAttribute("aria-haspopup"), "dialog");
  assert.equal(trigger.getAttribute("aria-expanded"), "false");
  assert.equal(trigger.querySelector(".side-chats-count"), null, "no count badge without side chats");
  assert.match(trigger.textContent ?? "", /Side chats/);

  await click(trigger);
  assert.equal(trigger.getAttribute("aria-expanded"), "true");
  const box = popover()!;
  assert.equal(box.getAttribute("role"), "dialog");
  assert.equal(trigger.getAttribute("aria-controls"), box.id);
  assert.equal(document.getElementById(box.getAttribute("aria-labelledby")!)?.textContent, "Side chats");
  assert.match(box.textContent ?? "", /Start a separate detour chat without interrupting your main conversation\. You can bring its result back whenever you're ready\./);
  const create = byText(box, "button", "New side chat") as HTMLButtonElement;
  assert.ok(create, "the popover offers New side chat");
  assert.equal(document.activeElement, create, "focus moves into the popover");

  await click(create);
  await settle();
  const fork = sent.find((command) => command.type === "thread.fork");
  assert.ok(fork, "New side chat forks the conversation");
  assert.deepEqual(useApp.getState().sideChat, { parentThreadId: "main", threadId: fork.targetThreadId });
  assert.equal(popover(), null, "the popover closes once the side chat opens");
  assert.equal(trigger.querySelector(".side-chats-count")?.textContent, "1");
});

test("the header control counts side chats, lists each with its state, and opens the one clicked", async () => {
  await setThreads({ a: side("a", { title: "Why clamp?", ...replied }), b: side("b", { title: "Rename plan", updatedAt: later, ...working }), other: shell("other") });
  const container = await render(h(SideChatsButton, { bot, threadId: "main" }));
  const trigger = container.querySelector<HTMLButtonElement>(".side-chats-trigger")!;
  assert.equal(trigger.querySelector(".side-chats-count")?.textContent, "2");
  assert.equal(trigger.getAttribute("aria-label"), "Side chats (2), 2 have news");
  assert.ok(trigger.querySelector(".side-chats-news"), "a dot says some have news");

  await click(trigger);
  const box = popover()!;
  assert.equal(box.querySelector("h2")?.textContent, "Side chats · 2");
  const rows = Array.from(box.querySelectorAll(".side-chat-row"));
  assert.deepEqual(rows.map((row) => row.textContent), ["Rename planWorking", "Why clamp?Replied"]);
  assert.ok(byText(box, "button", "New side chat"), "New side chat stays one click away");

  // Arrow keys walk the popover's buttons.
  assert.equal(document.activeElement, rows[0]);
  await key(rows[0], "ArrowDown");
  assert.equal(document.activeElement, rows[1]);

  await click(rows[1]);
  assert.deepEqual(useApp.getState().sideChat, { parentThreadId: "main", threadId: "a" });
  assert.equal(popover(), null);
  assert.equal(trigger.getAttribute("aria-expanded"), "false");
});

test("Escape closes the popover and gives focus back, without closing an open side chat", async () => {
  await setThreads({ a: side("a") });
  useApp.setState({ sideChat: { parentThreadId: "main", threadId: "a" } });
  const container = await render(h(SideChatsButton, { bot, threadId: "main" }));
  const trigger = container.querySelector<HTMLButtonElement>(".side-chats-trigger")!;
  await click(trigger);
  assert.ok(popover());
  assert.equal(popover()!.querySelector('[aria-current="true"]')?.textContent, "a", "the open side chat is marked");
  await key(document.activeElement!, "Escape");
  assert.equal(popover(), null);
  assert.equal(document.activeElement, trigger);
  assert.deepEqual(useApp.getState().sideChat, { parentThreadId: "main", threadId: "a" });

  // A click elsewhere closes it too.
  await click(trigger);
  await act(async () => { document.body.dispatchEvent(new window.PointerEvent("pointerdown", { bubbles: true })); });
  assert.equal(popover(), null);
});

test("the header control hides where side chats can't start", async () => {
  useApp.setState({ runtimeFeatures: { sideChats: false } });
  let container = await render(h(SideChatsButton, { bot, threadId: "main" }));
  assert.equal(container.querySelector(".side-chats-trigger"), null, "an old server");
  await act(async () => { useApp.setState({ runtimeFeatures: { sideChats: true }, threads: { main: shell("main"), child: shell("child", { lineage: { parentThreadId: "main", relationshipToParent: "subagent", rootThreadId: "main" } }) } }); });
  container = await render(h(SideChatsButton, { bot, threadId: "child" }));
  assert.equal(container.querySelector(".side-chats-trigger"), null, "a subagent");
  await act(async () => { useApp.setState({ threads: { main: shell("main", { archivedAt: at }) } }); });
  container = await render(h(SideChatsButton, { bot, threadId: "main" }));
  assert.equal(container.querySelector(".side-chats-trigger"), null, "an archived conversation");
});

test("the sheet offers New side chat, and tabs between side chats once there are two", async () => {
  await setThreads({ a: side("a", { title: "First" }) });
  const sheet = () => h(SideChatSheet, { bot, parentThreadId: "main", threadId: useApp.getState().sideChat?.threadId ?? "a" }, h("div", { id: "conversation" }));
  useApp.setState({ sideChat: { parentThreadId: "main", threadId: "a" } });
  const container = await render(h(() => { useApp((s: { sideChat: unknown }) => s.sideChat); return sheet(); }));
  assert.equal(container.querySelector('[role="tablist"]'), null, "one side chat needs no tabs");
  const create = byText(container, ".side-chat-strip button", "New side chat") as HTMLButtonElement;
  assert.ok(create, "the sheet has New side chat");

  await click(create);
  await settle();
  const fork = sent.find((command) => command.type === "thread.fork")!;
  assert.equal(useApp.getState().sideChat?.threadId, fork.targetThreadId, "the new side chat opens in the sheet");
  const tablist = container.querySelector('[role="tablist"]')!;
  assert.ok(tablist, "two side chats get tabs");
  assert.equal(tablist.getAttribute("aria-label"), "Switch side chat");
  const tabs = Array.from(tablist.querySelectorAll<HTMLButtonElement>('[role="tab"]'));
  assert.deepEqual(tabs.map((tab) => tab.textContent), ["Side chat", "First"]);
  const selected = tabs.find((tab) => tab.getAttribute("aria-selected") === "true")!;
  assert.equal(selected.textContent, "Side chat");
  assert.equal(selected.tabIndex, 0);
  const panel = container.querySelector('[role="tabpanel"]')!;
  assert.equal(panel.getAttribute("aria-labelledby"), selected.id);
  assert.equal(selected.getAttribute("aria-controls"), panel.id);
  assert.ok(panel.querySelector("#conversation"), "the conversation is the tab panel");

  // Arrows move focus between tabs; a click switches.
  selected.focus();
  await key(selected, "ArrowRight");
  assert.equal(document.activeElement, tabs[1]);
  await click(tabs[1]);
  assert.deepEqual(useApp.getState().sideChat, { parentThreadId: "main", threadId: "a" });
  assert.equal(container.querySelector('[role="tab"][aria-selected="true"]')?.textContent, "First");
  // The empty side chat left behind is put away like a closed one.
  assert.ok(sent.some((command) => command.type === "thread.delete" && command.threadId === fork.targetThreadId && command.onlyIfUnused === true));
});

test("a tab shows when another side chat has news", async () => {
  await setThreads({ a: side("a", { title: "First" }), b: side("b", { title: "Second", ...needsYou }) });
  useApp.setState({ sideChat: { parentThreadId: "main", threadId: "a" } });
  const container = await render(h(SideChatSheet, { bot, parentThreadId: "main", threadId: "a" }, h("div")));
  const second = byText(container, '[role="tab"]', "Second")!;
  assert.equal(second.querySelector('[role="img"]')?.getAttribute("aria-label"), "Needs you");
});

test("the pill shows one side chat's news, and a count that opens the list when several have news", async () => {
  await setThreads({ a: side("a", { title: "Why clamp?", ...replied }), b: side("b", { title: "Quiet" }) });
  let container = await render(h(SideChatPill, { bot, parentThreadId: "main" }));
  let pill = container.querySelector<HTMLButtonElement>(".side-chat-pill")!;
  assert.equal(pill.textContent, "Why clamp?Replied");
  assert.equal(pill.getAttribute("aria-haspopup"), null);
  await click(pill);
  assert.deepEqual(useApp.getState().sideChat, { parentThreadId: "main", threadId: "a" });

  await act(async () => { useApp.setState({ sideChat: null }); });
  await setThreads({ a: side("a", { title: "Why clamp?", ...replied }), b: side("b", { title: "Rename", ...needsYou }), c: side("c", { title: "Tests", ...working }) });
  container = await render(h(SideChatPill, { bot, parentThreadId: "main" }));
  pill = container.querySelector<HTMLButtonElement>(".side-chat-pill")!;
  assert.match(pill.textContent ?? "", /^3 side chatsNeeds you3$/);
  assert.equal(pill.querySelector(".side-chats-count")?.textContent, "3");
  assert.equal(pill.getAttribute("aria-label"), "Show all side chats: 3 side chats, Needs you");
  assert.equal(pill.getAttribute("aria-expanded"), "false");
  await click(pill);
  assert.equal(pill.getAttribute("aria-expanded"), "true");
  const rows = Array.from(popover()!.querySelectorAll(".side-chat-row")).map((row) => row.textContent);
  assert.equal(rows.length, 3, "every side chat is in the list, none hidden behind the first");
  assert.ok(rows.includes("RenameNeeds you"));
  assert.ok(byText(popover()!, "button", "New side chat"));
});

test("Bot details always shows Side chats: what they are and New side chat when there are none", async () => {
  const container = await render(h(SideChatList, { bot, parentThreadId: "main" }));
  const section = container.querySelector("section")!;
  assert.ok(section, "the section shows with no side chats");
  const heading = document.getElementById(section.getAttribute("aria-labelledby")!)!;
  assert.equal(heading.textContent, "Side chats");
  assert.match(section.textContent ?? "", /Start a separate detour chat without interrupting your main conversation/);
  const create = byText(section, "button", "New side chat") as HTMLButtonElement;
  assert.ok(create);

  await click(create);
  await settle();
  assert.ok(sent.some((command) => command.type === "thread.fork"), "New side chat starts one");
  assert.equal(heading.textContent, "Side chats · 1");
  assert.doesNotMatch(section.textContent ?? "", /Start a separate detour chat/, "the hint goes once there is one");
});

test("Bot details lists several side chats with a count, and opens the one clicked", async () => {
  await setThreads({ a: side("a", { title: "Why clamp?" }), b: side("b", { title: "Rename", updatedAt: later, ...working }) });
  const container = await render(h(SideChatList, { bot, parentThreadId: "main" }));
  const section = container.querySelector("section")!;
  assert.equal(document.getElementById(section.getAttribute("aria-labelledby")!)?.textContent, "Side chats · 2");
  const rows = Array.from(section.querySelectorAll(".side-chat-row"));
  assert.deepEqual(rows.map((row) => row.textContent), ["RenameWorking", "Why clamp?"]);
  await click(rows[1]);
  assert.deepEqual(useApp.getState().sideChat, { parentThreadId: "main", threadId: "a" });
});

test("Bot details keeps existing side chats listed where new ones can't start, and hides an empty section there", async () => {
  useApp.setState({ runtimeFeatures: { sideChats: false } });
  let container = await render(h(SideChatList, { bot, parentThreadId: "main" }));
  assert.equal(container.querySelector("section"), null);
  await setThreads({ a: side("a", { title: "Old" }) });
  container = await render(h(SideChatList, { bot, parentThreadId: "main" }));
  assert.ok(container.querySelector(".side-chat-row"));
  assert.equal(byText(container, "button", "New side chat"), undefined);
});

test("every locale has the side-chat strings, with the same placeholders as English", async () => {
  const keys = Object.keys(en).filter((name) => name.startsWith("chat.sideChats."));
  assert.ok(keys.length >= 10);
  for (const locale of ["es", "pt-BR", "fr", "de", "ja", "zh-CN", "ko"] as const) {
    const { catalog } = await import(`../../shared/i18n/locales/${locale}.mts`) as { catalog: MessageCatalog };
    const result = validateCatalog(locale as LocaleCode, catalog);
    assert.deepEqual(result.issues.filter((issue) => issue.key.startsWith("chat.sideChats.")), [], locale);
    for (const name of keys) assert.ok(catalog[name as keyof MessageCatalog], `${locale} has ${name}`);
  }
});

test("labels follow the chosen language", async () => {
  await setThreads({ a: side("a"), b: side("b") });
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  roots.push(root);
  const { catalog } = await import("../../shared/i18n/locales/de.mts") as { catalog: MessageCatalog };
  await act(async () => { root.render(h(I18nProvider, { initialLocale: "de", persist: false, loaders: { de: async () => catalog } }, h(SideChatList, { bot, parentThreadId: "main" }))); });
  await settle();
  assert.equal(container.querySelector("h3")?.textContent, "Nebenchats · 2");
  assert.ok(byText(container, "button", "Neuer Nebenchat"));
});
