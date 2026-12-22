import { appleOrigin, collisionKey, tokenLabel, type AppleLogin, type ApplePreview, type AppleUpdate } from "../../../shared/apple-passwords.mts";
import { parseCsv } from "./vaultCsv";
import { triggerBlobDownload } from "./download";

const path = "/api/vault/apple-passwords/";

export class AppleConflict extends Error {}

async function request(action: string, body?: object) {
  const response = await fetch(path + action, {
    cache: "no-store",
    ...(body && { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ...body, confirmed: true }) }),
  });
  if (response.status === 409) throw new AppleConflict();
  if (!response.ok) throw new Error("Transfer failed");
  return response;
}

export const appleApi = {
  preview: async (): Promise<ApplePreview> => (await request("preview")).json(),
  track: async (enabled: boolean, revision: string | null): Promise<ApplePreview> =>
    (await request(enabled ? "enable" : "disable", { revision })).json(),
  prepare: async (ids: string[], revision: string) => {
    const response = await request("export", { ids, revision });
    if (!response.headers.get("content-type")?.startsWith("text/csv")) throw new Error("Expected CSV");
    triggerBlobDownload(await response.blob(), "threebot-apple-passwords.csv");
  },
  complete: async (ids: string[], revision: string): Promise<ApplePreview> =>
    (await request("complete", { ids, revision })).json(),
  update: async (entry: AppleUpdate, revision: string): Promise<{ updated: boolean }> =>
    (await request("import", { entry, revision })).json(),
};

// Never upload the file or render any Apple-only metadata. Don't compare passwords
// by revealing Vault secrets. Even an exact identity match needs explicit review.
export function reviewAppleCsv(text: string, items: AppleLogin[]) {
  const [header, ...rows] = parseCsv(text, true);
  const names = header?.map(name => name.trim().toLowerCase()) ?? [];
  if (!["title", "url", "username", "password"].every(name => names.includes(name)) ||
      names.some(name => !["title", "url", "username", "password", "notes", "note", "otpauth"].includes(name)) ||
      new Set(names).size !== names.length || !rows.length) throw new Error("Expected Apple Passwords CSV");
  const key = (site: string, user: string) => collisionKey(new URL(site).hostname, user);
  const vault = new Map(items.map(login => [key(login.origin, login.username), login]));
  const candidates = new Map<string, AppleUpdate | null>();
  let skipped = 0;
  for (const row of rows) {
    if (row.length !== names.length) throw new Error("Invalid CSV row");
    const field = (name: string) => row[names.indexOf(name)];
    const url = field("url"), username = field("username"), password = field("password");
    const origin = appleOrigin(url);
    if (!origin || !username.trim()) { skipped++; continue; }
    const match = vault.get(key(origin, username));
    if (!match) { skipped++; continue; }
    if (candidates.has(match.id) || match.origin !== origin || match.username !== username ||
        tokenLabel(field("title")) || !password || password.length > 4000 || password.includes("\0")) {
      candidates.set(match.id, null);
      continue;
    }
    candidates.set(match.id, { id: match.id, origin, username, password });
  }
  const matches = [...candidates.values()].filter((entry): entry is AppleUpdate => entry !== null);
  return { matches, skipped, conflicts: rows.length - skipped - matches.length };
}
