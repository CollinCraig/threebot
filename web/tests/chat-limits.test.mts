import assert from "node:assert/strict";
import test from "node:test";
import { chatLimits } from "../src/lib/chatLimits.ts";
import type { UsageLimitBar } from "../../shared/usage.mts";

const bar: UsageLimitBar = {
  providerId: "hub-b", providerName: "CLIProxyAPI · codex 2", driver: "codex", lab: "openai",
  windowId: "weekly", windowLabel: "Weekly", windowKind: "weekly", usedPercent: 70, resetsAt: null,
};

test("keeps hub windows separate and account order stable across usage changes", () => {
  const first = { ...bar, providerId: "hub-a", providerName: "CLIProxyAPI · codex 1", usedPercent: 99.9 };
  const result = chatLimits([bar, first, { ...first, windowId: "session", usedPercent: 100 }], "proxy", "codex", 0);
  assert.deepEqual(result.map(row => row.remaining), [1, 0, 30]);
  assert.equal(new Set(result.map(row => row.id)).size, 3);
});

test("prefers the selected provider and skips expired, invalid and unrelated windows", () => {
  const direct = { ...bar, providerId: "local", providerName: "Local", usedPercent: 0 };
  assert.deepEqual(chatLimits([bar, direct], "local", "codex", 0).map(row => row.remaining), [100]);
  assert.deepEqual(chatLimits([bar], "other", "claude", 0), []);
  assert.deepEqual(chatLimits([{ ...bar, usedPercent: NaN }, { ...bar, resetsAt: new Date(0).toISOString() }], "proxy", "codex", 1), []);
});
