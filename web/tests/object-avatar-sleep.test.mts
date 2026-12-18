import assert from "node:assert/strict";
import { after, test } from "node:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { MessageChannel } from "node:worker_threads";
import { Window } from "happy-dom";
import { domWindow, entryChunk } from "./support.mts";

const channels: MessageChannel[] = [];
globalThis.MessageChannel = class extends MessageChannel {
  constructor() { super(); channels.push(this); }
} as typeof MessageChannel;

const win = domWindow(new Window({ url: "http://object-avatar-sleep.test" }));
const winRecord = win as unknown as Record<string, unknown>;
for (const key of ["window", "document", "navigator", "HTMLElement", "Element", "Node", "Event", "CustomEvent", "localStorage", "matchMedia", "requestAnimationFrame", "cancelAnimationFrame", "getComputedStyle"]) {
  Object.defineProperty(globalThis, key, {
    configurable: true,
    value: typeof winRecord[key] === "function" ? (winRecord[key] as Function).bind(win) : winRecord[key],
  });
}
(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const src = fileURLToPath(new URL("../src/", import.meta.url));
const bundle = await (await import("./support.mts")).buildOnce({
  configFile: false,
  logLevel: "silent",
  define: { "process.env.NODE_ENV": '"development"' },
  plugins: [{
    name: "object-avatar-sleep-test",
    resolveId: (id) => id.endsWith("virtual:object-avatar-sleep-test") ? "\0object-avatar-sleep-test" : undefined,
    load: (id) => id === "\0object-avatar-sleep-test"
      ? `export { createElement, act } from "react"; export { createRoot } from "react-dom/client"; export { ObjectAvatar } from ${JSON.stringify(`${src}components/ObjectAvatar.tsx`)}; export { OBJECT_AVATARS, isLegacyDefinition, loadLegacyValidator, safeDefinition } from ${JSON.stringify(`${src}lib/objectAvatars.ts`)};`
      : undefined,
  }],
  ssr: { noExternal: true },
  build: { ssr: "virtual:object-avatar-sleep-test", write: false },
});
const dir = await mkdtemp(join(tmpdir(), "object-avatar-sleep-"));
const file = join(dir, "entry.mjs");
await writeFile(file, entryChunk(bundle).code);
const { createElement: h, act, createRoot, ObjectAvatar, OBJECT_AVATARS, isLegacyDefinition, loadLegacyValidator, safeDefinition } = await import(pathToFileURL(file).href);

after(async () => {
  for (const channel of channels) { channel.port1.close(); channel.port2.close(); }
  await win.happyDOM.close();
  await rm(dir, { recursive: true, force: true });
});

const ghost = OBJECT_AVATARS[0];

async function renderObject(props: Record<string, unknown>) {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => {
    root.render(h(ObjectAvatar, { definition: ghost, color: "teal", ...props }));
  });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
  await act(async () => {
    await new Promise((resolve) => requestAnimationFrame(() => setTimeout(resolve, 20)));
  });
  const rootEl = host.querySelector("[data-object-state]");
  const bodyEl = host.querySelector(".object-avatar-body");
  const zzzEl = host.querySelector('[data-sleep-indicator="zzz"]');
  const mountedHost = host.querySelector(".peer");
  const snapshot = {
    objectState: rootEl?.getAttribute("data-object-state"),
    motion: rootEl?.getAttribute("data-object-motion"),
    bodyClasses: [...(bodyEl?.classList ?? [])],
    hasZzz: !!zzzEl,
    zzzLive: !!zzzEl?.classList.contains("object-avatar-zzz-live"),
    zzzPaths: zzzEl ? zzzEl.querySelectorAll("path").length : 0,
    zzzPathInfo: zzzEl ? [...zzzEl.querySelectorAll("path")].map((p) => ({
      d: p.getAttribute("d") ?? "",
      stroke: p.getAttribute("stroke") ?? "",
      strokeWidth: Number(p.getAttribute("stroke-width")),
      opacity: Number(p.getAttribute("opacity")),
    })) : [],
    mountedHtml: mountedHost?.innerHTML ?? "",
  };
  await act(async () => { root.unmount(); });
  host.remove();
  return snapshot;
}

test("ObjectAvatar renders sleeping indicator and distinct closed-eye pose at small sizes (36, 44, 52) without live canvas repaints", async () => {
  for (const size of [36, 44, 52]) {
    const idle = await renderObject({ size, state: "idle" });
    const drowsy = await renderObject({ size, state: "drowsy" });
    const sleeping = await renderObject({ size, state: "sleeping" });

    assert.equal(idle.objectState, "idle");
    assert.equal(idle.hasZzz, false);
    assert.equal(idle.bodyClasses.includes("object-avatar-sleeping-live"), false);
    assert.equal(idle.bodyClasses.includes("object-avatar-drowsy-live"), false);

    assert.equal(drowsy.objectState, "drowsy");
    assert.equal(drowsy.motion, "live");
    assert.equal(drowsy.hasZzz, false);
    assert.ok(drowsy.bodyClasses.includes("object-avatar-drowsy"), `${size}px drowsy has drowsy class`);
    assert.ok(drowsy.bodyClasses.includes("object-avatar-drowsy-live"), `${size}px drowsy uses lightweight CSS breathing`);

    assert.equal(sleeping.objectState, "sleeping");
    assert.equal(sleeping.motion, "live");
    assert.equal(sleeping.hasZzz, true, `${size}px sleeping shows Zzz indicator`);
    assert.equal(sleeping.zzzLive, true, `${size}px sleeping animates Zzz`);
    assert.equal(sleeping.zzzPaths, 3, `${size}px sleeping renders 3 Z strokes`);
    assert.ok(sleeping.bodyClasses.includes("object-avatar-sleeping"), `${size}px sleeping has sleeping class`);
    assert.ok(sleeping.bodyClasses.includes("object-avatar-sleeping-live"), `${size}px sleeping uses lightweight CSS breathing`);

    // Still SVG rendered by open-bot-avatar below LIVE_FROM reflects each distinct pose.
    assert.match(sleeping.mountedHtml, /<svg\b/, `${size}px sleeping stays a static SVG (no live canvas loop)`);
    assert.notEqual(sleeping.mountedHtml, idle.mountedHtml, `${size}px sleeping SVG differs from idle`);
    assert.notEqual(drowsy.mountedHtml, idle.mountedHtml, `${size}px drowsy SVG differs from idle`);
    assert.notEqual(sleeping.mountedHtml, drowsy.mountedHtml, `${size}px sleeping SVG differs from drowsy`);
  }
});

test("ObjectAvatar renders sleeping and drowsy states at large sizes (64px+) with Zzz overlay and without double CSS breathing", async () => {
  const sleeping = await renderObject({ size: 64, state: "sleeping" });
  assert.equal(sleeping.objectState, "sleeping");
  assert.equal(sleeping.motion, "live");
  assert.equal(sleeping.hasZzz, true);
  assert.equal(sleeping.zzzLive, true);
  assert.equal(sleeping.zzzPaths, 3);
  assert.ok(sleeping.bodyClasses.includes("object-avatar-sleeping"));
  assert.equal(sleeping.bodyClasses.includes("object-avatar-sleeping-live"), false, "live >=56px relies on open-bot-avatar breathing instead of double-animating CSS");

  const drowsy = await renderObject({ size: 96, state: "drowsy" });
  assert.equal(drowsy.objectState, "drowsy");
  assert.equal(drowsy.motion, "live");
  assert.equal(drowsy.hasZzz, false);
  assert.ok(drowsy.bodyClasses.includes("object-avatar-drowsy"));
  assert.equal(drowsy.bodyClasses.includes("object-avatar-drowsy-live"), false);
});

test("ObjectAvatar respects still={true} and prefers-reduced-motion with a clean static sleeping look", async () => {
  for (const size of [36, 64]) {
    const stillSleep = await renderObject({ size, state: "sleeping", still: true });
    assert.equal(stillSleep.objectState, "sleeping");
    assert.equal(stillSleep.motion, "still");
    assert.equal(stillSleep.hasZzz, true, "static sleeping avatar still shows resting Zzz");
    assert.equal(stillSleep.zzzLive, false, "still={true} disables Zzz animation");
    assert.equal(stillSleep.bodyClasses.includes("object-avatar-sleeping-live"), false, "still={true} disables CSS breathing");

    const stillDrowsy = await renderObject({ size, state: "drowsy", still: true });
    assert.equal(stillDrowsy.motion, "still");
    assert.ok(stillDrowsy.bodyClasses.includes("object-avatar-drowsy"));
    assert.equal(stillDrowsy.bodyClasses.includes("object-avatar-drowsy-live"), false);
  }

  const original = win.matchMedia;
  win.matchMedia = ((query: string) => ({
    ...original.call(win, query),
    matches: query.includes("prefers-reduced-motion"),
    addEventListener() {},
    removeEventListener() {},
  })) as typeof win.matchMedia;
  try {
    const reduced = await renderObject({ size: 64, state: "sleeping" });
    assert.equal(reduced.motion, "still");
    assert.equal(reduced.hasZzz, true);
    assert.equal(reduced.zzzLive, false, "prefers-reduced-motion disables Zzz animation");
    assert.equal(reduced.bodyClasses.includes("object-avatar-sleeping-live"), false, "prefers-reduced-motion disables CSS breathing");
    // Resting Zzz glyphs stay within the 0..100 avatar bounds with readable stroke contrast.
    for (const z of reduced.zzzPathInfo) {
      const coords = (z.d.match(/-?\d+(?:\.\d+)?/g) ?? []).map(Number);
      const pad = z.strokeWidth / 2;
      for (const value of coords) {
        assert.ok(value - pad >= 0 && value + pad <= 100, `Z stroke coord ${value} ± ${pad} stays inside 0..100`);
      }
      assert.ok(z.opacity >= 0.8, `resting Z opacity ${z.opacity} stays legible`);
      assert.match(z.stroke, /color-mix\(/, "Z stroke blends toward --fg for contrast on light and dark sidebars");
    }
  } finally {
    win.matchMedia = original;
  }
});

test("legacy-only drawings render distinct idle, drowsy, and sleeping eyes without double breathing", async () => {
  await loadLegacyValidator();
  const legacyFox = safeDefinition({
    version: 1,
    id: "fox",
    name: "Fox",
    body: { path: "M20 17Q47 23.37 80 18L80 80L20 80Z" },
    eyes: { x: 50, y: 27, spacing: 15, scale: 1 },
  });
  assert.ok(legacyFox && isLegacyDefinition(legacyFox), "fixture resolves through the 0.2 legacy validator");

  for (const [size, still] of [[36, false], [64, false], [64, true]] as const) {
    const idle = await renderObject({ definition: legacyFox, size, still, state: "idle" });
    const drowsy = await renderObject({ definition: legacyFox, size, still, state: "drowsy" });
    const sleeping = await renderObject({ definition: legacyFox, size, still, state: "sleeping" });

    // Both drowsy and sleeping render static reshaped SVGs (never a live legacy idle scene underneath CSS breathing).
    assert.match(drowsy.mountedHtml, /<svg\b/, `legacy ${size}px still=${still} drowsy uses reshaped SVG`);
    assert.doesNotMatch(drowsy.mountedHtml, /data-avatar-scene/, `legacy ${size}px still=${still} drowsy has no live idle loop`);
    assert.match(sleeping.mountedHtml, /<svg\b/, `legacy ${size}px still=${still} sleeping uses reshaped SVG`);
    assert.doesNotMatch(sleeping.mountedHtml, /data-avatar-scene/, `legacy ${size}px still=${still} sleeping has no live idle loop`);
    assert.match(sleeping.mountedHtml, /<path d="M[^"]+Q[^"]+" fill="none" stroke="/, `legacy ${size}px sleeping draws closed curved eyes`);
    assert.doesNotMatch(drowsy.mountedHtml, /<path d="M[^"]+Q[^"]+" fill="none" stroke="/, `legacy ${size}px drowsy draws half-lidded rects, not closed arcs`);
    assert.notEqual(drowsy.mountedHtml, idle.mountedHtml, `legacy ${size}px drowsy differs from idle`);
    assert.notEqual(sleeping.mountedHtml, idle.mountedHtml, `legacy ${size}px sleeping differs from idle`);
    assert.notEqual(sleeping.mountedHtml, drowsy.mountedHtml, `legacy ${size}px sleeping differs from drowsy`);

    assert.equal(sleeping.hasZzz, true);
    assert.equal(sleeping.zzzLive, !still);
    assert.equal(sleeping.bodyClasses.includes("object-avatar-sleeping-live"), !still);
    assert.equal(drowsy.bodyClasses.includes("object-avatar-drowsy-live"), !still);
  }
});

test("crossing the 56px still-to-live threshold remounts cleanly without flashing a stale failed state", async () => {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const flush = async () => {
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 25)); });
    await act(async () => { await new Promise((resolve) => requestAnimationFrame(() => setTimeout(resolve, 25))); });
  };
  try {
    // Start live in failed state (blocked exclamation mark hides body view and populates front fx).
    await act(async () => { root.render(h(ObjectAvatar, { definition: ghost, color: "teal", size: 64, state: "failed" })); });
    await flush();
    const failedView = host.querySelector<HTMLElement>("[data-view]");
    const failedFront = host.querySelector<HTMLElement>('[data-fx="front"]');
    assert.ok(failedView && failedFront, "live failed avatar mounts scene");
    assert.notEqual(failedFront.innerHTML, "", "failed state renders blocked exclamation mark");

    // Shrink below LIVE_FROM while transitioning to sleeping.
    await act(async () => { root.render(h(ObjectAvatar, { definition: ghost, color: "teal", size: 36, state: "sleeping" })); });
    await flush();
    assert.ok(host.querySelector(".peer svg"), "below 56px renders still sleeping SVG");

    // Grow back above LIVE_FROM in sleeping state: fresh live mount must NOT flash the old blocked mark.
    await act(async () => { root.render(h(ObjectAvatar, { definition: ghost, color: "teal", size: 64, state: "sleeping" })); });
    await flush();
    const resumedView = host.querySelector<HTMLElement>("[data-view]");
    const resumedFront = host.querySelector<HTMLElement>('[data-fx="front"]');
    assert.ok(resumedView && resumedFront, "resumed 64px avatar mounts live scene");
    assert.equal(resumedFront.innerHTML, "", "resumed sleeping avatar does not flash stale blocked mark");
    assert.notEqual(resumedView.style.display, "none", "resumed sleeping body stays visible immediately");
  } finally {
    await act(async () => { root.unmount(); });
    host.remove();
  }
});

test("in-place prefers-reduced-motion changes toggle sleeping motion without unmounting the scene", async () => {
  const original = win.matchMedia;
  const listeners = new Set<(event: { matches: boolean }) => void>();
  const media = {
    matches: false,
    media: "(prefers-reduced-motion: reduce)",
    addEventListener: (_type: string, listener: (event: { matches: boolean }) => void) => listeners.add(listener),
    removeEventListener: (_type: string, listener: (event: { matches: boolean }) => void) => listeners.delete(listener),
  };
  win.matchMedia = ((query: string) => query.includes("prefers-reduced-motion") ? media : original.call(win, query)) as typeof win.matchMedia;

  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () => { root.render(h(ObjectAvatar, { definition: ghost, color: "teal", size: 64, state: "sleeping" })); });
    await act(async () => { await new Promise((resolve) => requestAnimationFrame(() => setTimeout(resolve, 20))); });
    const initialScene = host.querySelector("[data-avatar-scene]");
    assert.ok(initialScene, "64px sleeping avatar mounts scene");
    assert.equal(host.querySelector("[data-object-state]")?.getAttribute("data-object-motion"), "live");
    assert.equal(host.querySelector('[data-sleep-indicator="zzz"]')?.classList.contains("object-avatar-zzz-live"), true);

    await act(async () => {
      media.matches = true;
      for (const listener of listeners) listener({ matches: true });
    });
    assert.equal(host.querySelector("[data-avatar-scene]"), initialScene, "toggling reduced motion keeps the scene mounted");
    assert.equal(host.querySelector("[data-object-state]")?.getAttribute("data-object-motion"), "still");
    assert.equal(host.querySelector('[data-sleep-indicator="zzz"]')?.classList.contains("object-avatar-zzz-live"), false);

    await act(async () => {
      media.matches = false;
      for (const listener of listeners) listener({ matches: false });
    });
    assert.equal(host.querySelector("[data-object-state]")?.getAttribute("data-object-motion"), "live");
    assert.equal(host.querySelector('[data-sleep-indicator="zzz"]')?.classList.contains("object-avatar-zzz-live"), true);
  } finally {
    await act(async () => { root.unmount(); });
    host.remove();
    win.matchMedia = original;
  }
});
