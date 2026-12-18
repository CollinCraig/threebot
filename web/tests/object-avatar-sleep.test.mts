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
      ? `export { createElement, act } from "react"; export { createRoot } from "react-dom/client"; export { ObjectAvatar } from ${JSON.stringify(`${src}components/ObjectAvatar.tsx`)}; export { OBJECT_AVATARS } from ${JSON.stringify(`${src}lib/objectAvatars.ts`)};`
      : undefined,
  }],
  ssr: { noExternal: true },
  build: { ssr: "virtual:object-avatar-sleep-test", write: false },
});
const dir = await mkdtemp(join(tmpdir(), "object-avatar-sleep-"));
const file = join(dir, "entry.mjs");
await writeFile(file, entryChunk(bundle).code);
const { createElement: h, act, createRoot, ObjectAvatar, OBJECT_AVATARS } = await import(pathToFileURL(file).href);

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
  } finally {
    win.matchMedia = original;
  }
});
