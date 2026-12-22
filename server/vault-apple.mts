import { randomUUID } from "node:crypto";
import { appleOrigin, collisionKey, tokenLabel, type AppleLogin, type ApplePreview } from "../shared/apple-passwords.mts";
import type { VaultItem } from "./vault.mts";

export type AppleState = { revision: string; stages: Record<string, "prepared" | "complete"> } | null;

export function readApplePasswordState(raw: unknown): AppleState {
  const state = raw as Partial<NonNullable<AppleState>> | null;
  if (!state || typeof state.revision !== "string" || !state.stages || typeof state.stages !== "object") return null;
  const stages: NonNullable<AppleState>["stages"] = {};
  for (const [id, stage] of Object.entries(state.stages)) {
    if (stage === "prepared" || stage === "complete") stages[id] = stage;
  }
  return { revision: state.revision, stages };
}

// Preserve a handoff only while its CSV fields and eligibility stay the same.
// Recheck the whole set: an alias on a different login can introduce a conflict.
// Compare passwords in memory without persisting a password-derived fingerprint.
export function advanceAppleState(previous: VaultItem[], next: VaultItem[], state: AppleState): AppleState {
  if (!state) return null;
  const stages: NonNullable<AppleState>["stages"] = {};
  const updated = { revision: randomUUID(), stages };
  if (!Object.keys(state.stages).length) return updated;
  const before = new Map(applePreview(previous, state).items.map(login => [login.id, login]));
  const passwords = new Map(previous.map(item => [item.id, item.password]));
  const unchanged = new Set(next.filter(item => item.password === passwords.get(item.id)).map(item => item.id));
  for (const { id, origin, username } of applePreview(next, state).items) {
    const old = before.get(id);
    if (state.stages[id] && old?.origin === origin && old.username === username && unchanged.has(id)) {
      stages[id] = state.stages[id];
    }
  }
  return updated;
}

export function applePreview(all: VaultItem[], state: AppleState): ApplePreview {
  const preview: ApplePreview = { revision: state?.revision ?? null, items: [], conflicts: 0 };
  if (!state) return preview;
  const owners = new Map<string, string | null>();
  const candidates: [string, AppleLogin][] = [];
  for (const item of all) {
    if (item.type !== "login") continue;
    const username = item.username ?? "";
    // Reserve secondary sites, HTTP logins and excluded credentials too.
    for (const site of new Set([item.website, ...(item.websites ?? [])])) {
      if (!site) continue;
      try {
        const url = new URL(site.includes("://") ? site : `https://${site}`);
        const key = collisionKey(url.hostname, username);
        owners.set(key, owners.has(key) && owners.get(key) !== item.id ? null : item.id);
      } catch { /* No site to match. */ }
    }
    // Older 1Password pulls didn't retain the category (including API Credential).
    const origin = appleOrigin(item.website ?? "");
    if (!origin || !username.trim() || !item.password || item.botCanRead || item.source || item.pulledCredential ||
        tokenLabel(item.title ?? "") || tokenLabel(username) || tokenLabel(item.hints ?? "")) continue;
    const key = collisionKey(new URL(origin).hostname, username);
    candidates.push([key, { id: item.id, origin, username, stage: state.stages[item.id] ?? "pending" }]);
  }
  for (const [key, login] of candidates) {
    if (owners.get(key) === login.id) preview.items.push(login);
    else preview.conflicts++;
  }
  return preview;
}

export function checkedAppleItems(preview: ApplePreview, revision: unknown, ids: unknown) {
  if (!preview.revision || revision !== preview.revision) throw appleConflict();
  if (!Array.isArray(ids) || !ids.length || ids.length > 1000 || new Set(ids).size !== ids.length) throw appleConflict();
  const eligible = new Map(preview.items.map(item => [item.id, item]));
  return ids.map(id => {
    const item = eligible.get(id);
    if (!item) throw appleConflict();
    return item;
  });
}

export function appleConflict() {
  return Object.assign(new Error("Review the Vault selection again."), { status: 409 });
}
