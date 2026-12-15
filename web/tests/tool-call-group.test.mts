import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { after, afterEach, beforeEach, test } from "node:test";
import { MessageChannel } from "node:worker_threads";
import { Window } from "happy-dom";
import { buildOnce, domWindow, entryChunk } from "./support.mts";

const channels: MessageChannel[] = [];
globalThis.MessageChannel = class extends MessageChannel {
  constructor() {
    super();
    channels.push(this);
  }
};
const window = domWindow(new Window({ url: "http://tool-call-group.test" }));
for (const key of ["window", "document", "navigator", "HTMLElement", "Element", "Node", "Event", "MouseEvent", "KeyboardEvent", "requestAnimationFrame", "cancelAnimationFrame"]) {
  Object.defineProperty(globalThis, key, { configurable: true, value: window[key] });
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const src = fileURLToPath(new URL("../src/", import.meta.url));
const bundle = await buildOnce({
  configFile: false,
  logLevel: "silent",
  define: { "process.env.NODE_ENV": '"development"' },
  plugins: [
    {
      name: "tool-call-group-test-entry",
      resolveId: (id) => (id.endsWith("virtual:tool-call-group-tests") ? "\0tool-call-group-tests" : undefined),
      load: (id) =>
        id === "\0tool-call-group-tests"
          ? `
            export { createElement, act } from "react";
            export { createRoot } from "react-dom/client";
            export { ToolCallGroup } from ${JSON.stringify(`${src}components/ToolCallGroup.tsx`)};
            export { buildEntries, stableEntries } from ${JSON.stringify(`${src}lib/transcript.ts`)};
            export * as toolCalls from ${JSON.stringify(`${src}lib/toolCalls.ts`)};`
          : undefined,
    },
  ],
  ssr: { noExternal: true },
  build: { ssr: "virtual:tool-call-group-tests", write: false, rollupOptions: { output: { codeSplitting: false } } },
});
const dir = await mkdtemp(join(tmpdir(), "bot-tool-call-group-"));
const file = join(dir, "entry.mjs");
await writeFile(file, entryChunk(bundle).code);
const { createElement: h, act, createRoot, ToolCallGroup, buildEntries, stableEntries, toolCalls } = await import(pathToFileURL(file).href);
after(async () => {
  for (const c of channels) {
    c.port1.close();
    c.port2.close();
  }
  await window.happyDOM.close();
  await rm(dir, { recursive: true, force: true });
});

const STAMP = "2026-12-08T10:00:00.000Z";
const bot = { slug: "dev", name: "Dev", workspaceRoot: "/repo" };
const ctx = { bot, botsByThread: new Map(), tasks: [], requests: {} };

function makeItem(type: string, extra: Record<string, unknown> = {}) {
  return {
    id: `${type}-${extra.ordinal ?? 1}`,
    threadId: "thread-1",
    runId: "run-1",
    ordinal: 1,
    status: "completed",
    title: null,
    type,
    startedAt: STAMP,
    completedAt: STAMP,
    updatedAt: STAMP,
    parentItemId: null,
    ...extra,
  };
}

let root: any;
let host: HTMLElement;
beforeEach(() => {
  host = document.createElement("main");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  document.body.replaceChildren();
});

const renderGroup = async (entry: unknown, props: Record<string, unknown> = {}) => {
  await act(async () => root.render(h(ToolCallGroup, { entry, ...props })));
};
const click = async (el: Element | null) => {
  assert.ok(el, "expected interactive element");
  await act(async () => {
    el.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
    await Promise.resolve();
  });
};

test("buildEntries groups consecutive completed tool calls into compact summary rows and preserves boundaries", () => {
  const reads = Array.from({ length: 6 }, (_, i) =>
    makeItem("dynamic_tool", {
      id: `read-${i + 1}`,
      ordinal: i + 1,
      toolName: "read_file",
      input: { path: `/repo/src/file${i + 1}.ts` },
    }),
  );
  // Reasoning between tool calls does not split a consecutive tool group; an assistant message does.
  const items = [
    ...reads.slice(0, 3),
    makeItem("reasoning", { id: "think-1", ordinal: 4, text: "thinking" }),
    ...reads.slice(3).map((it, idx) => ({ ...it, ordinal: 5 + idx })),
    makeItem("assistant_message", { id: "msg-1", ordinal: 9, text: "Inspecting commands next." }),
    makeItem("command_execution", { id: "cmd-1", ordinal: 10, input: "npm test", output: "ok" }),
    makeItem("command_execution", { id: "cmd-2", ordinal: 11, input: "npm run typecheck", output: "ok" }),
    makeItem("command_execution", { id: "cmd-3", ordinal: 12, input: "npm run build", output: "ok" }),
    makeItem("assistant_message", { id: "msg-2", ordinal: 13, text: "Applying edits." }),
    makeItem("file_change", { id: "edit-1", ordinal: 14, fileName: "/repo/src/a.ts", oldStr: "const x = 1;\n", newStr: "const x = 2;\n" }),
    makeItem("file_change", { id: "edit-2", ordinal: 15, fileName: "/repo/src/b.ts", diffStr: "@@ -1 +1 @@\n-old\n+new" }),
    // Vault tools and running tools stay out of grouped tool rows.
    makeItem("dynamic_tool", { id: "vault-1", ordinal: 16, toolName: "vault_save_login", status: "failed", input: { password: "secret" } }),
    makeItem("command_execution", { id: "running-1", ordinal: 17, status: "running", input: "sleep 10" }),
  ];

  const entries = buildEntries(items, ctx).filter((e: { kind: string }) => e.kind !== "date");
  const groups = entries.filter((e: { kind: string }) => e.kind === "tool-group");
  assert.equal(groups.length, 3);
  assert.equal(toolCalls.formatToolGroupSummary(groups[0].calls), "Read 6 files");
  assert.equal(toolCalls.formatToolGroupSummary(groups[1].calls), "Ran 3 commands");
  assert.equal(toolCalls.formatToolGroupSummary(groups[2].calls), "Edited 2 files");
  assert.equal(groups[0].calls[0].filePath, "src/file1.ts");
  assert.equal(groups[2].calls[0].additions, 1);
  assert.equal(groups[2].calls[0].deletions, 1);
  assert.equal(groups.flatMap((g: { calls: any[] }) => g.calls).some((c: { id: string }) => c.id === "vault-1" || c.id === "running-1"), false);
});

test("collapsed group expands via accessible button to reveal all items and diff previews with syntax-colored additions/deletions", async () => {
  const entries = buildEntries(
    [
      makeItem("file_change", {
        id: "edit-1",
        ordinal: 1,
        fileName: "/repo/src/math.ts",
        oldStr: "export const a = 1;\nexport const b = 2;\n",
        newStr: "export const a = 1;\nexport const b = 42;\nexport const c = 3;\n",
      }),
      makeItem("file_change", {
        id: "edit-2",
        ordinal: 2,
        fileName: "/repo/src/app.ts",
        diffStr: "@@ -10,2 +10,2 @@\n-console.log('old');\n+console.log('new');",
      }),
    ],
    ctx,
  );
  const group = entries.find((e: { kind: string }) => e.kind === "tool-group");
  await renderGroup(group);

  const trigger = host.querySelector<HTMLButtonElement>(".tool-group-trigger");
  assert.ok(trigger);
  assert.equal(trigger.tagName, "BUTTON");
  assert.equal(trigger.getAttribute("aria-expanded"), "false");
  assert.match(trigger.textContent ?? "", /Edited 2 files/);
  assert.match(trigger.textContent ?? "", /\+3/);
  assert.match(trigger.textContent ?? "", /-2/);
  assert.equal(host.querySelector(".tool-diff"), null, "diff stays collapsed until expanded");

  await click(trigger);
  assert.equal(trigger.getAttribute("aria-expanded"), "true");
  const controlsId = trigger.getAttribute("aria-controls");
  assert.ok(controlsId && document.getElementById(controlsId), "aria-controls points to the expanded panel");

  const diffs = host.querySelectorAll(".tool-diff");
  assert.equal(diffs.length, 2, "expanding reveals inline diff previews for both edits");
  const added = [...host.querySelectorAll('[data-diff-kind="add"]')].map((el) => el.textContent);
  const removed = [...host.querySelectorAll('[data-diff-kind="del"]')].map((el) => el.textContent);
  assert.deepEqual(added, ["+export const b = 42;", "+export const c = 3;", "+console.log('new');"]);
  assert.deepEqual(removed, ["-export const b = 2;", "-console.log('old');"]);
});

test("errors surface first, stay visibly expanded and red-badged while completed calls remain neatly collapsible", async () => {
  const entries = buildEntries(
    [
      makeItem("dynamic_tool", { id: "r1", ordinal: 1, toolName: "read_file", input: { path: "/repo/a.ts" } }),
      makeItem("dynamic_tool", { id: "r2", ordinal: 2, toolName: "read_file", input: { path: "/repo/b.ts" } }),
      makeItem("command_execution", {
        id: "cmd-fail",
        ordinal: 3,
        status: "failed",
        exitCode: 2,
        input: "npm run typecheck",
        output: "src/app.ts(12,5): error TS2322: Type 'string' is not assignable to type 'number'.",
        error: "Typecheck failed with 1 error",
      }),
      makeItem("dynamic_tool", { id: "r3", ordinal: 4, toolName: "read_file", input: { path: "/repo/c.ts" } }),
    ],
    ctx,
  );
  const group = entries.find((e: { kind: string }) => e.kind === "tool-group");
  await renderGroup(group);

  const section = host.querySelector<HTMLElement>(".tool-call-group");
  assert.equal(section?.dataset.toolGroupStatus, "error");
  assert.equal(host.querySelector(".tool-error-badge")?.textContent?.trim(), "1 failed");

  // Error surfaces immediately before clicking anything.
  const surface = host.querySelector('[data-tool-error-surface="true"]');
  assert.ok(surface, "failed call is surfaced visibly outside the collapsed list");
  assert.match(surface.textContent ?? "", /npm run typecheck/);
  assert.match(surface.textContent ?? "", /Failed · exit 2/);
  assert.match(surface.textContent ?? "", /Typecheck failed with 1 error/);
  assert.match(surface.textContent ?? "", /error TS2322/);

  // Completed reads remain tucked away until expanded.
  const trigger = host.querySelector<HTMLButtonElement>(".tool-group-trigger")!;
  assert.equal(trigger.getAttribute("aria-expanded"), "false");
  assert.equal(host.querySelector('[data-tool-id="r1"]'), null);

  await click(trigger);
  assert.equal(trigger.getAttribute("aria-expanded"), "true");
  const rows = [...host.querySelectorAll<HTMLElement>(".tool-row")].map((el) => el.dataset.toolId);
  assert.deepEqual(rows, ["cmd-fail", "r1", "r2", "r3"], "failed call stays ordered first above completed calls");
});

test("errors-only group starts expanded and can be collapsed via its accessible button", async () => {
  const entries = buildEntries(
    [
      makeItem("command_execution", {
        id: "only-err",
        ordinal: 1,
        status: "failed",
        exitCode: 1,
        input: "git push",
        stderr: "fatal: permission denied",
      }),
    ],
    ctx,
  );
  const group = entries.find((e: { kind: string }) => e.kind === "tool-group");
  await renderGroup(group);

  const trigger = host.querySelector<HTMLButtonElement>(".tool-group-trigger")!;
  assert.equal(trigger.getAttribute("aria-expanded"), "true");
  assert.match(host.textContent ?? "", /fatal: permission denied/);

  await click(trigger);
  assert.equal(trigger.getAttribute("aria-expanded"), "false");
  assert.equal(host.querySelector('[data-tool-id="only-err"]'), null);
});

test("shell commands show last-12-line output tail by default with Show full output toggle", async () => {
  const longOutput = Array.from({ length: 25 }, (_, i) => `log line ${i + 1}`).join("\n") + "\n";
  const shortOutput = "line 1\nline 2\nline 3\n";
  const entries = buildEntries(
    [
      makeItem("command_execution", { id: "cmd-long", ordinal: 1, input: "npm test", output: longOutput }),
      makeItem("command_execution", { id: "cmd-short", ordinal: 2, input: "git status", output: shortOutput }),
    ],
    ctx,
  );
  const group = entries.find((e: { kind: string }) => e.kind === "tool-group");
  await renderGroup(group);

  await click(host.querySelector(".tool-group-trigger"));

  const longRow = host.querySelector<HTMLElement>('[data-tool-id="cmd-long"]')!;
  const longPre = longRow.querySelector<HTMLElement>(".tool-shell-output")!;
  assert.equal(longPre.dataset.outputTruncated, "true");
  assert.equal(longPre.textContent?.split("\n").length, 12, "tail displays exactly 12 lines");
  assert.doesNotMatch(longPre.textContent ?? "", /\blog line 1\b/);
  assert.match(longPre.textContent ?? "", /\blog line 14\b/);
  assert.match(longPre.textContent ?? "", /\blog line 25\b/);

  const toggle = longRow.querySelector<HTMLButtonElement>(".tool-output-toggle")!;
  assert.ok(toggle);
  assert.equal(toggle.getAttribute("aria-expanded"), "false");
  assert.match(toggle.textContent ?? "", /Show full output/);

  await click(toggle);
  assert.equal(toggle.getAttribute("aria-expanded"), "true");
  assert.equal(longPre.dataset.outputTruncated, "false");
  assert.equal(longPre.textContent?.split("\n").length, 25);
  assert.match(longPre.textContent ?? "", /\blog line 1\b/);
  assert.match(toggle.textContent ?? "", /Show last 12 lines/);

  // Short output (<= 12 lines) shows directly with no toggle.
  const shortRow = host.querySelector<HTMLElement>('[data-tool-id="cmd-short"]')!;
  assert.equal(shortRow.querySelector(".tool-output-toggle"), null);
  assert.equal(shortRow.querySelector(".tool-shell-output")?.textContent, "line 1\nline 2\nline 3");
});

test("toToolCallSummary generates plain-English one-line labels and preserves structured verification fields", () => {
  const readSummary = toolCalls.toToolCallSummary(
    makeItem("dynamic_tool", { id: "r-1", toolName: "read_file", input: { path: "/repo/site/wuhoo.js", StartLine: 1, EndLine: 50 } }),
    "/repo",
  );
  assert.equal(readSummary?.label, "Read site/wuhoo.js");
  assert.equal(readSummary?.filePath, "site/wuhoo.js");
  assert.deepEqual(readSummary?.input, [
    { name: "StartLine", value: "1" },
    { name: "EndLine", value: "50" },
  ]);

  const listSummary = toolCalls.toToolCallSummary(
    makeItem("dynamic_tool", { id: "l-1", toolName: "list_dir", input: { path: "/repo/src" } }),
    "/repo",
  );
  assert.equal(listSummary?.label, "Listed src/");

  const editSummary = toolCalls.toToolCallSummary(
    makeItem("file_change", { id: "e-1", fileName: "/repo/site/wuhoo.js", oldStr: "a\n", newStr: "b\n" }),
    "/repo",
  );
  assert.equal(editSummary?.label, "Edited site/wuhoo.js");

  const createSummary = toolCalls.toToolCallSummary(
    makeItem("file_change", { id: "e-2", fileName: "/repo/site/new.js", kind: "create", newStr: "export {};\n" }),
    "/repo",
  );
  assert.equal(createSummary?.label, "Created site/new.js");

  const searchSummary = toolCalls.toToolCallSummary(
    makeItem("file_search", { id: "s-1", query: "hero" }),
    "/repo",
  );
  assert.equal(searchSummary?.label, 'Searched for "hero"');
  assert.equal(searchSummary?.target, "hero");

  const webSummary = toolCalls.toToolCallSummary(
    makeItem("web_search", { id: "w-1", query: "threebot release notes" }),
    "/repo",
  );
  assert.equal(webSummary?.label, 'Searched the web for "threebot release notes"');

  const cmdSummary = toolCalls.toToolCallSummary(
    makeItem("command_execution", { id: "c-1", command: "bash -lc 'git status --short'", exitCode: 0 }),
    "/repo",
  );
  assert.equal(cmdSummary?.label, "Ran git status --short");
  assert.equal(cmdSummary?.command, "bash -lc 'git status --short'");

  const navSummary = toolCalls.toToolCallSummary(
    makeItem("dynamic_tool", { id: "b-1", toolName: "browser_navigate", input: { url: "https://example.com/docs" } }),
    "/repo",
  );
  assert.equal(navSummary?.label, "Opened https://example.com/docs");
  assert.equal(navSummary?.target, "https://example.com/docs");

  const shotSummary = toolCalls.toToolCallSummary(
    makeItem("dynamic_tool", { id: "b-2", toolName: "take_screenshot", input: {} }),
    "/repo",
  );
  assert.equal(shotSummary?.label, "Took a screenshot");

  const memSummary = toolCalls.toToolCallSummary(
    makeItem("dynamic_tool", { id: "m-1", toolName: "memory_search", input: { query: "deploy checklist" } }),
    "/repo",
  );
  assert.equal(memSummary?.label, 'Searched memory for "deploy checklist"');

  const mcpSummary = toolCalls.toToolCallSummary(
    makeItem("mcp_tool_call", { id: "t-1", toolName: "mcp__github__list_issues", input: { state: "open" } }),
    "/repo",
  );
  assert.equal(mcpSummary?.label, "Used list issues (github)");
  assert.deepEqual(mcpSummary?.input, [{ name: "state", value: "open" }]);
});

test("every tool call row is expandable even without output, diff, or error, and reveals structured inputs and raw log", async () => {
  const entries = buildEntries(
    [
      makeItem("dynamic_tool", {
        id: "read-no-output",
        ordinal: 1,
        toolName: "read_file",
        input: { path: "/repo/site/wuhoo.js", StartLine: 12, EndLine: 45, apiKey: "sk-live-secret-123" },
      }),
      makeItem("dynamic_tool", {
        id: "bare-tool",
        ordinal: 2,
        toolName: "custom_ping",
      }),
    ],
    ctx,
  );
  const group = entries.find((e: { kind: string }) => e.kind === "tool-group");
  await renderGroup(group);

  // Collapsed group renders no rows or raw logs up front.
  assert.equal(host.querySelectorAll(".tool-row").length, 0);
  assert.equal(host.querySelector(".tool-raw-log"), null);

  await click(host.querySelector(".tool-group-trigger"));

  const readRow = host.querySelector<HTMLElement>('[data-tool-id="read-no-output"]')!;
  const readTrigger = readRow.querySelector<HTMLButtonElement>(".tool-row-trigger")!;
  assert.ok(readTrigger, "read row without output is still an expandable button");
  assert.equal(readTrigger.getAttribute("aria-expanded"), "false");
  assert.equal(readRow.querySelector(".tool-row-detail"), null);

  await click(readTrigger);
  assert.equal(readTrigger.getAttribute("aria-expanded"), "true");
  const detail = readRow.querySelector<HTMLElement>(".tool-row-detail")!;
  assert.ok(detail);
  assert.match(detail.textContent ?? "", /site\/wuhoo\.js/);
  assert.match(detail.textContent ?? "", /StartLine/);
  assert.match(detail.textContent ?? "", /12/);
  assert.match(detail.textContent ?? "", /\[redacted\]/, "secret input values are redacted");
  assert.doesNotMatch(detail.textContent ?? "", /sk-live-secret-123/);

  // Raw log starts collapsed and toggles on demand, with secrets redacted.
  const rawBtn = detail.querySelector<HTMLButtonElement>(".tool-raw-toggle")!;
  assert.equal(rawBtn.getAttribute("aria-expanded"), "false");
  assert.equal(detail.querySelector(".tool-raw-log"), null);
  assert.match(rawBtn.textContent ?? "", /Raw log/);

  await click(rawBtn);
  assert.equal(rawBtn.getAttribute("aria-expanded"), "true");
  assert.match(rawBtn.textContent ?? "", /Hide raw/);
  const rawPre = detail.querySelector<HTMLElement>(".tool-raw-log")!;
  assert.ok(rawPre);
  assert.match(rawPre.textContent ?? "", /"read_file"/);
  assert.match(rawPre.textContent ?? "", /"\[redacted\]"/);
  assert.doesNotMatch(rawPre.textContent ?? "", /sk-live-secret-123/);

  await click(rawBtn);
  assert.equal(rawBtn.getAttribute("aria-expanded"), "false");
  assert.equal(detail.querySelector(".tool-raw-log"), null);

  // Even a bare tool with no input/output expands to reveal tool name + raw log.
  const bareRow = host.querySelector<HTMLElement>('[data-tool-id="bare-tool"]')!;
  const bareTrigger = bareRow.querySelector<HTMLButtonElement>(".tool-row-trigger")!;
  await click(bareTrigger);
  assert.match(bareRow.querySelector(".tool-row-detail")?.textContent ?? "", /custom_ping/);
  assert.ok(bareRow.querySelector(".tool-raw-toggle"));
});

test("long commands display untruncated in a wrapping code block with exit code badge and working Copy button", async () => {
  const longCommand =
    "git log --graph --pretty=format:'%Cred%h%Creset -%C(yellow)%d%Creset %s %Cgreen(%cr) %C(bold blue)<%an>%Creset' --abbrev-commit --since='2 weeks ago' -- web/src/components/ToolCallGroup.tsx web/src/lib/toolCalls.ts";
  let copiedText: string | null = null;
  const originalClipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: {
      writeText: async (text: string) => {
        copiedText = text;
      },
    },
  });

  try {
    const entries = buildEntries(
      [
        makeItem("command_execution", {
          id: "cmd-very-long",
          ordinal: 1,
          command: longCommand,
          exitCode: 0,
        }),
      ],
      ctx,
    );
    const group = entries.find((e: { kind: string }) => e.kind === "tool-group");
    await renderGroup(group);

    await click(host.querySelector(".tool-group-trigger"));
    const row = host.querySelector<HTMLElement>('[data-tool-id="cmd-very-long"]')!;
    // Summary label is shortened while full command block keeps every character.
    const labelText = row.querySelector(".tool-row-label")?.textContent ?? "";
    assert.ok(labelText.startsWith("Ran git log "), `expected plain-English prefix, got: ${labelText}`);
    assert.ok(labelText.length < longCommand.length, "row label stays concise");

    const cmdBlock = row.querySelector<HTMLElement>(".tool-command-block")!;
    assert.ok(cmdBlock);
    assert.equal(cmdBlock.textContent, longCommand, "full command is never permanently truncated");

    const exitBadge = row.querySelector<HTMLElement>(".tool-exit-badge")!;
    assert.equal(exitBadge.textContent?.trim(), "exit 0");
    assert.equal(exitBadge.dataset.exitCode, "0");

    const copyBtn = row.querySelector<HTMLButtonElement>(".tool-copy-btn")!;
    assert.ok(copyBtn);
    await click(copyBtn);
    assert.equal(copiedText, longCommand);
    assert.match(copyBtn.textContent ?? "", /Copied/);
  } finally {
    if (originalClipboard) Object.defineProperty(navigator, "clipboard", originalClipboard);
    else delete (navigator as unknown as Record<string, unknown>).clipboard;
  }

  // Verify CSS wrapping and scroll rules so long commands and outputs can never be trapped.
  const css = await readFile(new URL("../src/components/ToolCallGroup.css", import.meta.url), "utf8");
  assert.match(css, /\.tool-command-block\s*\{[^}]*white-space:\s*pre-wrap;[^}]*overflow-wrap:\s*anywhere;/s);
  assert.match(css, /\.tool-command-block\s*\{[^}]*overflow-y:\s*auto;/s);
  assert.match(css, /\.tool-shell-output\s*\{[^}]*overflow-x:\s*auto;[^}]*overflow-y:\s*auto;/s);
});

test("image extraction renders safe inline thumbnails and workspace chips while blocking unsafe URIs", async () => {
  const pngDataUrl = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

  assert.equal(toolCalls.safeImageSrc(pngDataUrl), pngDataUrl);
  assert.equal(toolCalls.safeImageSrc("https://cdn.example.com/shot.png"), "https://cdn.example.com/shot.png");
  assert.equal(toolCalls.safeImageSrc("javascript:alert(1)"), null);
  assert.equal(toolCalls.safeImageSrc("vbscript:msgbox(1)"), null);
  assert.equal(toolCalls.safeImageSrc("data:text/html;base64,PHNjcmlwdD48L3NjcmlwdD4="), null);
  assert.equal(toolCalls.safeImageSrc("data:image/svg+xml;base64,PHN2Zz48L3N2Zz4="), null);
  assert.equal(toolCalls.safeImageSrc("http://insecure.example/a.png"), null);

  const mcpShot = toolCalls.toToolCallSummary(
    makeItem("mcp_tool_call", {
      id: "mcp-shot",
      ordinal: 1,
      toolName: "browser_screenshot",
      output: {
        content: [
          { type: "image", mimeType: "image/png", data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==" },
          { type: "image_url", image_url: { url: "javascript:alert(1)" } },
        ],
        imageUrl: "vbscript:evil()",
      },
    }),
    "/repo",
  );
  assert.equal(mcpShot?.label, "Took a screenshot");
  assert.equal(mcpShot?.images?.length, 1, "unsafe javascript:/vbscript: image URLs are filtered out");
  assert.equal(mcpShot?.images?.[0].kind, "url");

  const readImage = toolCalls.toToolCallSummary(
    makeItem("dynamic_tool", {
      id: "read-img",
      ordinal: 2,
      toolName: "read_file",
      input: { path: "/repo/shots/hero.png" },
    }),
    "/repo",
  );
  assert.equal(readImage?.label, "Read shots/hero.png");
  assert.deepEqual(readImage?.images, [{ kind: "workspace", path: "shots/hero.png", alt: "hero.png" }]);

  // Traversal outside workspace is rejected.
  const escapeImg = toolCalls.toToolCallSummary(
    makeItem("dynamic_tool", {
      id: "escape-img",
      ordinal: 3,
      toolName: "read_file",
      input: { path: "/etc/passwd.png" },
    }),
    "/repo",
  );
  assert.equal(escapeImg?.images, undefined);

  // Component-level defense-in-depth: even hand-crafted unsafe URLs never render as <img>.
  const openedFiles: string[] = [];
  const manualGroup = {
    kind: "tool-group" as const,
    id: "tg-images",
    runId: "run-1",
    calls: [
      {
        id: "img-call",
        category: "tool" as const,
        name: "browser_screenshot",
        label: "Took a screenshot",
        status: "completed" as const,
        images: [
          { kind: "url" as const, src: pngDataUrl, alt: "Safe screenshot" },
          { kind: "url" as const, src: "javascript:alert(1)", alt: "XSS" },
          { kind: "url" as const, src: "vbscript:msgbox(1)", alt: "VB" },
          { kind: "workspace" as const, path: "shots/hero.png", alt: "hero.png" },
        ],
      },
    ],
  };

  await renderGroup(manualGroup, { onOpenFile: (path: string) => openedFiles.push(path) });
  await click(host.querySelector(".tool-group-trigger"));
  const row = host.querySelector<HTMLElement>('[data-tool-id="img-call"]')!;
  assert.match(row.querySelector(".tool-row-media-badge")?.getAttribute("aria-label") ?? "", /2 images/);

  await click(row.querySelector(".tool-row-trigger"));
  const imgs = [...row.querySelectorAll<HTMLImageElement>(".tool-image-thumb-img")];
  assert.equal(imgs.length, 1, "only the safe raster data URL renders as an <img>");
  assert.equal(imgs[0].getAttribute("src"), pngDataUrl);

  const chip = row.querySelector<HTMLButtonElement>(".tool-image-chip");
  assert.ok(chip, "workspace image renders clickable chip when no signed thread URL is active");
  await click(chip);
  assert.deepEqual(openedFiles, ["shots/hero.png"]);

  // When resolveImage supplies a safe signed /t3/ asset URL, workspace & tool-output images render thumbnails,
  // while rejecting unsafe resolved values like javascript:.
  await renderGroup(manualGroup, {
    threadId: "thread-1",
    resolveImage: async (img: { kind: string; path?: string }) =>
      img.kind === "workspace" ? "/t3/assets/signed-hero.png" : "javascript:alert(1)",
  });
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
  const resolvedImgs = [...host.querySelectorAll<HTMLImageElement>(".tool-image-thumb-img")].map((el) => el.getAttribute("src"));
  assert.deepEqual(resolvedImgs, [pngDataUrl, "/t3/assets/signed-hero.png"]);
});

test("rawToolLog bounds huge payloads and omits inline base64 blobs, and cached summaries preserve memoized references", () => {
  const proseChunk = "verified tool output line with spaces and punctuation; ".repeat(65);
  const bounded = toolCalls.rawToolLog({
    id: "big-1",
    dataUrl: `data:image/png;base64,${"A".repeat(2_000)}`,
    nested: Array.from({ length: 30 }, (_, i) => ({ idx: i, text: proseChunk })),
  });
  assert.ok(bounded.length <= toolCalls.RAW_LOG_LIMIT + 120, "raw log is cleanly bounded");
  assert.match(bounded, /image\/png data · \d+ characters omitted/);
  assert.match(bounded, /raw log truncated/);

  const item = makeItem("dynamic_tool", {
    id: "memo-1",
    ordinal: 1,
    toolName: "read_file",
    input: { path: "/repo/src/index.ts" },
  });
  const first = toolCalls.toToolCallSummary(item, "/repo");
  const second = toolCalls.toToolCallSummary(item, "/repo");
  assert.equal(first, second, "unchanged item reuses exact ToolCallSummary object reference");

  const prev = buildEntries([item], ctx);
  const next = stableEntries(prev, buildEntries([item], ctx));
  assert.equal(next, prev, "stableEntries preserves exact array identity for unchanged tool groups");
});
