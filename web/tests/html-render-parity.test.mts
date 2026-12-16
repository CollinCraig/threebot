import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, beforeEach, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { MessageChannel } from "node:worker_threads";
import { Window } from "happy-dom";
import { JSDOM } from "jsdom";
import { buildOnce, domWindow, entryChunk } from "./support.mts";

const channels: MessageChannel[] = [];
globalThis.MessageChannel = class extends MessageChannel {
  constructor() {
    super();
    channels.push(this);
  }
} as unknown as typeof MessageChannel;

const window = domWindow(
  new Window({
    url: "https://html-render-parity.test/",
    width: 1280,
    height: 840,
    settings: { navigation: { disableChildFrameNavigation: true } },
  }),
);
for (const key of [
  "window",
  "document",
  "navigator",
  "HTMLElement",
  "Element",
  "Node",
  "Event",
  "MouseEvent",
  "KeyboardEvent",
  "MessageEvent",
  "DOMParser",
  "XMLSerializer",
  "localStorage",
  "requestAnimationFrame",
  "cancelAnimationFrame",
  "Blob",
  "File",
]) {
  Object.defineProperty(globalThis, key, { configurable: true, value: window[key] });
}
globalThis.getComputedStyle = window.getComputedStyle.bind(window);
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const webRoot = fileURLToPath(new URL("..", import.meta.url));
const src = fileURLToPath(new URL("../src/", import.meta.url));
const shared = fileURLToPath(new URL("../../shared/", import.meta.url));

const bundle = await buildOnce({
  root: webRoot,
  configFile: false,
  logLevel: "silent",
  define: { "process.env.NODE_ENV": '"development"' },
  plugins: [
    {
      name: "html-render-parity-test-entry",
      resolveId: (id) => (id.endsWith("virtual:html-render-parity") ? "\0html-render-parity" : undefined),
      load: (id) =>
        id === "\0html-render-parity"
          ? `
            export { createElement, act } from "react";
            export { createRoot } from "react-dom/client";
            export * from ${JSON.stringify(`${shared}theme-preferences.mts`)};
            export * from ${JSON.stringify(`${src}lib/vscodeThemeImport.ts`)};
            export * from ${JSON.stringify(`${src}lib/themeEngine.ts`)};
            export * from ${JSON.stringify(`${src}lib/htmlRenderProtocol.ts`)};
            export * from ${JSON.stringify(`${src}lib/workspacePage.ts`)};
            export * from ${JSON.stringify(`${src}lib/useHtmlRenderTheme.ts`)};
            export { setKeyboardShortcutsMode } from ${JSON.stringify(`${src}lib/shortcuts.ts`)};
            export { HtmlRenderFrame } from ${JSON.stringify(`${src}components/HtmlRenderFrame.tsx`)};
            export { HtmlRenderDialog } from ${JSON.stringify(`${src}components/HtmlRenderDialog.tsx`)};
          `
          : undefined,
    },
  ],
  ssr: { noExternal: true },
  build: { ssr: "virtual:html-render-parity", write: false },
});

const entry = entryChunk(bundle);
const testDir = await mkdtemp(join(tmpdir(), "bot-html-render-parity-"));
const testEntry = join(testDir, "bundle.mjs");
await writeFile(testEntry, entry.code);

const mod = await import(pathToFileURL(testEntry).href);
const {
  createElement: h,
  act,
  createRoot,
  DEFAULT_THEME_PREFERENCES,
  parseVsCodeTheme,
  applyThemePreferences,
  HTML_RENDER_CSP,
  HTML_RENDER_DIALOG_MAX_WIDTH,
  HTML_RENDER_HEIGHT_CACHE_MAX,
  HTML_RENDER_MAX_FIT_HEIGHT,
  HTML_RENDER_SANDBOX,
  HTML_RENDER_THEME_MESSAGE_TYPE,
  HTML_RENDER_RESIZE_MESSAGE_TYPE,
  HTML_RENDER_SHORTCUT_MESSAGE_TYPE,
  HTML_RENDER_OPEN_LINK_MESSAGE_TYPE,
  HTML_RENDER_JSONRPC_OPEN_LINK_METHOD,
  HTML_RENDER_ANCHOR_MESSAGE_TYPE,
  HTML_RENDER_READY_MESSAGE_TYPE,
  parseSafeExternalHttpUrl,
  parseHtmlRenderMessage,
  openHtmlRenderLink,
  buildHtmlLinkBridgeScript,
  BOT_PAGE_SANDBOX,
  BOT_PAGE_CSP,
  LruHeightCache,
  measuredContentHeights,
  heightCacheKey,
  resolveBreakpointHeight,
  resolveInitialRenderHeight,
  computeZoomedLayoutWidth,
  parseCssColor,
  contrastRatioCss,
  graphicColorOn,
  buildAccessibleChartPalette,
  buildHtmlRenderSrcDoc,
  buildStandaloneDownloadHtml,
  renderHtmlToPngBlob,
  themedWorkspacePage,
  readActiveHtmlRenderTheme,
  buildHtmlPreviewThemePayload,
  setKeyboardShortcutsMode,
  HtmlRenderFrame,
  HtmlRenderDialog,
} = mod;

const flush = () => new Promise((resolve) => setImmediate(resolve));
const settle = async (fn: () => unknown) => {
  await act(async () => {
    await fn();
    await flush();
  });
};

let host: HTMLElement;
let root: ReturnType<typeof createRoot>;

beforeEach(() => {
  measuredContentHeights.clear();
  document.documentElement.className = "dark";
  document.documentElement.dataset.palette = "amoled";
  document.documentElement.dataset.themeId = "amoled";
  document.documentElement.removeAttribute("style");
  document.head.replaceChildren();
  host = document.createElement("main");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await settle(() => root.unmount());
  document.body.replaceChildren();
  document.body.style.overflow = "";
});

after(async () => {
  for (const channel of channels) {
    channel.port1.close();
    channel.port2.close();
  }
  await window.happyDOM.close();
  await rm(testDir, { recursive: true });
});

test("width-breakpoint height interpolation clamps bounds, interpolates linearly, and respects 20,000px cap", () => {
  const heights = [
    [1144, 420],
    [320, 920],
    [720, 620],
  ] as const;

  assert.equal(resolveBreakpointHeight(heights, 240), 920);
  assert.equal(resolveBreakpointHeight(heights, 320), 920);
  assert.equal(resolveBreakpointHeight(heights, 520), 770);
  assert.equal(resolveBreakpointHeight(heights, 720), 620);
  assert.equal(resolveBreakpointHeight(heights, 932), 520);
  assert.equal(resolveBreakpointHeight(heights, 1144), 420);
  assert.equal(resolveBreakpointHeight(heights, 1800), 420);

  // Fallback and upper bound cap at HTML_RENDER_MAX_FIT_HEIGHT (20,000px)
  assert.equal(HTML_RENDER_MAX_FIT_HEIGHT, 20_000);
  assert.equal(resolveBreakpointHeight([], 600, 512), 512);
  assert.equal(resolveBreakpointHeight([[320, 35_000]], 320), 20_000);
  assert.equal(resolveBreakpointHeight([[320, 16_500]], 320), 16_500);
});

test("LRU measuredContentHeights cache enforces 200-entry capacity, LRU eviction order, and 20,000px cap", () => {
  assert.equal(measuredContentHeights.capacity, HTML_RENDER_HEIGHT_CACHE_MAX);
  assert.equal(measuredContentHeights.capacity, 200);

  const lru = new LruHeightCache(3);
  lru.set("a", 400);
  lru.set("b", 500);
  lru.set("c", 600);
  // Touch "a" so "b" becomes least recently used
  assert.equal(lru.get("a"), 400);
  lru.set("d", 700);
  assert.equal(lru.has("b"), false);
  assert.equal(lru.has("a"), true);
  assert.equal(lru.has("c"), true);
  assert.equal(lru.has("d"), true);

  // Cap at 20,000px and ignore invalid values
  assert.equal(lru.set("huge", 45_000), 20_000);
  assert.equal(lru.get("huge"), 20_000);
  assert.equal(lru.set("bad", Number.NaN), undefined);
  assert.equal(lru.set("neg", -20), undefined);

  // Shared 200-entry cache evicts oldest entries past 200
  for (let i = 0; i < 205; i++) {
    measuredContentHeights.set(`item-${i}@640`, 300 + i);
  }
  assert.equal(measuredContentHeights.size, 200);
  assert.equal(measuredContentHeights.has("item-0@640"), false);
  assert.equal(measuredContentHeights.has("item-4@640"), false);
  assert.equal(measuredContentHeights.get("item-204@640"), 504);

  // Width bucketing stabilizes minor jitter
  assert.equal(heightCacheKey("viz-1", 641), heightCacheKey("viz-1", 639));
  assert.notEqual(heightCacheKey("viz-1", 640), heightCacheKey("viz-1", 720));

  // Initial height prefers LRU cache hit over breakpoint estimate
  const customCache = new LruHeightCache(10);
  customCache.set(heightCacheKey("viz-2", 640), 1_850);
  assert.equal(
    resolveInitialRenderHeight({
      cacheKey: "viz-2",
      containerWidth: 640,
      heights: [[640, 480]],
      cache: customCache,
    }),
    1_850,
  );
});

test("WCAG 3:1 graphicColorOn contrast solver handles hex, rgb, hsl, oklch, and all built-in + custom themes", () => {
  // Color parsing across formats
  assert.deepEqual(parseCssColor("#3b82f6"), [59, 130, 246, 1]);
  assert.deepEqual(parseCssColor("rgb(59 130 246 / 50%)"), [59, 130, 246, 0.5]);
  assert.ok(parseCssColor("oklch(0.759 0.106 242)") !== null);
  assert.ok(parseCssColor("hsl(210 80% 50%)") !== null);
  assert.ok(parseCssColor("color(srgb 0.2 0.5 0.9)") !== null);

  // Preserves already high-contrast colors
  const preserved = graphicColorOn("#60a5fa", "#000000", 3);
  assert.equal(preserved, "#60a5fa");

  // Solves low-contrast dark-on-dark to >= 3.0:1
  const fixedDark = graphicColorOn("#1f1e2e", "#000000", 3);
  assert.ok((contrastRatioCss(fixedDark, "#000000") ?? 0) >= 3.0);

  // Solves low-contrast light-on-light to >= 3.0:1
  const fixedLight = graphicColorOn("#e5e7eb", "#ffffff", 3);
  assert.ok((contrastRatioCss(fixedLight, "#ffffff") ?? 0) >= 3.0);

  // Solves OKLCH low-contrast foreground on OKLCH background
  const fixedOklch = graphicColorOn("oklch(0.92 0.03 326)", "oklch(0.982 0.010 326)", 3);
  assert.ok((contrastRatioCss(fixedOklch, "oklch(0.982 0.010 326)") ?? 0) >= 3.0);

  // Every built-in palette (dark + light faces) guarantees WCAG >= 3:1 on accent and all 6 chart tokens
  const cases: Array<[dark: boolean, palette: string]> = [
    [true, "amoled"],
    [true, "graphite"],
    [true, "grokbot"],
    [false, "grokbot"],
    [true, "midnight"],
    [false, "midnight"],
    [true, "t3"],
    [false, "t3"],
    [true, "t3-chat"],
    [false, "t3-chat"],
    [true, "grove"],
    [false, "grove"],
    [true, "ocean"],
    [false, "ocean"],
    [true, "ember"],
    [false, "ember"],
    [true, "iris"],
    [false, "iris"],
  ];

  for (const [dark, palette] of cases) {
    document.documentElement.classList.toggle("dark", dark);
    document.documentElement.dataset.palette = palette;
    document.documentElement.dataset.themeId = palette;
    const tokens = readActiveHtmlRenderTheme(document);
    const accentRatio = contrastRatioCss(tokens.accent, tokens.background) ?? 0;
    assert.ok(accentRatio >= 3.0, `${palette} (${dark ? "dark" : "light"}) accent contrast ${accentRatio} >= 3`);
    assert.equal(tokens.charts.length, 6);
    assert.equal(new Set(tokens.charts).size, 6, `${palette} charts are 6 distinct colors`);
    for (const c of tokens.charts) {
      const ratio = contrastRatioCss(c, tokens.background) ?? 0;
      assert.ok(ratio >= 3.0, `${palette} chart color ${c} contrast ${ratio} >= 3`);
    }
  }

  // Custom imported VS Code theme + custom fonts flow into active theme & htmlPreviewTheme payload
  const parsed = parseVsCodeTheme(
    {
      name: "Oceanic Test",
      type: "dark",
      colors: {
        "editor.background": "#101828",
        "editor.foreground": "#f8fafc",
        "sideBar.background": "#0b1220",
        "focusBorder": "#38bdf8",
        "button.background": "#38bdf8",
      },
    },
    { id: "vscode:oceanic-test", source: "vscode" },
  );
  applyThemePreferences(
    {
      ...DEFAULT_THEME_PREFERENCES,
      themeSource: "vscode",
      activeThemeId: parsed.theme.id,
      importedThemes: [parsed.theme],
      typography: {
        ...DEFAULT_THEME_PREFERENCES.typography,
        sansFamily: '"Inter", sans-serif',
        codeFamily: '"JetBrains Mono", monospace',
      },
    },
    { doc: document },
  );

  const customTokens = readActiveHtmlRenderTheme(document);
  assert.equal(customTokens.palette, "custom");
  assert.equal(customTokens.background, "#101828");
  assert.equal(customTokens.fontSans, '"Inter", sans-serif');
  assert.equal(customTokens.fontMono, '"JetBrains Mono", monospace');

  const previewPayload = buildHtmlPreviewThemePayload(customTokens);
  assert.equal(previewPayload.mode, "dark");
  assert.equal(previewPayload.background, "#101828");
  assert.equal(previewPayload.charts.length, 6);
  assert.equal(previewPayload.cssVariables["--chart-1"], customTokens.charts[0]);
  assert.equal(previewPayload.cssVariables["--font-sans"], '"Inter", sans-serif');

  const charts = buildAccessibleChartPalette("#38bdf8", "#101828", true);
  assert.equal(new Set(charts).size, 6);
});

test("HtmlRenderFrame renders interactively inline, enforces strict CSP/sandbox, caches height, and pushes live theme via postMessage without srcDoc reload", async () => {
  const sampleHtml = "<!doctype html><html><body><div id='app'>Interactive chart</div></body></html>";
  let paletteCalls = 0;
  let expandCalls = 0;
  const cache = new LruHeightCache(20);

  await settle(() =>
    root.render(
      h(HtmlRenderFrame, {
        html: sampleHtml,
        title: "Revenue Dashboard",
        cacheKey: "att-rev-1",
        heights: [
          [320, 740],
          [1144, 480],
        ],
        heightCache: cache,
        onExpand: () => {
          expandCalls++;
        },
        onCommandPalette: () => {
          paletteCalls++;
        },
      }),
    ),
  );

  const iframe = host.querySelector("iframe") as HTMLIFrameElement;
  assert.ok(iframe, "iframe mounted");
  assert.equal(iframe.getAttribute("sandbox"), HTML_RENDER_SANDBOX);
  assert.equal(iframe.getAttribute("sandbox"), "allow-scripts");
  assert.ok(!iframe.closest("[inert]"), "inline iframe is directly interactive (never inert)");
  assert.ok(iframe.srcdoc.includes(`content="${HTML_RENDER_CSP}"`), "strict CSP injected");
  assert.ok(iframe.srcdoc.includes('<style id="t3-theme">'), "theme style injected");

  const initialSrcDoc = iframe.srcdoc;
  const posted: unknown[] = [];
  const fakeWin = {
    postMessage: (msg: unknown) => {
      posted.push(msg);
    },
  } as unknown as MessageEventSource;
  Object.defineProperty(iframe, "contentWindow", { configurable: true, value: fakeWin });

  // Switch Threebot theme live: must push `postMessage` WITHOUT changing `iframe.srcdoc`!
  await settle(() => {
    document.documentElement.classList.remove("dark");
    document.documentElement.dataset.palette = "ocean";
    document.documentElement.dataset.themeId = "ocean";
  });
  await window.happyDOM.waitUntilComplete();
  await settle(() => {});

  assert.equal(iframe.srcdoc, initialSrcDoc, "srcDoc MUST NOT reload on live theme update");
  const themeMsg = posted.find(
    (msg): msg is { type: string; colorScheme: string; css: string } =>
      typeof msg === "object" && msg !== null && (msg as { type?: string }).type === HTML_RENDER_THEME_MESSAGE_TYPE,
  );
  assert.ok(themeMsg, "live theme update pushed via postMessage");
  assert.equal(themeMsg.colorScheme, "light");
  assert.match(themeMsg.css, /color-scheme:light/);

  // Height update from foreign source is ignored; valid message updates height up to 20,000px & caches it
  await settle(() =>
    window.dispatchEvent(
      new window.MessageEvent("message", {
        source: window,
        data: { type: HTML_RENDER_RESIZE_MESSAGE_TYPE, height: 1500 },
      }),
    ),
  );
  assert.notEqual(iframe.style.height, "1500px");

  await settle(() =>
    window.dispatchEvent(
      new window.MessageEvent("message", {
        source: fakeWin,
        data: { type: HTML_RENDER_RESIZE_MESSAGE_TYPE, height: 3450 },
      }),
    ),
  );
  assert.equal(iframe.style.height, "3450px");

  // Cap at 20,000px
  await settle(() =>
    window.dispatchEvent(
      new window.MessageEvent("message", {
        source: fakeWin,
        data: { type: HTML_RENDER_RESIZE_MESSAGE_TYPE, height: 35_000 },
      }),
    ),
  );
  assert.equal(iframe.style.height, "20000px");

  // Forwarded Cmd+K shortcut respects shortcut policy: ignored in regular browser tabs by default, forwarded when enabled
  await settle(() =>
    window.dispatchEvent(
      new window.MessageEvent("message", {
        source: fakeWin,
        data: {
          type: HTML_RENDER_SHORTCUT_MESSAGE_TYPE,
          key: "k",
          metaKey: true,
          ctrlKey: false,
          shiftKey: false,
          altKey: false,
        },
      }),
    ),
  );
  assert.equal(paletteCalls, 0);

  await settle(() => {
    setKeyboardShortcutsMode("always");
  });
  await settle(() =>
    window.dispatchEvent(
      new window.MessageEvent("message", {
        source: fakeWin,
        data: {
          type: HTML_RENDER_SHORTCUT_MESSAGE_TYPE,
          key: "k",
          metaKey: true,
          ctrlKey: false,
          shiftKey: false,
          altKey: false,
        },
      }),
    ),
  );
  assert.equal(paletteCalls, 1);
  await settle(() => {
    setKeyboardShortcutsMode("auto");
  });

  // Expand button fires callback
  const expandBtn = host.querySelector<HTMLButtonElement>('button[aria-label="Open visual, Revenue Dashboard"]');
  assert.ok(expandBtn);
  await settle(() => expandBtn.click());
  assert.equal(expandCalls, 1);

  // Remount with same cacheKey immediately restores cached 20,000px height (zero jump)
  await settle(() => root.unmount());
  root = createRoot(host);
  await settle(() =>
    root.render(
      h(HtmlRenderFrame, {
        html: sampleHtml,
        title: "Revenue Dashboard",
        cacheKey: "att-rev-1",
        heights: [[1144, 480]],
        heightCache: cache,
      }),
    ),
  );
  assert.equal((host.querySelector("iframe") as HTMLIFrameElement).style.height, "20000px");
});

test("HtmlRenderDialog supports zoom reflow math (width / zoom), 1144px + Wide toggle, strict CSP/sandbox, shortcut forwarding, and HTML/PNG export", async () => {
  // Verify pure zoom reflow math
  assert.equal(computeZoomedLayoutWidth(1144, 1), 1144);
  assert.equal(computeZoomedLayoutWidth(1144, 1.25), 915.2);
  assert.equal(computeZoomedLayoutWidth(1144, 0.5), 2288);
  assert.equal(computeZoomedLayoutWidth(1144, 2), 572);

  let closedCount = 0;
  let paletteCount = 0;
  let downloadedHtml: { html: string; filename: string } | null = null;
  let savedPngArgs: { width: number; height: number; title: string } | null = null;

  const sampleHtml = "<!doctype html><html><body><h1>Quarterly Report</h1><p>Interactive table</p></body></html>";

  await settle(() =>
    root.render(
      h(HtmlRenderDialog, {
        open: true,
        onClose: () => {
          closedCount++;
        },
        html: sampleHtml,
        title: "Quarterly Report",
        onCommandPalette: () => {
          paletteCount++;
        },
        onDownloadHtml: (args) => {
          downloadedHtml = { html: args.html, filename: args.filename };
        },
        onSavePng: async (args) => {
          savedPngArgs = { width: args.width, height: args.height, title: args.title };
        },
      }),
    ),
  );

  const dialog = document.querySelector<HTMLDialogElement>("dialog[data-html-render-dialog]");
  assert.ok(dialog, "dialog rendered");
  assert.equal(dialog.dataset.wide, "false");

  const column = dialog.querySelector<HTMLElement>(".html-render-dialog-column");
  assert.ok(column);
  assert.equal(column.style.maxWidth, `${HTML_RENDER_DIALOG_MAX_WIDTH}px`);

  // Security invariants: strict sandbox="allow-scripts", NO allow-popups, NO target="_blank" raw asset links
  const iframe = dialog.querySelector<HTMLIFrameElement>("iframe");
  assert.ok(iframe);
  assert.equal(iframe.getAttribute("sandbox"), "allow-scripts");
  assert.equal(iframe.getAttribute("sandbox")?.includes("allow-popups"), false);
  assert.equal(iframe.getAttribute("sandbox")?.includes("allow-same-origin"), false);
  assert.ok(iframe.srcdoc.includes(`content="${HTML_RENDER_CSP}"`));
  assert.equal(dialog.querySelector('a[target="_blank"]'), null, "no unguarded target=_blank asset link");

  // Zoom controls: 100% -> 125% reflows iframe layout width at `columnWidth / 1.25`
  const zoomIn = dialog.querySelector<HTMLButtonElement>('button[aria-label="Zoom in"]');
  const zoomOut = dialog.querySelector<HTMLButtonElement>('button[aria-label="Zoom out"]');
  const zoomReset = dialog.querySelector<HTMLButtonElement>('button[aria-label="Reset zoom"]');
  assert.ok(zoomIn && zoomOut && zoomReset);
  assert.equal(dialog.querySelector("[data-zoom-label]")?.textContent, "100%");

  const shell = dialog.querySelector<HTMLElement>(".html-render-dialog-zoom-shell");
  assert.ok(shell);
  const baseWidth = Number(shell.dataset.layoutWidth);
  assert.ok(baseWidth > 0 && baseWidth <= HTML_RENDER_DIALOG_MAX_WIDTH);

  await settle(() => zoomIn.click());
  assert.equal(dialog.querySelector("[data-zoom-label]")?.textContent, "125%");
  assert.equal(Number(shell.dataset.layoutWidth), computeZoomedLayoutWidth(baseWidth, 1.25));
  assert.equal(iframe.style.transform, "scale(1.25)");

  // Zoom all the way up to 200% and verify clamp + disabled button
  for (let i = 0; i < 6; i++) {
    await settle(() => zoomIn.click());
  }
  assert.equal(dialog.querySelector("[data-zoom-label]")?.textContent, "200%");
  assert.equal(zoomIn.disabled, true);
  assert.equal(Number(shell.dataset.layoutWidth), computeZoomedLayoutWidth(baseWidth, 2));

  // Reset returns to 100%, zoom out clamps at 50%
  await settle(() => zoomReset.click());
  assert.equal(dialog.querySelector("[data-zoom-label]")?.textContent, "100%");
  for (let i = 0; i < 4; i++) {
    await settle(() => zoomOut.click());
  }
  assert.equal(dialog.querySelector("[data-zoom-label]")?.textContent, "50%");
  assert.equal(zoomOut.disabled, true);
  assert.equal(Number(shell.dataset.layoutWidth), computeZoomedLayoutWidth(baseWidth, 0.5));
  await settle(() => zoomReset.click());

  // Wide toggle removes 1144px cap
  const wideBtn = dialog.querySelector<HTMLButtonElement>('button[aria-label="Wide width"]');
  assert.ok(wideBtn);
  assert.equal(wideBtn.getAttribute("aria-pressed"), "false");
  await settle(() => wideBtn.click());
  assert.equal(dialog.dataset.wide, "true");
  assert.equal(column.style.maxWidth, "none");

  // Download .html generates sanitized standalone HTML (CSP + opaque bg + no bridge script)
  const dlHtmlBtn = dialog.querySelector<HTMLButtonElement>('button[aria-label="Download HTML"]');
  assert.ok(dlHtmlBtn);
  await settle(() => dlHtmlBtn.click());
  assert.ok(downloadedHtml);
  assert.equal(downloadedHtml.filename, "quarterly-report.html");
  assert.match(downloadedHtml.html, /^<!doctype html>/i);
  assert.ok(downloadedHtml.html.includes(`content="${HTML_RENDER_CSP}"`));
  assert.ok(!downloadedHtml.html.includes("data-t3-html-render-bridge"));

  const standaloneCheck = buildStandaloneDownloadHtml(
    '<base href="https://evil.test"><script data-t3-html-render-bridge>1</script><p>Safe</p>',
    readActiveHtmlRenderTheme(document),
    "Test",
  );
  assert.ok(!standaloneCheck.includes("<base"));
  assert.ok(!standaloneCheck.includes("data-t3-html-render-bridge"));

  // Save PNG invokes export handler
  const savePngBtn = dialog.querySelector<HTMLButtonElement>('button[aria-label="Save PNG"]');
  assert.ok(savePngBtn);
  await settle(() => savePngBtn.click());
  assert.ok(savedPngArgs);
  assert.equal(savedPngArgs.title, "Quarterly Report");

  // Forwarded shortcuts & live theme postMessage without srcDoc reload from dialog iframe
  const dialogPosted: unknown[] = [];
  const fakeWin = {
    postMessage: (msg: unknown) => {
      dialogPosted.push(msg);
    },
  } as unknown as MessageEventSource;
  Object.defineProperty(iframe, "contentWindow", { configurable: true, value: fakeWin });

  const dialogInitialSrcDoc = iframe.srcdoc;
  await settle(() => {
    document.documentElement.classList.remove("dark");
    document.documentElement.dataset.palette = "grove";
    document.documentElement.dataset.themeId = "grove";
  });
  await window.happyDOM.waitUntilComplete();
  await settle(() => {});
  assert.equal(iframe.srcdoc, dialogInitialSrcDoc, "dialog srcDoc must not reload on live theme change");
  assert.ok(
    dialogPosted.some(
      (msg) =>
        typeof msg === "object" &&
        msg !== null &&
        (msg as { type?: string }).type === HTML_RENDER_THEME_MESSAGE_TYPE,
    ),
    "dialog pushes live theme update via postMessage",
  );

  await settle(() => {
    setKeyboardShortcutsMode("always");
  });
  await settle(() =>
    window.dispatchEvent(
      new window.MessageEvent("message", {
        source: fakeWin,
        data: {
          type: HTML_RENDER_SHORTCUT_MESSAGE_TYPE,
          key: "k",
          metaKey: true,
          ctrlKey: false,
          shiftKey: false,
          altKey: false,
        },
      }),
    ),
  );
  assert.equal(paletteCount, 1);
  await settle(() => {
    setKeyboardShortcutsMode("auto");
  });

  await settle(() =>
    window.dispatchEvent(
      new window.MessageEvent("message", {
        source: fakeWin,
        data: {
          type: HTML_RENDER_SHORTCUT_MESSAGE_TYPE,
          key: "Escape",
          metaKey: false,
          ctrlKey: false,
          shiftKey: false,
          altKey: false,
        },
      }),
    ),
  );
  assert.equal(closedCount, 1);
});

test("prefix-only CSP injection defeats quoted-attribute '>' and '<!-->' HTML5 parser bypasses (B1)", () => {
  const theme = readActiveHtmlRenderTheme(document);
  const attacks = [
    '<html data-x="><img src=https://evil.example/a.png><script src=https://evil.example/a.js></script><body>hi</body></html>',
    '<html><head data-x="><script src=https://evil.example/b.js></script></head><body>hi</body></html>',
    '<!--><script src="https://evil.example/c.js"></script><!-- --><html><head></head><body>hi</body></html>',
  ];

  for (const payload of attacks) {
    for (const [label, docHtml] of [
      ["buildHtmlRenderSrcDoc", buildHtmlRenderSrcDoc(payload, theme)],
      ["buildStandaloneDownloadHtml", buildStandaloneDownloadHtml(payload, theme, "Attack")],
      ["themedWorkspacePage", themedWorkspacePage(payload, true)],
    ] as const) {
      const dom = new JSDOM(docHtml);
      const parsedDoc = dom.window.document;
      const cspMeta = parsedDoc.head.querySelector('meta[http-equiv="Content-Security-Policy"]');
      assert.ok(cspMeta, `${label} must produce a real <meta http-equiv="Content-Security-Policy"> in <head> for ${payload}`);
      assert.match(cspMeta.getAttribute("content") ?? "", /default-src 'none'/);
      const firstScript = parsedDoc.querySelector("script");
      if (firstScript) {
        assert.ok(
          Boolean(cspMeta.compareDocumentPosition(firstScript) & dom.window.Node.DOCUMENT_POSITION_FOLLOWING),
          `${label}: CSP meta must precede every <script> in parsed DOM order`,
        );
      }
      dom.window.close();
    }
  }
});

test("renderHtmlToPngBlob sanitizes in an inert document and strips external URLs before serialization (S2)", async () => {
  const theme = readActiveHtmlRenderTheme(document);
  const capturedBlobs: string[] = [];
  const origCreateObjectURL = URL.createObjectURL;
  const origRevokeObjectURL = URL.revokeObjectURL;
  const origCreateElement = document.createElement.bind(document);
  let liveDivInnerHtmlTouched = false;

  URL.createObjectURL = ((blob: Blob) => {
    void blob.text().then((text) => capturedBlobs.push(text));
    return "blob:png-test";
  }) as typeof URL.createObjectURL;
  URL.revokeObjectURL = (() => {}) as typeof URL.revokeObjectURL;
  document.createElement = ((tag: string, options?: ElementCreationOptions) => {
    const el = origCreateElement(tag, options);
    if (tag.toLowerCase() === "div") {
      const desc = Object.getOwnPropertyDescriptor(window.Element.prototype, "innerHTML");
      Object.defineProperty(el, "innerHTML", {
        configurable: true,
        get() { return desc?.get?.call(this) ?? ""; },
        set(val: string) {
          if (val.includes("evil.example") || val.includes("Safe chart")) liveDivInnerHtmlTouched = true;
          desc?.set?.call(this, val);
        },
      });
    }
    if (tag.toLowerCase() === "canvas") {
      (el as unknown as Record<string, unknown>).getContext = () => ({
        scale() {},
        fillRect() {},
        strokeRect() {},
        fillText() {},
        drawImage() {},
        fillStyle: "",
        strokeStyle: "",
        lineWidth: 1,
        font: "",
      });
      (el as unknown as Record<string, unknown>).toBlob = (cb: (b: Blob | null) => void) =>
        cb(new Blob(["png"], { type: "image/png" }));
    }
    if (tag.toLowerCase() === "img") {
      (el as unknown as Record<string, unknown>).decode = async () => {};
    }
    return el;
  }) as typeof document.createElement;

  try {
    const malicious =
      '<div style="background:url(https://evil.example/bg.png)"><h1>Safe chart</h1>' +
      '<img src="https://evil.example/leak.png" srcset="https://evil.example/2x.png 2x, data:image/png;base64,AA== 1x" />' +
      '<video poster="https://evil.example/poster.jpg"></video>' +
      '<img src="data:image/png;base64,iVBORw0KGgo=" /></div>';
    const png = await renderHtmlToPngBlob(malicious, theme, { width: 640, height: 400, title: "Chart" });
    assert.equal(png.type, "image/png");
    await flush();
    assert.equal(liveDivInnerHtmlTouched, false, "untrusted HTML must never be assigned to a live document element");
    assert.ok(capturedBlobs.length >= 1, "SVG blob was created");
    assert.doesNotMatch(capturedBlobs[0]!, /evil\.example/, "all external image/media/style URLs stripped from serialized SVG");
    assert.match(capturedBlobs[0]!, /data:image\/png;base64,iVBORw0KGgo=/, "safe data: URI images preserved");
  } finally {
    URL.createObjectURL = origCreateObjectURL;
    URL.revokeObjectURL = origRevokeObjectURL;
    document.createElement = origCreateElement;
  }
});

// ---------- External links (#431) ----------

/** Run `fn` with the host's `window.open` recorded and the given iframe focused (or not). */
async function withLinkHost(
  options: { focused: HTMLIFrameElement | null; userActivation?: { isActive: boolean } },
  fn: (opened: unknown[][]) => Promise<void>,
) {
  const opened: unknown[][] = [];
  const openDescriptor = Object.getOwnPropertyDescriptor(window, "open");
  const activeDescriptor = Object.getOwnPropertyDescriptor(document, "activeElement");
  const activationDescriptor = Object.getOwnPropertyDescriptor(window.navigator, "userActivation");
  Object.defineProperty(window, "open", {
    configurable: true,
    writable: true,
    value: (...args: unknown[]) => {
      opened.push(args);
      return null;
    },
  });
  Object.defineProperty(document, "activeElement", { configurable: true, get: () => options.focused ?? document.body });
  if (options.userActivation) {
    Object.defineProperty(window.navigator, "userActivation", { configurable: true, value: options.userActivation });
  }
  const restore = (target: object, key: string, descriptor: PropertyDescriptor | undefined) => {
    if (descriptor) Object.defineProperty(target, key, descriptor);
    else delete (target as Record<string, unknown>)[key];
  };
  try {
    await fn(opened);
  } finally {
    restore(window, "open", openDescriptor);
    restore(document, "activeElement", activeDescriptor);
    restore(window.navigator, "userActivation", activationDescriptor);
  }
}

const t3OpenLink = (url: unknown, id: unknown = "t3-link-1", extra: Record<string, unknown> = {}) => ({
  jsonrpc: "2.0",
  id,
  method: "ui/open-link",
  params: { url, metaKey: false, ctrlKey: false, ...extra },
});

test("parseSafeExternalHttpUrl allows only absolute http(s) URLs and normalizes them", () => {
  assert.equal(parseSafeExternalHttpUrl("https://example.com"), "https://example.com/");
  assert.equal(parseSafeExternalHttpUrl("http://example.com/a b?q=1#frag"), "http://example.com/a%20b?q=1#frag");
  assert.equal(parseSafeExternalHttpUrl("HTTPS://Example.COM/Path"), "https://example.com/Path");
  for (const bad of [
    "javascript:alert(1)",
    "JaVaScRiPt:alert(1)",
    "data:text/html,<script>alert(1)</script>",
    "blob:https://example.com/0b6c",
    "file:///etc/passwd",
    "vbscript:msgbox(1)",
    "ftp://example.com/",
    "about:blank",
    "/relative/path",
    "relative.html",
    "//example.com/protocol-relative",
    "#hash",
    "https://",
    " https://example.com/",
    "https://example.com/\n",
    "java\tscript:alert(1)",
    "https://exa\u0000mple.com/",
    "https://user:pass@example.com/",
    "https://example.com@evil.test/",
    `https://example.com/${"a".repeat(40_000)}`,
    "",
    null,
    undefined,
    42,
    { href: "https://example.com/" },
  ]) {
    assert.equal(parseSafeExternalHttpUrl(bad), null, `rejects ${String(bad).slice(0, 60)}`);
  }
});

test("parseHtmlRenderMessage accepts T3 Code's JSON-RPC ui/open-link and Threebot's open-link, and nothing unsafe", () => {
  const frameWin = { postMessage() {} } as unknown as Window;
  const otherWin = { postMessage() {} } as unknown as Window;
  const parse = (data: unknown, source: unknown = frameWin, instanceId = "hrf-1") =>
    parseHtmlRenderMessage({ source, data }, frameWin, instanceId);

  assert.equal(HTML_RENDER_JSONRPC_OPEN_LINK_METHOD, "ui/open-link");
  assert.equal(HTML_RENDER_OPEN_LINK_MESSAGE_TYPE, "t3-html-render-open-link");

  // T3 Code's bootstrap message (no instanceId) is accepted from the frame's own window.
  assert.deepEqual(parse(t3OpenLink("https://example.com/docs", "t3-link-1", { metaKey: true })), {
    kind: "open-link",
    url: "https://example.com/docs",
    metaKey: true,
    ctrlKey: false,
    jsonRpcId: "t3-link-1",
    instanceId: undefined,
  });
  assert.deepEqual(parse(t3OpenLink("http://example.com", 7, { ctrlKey: true })), {
    kind: "open-link",
    url: "http://example.com/",
    metaKey: false,
    ctrlKey: true,
    jsonRpcId: 7,
    instanceId: undefined,
  });
  // Threebot's bridge message.
  assert.deepEqual(parse({ type: HTML_RENDER_OPEN_LINK_MESSAGE_TYPE, instanceId: "hrf-1", url: "https://example.com/a" }), {
    kind: "open-link",
    url: "https://example.com/a",
    metaKey: false,
    ctrlKey: false,
    instanceId: "hrf-1",
  });
  assert.equal(
    parse({ type: HTML_RENDER_OPEN_LINK_MESSAGE_TYPE, instanceId: "hrf-1", url: "https://example.com/a", metaKey: "yes" })?.metaKey,
    false,
    "non-boolean modifiers read as false",
  );
  // Threebot's bridge always sends its id: a missing, empty, or non-string one is not this frame's.
  for (const instanceId of [undefined, "", 1, null]) {
    assert.equal(parse({ type: HTML_RENDER_OPEN_LINK_MESSAGE_TYPE, instanceId, url: "https://example.com/a" }), null, `instanceId ${String(instanceId)}`);
  }
  assert.equal(parseHtmlRenderMessage({ source: frameWin, data: { type: HTML_RENDER_OPEN_LINK_MESSAGE_TYPE, url: "https://example.com/a" } }, frameWin), null, "no expected id: refused");
  // A present-but-wrong id (an empty string included) is refused for every message; an absent one is tolerated for the rest.
  assert.equal(parse({ type: HTML_RENDER_READY_MESSAGE_TYPE, instanceId: "" }), null);
  assert.equal(parse({ type: HTML_RENDER_RESIZE_MESSAGE_TYPE, instanceId: "", height: 40 }), null);
  assert.equal(parse({ ...t3OpenLink("https://example.com/"), instanceId: "" }), null);
  assert.deepEqual(parse({ type: HTML_RENDER_READY_MESSAGE_TYPE }), { kind: "ready", instanceId: undefined });

  for (const url of ["javascript:alert(1)", "data:text/html,hi", "blob:https://x/1", "file:///etc/passwd", "vbscript:x", "/relative", undefined, 5]) {
    assert.equal(parse(t3OpenLink(url)), null, `T3 ui/open-link rejects ${String(url)}`);
    assert.equal(parse({ type: HTML_RENDER_OPEN_LINK_MESSAGE_TYPE, instanceId: "hrf-1", url }), null, `bridge open-link rejects ${String(url)}`);
  }
  // Wrong source, wrong instance, malformed JSON-RPC.
  assert.equal(parse(t3OpenLink("https://example.com/"), otherWin), null);
  assert.equal(parse(t3OpenLink("https://example.com/"), null), null);
  assert.equal(parseHtmlRenderMessage({ source: frameWin, data: t3OpenLink("https://example.com/") }, null), null);
  assert.equal(parse({ type: HTML_RENDER_OPEN_LINK_MESSAGE_TYPE, instanceId: "hrf-2", url: "https://example.com/" }), null);
  assert.equal(parse({ ...t3OpenLink("https://example.com/"), instanceId: "hrf-2" }), null);
  assert.equal(parse({ ...t3OpenLink("https://example.com/"), jsonrpc: "1.0" }), null);
  assert.equal(parse({ ...t3OpenLink("https://example.com/"), id: { x: 1 } }), null);
  assert.equal(parse({ ...t3OpenLink("https://example.com/"), id: Number.NaN }), null);
  assert.equal(parse({ ...t3OpenLink("https://example.com/"), id: undefined }), null);
  assert.equal(parse({ jsonrpc: "2.0", id: 1, method: "ui/open-link" }), null);
  assert.equal(parse({ jsonrpc: "2.0", id: 1, method: "ui/open-link", params: ["https://example.com/"] }), null);
  assert.equal(parse({ jsonrpc: "2.0", id: 1, method: "ui/open-links", params: { url: "https://example.com/" } }), null);
});

test("openHtmlRenderLink opens only for the focused frame with live user activation, never Threebot itself, and acks T3 Code", () => {
  const acks: unknown[] = [];
  const opens: unknown[][] = [];
  const makeFrame = (opts: { focused?: boolean; userActivation?: { isActive: boolean } | undefined; href?: string }) => {
    const href = opts.href ?? "https://threebot.test/chat/1";
    const view = {
      navigator: opts.userActivation === undefined ? {} : { userActivation: opts.userActivation },
      location: { href, origin: new URL(href).origin },
      open: (...args: unknown[]) => {
        opens.push(args);
        return null;
      },
    };
    const doc = { defaultView: view, activeElement: null as unknown, baseURI: href };
    const frame = { ownerDocument: doc, contentWindow: { postMessage: (msg: unknown, origin: string) => acks.push([msg, origin]) } };
    if (opts.focused !== false) doc.activeElement = frame;
    return frame as unknown as HTMLIFrameElement;
  };
  const link = (extra: Record<string, unknown> = {}) => ({ kind: "open-link", url: "https://example.com/", metaKey: false, ctrlKey: false, ...extra });

  assert.equal(openHtmlRenderLink(makeFrame({ userActivation: { isActive: true } }), link({ jsonRpcId: "t3-link-1" })), true);
  assert.deepEqual(opens.at(-1), ["https://example.com/", "_blank", "noopener,noreferrer"]);
  assert.deepEqual(acks.at(-1), [{ jsonrpc: "2.0", id: "t3-link-1", result: {} }, "*"]);

  // No `navigator.userActivation` (older engines): allowed, like T3 Code. No ack without a JSON-RPC id.
  const acksBefore = acks.length;
  assert.equal(openHtmlRenderLink(makeFrame({}), link({ instanceId: "hrf-1" })), true);
  assert.equal(acks.length, acksBefore);
  assert.equal(opens.length, 2);

  // Unfocused frame, expired activation, missing frame, and unsafe URLs handed in directly never open.
  assert.equal(openHtmlRenderLink(makeFrame({ focused: false, userActivation: { isActive: true } }), link({ jsonRpcId: 2 })), false);
  assert.equal(openHtmlRenderLink(makeFrame({ userActivation: { isActive: false } }), link({ jsonRpcId: 3 })), false);
  assert.equal(openHtmlRenderLink(null, link()), false);
  for (const url of ["javascript:alert(1)", "data:text/html,hi", "/settings", " https://example.com/", "https://u:p@example.com/"]) {
    assert.equal(openHtmlRenderLink(makeFrame({}), link({ url })), false, `defense in depth: ${url}`);
  }
  // Threebot's own origin never opens: relative links a srcdoc frame resolved against the host, any path.
  for (const url of ["https://threebot.test/settings", "https://threebot.test/t3/assets/x", "https://threebot.test/chat/1?tab=2", "https://threebot.test/chat/1"]) {
    assert.equal(openHtmlRenderLink(makeFrame({}), link({ url, jsonRpcId: 9 })), false, url);
  }
  assert.equal(opens.length, 2);
  assert.equal(acks.length, acksBefore, "no ack and no scroll request for same-origin pages");

  // T3 Code's bootstrap reports in-page anchors as this page's URL + #fragment: bounce them back as a scroll.
  assert.equal(
    openHtmlRenderLink(makeFrame({ href: "https://threebot.test/chat/1#top" }), link({ url: "https://threebot.test/chat/1#section-2", jsonRpcId: 4 })),
    false,
  );
  assert.deepEqual(acks.at(-1), [{ type: HTML_RENDER_ANCHOR_MESSAGE_TYPE, hash: "#section-2" }, "*"]);
  assert.equal(openHtmlRenderLink(makeFrame({}), link({ url: "https://threebot.test/chat/1#", jsonRpcId: 5 })), false);
  assert.deepEqual(acks.at(-1), [{ type: HTML_RENDER_ANCHOR_MESSAGE_TYPE, hash: "" }, "*"], "`#` scrolls to the top");
  // Threebot's own bridge handles anchors itself and never sends them; a guard-failing request gets nothing.
  const before = acks.length;
  assert.equal(openHtmlRenderLink(makeFrame({}), link({ url: "https://threebot.test/chat/1#x", instanceId: "hrf-1" })), false);
  assert.equal(openHtmlRenderLink(makeFrame({ focused: false }), link({ url: "https://threebot.test/chat/1#x", jsonRpcId: 6 })), false);
  assert.equal(acks.length, before);
  assert.equal(opens.length, 2);
});

test("HtmlRenderFrame opens external links from T3 Code's ui/open-link and Threebot's bridge, guarded like T3 Code", async () => {
  await settle(() => root.render(h(HtmlRenderFrame, { html: "<a href='https://example.com/'>Docs</a>", title: "Links", cacheKey: "att-links-1" })));
  const iframe = host.querySelector("iframe") as HTMLIFrameElement;
  assert.equal(iframe.getAttribute("sandbox"), "allow-scripts", "no allow-popups needed: the host opens links");
  assert.ok(iframe.srcdoc.includes(HTML_RENDER_OPEN_LINK_MESSAGE_TYPE), "srcDoc bridge carries the link handler");
  const acks: unknown[] = [];
  const fakeWin = { postMessage: (msg: unknown) => acks.push(msg) } as unknown as MessageEventSource;
  Object.defineProperty(iframe, "contentWindow", { configurable: true, value: fakeWin });
  const instanceId = /const ID="([^"]+)"/.exec(iframe.srcdoc)?.[1];
  assert.ok(instanceId);
  const send = (data: unknown, source: MessageEventSource = fakeWin) =>
    settle(() => window.dispatchEvent(new window.MessageEvent("message", { source, data })));
  const jsonRpcAcks = () => acks.filter((msg) => (msg as { jsonrpc?: string }).jsonrpc === "2.0");

  await withLinkHost({ focused: iframe, userActivation: { isActive: true } }, async (opened) => {
    await send(t3OpenLink("https://example.com/docs?a=1", "t3-link-9", { metaKey: true }));
    assert.deepEqual(opened, [["https://example.com/docs?a=1", "_blank", "noopener,noreferrer"]]);
    assert.deepEqual(jsonRpcAcks(), [{ jsonrpc: "2.0", id: "t3-link-9", result: {} }]);

    await send({ type: HTML_RENDER_OPEN_LINK_MESSAGE_TYPE, instanceId, url: "http://example.org/x", metaKey: false, ctrlKey: false });
    assert.deepEqual(opened.at(-1), ["http://example.org/x", "_blank", "noopener,noreferrer"]);
    assert.equal(jsonRpcAcks().length, 1, "Threebot's own bridge gets no JSON-RPC reply");

    // Rejected: forged source, other instance, unsafe schemes.
    await send(t3OpenLink("https://example.com/forged"), window as unknown as MessageEventSource);
    await send({ type: HTML_RENDER_OPEN_LINK_MESSAGE_TYPE, instanceId: "someone-else", url: "https://example.com/other" });
    await send(t3OpenLink("javascript:alert(1)"));
    await send(t3OpenLink("data:text/html,hi"));
    await send({ type: HTML_RENDER_OPEN_LINK_MESSAGE_TYPE, instanceId, url: "blob:https://example.com/1" });
    await send({ type: HTML_RENDER_OPEN_LINK_MESSAGE_TYPE, instanceId, url: "file:///etc/passwd" });
    // Threebot's own origin (relative links T3 Code's bootstrap resolved against the host) never opens.
    await send(t3OpenLink("https://html-render-parity.test/settings", "t3-link-self"));
    await send({ type: HTML_RENDER_OPEN_LINK_MESSAGE_TYPE, instanceId, url: "https://html-render-parity.test/t3/x" });
    assert.equal(opened.length, 2);
    // An in-page anchor from T3 Code's bootstrap comes back to the frame as a scroll request.
    await send(t3OpenLink("https://html-render-parity.test/#section-2", "t3-link-anchor"));
    assert.equal(opened.length, 2);
    assert.deepEqual(acks.at(-1), { type: HTML_RENDER_ANCHOR_MESSAGE_TYPE, hash: "#section-2" });
  });

  await withLinkHost({ focused: null, userActivation: { isActive: true } }, async (opened) => {
    await send(t3OpenLink("https://example.com/unfocused", "t3-link-10"));
    assert.equal(opened.length, 0, "an unfocused frame cannot open tabs");
  });
  await withLinkHost({ focused: iframe, userActivation: { isActive: false } }, async (opened) => {
    await send(t3OpenLink("https://example.com/inactive", "t3-link-11"));
    assert.equal(opened.length, 0, "no tabs without live user activation");
  });
  assert.equal(jsonRpcAcks().length, 1, "refused requests are not acknowledged");

  // Unmounting the card removes its listener: a late message opens nothing.
  await settle(() => root.render(null));
  await withLinkHost({ focused: iframe, userActivation: { isActive: true } }, async (opened) => {
    await send(t3OpenLink("https://example.com/late", "t3-link-12"));
    assert.equal(opened.length, 0);
  });
});

test("HtmlRenderDialog opens external links with the same guards", async () => {
  await settle(() =>
    root.render(h(HtmlRenderDialog, { open: true, onClose: () => {}, html: "<a href='https://example.com/'>Docs</a>", title: "Links" })),
  );
  const iframe = document.querySelector<HTMLIFrameElement>("dialog[data-html-render-dialog] iframe");
  assert.ok(iframe);
  assert.equal(iframe.getAttribute("sandbox"), "allow-scripts");
  const acks: unknown[] = [];
  const fakeWin = { postMessage: (msg: unknown) => acks.push(msg) } as unknown as MessageEventSource;
  Object.defineProperty(iframe, "contentWindow", { configurable: true, value: fakeWin });
  const instanceId = /const ID="([^"]+)"/.exec(iframe.srcdoc)?.[1];
  const send = (data: unknown, source: MessageEventSource = fakeWin) =>
    settle(() => window.dispatchEvent(new window.MessageEvent("message", { source, data })));

  await withLinkHost({ focused: iframe, userActivation: { isActive: true } }, async (opened) => {
    await send(t3OpenLink("https://example.com/report", 3));
    await send({ type: HTML_RENDER_OPEN_LINK_MESSAGE_TYPE, instanceId, url: "https://example.com/bridge" });
    await send(t3OpenLink("vbscript:msgbox(1)", 4));
    await send(t3OpenLink("https://example.com/forged", 5), window as unknown as MessageEventSource);
    assert.deepEqual(opened, [
      ["https://example.com/report", "_blank", "noopener,noreferrer"],
      ["https://example.com/bridge", "_blank", "noopener,noreferrer"],
    ]);
    assert.deepEqual(
      acks.filter((msg) => (msg as { jsonrpc?: string }).jsonrpc === "2.0"),
      [{ jsonrpc: "2.0", id: 3, result: {} }],
    );
  });
  await withLinkHost({ focused: null }, async (opened) => {
    await send(t3OpenLink("https://example.com/unfocused", 6));
    assert.equal(opened.length, 0);
  });
  await withLinkHost({ focused: iframe, userActivation: { isActive: false } }, async (opened) => {
    await send(t3OpenLink("https://example.com/inactive", 7));
    assert.equal(opened.length, 0);
  });
  await withLinkHost({ focused: iframe, userActivation: { isActive: true } }, async (opened) => {
    await send(t3OpenLink("https://html-render-parity.test/settings", 8));
    assert.equal(opened.length, 0, "never Threebot's own origin");
    await send(t3OpenLink("https://html-render-parity.test/#part", 9));
    assert.deepEqual(acks.at(-1), { type: HTML_RENDER_ANCHOR_MESSAGE_TYPE, hash: "#part" });

    // Closing the dialog removes its listener.
    await settle(() =>
      root.render(h(HtmlRenderDialog, { open: false, onClose: () => {}, html: "<a href='https://example.com/'>Docs</a>", title: "Links" })),
    );
    await send(t3OpenLink("https://example.com/after-close", 10));
    assert.equal(opened.length, 0);
  });
});

// T3 Code's `html_render` bootstrap click listener (capture phase), as it ships in published cards.
const T3_BOOTSTRAP_LINKS = `<script>(function(){var n=0;document.addEventListener("click",function(e){var l=e.isTrusted?e.composedPath().find(function(t){return t&&t.matches&&t.matches("a[href]");}):null,u;if(!l)return;try{u=new URL(l.getAttribute("href"),document.baseURI);}catch(x){return;}if(!/^https?:$/.test(u.protocol)||u.href.split("#")[0]===location.href.split("#")[0])return;if(window.parent!==window){e.preventDefault();window.parent.postMessage({jsonrpc:"2.0",id:"t3-link-"+(++n),method:"ui/open-link",params:{url:u.href,metaKey:e.metaKey,ctrlKey:e.ctrlKey}},"*");}},true);})();</script>`;

const LINKS_BODY = `<a id="ext" href="https://example.com/docs">Docs</a>
<a id="blank" href="https://example.com/blank" target="_blank">Blank</a>
<a id="hash" href="#details">Details</a>
<a id="js" href="javascript:void(0)">JS</a>
<a id="own" href="https://example.com/own">Own handler</a>
<p id="details">Details</p>
<script>document.getElementById("own").addEventListener("click",(e)=>e.preventDefault());</script>`;

/** Load a document into a script-running happy-dom window whose `parent` records `postMessage`. */
async function loadBridgePage(docHtml: string) {
  const posted: unknown[] = [];
  const page = new Window({
    url: "https://html-render-parity.test/chat/1",
    settings: {
      enableJavaScriptEvaluation: true,
      suppressInsecureJavaScriptEnvironmentWarning: true,
      navigation: { disableMainFrameNavigation: true, disableChildFrameNavigation: true },
    },
  });
  const fakeParent = { postMessage: (msg: unknown) => posted.push(msg) };
  Object.defineProperty(page, "parent", { configurable: true, get: () => fakeParent });
  page.document.write(docHtml);
  await page.happyDOM.waitUntilComplete();
  const click = (
    selector: string,
    init: { button?: number; ctrlKey?: boolean; metaKey?: boolean; shiftKey?: boolean; altKey?: boolean } = {},
    opts: { trusted?: boolean; type?: string } = {},
  ) => {
    const el = page.document.querySelector(selector);
    assert.ok(el, selector);
    const event = new page.MouseEvent(opts.type ?? "click", { bubbles: true, cancelable: true, composed: true, button: 0, ...init });
    if (opts.trusted !== false) Object.defineProperty(event, "isTrusted", { value: true });
    // happy-dom follows a link whose click nobody prevented, modifiers or not; a real browser opens a
    // new tab for those instead. Keep the page where it was (fragment changes are in-page and kept).
    const before = page.location.href.split("#")[0];
    el.dispatchEvent(event);
    if (page.location.href.split("#")[0] !== before) page.happyDOM.setURL(before);
    return event;
  };
  // Messages are built in the page's realm: compare them as plain JSON.
  const links = (): unknown[] =>
    JSON.parse(JSON.stringify(posted)).filter((msg: { type?: string; method?: string }) =>
      msg.type === HTML_RENDER_OPEN_LINK_MESSAGE_TYPE || msg.method === "ui/open-link",
    );
  return { page, posted, links, click, close: () => page.happyDOM.close() };
}

test("html_render bridge opens plain links through the host, and never doubles T3 Code's capture-phase bootstrap", async () => {
  const theme = readActiveHtmlRenderTheme(document);

  // Plain HTML (no T3 Code bootstrap): the bridge alone handles left clicks.
  const plain = await loadBridgePage(buildHtmlRenderSrcDoc(LINKS_BODY, theme, { instanceId: "hrf-plain" }));
  try {
    const ext = plain.click("#ext");
    assert.equal(ext.defaultPrevented, true, "keeps the site out of the sandboxed frame");
    assert.deepEqual(plain.links(), [
      { type: HTML_RENDER_OPEN_LINK_MESSAGE_TYPE, instanceId: "hrf-plain", url: "https://example.com/docs", metaKey: false, ctrlKey: false },
    ]);
    plain.click("#blank");
    assert.equal((plain.links().at(-1) as { url: string }).url, "https://example.com/blank", "target=_blank is no longer silently blocked");
    plain.click("#ext");
    assert.equal(plain.links().length, 3, "one request per click");

    // Left to the page or the browser: the page's own preventDefault, untrusted clicks, modified and
    // middle clicks (browsers open those natively even from a sandboxed frame), and non-http(s) links.
    const own = plain.click("#own");
    assert.equal(own.defaultPrevented, true);
    const untrusted = plain.click("#ext", {}, { trusted: false });
    const ctrl = plain.click("#ext", { ctrlKey: true });
    const meta = plain.click("#ext", { metaKey: true });
    const shift = plain.click("#ext", { shiftKey: true });
    const middle = plain.click("#ext", { button: 1 }, { type: "auxclick" });
    const js = plain.click("#js");
    for (const event of [untrusted, ctrl, meta, shift, middle, js]) assert.equal(event.defaultPrevented, false);
    assert.equal(plain.links().length, 3);

    // In-page anchors stay in the card (a srcdoc frame would otherwise load the host app inside it).
    const hash = plain.click("#hash");
    assert.equal(hash.defaultPrevented, true);
    assert.equal(plain.page.location.hash, "#details");
    assert.equal(plain.links().length, 3);

  } finally {
    await plain.close();
  }

  // T3 Code's bootstrap already sent `ui/open-link` and prevented the click: exactly one request.
  const withT3 = await loadBridgePage(buildHtmlRenderSrcDoc(`<html><head>${T3_BOOTSTRAP_LINKS}</head><body>${LINKS_BODY}</body></html>`, theme, { instanceId: "hrf-t3" }));
  try {
    withT3.click("#ext");
    withT3.click("#blank");
    assert.deepEqual(withT3.links(), [
      { jsonrpc: "2.0", id: "t3-link-1", method: "ui/open-link", params: { url: "https://example.com/docs", metaKey: false, ctrlKey: false } },
      { jsonrpc: "2.0", id: "t3-link-2", method: "ui/open-link", params: { url: "https://example.com/blank", metaKey: false, ctrlKey: false } },
    ]);
    // T3 Code does not handle middle clicks; neither does the bridge, so the browser's own new tab wins.
    const middle = withT3.click("#ext", { button: 1 }, { type: "auxclick" });
    assert.equal(middle.defaultPrevented, false);
    assert.equal(withT3.links().length, 2);
  } finally {
    await withT3.close();
  }
});

const EDGE_LINKS_BODY = `<a id="ext" href="https://example.com/docs">Docs</a>
<a id="proto" href="//example.com/proto">Scheme-relative</a>
<a id="self" href="https://html-render-parity.test/settings">Threebot, absolute</a>
<a id="rel-root" href="/settings">Root</a>
<a id="rel-file" href="page2.html">File</a>
<a id="rel-query" href="?tab=2">Query</a>
<a id="rel-dot" href="./x/../y">Dots</a>
<a id="same-scheme-1" href="https:/settings">Same scheme, one slash</a>
<a id="same-scheme-2" href="https:settings">Same scheme, no slash</a>
<a id="same-scheme-3" href="https:../settings">Same scheme, dots</a>
<a id="same-scheme-4" href="https:\\settings">Same scheme, backslash</a>
<a id="same-scheme-5" href="HTTPS:/settings">Same scheme, upper case</a>
<a id="other-scheme" href="http:/other-host/x">Other scheme, one slash</a>
<a id="nbsp-https" href="&#160;https://example.com/../../../../settings">NBSP, https</a>
<a id="nbsp-mailto" href="&#160;mailto:a/../../../settings">NBSP, mailto</a>
<a id="bom-https" href="&#xFEFF;https://example.com/x">BOM, https</a>
<a id="ideographic-https" href="&#x3000;https://example.com/x">U+3000, https</a>
<a id="ws-ext" href=" &#9;https://exa&#10;mple.com/ws&#13; ">ASCII whitespace, external</a>
<a id="empty" href="">Empty</a>
<a id="spaces" href="   ">Spaces</a>
<a id="top" href="#">Top</a>
<a id="hash" href="#details">Details</a>
<a id="mailto" href="mailto:someone@example.com">Mail</a>
<a id="nohref"><span id="nohref-inner">No href</span></a>
<svg width="200" height="40" xmlns:xlink="http://www.w3.org/1999/xlink">
  <a id="svg2" href="https://example.com/svg2"><rect id="svg2-rect" width="90" height="30"/></a>
  <a id="svg1" xlink:href="https://example.com/svg1"><rect id="svg1-rect" x="100" width="90" height="30"/></a>
  <a id="svg-rel" xlink:href="/settings"><rect id="svg-rel-rect" x="0" y="30" width="90" height="10"/></a>
</svg>
<map name="m"><area id="area" shape="rect" coords="0,0,10,10" href="https://example.com/area"><area id="area-rel" shape="rect" coords="10,0,20,10" href="map.html"></map>
<div id="shadow-host"></div>
<p id="details">Details</p>
<input name="named"><a id="named-a" name="named">Named</a><a id="named-link" href="#named">To named</a>
<script>document.getElementById("shadow-host").attachShadow({mode:"open"}).innerHTML='<a id="sh" href="https://example.com/shadow"><b id="sh-inner">Shadow</b></a>';</script>`;

test("link bridge: SVG (href and xlink:href), area, shadow DOM, and never Threebot through relative URLs", async () => {
  const theme = readActiveHtmlRenderTheme(document);
  const page = await loadBridgePage(buildHtmlRenderSrcDoc(EDGE_LINKS_BODY, theme, { instanceId: "hrf-edge" }));
  try {
    const urlOf = (msg: unknown) => (msg as { url: string }).url;
    const svg2 = page.page.document.getElementById("svg2");
    const svg1 = page.page.document.getElementById("svg1");
    assert.equal(svg2?.namespaceURI, "http://www.w3.org/2000/svg");
    assert.equal(svg1?.getAttribute("href"), null, "SVG 1.1 links keep their target in the xlink namespace");
    assert.equal(svg1?.getAttributeNS("http://www.w3.org/1999/xlink", "href"), "https://example.com/svg1");

    for (const [selector, url] of [
      ["#svg2-rect", "https://example.com/svg2"],
      ["#svg1-rect", "https://example.com/svg1"],
      ["#area", "https://example.com/area"],
      ["#proto", "https://example.com/proto"],
    ] as const) {
      const event = page.click(selector);
      assert.equal(event.defaultPrevented, true, selector);
      assert.equal(urlOf(page.links().at(-1)), url, selector);
    }
    // A link inside an open shadow root, found through the composed path (the click starts at the link:
    // happy-dom, unlike browsers, follows a shadow link mid-dispatch when the click starts on its child).
    const shadowLink = page.page.document.getElementById("shadow-host")?.shadowRoot?.getElementById("sh");
    assert.ok(shadowLink);
    const shadowClick = new page.page.MouseEvent("click", { bubbles: true, cancelable: true, composed: true, button: 0 });
    Object.defineProperty(shadowClick, "isTrusted", { value: true });
    shadowLink.dispatchEvent(shadowClick);
    assert.equal(shadowClick.defaultPrevented, true);
    assert.equal(urlOf(page.links().at(-1)), "https://example.com/shadow");
    const sent = page.links().length;
    assert.equal(sent, 5);

    // Relative URLs only ever point into Threebot (a srcdoc frame's base URL is the host page): blocked,
    // neither sent to the host nor left to navigate the frame. That includes `https:/x` and `https:x`,
    // which the URL standard resolves against a base of the same scheme, as the browser would.
    // So do hrefs led by a Unicode space the URL parser keeps (unlike `trim()`): U+00A0, U+FEFF, U+3000.
    const sameScheme = ["#same-scheme-1", "#same-scheme-2", "#same-scheme-3", "#same-scheme-4", "#same-scheme-5", "#nbsp-https", "#nbsp-mailto", "#bom-https", "#ideographic-https"];
    for (const id of sameScheme) {
      const href = page.page.document.querySelector(id)?.getAttribute("href") ?? "";
      assert.equal(new URL(href, "https://html-render-parity.test/chat/1").origin, "https://html-render-parity.test", `${id} is relative`);
    }
    for (const selector of ["#rel-root", "#rel-file", "#rel-query", "#rel-dot", "#empty", "#spaces", "#svg-rel-rect", "#area-rel", ...sameScheme]) {
      const event = page.click(selector);
      assert.equal(event.defaultPrevented, true, `${selector} stays put`);
    }
    // An absolute link to Threebot's own origin is blocked in the card too (the host would refuse it).
    assert.equal(page.click("#self").defaultPrevented, true);
    assert.equal(page.links().length, sent, "relative and Threebot links never reach the host");

    // Modified and middle clicks: the browser opens external links natively, but would resolve empty,
    // anchor, relative and Threebot links against Threebot's URL and open the app: those are blocked.
    const modified = [{ metaKey: true }, { ctrlKey: true }, { shiftKey: true }, { altKey: true }] as const;
    const hashBefore = page.page.location.hash;
    for (const selector of ["#rel-root", "#rel-file", "#empty", "#hash", "#top", "#self", "#svg-rel-rect", "#area-rel", ...sameScheme]) {
      for (const init of modified) assert.equal(page.click(selector, init).defaultPrevented, true, `${selector} ${JSON.stringify(init)}`);
      assert.equal(page.click(selector, { button: 1 }, { type: "auxclick" }).defaultPrevented, true, `${selector} middle`);
    }
    assert.equal(page.page.location.hash, hashBefore, "a modified click on an anchor does not navigate");
    for (const selector of ["#ext", "#proto", "#svg1-rect", "#area"]) {
      for (const init of modified) assert.equal(page.click(selector, init).defaultPrevented, false, `${selector} ${JSON.stringify(init)}`);
      assert.equal(page.click(selector, { button: 1 }, { type: "auxclick" }).defaultPrevented, false, `${selector} middle opens natively`);
    }
    // Right-button auxclick (context menu) is not a link activation.
    assert.equal(page.click("#rel-root", { button: 2 }, { type: "auxclick" }).defaultPrevented, false);
    assert.equal(page.links().length, sent);

    // ASCII whitespace the URL parser strips (ends) or removes (tab / newline anywhere) is stripped too.
    assert.equal(page.click("#ws-ext").defaultPrevented, true);
    assert.equal(urlOf(page.links().at(-1)), "https://example.com/ws");
    page.posted.pop();
    // Another scheme is not relative: `http:/other-host/x` is http://other-host/x, an external link.
    assert.equal(page.click("#other-scheme").defaultPrevented, true);
    assert.equal(urlOf(page.links().at(-1)), "http://other-host/x");
    page.posted.pop();

    // Not links, or not http(s): left alone. An HTML <a> with only an xlink:href is not a link either.
    const htmlXlink = page.page.document.createElement("a");
    htmlXlink.id = "html-xlink";
    htmlXlink.setAttributeNS("http://www.w3.org/1999/xlink", "xlink:href", "https://example.com/not-a-link");
    htmlXlink.textContent = "HTML xlink";
    page.page.document.body.append(htmlXlink);
    assert.equal(page.click("#html-xlink").defaultPrevented, false);
    assert.equal(page.click("#nohref-inner").defaultPrevented, false);
    assert.equal(page.click("#mailto").defaultPrevented, false);
    assert.equal(page.links().length, sent);
  } finally {
    await page.close();
  }
});

test("link bridge: #anchor and # scroll in the card, repeat clicks included, and the host can ask for an anchor", async () => {
  const theme = readActiveHtmlRenderTheme(document);
  const page = await loadBridgePage(buildHtmlRenderSrcDoc(EDGE_LINKS_BODY, theme, { instanceId: "hrf-hash" }));
  try {
    const scrolledInto: string[] = [];
    const scrolledTo: unknown[][] = [];
    page.page.HTMLElement.prototype.scrollIntoView = function (this: HTMLElement) {
      scrolledInto.push(this.id);
    };
    page.page.scrollTo = ((...args: unknown[]) => {
      scrolledTo.push(args);
    }) as typeof page.page.scrollTo;

    assert.equal(page.click("#hash").defaultPrevented, true);
    assert.equal(page.page.location.hash, "#details");
    // Same hash again: the browser would do nothing, so the bridge scrolls itself.
    assert.equal(page.click("#hash").defaultPrevented, true);
    assert.deepEqual(scrolledInto, ["details"]);
    assert.equal(page.click("#top").defaultPrevented, true);
    assert.deepEqual(scrolledTo, [[0, 0]], "`#` scrolls to the top");
    assert.equal(page.links().length, 0, "in-page anchors never reach the host");
    // `name` anchors: only an <a name>, as the browser's own fragment search does (not an <input name>).
    page.click("#named-link");
    page.click("#named-link");
    assert.deepEqual(scrolledInto, ["details", "named-a"]);
    scrolledInto.length = 0;
    scrolledInto.push("details");
    page.page.location.hash = "#details";

    // The host bounces T3 Code's in-page `ui/open-link` back as a scroll request; only the parent may ask.
    const fakeParent = page.page.parent;
    const post = (data: unknown, source: unknown) =>
      page.page.dispatchEvent(new page.page.MessageEvent("message", { data, source: source as never }));
    post({ type: HTML_RENDER_ANCHOR_MESSAGE_TYPE, hash: "#details" }, fakeParent);
    assert.deepEqual(scrolledInto, ["details", "details"]);
    post({ type: HTML_RENDER_ANCHOR_MESSAGE_TYPE, hash: "" }, fakeParent);
    assert.equal(scrolledTo.length, 2);
    post({ type: HTML_RENDER_ANCHOR_MESSAGE_TYPE, hash: "#details" }, page.page);
    post({ type: HTML_RENDER_ANCHOR_MESSAGE_TYPE, hash: "javascript:alert(1)" }, fakeParent);
    post({ type: HTML_RENDER_ANCHOR_MESSAGE_TYPE, hash: 1 }, fakeParent);
    assert.deepEqual(scrolledInto, ["details", "details"]);
    assert.equal(scrolledTo.length, 2);
    assert.equal(page.page.location.hash, "#details");
  } finally {
    await page.close();
  }
});

test("link bridge stays off in a top-level copy of the page, and its strings cannot break out of the script", async () => {
  const page = new Window({
    url: "https://html-render-parity.test/download.html",
    settings: {
      enableJavaScriptEvaluation: true,
      suppressInsecureJavaScriptEnvironmentWarning: true,
      navigation: { disableMainFrameNavigation: true, disableChildFrameNavigation: true },
    },
  });
  try {
    page.document.write(`<!doctype html><html><head>${buildHtmlLinkBridgeScript("top")}</head><body>${EDGE_LINKS_BODY}</body></html>`);
    await page.happyDOM.waitUntilComplete();
    assert.equal(page.parent, page);
    const event = new page.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 });
    Object.defineProperty(event, "isTrusted", { value: true });
    page.document.getElementById("rel-root")?.dispatchEvent(event);
    assert.equal(event.defaultPrevented, false, "no host to ask: the browser handles links as usual");
  } finally {
    await page.happyDOM.close();
  }

  // Every `<` in an inlined string is escaped: no `</script>` and no `<!--<script>` double-escaped state.
  const hostile = 'x</script><!--<script>alert(1)</script>';
  const script = buildHtmlLinkBridgeScript(hostile);
  assert.equal(script.slice(0, -"</script>".length).includes("<", 1), false);
  assert.ok(script.includes(String.raw`\u003c/script>\u003c!--\u003cscript>`));
  const dom = new JSDOM(`<!doctype html><body>${script}<p id="after">after</p></body>`);
  const scripts = dom.window.document.querySelectorAll("script");
  assert.equal(scripts.length, 1);
  assert.ok(dom.window.document.getElementById("after"), "markup after the script still parses");
  const idLiteral = /const ID=("(?:[^"\\]|\\.)*")/.exec(scripts[0].textContent ?? "")?.[1];
  assert.equal(new Function(`return ${idLiteral}`)(), hostile, "the id survives intact");
  dom.window.close();
});

test("workspace HTML pages get the same link bridge without widening their sandbox or CSP", async () => {
  assert.equal(BOT_PAGE_SANDBOX, "allow-scripts");
  assert.equal(HTML_RENDER_SANDBOX, "allow-scripts");
  assert.equal(
    HTML_RENDER_CSP,
    "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; connect-src 'none'; form-action 'none'; base-uri 'none'; frame-ancestors 'none'",
  );
  assert.equal(BOT_PAGE_CSP, HTML_RENDER_CSP);

  const pageHtml = themedWorkspacePage(LINKS_BODY, true, buildHtmlLinkBridgeScript("workspace-page"));
  const dom = new JSDOM(pageHtml);
  const csp = dom.window.document.head.querySelector('meta[http-equiv="Content-Security-Policy"]');
  const bridge = dom.window.document.querySelector("script[data-t3-html-link-bridge]");
  assert.ok(csp && bridge);
  assert.ok(Boolean(csp.compareDocumentPosition(bridge) & dom.window.Node.DOCUMENT_POSITION_FOLLOWING), "CSP covers the bridge");
  assert.equal(csp.getAttribute("content"), BOT_PAGE_CSP);
  dom.window.close();
  assert.equal(themedWorkspacePage("<p>x</p>", false).includes("data-t3-html-link-bridge"), false, "opt-in only");

  const page = await loadBridgePage(pageHtml);
  try {
    page.click("#blank");
    assert.deepEqual(page.links(), [
      { type: HTML_RENDER_OPEN_LINK_MESSAGE_TYPE, instanceId: "workspace-page", url: "https://example.com/blank", metaKey: false, ctrlKey: false },
    ]);
  } finally {
    await page.close();
  }

  // Downloads stay free of Threebot's bridge, link handling included.
  const download = buildStandaloneDownloadHtml(
    buildHtmlRenderSrcDoc(LINKS_BODY, readActiveHtmlRenderTheme(document), { instanceId: "dl" }),
    readActiveHtmlRenderTheme(document),
    "Links",
  );
  assert.equal(download.includes("data-t3-html-render-bridge"), false);
  assert.equal(download.includes(HTML_RENDER_OPEN_LINK_MESSAGE_TYPE), false);
  // Nor the workspace-page bridge, from a download or a re-wrap of a page that carries one.
  const pageDownload = buildStandaloneDownloadHtml(pageHtml, readActiveHtmlRenderTheme(document), "Page");
  assert.equal(pageDownload.includes("data-t3-html-link-bridge"), false);
  assert.equal(pageDownload.includes(HTML_RENDER_OPEN_LINK_MESSAGE_TYPE), false);
  const rewrapped = buildHtmlRenderSrcDoc(pageHtml, readActiveHtmlRenderTheme(document), { instanceId: "rewrap" });
  assert.equal(rewrapped.includes("data-t3-html-link-bridge"), false);
  assert.equal(rewrapped.split(HTML_RENDER_OPEN_LINK_MESSAGE_TYPE).length - 1, 1, "exactly one link handler: the render bridge's");
  assert.ok(download.includes(`content="${HTML_RENDER_CSP}"`));
});
