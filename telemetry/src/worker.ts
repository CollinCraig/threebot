// Threebot usage-stats collector: a Cloudflare Worker with one D1 database.
// POST /v1/ping  stores one validated ping per install ID per UTC day (later ones get 429). No IPs,
//                headers or user agents are read or stored.
// GET  /v1/stats dashboard numbers, only with `Authorization: Bearer <STATS_TOKEN>`.
// GET  /v1/public the public aggregate behind threebot.dev/stats/: daily token share per AI lab and
//                platform percentages. No install IDs, install counts, model names or versions.
import { MAX_BODY_BYTES, validatePing, type Ping } from "./schema.ts";

// The few D1 calls used here (see @cloudflare/workers-types for the full API).
export interface D1Result<T = Record<string, unknown>> { results: T[]; meta: { changes?: number } }
export interface D1PreparedStatement { bind(...values: unknown[]): D1PreparedStatement; run(): Promise<D1Result>; all<T = Record<string, unknown>>(): Promise<D1Result<T>> }
export interface D1Database { prepare(query: string): D1PreparedStatement; batch(statements: D1PreparedStatement[]): Promise<D1Result[]> }
export interface Env { DB: D1Database; STATS_TOKEN?: string }

const json = (status: number, body: unknown, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store", ...headers } });
export const utcDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);

/** Saves a ping; false when this install already sent one today. */
export async function storePing(db: D1Database, ping: Ping, day: string): Promise<boolean> {
  const inserted = await db.prepare(`INSERT OR IGNORE INTO pings (day, install_id, threebot, t3code, node, os, arch, bots, routines, projects, auto_update, fresh_session_routines, install_type)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).bind(day, ping.installId, ping.threebot, ping.t3code, ping.node, ping.os, ping.arch, ping.bots, ping.routines,
    Number(ping.features.projects), Number(ping.features.autoUpdate), Number(ping.features.freshSessionRoutines), ping.installType).run();
  if (!inserted.meta.changes) return false;
  const rows = Object.entries(ping.tokens ?? {}).map(([model, u]) => db.prepare(`INSERT OR IGNORE INTO tokens (day, install_id, model, turns, input_tokens, cached_input_tokens, cache_creation_tokens, output_tokens)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).bind(day, ping.installId, model, u.turns, u.inputTokens, u.cachedInputTokens, u.cacheCreationTokens, u.outputTokens));
  if (rows.length) await db.batch(rows);
  return true;
}

async function readBody(request: Request): Promise<unknown> {
  if (Number(request.headers.get("content-length") ?? 0) > MAX_BODY_BYTES) throw new Error("too large");
  const text = await request.text();
  if (new TextEncoder().encode(text).length > MAX_BODY_BYTES) throw new Error("too large");
  return JSON.parse(text);
}

function authorized(request: Request, token: string | undefined): boolean {
  if (!token) return false;
  const given = new TextEncoder().encode(request.headers.get("authorization") ?? "");
  const wanted = new TextEncoder().encode(`Bearer ${token}`);
  let diff = given.length ^ wanted.length;
  for (let i = 0; i < wanted.length; i++) diff |= wanted[i] ^ (given[i] ?? 0);
  return diff === 0;
}

/** Installs by version and tokens by model, per day, for the last `days` days. */
/** Retention: keep 400 days (PRIVACY.md). Runs from the daily Cron Trigger. */
export const RETENTION_DAYS = 400;
export async function prune(db: D1Database, today: string): Promise<void> {
  const cutoff = utcDay(Date.parse(`${today}T00:00:00Z`) - RETENTION_DAYS * 86_400_000);
  await db.batch([db.prepare("DELETE FROM pings WHERE day < ?").bind(cutoff), db.prepare("DELETE FROM tokens WHERE day < ?").bind(cutoff)]);
}

export async function stats(db: D1Database, days: number, today: string) {
  const from = utcDay(Date.parse(today) - (days - 1) * 86400000);
  const [installs, versions, byOs, byInstallType, tokens] = await Promise.all([
    db.prepare("SELECT day, COUNT(*) AS installs FROM pings WHERE day >= ? GROUP BY day ORDER BY day").bind(from).all(),
    db.prepare("SELECT day, threebot, COUNT(*) AS installs FROM pings WHERE day >= ? GROUP BY day, threebot ORDER BY day, installs DESC").bind(from).all(),
    db.prepare("SELECT day, os, COUNT(*) AS installs FROM pings WHERE day >= ? GROUP BY day, os ORDER BY day, installs DESC").bind(from).all(),
    db.prepare("SELECT day, COALESCE(install_type, 'unknown') AS install_type, COUNT(*) AS installs FROM pings WHERE day >= ? GROUP BY day, COALESCE(install_type, 'unknown') ORDER BY day, installs DESC").bind(from).all(),
    db.prepare(`SELECT day, model, SUM(turns) AS turns, SUM(input_tokens) AS input_tokens, SUM(cached_input_tokens) AS cached_input_tokens,
      SUM(cache_creation_tokens) AS cache_creation_tokens, SUM(output_tokens) AS output_tokens, COUNT(*) AS installs
      FROM tokens WHERE day >= ? GROUP BY day, model ORDER BY day, output_tokens DESC`).bind(from).all(),
  ]);
  return {
    from,
    to: today,
    installsByDay: installs.results,
    installsByVersion: versions.results,
    installsByOs: byOs.results,
    installsByInstallType: byInstallType.results,
    tokensByModel: tokens.results,
  };
}

// ---------------------------------------------------------------------------------------------------
// The public aggregate (GET /v1/public). threebot.dev copies it into /stats/data.json when the site
// deploys, so browsers never call this Worker. It publishes sums per AI lab and percentages per
// platform, never install IDs, install counts, model names or versions, and nothing that describes
// fewer than PUBLIC_MIN_INSTALLS installs.
// ---------------------------------------------------------------------------------------------------

export const LABS = ["Anthropic", "OpenAI", "Google", "Z.ai (GLM)", "DeepSeek", "xAI / Other"] as const;
export type Lab = (typeof LABS)[number];
const OTHER_LAB: Lab = "xAI / Other";
export const OS_LABELS = { darwin: "macOS", linux: "Linux", win32: "Windows" } as const;
export const ARCH_LABELS = { x64: "x64", arm64: "arm64" } as const;
type OsLabel = (typeof OS_LABELS)[keyof typeof OS_LABELS];
type ArchLabel = (typeof ARCH_LABELS)[keyof typeof ARCH_LABELS];
/** A lab's day, or a day of platform shares, is published only when at least this many installs are behind it. */
export const PUBLIC_MIN_INSTALLS = 3;
export const PUBLIC_DAYS = 90;
const PUBLIC_NOTE = "Aggregate opt-in telemetry only. Daily lab-level & platform-level percentages; no individual installs, prompts, IPs, or single-install models.";

/** The AI lab behind a model id, as T3 Code reports it (for example `claude-opus-5-5`, `openai/gpt-5.5`, `o3`). */
export function labOf(model: string): Lab {
  const m = model.toLowerCase();
  if (/claude|anthropic|sonnet|opus|haiku/.test(m)) return "Anthropic";
  if (/gemini|google|gemma/.test(m)) return "Google";
  if (/glm|zhipu|z\.ai/.test(m)) return "Z.ai (GLM)";
  if (/deepseek/.test(m)) return "DeepSeek";
  if (/gpt|codex|openai|(?:^|[^a-z0-9])o[134](?:[^a-z0-9]|$)/.test(m)) return "OpenAI";
  return OTHER_LAB;
}

/** Whole-number counts as percentages with two decimals that add up to exactly 100 (largest remainder). */
export function percentages<K extends string>(counts: Record<K, number>, keys: readonly K[]): Record<K, number> {
  const total = keys.reduce((sum, key) => sum + counts[key], 0);
  const out = Object.fromEntries(keys.map((key) => [key, 0])) as Record<K, number>;
  if (!total) return out;
  const parts = keys.map((key) => { const exact = (counts[key] * 10_000) / total; return { key, units: Math.floor(exact), rest: exact - Math.floor(exact) }; });
  let left = 10_000 - parts.reduce((sum, p) => sum + p.units, 0);
  for (const p of [...parts].sort((a, b) => b.rest - a.rest)) { if (left <= 0) break; if (p.rest > 0) { p.units++; left--; } }
  for (const p of parts) out[p.key] = p.units / 100;
  return out;
}

type LabDay = { day: string; tokens: Record<Lab, number>; output: Record<Lab, number>; turns: Record<Lab, number> };
type PlatformDay = { day: string; os: Record<OsLabel, number>; arch: Record<ArchLabel, number> };
const zeroLabs = () => Object.fromEntries(LABS.map((lab) => [lab, 0])) as Record<Lab, number>;

export async function publicStats(db: D1Database, today: string, now = Date.now()) {
  const from = utcDay(Date.parse(`${today}T00:00:00Z`) - (PUBLIC_DAYS - 1) * 86_400_000);
  const [tokenRows, platformRows] = await Promise.all([
    // Per install per model per day (the table's own grain), so installs can be counted per lab here.
    // Install IDs stay inside this function.
    db.prepare("SELECT day, install_id, model, turns, input_tokens, output_tokens FROM tokens WHERE day >= ? AND day <= ?").bind(from, today)
      .all<{ day: string; install_id: string; model: string; turns: number; input_tokens: number; output_tokens: number }>(),
    db.prepare("SELECT day, os, arch, COUNT(*) AS n FROM pings WHERE day >= ? AND day <= ? GROUP BY day, os, arch").bind(from, today)
      .all<{ day: string; os: string; arch: string; n: number }>(),
  ]);

  type Cell = { installs: Set<string>; tokens: number; output: number; turns: number };
  const byDay = new Map<string, Map<Lab, Cell>>();
  for (const row of tokenRows.results) {
    const labs = byDay.get(row.day) ?? new Map<Lab, Cell>();
    byDay.set(row.day, labs);
    const lab = labOf(row.model);
    const cell = labs.get(lab) ?? { installs: new Set<string>(), tokens: 0, output: 0, turns: 0 };
    labs.set(lab, cell);
    cell.installs.add(row.install_id);
    cell.tokens += row.input_tokens + row.output_tokens;
    cell.output += row.output_tokens;
    cell.turns += row.turns;
  }
  const days: LabDay[] = [];
  for (const [day, labs] of [...byDay].sort(([a], [b]) => a.localeCompare(b))) {
    // A lab used by too few installs that day goes into "xAI / Other"; if Other is still too small, it is left out.
    const other: Cell = labs.get(OTHER_LAB) ?? { installs: new Set<string>(), tokens: 0, output: 0, turns: 0 };
    const shown = new Map<Lab, Cell>();
    for (const [lab, cell] of labs) {
      if (lab === OTHER_LAB) continue;
      if (cell.installs.size >= PUBLIC_MIN_INSTALLS) { shown.set(lab, cell); continue; }
      for (const id of cell.installs) other.installs.add(id);
      other.tokens += cell.tokens; other.output += cell.output; other.turns += cell.turns;
    }
    if (other.installs.size >= PUBLIC_MIN_INSTALLS) shown.set(OTHER_LAB, other);
    if (!shown.size) continue;
    const entry: LabDay = { day, tokens: zeroLabs(), output: zeroLabs(), turns: zeroLabs() };
    for (const [lab, cell] of shown) { entry.tokens[lab] = cell.tokens; entry.output[lab] = cell.output; entry.turns[lab] = cell.turns; }
    days.push(entry);
  }

  const osKeys = Object.values(OS_LABELS), archKeys = Object.values(ARCH_LABELS);
  const platforms = new Map<string, { os: Record<OsLabel, number>; arch: Record<ArchLabel, number> }>();
  for (const row of platformRows.results) {
    const counts = platforms.get(row.day) ?? { os: { macOS: 0, Linux: 0, Windows: 0 }, arch: { x64: 0, arm64: 0 } };
    platforms.set(row.day, counts);
    const os = OS_LABELS[row.os as keyof typeof OS_LABELS], arch = ARCH_LABELS[row.arch as keyof typeof ARCH_LABELS];
    if (os) counts.os[os] += Number(row.n);
    if (arch) counts.arch[arch] += Number(row.n);
  }
  const platformDays: PlatformDay[] = [];
  for (const [day, counts] of [...platforms].sort(([a], [b]) => a.localeCompare(b))) {
    const osTotal = osKeys.reduce((sum, key) => sum + counts.os[key], 0), archTotal = archKeys.reduce((sum, key) => sum + counts.arch[key], 0);
    if (osTotal < PUBLIC_MIN_INSTALLS || archTotal < PUBLIC_MIN_INSTALLS) continue;
    platformDays.push({ day, os: percentages(counts.os, osKeys), arch: percentages(counts.arch, archKeys) });
  }

  const allDays = [...days.map((d) => d.day), ...platformDays.map((d) => d.day)].sort();
  return {
    schema: 1 as const,
    generatedAt: new Date(now).toISOString().replace(/\.\d{3}Z$/, "Z"),
    note: PUBLIC_NOTE,
    firstDay: allDays[0] ?? null,
    latestDay: allDays.at(-1) ?? null,
    labs: [...LABS],
    days,
    platformDays,
  };
}

const PUBLIC_HEADERS = { "cache-control": "public, max-age=900", "access-control-allow-origin": "https://threebot.dev" };

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/v1/ping") {
      if (request.method !== "POST") return json(405, { error: "use POST" });
      let body: unknown;
      try { body = await readBody(request); } catch { return json(400, { error: "invalid body" }); }
      const result = validatePing(body);
      if (!result.ok) return json(400, { error: result.error });
      const stored = await storePing(env.DB, result.ping, utcDay(Date.now()));
      return stored ? new Response(null, { status: 204 }) : json(429, { error: "one ping per install per day" });
    }
    if (url.pathname === "/v1/public") {
      if (request.method !== "GET" && request.method !== "HEAD") return json(405, { error: "use GET" });
      return json(200, await publicStats(env.DB, utcDay(Date.now())), PUBLIC_HEADERS);
    }
    if (url.pathname === "/v1/stats" && request.method === "GET") {
      if (!authorized(request, env.STATS_TOKEN)) return json(404, { error: "not found" });
      const days = Math.min(90, Math.max(1, Number.parseInt(url.searchParams.get("days") ?? "30", 10) || 30));
      return json(200, await stats(env.DB, days, utcDay(Date.now())));
    }
    return json(404, { error: "not found" });
  },
  async scheduled(_event: unknown, env: Env): Promise<void> {
    await prune(env.DB, utcDay(Date.now()));
  },
};
