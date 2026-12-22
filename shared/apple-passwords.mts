// Only metadata crosses the gateway during review. A revision covers the whole
// Vault, including potential new matches and aliases, even within one millisecond.
export type AppleLogin = { id: string; origin: string; username: string; stage: "pending" | "prepared" | "complete" };
export type ApplePreview = { revision: string | null; items: AppleLogin[]; conflicts: number };
export type AppleUpdate = Pick<AppleLogin, "id" | "origin" | "username"> & { password: string };

export function appleOrigin(value: string): string | null {
  // URL repairs malformed input such as https:///host. Reject it and userinfo.
  if (!/^https:\/\/[^/\\?#\s]/i.test(value) || /[\s\\\x00-\x1f]/.test(value) || /^https:\/\/[^/?#]*@/i.test(value)) return null;
  try {
    const url = new URL(value);
    return url.username || url.password ? null : url.origin;
  } catch { return null; }
}

// Use a broader key only for refusing ambiguous matches, never to authorize one.
export function collisionKey(hostname: string, username: string): string {
  return JSON.stringify([hostname.toLowerCase().replace(/^www\./, "").replace(/\.$/, ""), username.trim().toLowerCase()]);
}

export function tokenLabel(value: string): boolean {
  return /\b(?:api[ _-]?(?:token|key|credential|secret)|(?:access|auth|bearer|personal access|refresh)[ _-]?token|private[ _-]?key|client[ _-]?secret|token)\b/i.test(value);
}
