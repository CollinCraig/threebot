import assert from "node:assert/strict";
import { test } from "node:test";
import { parseHTML } from "linkedom";
import { decorateT3Avatar } from "./avatar-t3.mts";
import { Character } from "./character.mts";

const { document } = parseHTML("<!doctype html><html><body></body></html>");

function boundsOf(d: string) {
  const nums = (d.match(/-?\d+(?:\.\d+)?/g) ?? []).map(Number);
  const xs: number[] = [];
  const ys: number[] = [];
  for (let i = 0; i < nums.length; i += 2) {
    xs.push(nums[i]);
    ys.push(nums[i + 1]);
  }
  const minX = Math.min(...xs), maxX = Math.max(...xs);
  const minY = Math.min(...ys), maxY = Math.max(...ys);
  return { minX, maxX, minY, maxY, width: maxX - minX, height: maxY - minY };
}

function makeCharacter(shape: string, state: string, options: { reduceMotion?: boolean } = {}) {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  const character = new Character(svg, { shape, state, inkFlat: "#1CC3B0", eyeColor: "#000000", sizePx: 36, random: () => 0.5, ...options });
  return { svg, character };
}

function visibleFrontRibbons(svg: SVGSVGElement) {
  const layers = [...svg.children].filter((el) => el.tagName.toLowerCase() === "g" && el.getAttribute("aria-hidden") === "true");
  const front = layers.at(-1)!;
  return [...front.querySelectorAll("path")].filter((p) => Number(p.getAttribute("opacity")) > 0);
}

test("sleeping eyes are clearly closed and thinner than drowsy eyes across SVG shapes", () => {
  for (const shape of ["ball", "cloud", "squircle"]) {
    const idle = makeCharacter(shape, "idle", { reduceMotion: true });
    const drowsy = makeCharacter(shape, "drowsy", { reduceMotion: true });
    const sleeping = makeCharacter(shape, "sleeping", { reduceMotion: true });

    assert.ok(sleeping.character.current.length < drowsy.character.current.length, `${shape}: sleeping eye length (${sleeping.character.current.length}) must be smaller than drowsy (${drowsy.character.current.length})`);
    assert.ok(drowsy.character.current.length < idle.character.current.length, `${shape}: drowsy eye length must be smaller than idle`);

    const idleEye = boundsOf(idle.character.parts().eyes[0].getAttribute("d")!);
    const drowsyEye = boundsOf(drowsy.character.parts().eyes[0].getAttribute("d")!);
    const sleepEye = boundsOf(sleeping.character.parts().eyes[0].getAttribute("d")!);

    assert.ok(idleEye.height > idleEye.width, `${shape}: idle eyes are upright vertical bars`);
    assert.ok(drowsyEye.width > drowsyEye.height, `${shape}: drowsy eyes are horizontal half-lidded`);
    assert.ok(sleepEye.width > sleepEye.height, `${shape}: sleeping eyes are horizontal closed arcs`);
    // Sleeping eye vertical cross-section at the center (bend shifts the whole curve downward, while thickness is length).
    assert.notEqual(sleeping.character.parts().eyes[0].getAttribute("d"), drowsy.character.parts().eyes[0].getAttribute("d"));
    assert.doesNotMatch(sleeping.svg.outerHTML, /NaN|Infinity|undefined/);
    assert.doesNotMatch(drowsy.svg.outerHTML, /NaN|Infinity|undefined/);
  }
});

test("sleeping renders floating Zzz strokes both frozen and live, and clears them when waking or idle", () => {
  const frozen = makeCharacter("ball", "sleeping", { reduceMotion: true });
  const staticZ = visibleFrontRibbons(frozen.svg);
  assert.equal(staticZ.length, 3, "frozen sleeping frame shows 3 static Z strokes");
  for (const path of staticZ) {
    assert.match(path.getAttribute("d")!, /^M-?\d+(?:\.\d+)? -?\d+(?:\.\d+)?L-?\d+(?:\.\d+)? -?\d+(?:\.\d+)?L-?\d+(?:\.\d+)? -?\d+(?:\.\d+)?L-?\d+(?:\.\d+)? -?\d+(?:\.\d+)?$/, "each Z is a 3-segment zigzag path");
    assert.equal(path.getAttribute("stroke-linejoin"), "round");
    assert.ok(Number(path.getAttribute("stroke-width")) >= 7, "Z stroke stays crisp at 36px");
  }

  const live = makeCharacter("cloud", "sleeping");
  live.character.step(0.05);
  const firstPaths = visibleFrontRibbons(live.svg).map((p) => p.getAttribute("d"));
  assert.ok(firstPaths.length >= 2, "live sleeping frame shows floating Z strokes");
  const initialBody = live.character.parts().body.getAttribute("d")!;
  let maxHeight = boundsOf(initialBody).height;
  let minHeight = maxHeight;
  for (let i = 0; i < 40; i++) {
    live.character.step(0.1);
    const h = boundsOf(live.character.parts().body.getAttribute("d")!).height;
    maxHeight = Math.max(maxHeight, h);
    minHeight = Math.min(minHeight, h);
  }
  const laterPaths = visibleFrontRibbons(live.svg).map((p) => p.getAttribute("d"));
  assert.notDeepEqual(laterPaths, firstPaths, "live Z strokes float over time");
  assert.ok((maxHeight - minHeight) / maxHeight > 0.06, "sleeping breathing amplitude is clearly visible (>6% peak-to-peak)");

  // Leaving sleeping clears Z strokes immediately.
  live.character.setState("idle");
  live.character.step(0.05);
  assert.equal(visibleFrontRibbons(live.svg).length, 0, "idle hides Zzz strokes");

  const drowsy = makeCharacter("ball", "drowsy", { reduceMotion: true });
  assert.equal(visibleFrontRibbons(drowsy.svg).length, 0, "drowsy does not show Zzz strokes");
});

test("T3 special avatar renders cleanly in sleeping and drowsy states", () => {
  for (const state of ["sleeping", "drowsy"] as const) {
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    const character = new Character(svg, { shape: "ball", state, inkFlat: "#A97EFE", eyeColor: "#ffffff", sizePx: 44, random: () => 0.5 });
    const skin = decorateT3Avatar(svg, character.parts());
    skin.setState(state);
    skin.setSize(44);
    skin.holdFrame();
    character.holdFrame();
    const moon = svg.querySelector('[data-layer="moon"]');
    assert.ok(moon && Number(moon.getAttribute("opacity")) > 0, `T3 ${state} shows moon`);
    assert.equal(visibleFrontRibbons(svg).length, state === "sleeping" ? 3 : 0);
    assert.doesNotMatch(svg.outerHTML, /NaN|Infinity|undefined/);
  }
});
