// Lightweight, bounded per-Bot open-tasks store at `<botDir>/.bot/open-tasks.json`.
// Keeps active and paused multi-step tasks outside the model's context window so a topic change
// or detour pauses the original task with its last verified result and exact next step instead of
// dropping it. Atomic writes (unique exclusive temp file + rename), FileHandle-based reads with
// O_NOFOLLOW (POSIX) + realpath containment, secret scanning, and bounded size/counts keep the
// file small, durable, and safe.
import { randomBytes } from "node:crypto";
import { constants as fsConstants, promises as fs } from "node:fs";
import path from "node:path";
import { withFileLock } from "./file-lock.mts";

export const OPEN_TASK_STATUSES = ["active", "paused", "done", "cancelled"] as const;
export type OpenTaskStatus = (typeof OPEN_TASK_STATUSES)[number];

/** Maximum number of active + paused tasks stored for one Bot. */
export const OPEN_TASKS_MAX_OPEN = 20;
/** Maximum number of recently closed (done/cancelled) tasks retained for history. */
export const OPEN_TASKS_MAX_CLOSED = 10;
/** Default retention window for closed tasks before pruning (14 days). */
export const OPEN_TASKS_CLOSED_MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000;
/** Maximum characters for a task title. */
export const OPEN_TASK_TITLE_MAX = 160;
/** Maximum characters for `lastVerified` and `nextStep`. */
export const OPEN_TASK_FIELD_MAX = 400;
/** Hard byte limit for serialized `.bot/open-tasks.json` (read and write). */
export const OPEN_TASKS_MAX_FILE_BYTES = 128 * 1024;

const OPEN_TASK_ID = /^[a-z0-9][a-z0-9_-]{0,63}$/u;
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u;
/** POSIX O_NOFOLLOW flag; 0 on platforms where it is unavailable (e.g. Windows). */
const NOFOLLOW = fsConstants.O_NOFOLLOW ?? 0;

// High-confidence secret shapes (same guardrails as routine-progress.mts).
const SECRETS: { pattern: RegExp; label: string }[] = [
  { pattern: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/u, label: "a private key" },
  { pattern: /\b(?:sk|pk|rk)_(?:live|test)_[A-Za-z0-9]{16,}/u, label: "an API key" },
  { pattern: /\bsk-(?:proj-|ant-)?[A-Za-z0-9_-]{20,}/u, label: "an API key" },
  { pattern: /\bgh[pousr]_[A-Za-z0-9]{20,}/u, label: "a GitHub token" },
  { pattern: /\bgithub_pat_[A-Za-z0-9_]{20,}/u, label: "a GitHub token" },
  { pattern: /\bAKIA[0-9A-Z]{16}\b/u, label: "an AWS access key" },
  { pattern: /\bxox[baprs]-[A-Za-z0-9-]{10,}/u, label: "a Slack token" },
  { pattern: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/u, label: "a signed token" },
  { pattern: /\bBearer\s+[A-Za-z0-9._~+/=-]{20,}/iu, label: "a bearer token" },
  { pattern: /\b(?:password|passwd|api[_-]?key|access[_-]?token|client[_-]?secret)\s*[:=]\s*["']?[A-Za-z0-9_./+=~-]{12,}["']?/iu, label: "a password or key" },
];

export type OpenTask = {
  id: string;
  title: string;
  status: OpenTaskStatus;
  lastVerified?: string;
  nextStep?: string;
  createdAt: string;
  updatedAt: string;
};

export type UpsertOpenTaskInput = {
  id?: unknown;
  title?: unknown;
  status?: unknown;
  lastVerified?: unknown;
  nextStep?: unknown;
  /** Must be explicitly true to transition a done/cancelled task back to active/paused. */
  reopen?: unknown;
};

export type PatchOpenTaskInput = {
  status?: unknown;
  title?: unknown;
  lastVerified?: unknown;
  nextStep?: unknown;
  /** Must be explicitly true to transition a done/cancelled task back to active/paused. */
  reopen?: unknown;
};

type StoredOpenTasksFile = {
  version: 1;
  tasks: OpenTask[];
};

export class OpenTaskValidationError extends Error {
  readonly status = 400 as const;
  constructor(message: string) {
    super(message);
    this.name = "OpenTaskValidationError";
  }
}

export class OpenTaskConflictError extends Error {
  readonly status = 409 as const;
  readonly code = "closed_task" as const;
  constructor(message: string) {
    super(message);
    this.name = "OpenTaskConflictError";
  }
}

export class OpenTaskStorageError extends Error {
  readonly status = 500 as const;
  constructor(message: string) {
    super(message);
    this.name = "OpenTaskStorageError";
  }
}

export function isOpenTaskStatus(value: unknown): value is OpenTaskStatus {
  return typeof value === "string" && (OPEN_TASK_STATUSES as readonly string[]).includes(value);
}

export function isOpenStatus(status: OpenTaskStatus): boolean {
  return status === "active" || status === "paused";
}

function assertNoSecret(value: string, label: string): void {
  const secret = SECRETS.find(({ pattern }) => pattern.test(value));
  if (secret) {
    throw new OpenTaskValidationError(
      `${label} looks like it contains ${secret.label}. Keep passwords, keys and tokens in the Vault, never in open tasks.`,
    );
  }
}

/**
 * Validates an explicit task id: screens raw caller input for control characters and secrets
 * BEFORE normalizing to a lowercase ASCII slug (1–64 chars, never path separators or traversal).
 */
export function safeOpenTaskId(value: unknown): string {
  if (typeof value !== "string") throw new OpenTaskValidationError("Task id must be a string.");
  if (CONTROL.test(value)) {
    throw new OpenTaskValidationError("Task id contains a control character. Use plain ASCII characters.");
  }
  assertNoSecret(value, "Task id");
  const trimmed = value.trim().toLowerCase();
  if (!OPEN_TASK_ID.test(trimmed)) {
    throw new OpenTaskValidationError("Task id must be 1–64 lowercase letters, digits, hyphens, or underscores.");
  }
  return trimmed;
}

/** Generates a readable, collision-resistant task id from a task title. */
export function generateOpenTaskId(title: string): string {
  const base = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "-")
    .replace(/^-+|-+$/gu, "")
    .slice(0, 36)
    .replace(/-+$/u, "");
  const suffix = randomBytes(4).toString("hex");
  return `${base || "task"}-${suffix}`;
}

/** The open-tasks JSON file inside `botDir`; the path never leaves `.bot/`. */
export function openTasksFile(botDir: string): string {
  const directory = path.join(botDir, ".bot");
  const file = path.join(directory, "open-tasks.json");
  if (path.dirname(file) !== directory) throw new Error("Invalid open tasks path.");
  return file;
}

/** Verifies `.bot` is a real directory inside `botDir` (not a symlink escaping the Bot's folder). */
async function verifyBotDotDir(botDir: string, directory: string): Promise<void> {
  const dotStat = await fs.lstat(directory);
  if (dotStat.isSymbolicLink() || !dotStat.isDirectory()) {
    throw new OpenTaskStorageError("The open-tasks folder links outside the Bot's folder.");
  }
  const [real, expected] = await Promise.all([
    fs.realpath(directory),
    fs.realpath(botDir).then((root) => path.join(root, ".bot")),
  ]);
  if (real !== expected) {
    throw new OpenTaskStorageError("The open-tasks folder links outside the Bot's folder.");
  }
}

function assertSafeText(value: string, label: string, maxChars: number): string {
  if (CONTROL.test(value)) {
    throw new OpenTaskValidationError(`${label} contains a control character. Save plain text only.`);
  }
  const normalized = value.replace(/\r\n?/gu, "\n").replace(/\s+/gu, " ").trim();
  assertNoSecret(normalized, label);
  if (normalized.length > maxChars) {
    throw new OpenTaskValidationError(`${label} is ${normalized.length} characters; the limit is ${maxChars}. Keep it concise.`);
  }
  return normalized;
}

function parseTitle(value: unknown): string {
  if (typeof value !== "string") throw new OpenTaskValidationError("title is required.");
  const clean = assertSafeText(value, "title", OPEN_TASK_TITLE_MAX);
  if (!clean) throw new OpenTaskValidationError("title is required.");
  return clean;
}

function parseOptionalNote(value: unknown, label: "lastVerified" | "nextStep"): string | undefined {
  if (value === undefined) return undefined;
  if (value === null) return "";
  if (typeof value !== "string") throw new OpenTaskValidationError(`${label} must be a string.`);
  return assertSafeText(value, label, OPEN_TASK_FIELD_MAX);
}

function parseReopen(value: unknown): boolean {
  if (value === undefined) return false;
  if (typeof value !== "boolean") throw new OpenTaskValidationError("reopen must be a boolean.");
  return value;
}

const STATUS_RANK: Record<OpenTaskStatus, number> = {
  active: 0,
  paused: 1,
  done: 2,
  cancelled: 3,
};

/** Sorts open tasks (`active` then `paused`, newest `updatedAt` first), followed by closed tasks newest first. */
export function sortOpenTasks(tasks: readonly OpenTask[]): OpenTask[] {
  return [...tasks].sort((a, b) => {
    const rankDiff = STATUS_RANK[a.status] - STATUS_RANK[b.status];
    if (rankDiff !== 0) return rankDiff;
    const timeDiff = Date.parse(b.updatedAt) - Date.parse(a.updatedAt);
    if (Number.isFinite(timeDiff) && timeDiff !== 0) return timeDiff;
    return a.id.localeCompare(b.id);
  });
}

/**
 * Keeps all active and paused tasks and prunes stale/excess `done` and `cancelled` entries so the
 * JSON file stays compact.
 */
export function pruneOldClosedTasks(
  tasks: readonly OpenTask[],
  {
    maxClosed = OPEN_TASKS_MAX_CLOSED,
    maxAgeMs = OPEN_TASKS_CLOSED_MAX_AGE_MS,
    now = Date.now(),
  }: { maxClosed?: number; maxAgeMs?: number; now?: number } = {},
): OpenTask[] {
  const open: OpenTask[] = [];
  const closed: OpenTask[] = [];
  for (const task of tasks) {
    if (isOpenStatus(task.status)) open.push(task);
    else closed.push(task);
  }
  const cutoff = now - Math.max(0, maxAgeMs);
  const keptClosed = closed
    .filter((task) => {
      const updated = Date.parse(task.updatedAt);
      return Number.isFinite(updated) ? updated >= cutoff : false;
    })
    .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))
    .slice(0, Math.max(0, maxClosed));
  return sortOpenTasks([...open, ...keptClosed]);
}

function sanitizeStoredEntry(raw: unknown): OpenTask | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  if (typeof rec.id !== "string" || !OPEN_TASK_ID.test(rec.id)) return null;
  if (typeof rec.title !== "string" || CONTROL.test(rec.title)) return null;
  if (!isOpenTaskStatus(rec.status)) return null;
  const title = rec.title.replace(/\r\n?/gu, "\n").replace(/\s+/gu, " ").trim().slice(0, OPEN_TASK_TITLE_MAX);
  if (!title) return null;
  const createdAt = typeof rec.createdAt === "string" && !Number.isNaN(Date.parse(rec.createdAt))
    ? rec.createdAt
    : new Date(0).toISOString();
  const updatedAt = typeof rec.updatedAt === "string" && !Number.isNaN(Date.parse(rec.updatedAt))
    ? rec.updatedAt
    : createdAt;
  const entry: OpenTask = { id: rec.id, title, status: rec.status, createdAt, updatedAt };
  if (typeof rec.lastVerified === "string" && !CONTROL.test(rec.lastVerified)) {
    const clean = rec.lastVerified.replace(/\r\n?/gu, "\n").replace(/\s+/gu, " ").trim().slice(0, OPEN_TASK_FIELD_MAX);
    if (clean) entry.lastVerified = clean;
  }
  if (typeof rec.nextStep === "string" && !CONTROL.test(rec.nextStep)) {
    const clean = rec.nextStep.replace(/\r\n?/gu, "\n").replace(/\s+/gu, " ").trim().slice(0, OPEN_TASK_FIELD_MAX);
    if (clean) entry.nextStep = clean;
  }
  return entry;
}

type ReadTasksResult =
  | { kind: "missing"; tasks: OpenTask[] }
  | { kind: "ok"; tasks: OpenTask[] }
  | { kind: "unreadable"; reason: string };

/**
 * Opens `.bot/open-tasks.json` directly via a FileHandle (`O_NOFOLLOW` where supported on POSIX),
 * checks `fh.stat()` on the opened descriptor before reading, and distinguishes `ENOENT` from
 * corrupt/oversized files so writers never silently overwrite an unreadable store.
 */
async function readRawTasks(botDir: string, maxFileBytes = OPEN_TASKS_MAX_FILE_BYTES): Promise<ReadTasksResult> {
  const file = openTasksFile(botDir);
  const directory = path.dirname(file);
  try {
    await verifyBotDotDir(botDir, directory);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { kind: "missing", tasks: [] };
    throw error;
  }

  // On platforms without O_NOFOLLOW (Windows), check lstat before opening.
  if (NOFOLLOW === 0) {
    const lstat = await fs.lstat(file).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    if (!lstat) return { kind: "missing", tasks: [] };
    if (lstat.isSymbolicLink() || !lstat.isFile()) {
      throw new OpenTaskStorageError("The open-tasks file isn't a regular file.");
    }
  }

  let fh: fs.FileHandle;
  try {
    fh = await fs.open(file, fsConstants.O_RDONLY | NOFOLLOW);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return { kind: "missing", tasks: [] };
    if (code === "ELOOP" || code === "EISDIR") {
      throw new OpenTaskStorageError("The open-tasks file isn't a regular file.");
    }
    throw error;
  }

  let text: string;
  try {
    const stat = await fh.stat();
    if (!stat.isFile()) {
      throw new OpenTaskStorageError("The open-tasks file isn't a regular file.");
    }
    if (stat.size > maxFileBytes) {
      return { kind: "unreadable", reason: `Existing open-tasks file exceeds the ${maxFileBytes}-byte limit.` };
    }
    if (stat.size === 0) {
      return { kind: "unreadable", reason: "Existing open-tasks file is empty." };
    }
    text = await fh.readFile({ encoding: "utf8" });
    if (Buffer.byteLength(text, "utf8") > maxFileBytes) {
      return { kind: "unreadable", reason: `Existing open-tasks file exceeds the ${maxFileBytes}-byte limit.` };
    }
  } finally {
    await fh.close().catch(() => {});
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { kind: "unreadable", reason: "Existing open-tasks file contains invalid JSON." };
  }

  const rawList = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === "object" && Array.isArray((parsed as { tasks?: unknown }).tasks)
      ? (parsed as { tasks: unknown[] }).tasks
      : null;
  if (!rawList) {
    return { kind: "unreadable", reason: "Existing open-tasks file has an unrecognized structure." };
  }

  const seen = new Set<string>();
  const tasks: OpenTask[] = [];
  for (const item of rawList) {
    const clean = sanitizeStoredEntry(item);
    if (!clean || seen.has(clean.id)) continue;
    seen.add(clean.id);
    tasks.push(clean);
  }
  return { kind: "ok", tasks: sortOpenTasks(tasks) };
}

async function writeRawTasks(
  botDir: string,
  tasks: readonly OpenTask[],
  maxFileBytes = OPEN_TASKS_MAX_FILE_BYTES,
): Promise<void> {
  const payload: StoredOpenTasksFile = { version: 1, tasks: [...tasks] };
  const text = `${JSON.stringify(payload, null, 2)}\n`;
  const bytes = Buffer.byteLength(text, "utf8");
  if (bytes > maxFileBytes) {
    throw new OpenTaskValidationError(
      `Open-tasks data is ${bytes} bytes; the limit is ${maxFileBytes} bytes. Shorten or close older tasks first.`,
    );
  }

  const file = openTasksFile(botDir);
  const botDotDir = path.dirname(file);
  const dotStat = await fs.lstat(botDotDir).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (dotStat && (dotStat.isSymbolicLink() || !dotStat.isDirectory())) {
    throw new OpenTaskStorageError("The open-tasks folder links outside the Bot's folder.");
  }
  await fs.mkdir(botDotDir, { recursive: true, mode: 0o700 });
  await verifyBotDotDir(botDir, botDotDir);

  // Refuse replacing a non-regular destination (e.g. symlink placed at open-tasks.json).
  const targetStat = await fs.lstat(file).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (targetStat && (targetStat.isSymbolicLink() || !targetStat.isFile())) {
    throw new OpenTaskStorageError("The open-tasks file isn't a regular file.");
  }

  const temporary = `${file}.${randomBytes(8).toString("hex")}.tmp`;
  try {
    const fh = await fs.open(
      temporary,
      fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | NOFOLLOW,
      0o600,
    );
    try {
      await fh.writeFile(text, "utf8");
      await fh.sync().catch(() => {});
    } finally {
      await fh.close().catch(() => {});
    }
    // Re-verify containment right before commit.
    await verifyBotDotDir(botDir, botDotDir);
    const recheckTarget = await fs.lstat(file).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    if (recheckTarget && (recheckTarget.isSymbolicLink() || !recheckTarget.isFile())) {
      throw new OpenTaskStorageError("The open-tasks file isn't a regular file.");
    }
    for (let attempt = 1; ; attempt++) {
      try {
        await fs.rename(temporary, file);
        break;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (process.platform !== "win32" || attempt >= 10 || !["EPERM", "EACCES", "EBUSY"].includes(code ?? "")) throw error;
        await new Promise((resolve) => setTimeout(resolve, 20 * attempt));
      }
    }
  } finally {
    await fs.rm(temporary, { force: true }).catch(() => {});
  }
}

/**
 * Read a Bot's open tasks (active and paused by default; pass `includeClosed: true` for recent
 * closed entries filtered by the 14-day retention window). Returns `[]` safely if the file is
 * missing, corrupt, or oversized.
 */
export async function readOpenTasks(
  botDir: string,
  { includeClosed = false, now = Date.now() }: { includeClosed?: boolean; now?: number } = {},
): Promise<OpenTask[]> {
  const read = await readRawTasks(botDir);
  if (read.kind !== "ok") return [];
  if (!includeClosed) return read.tasks.filter((task) => isOpenStatus(task.status));
  return pruneOldClosedTasks(read.tasks, { now });
}

/** Create or update an open task in `<botDir>/.bot/open-tasks.json`. */
export async function upsertOpenTask(
  botDir: string,
  input: UpsertOpenTaskInput,
  { now = () => Date.now(), maxFileBytes = OPEN_TASKS_MAX_FILE_BYTES }: { now?: () => number; maxFileBytes?: number } = {},
): Promise<{ task: OpenTask; created: boolean; tasks: OpenTask[] }> {
  if (!input || typeof input !== "object") throw new OpenTaskValidationError("Task input must be an object.");
  const explicitId = input.id !== undefined && input.id !== null && input.id !== "" ? safeOpenTaskId(input.id) : null;
  if (input.status !== undefined && !isOpenTaskStatus(input.status)) {
    throw new OpenTaskValidationError(`status must be one of: ${OPEN_TASK_STATUSES.join(", ")}.`);
  }
  const reopen = parseReopen(input.reopen);
  const parsedLastVerified = parseOptionalNote(input.lastVerified, "lastVerified");
  const parsedNextStep = parseOptionalNote(input.nextStep, "nextStep");

  return withFileLock(openTasksFile(botDir), async () => {
    const read = await readRawTasks(botDir, maxFileBytes);
    if (read.kind === "unreadable") {
      throw new OpenTaskStorageError(`${read.reason} Refusing to overwrite open tasks.`);
    }
    const existing = read.tasks;
    const index = explicitId ? existing.findIndex((item) => item.id === explicitId) : -1;
    const current = index >= 0 ? existing[index]! : null;

    const title = input.title !== undefined
      ? parseTitle(input.title)
      : current
        ? current.title
        : parseTitle(input.title);
    const requestedStatus = input.status as OpenTaskStatus | undefined;
    const status: OpenTaskStatus = requestedStatus ?? current?.status ?? "active";

    // Prevent stale updates from silently reopening a task the user already marked done/cancelled.
    if (current && !isOpenStatus(current.status) && isOpenStatus(status) && !reopen) {
      throw new OpenTaskConflictError(
        `Task "${current.id}" is already ${current.status}. Pass reopen: true to reopen a closed task.`,
      );
    }

    const stamp = new Date(now()).toISOString();

    let id = explicitId;
    if (!id) {
      for (let tries = 0; tries < 5; tries++) {
        const candidate = generateOpenTaskId(title);
        if (!existing.some((item) => item.id === candidate)) {
          id = candidate;
          break;
        }
      }
      if (!id) id = `task-${randomBytes(8).toString("hex")}`;
    }

    const nextTask: OpenTask = {
      id,
      title,
      status,
      createdAt: current?.createdAt ?? stamp,
      updatedAt: stamp,
    };
    const lastVerified = parsedLastVerified !== undefined ? parsedLastVerified : current?.lastVerified;
    const nextStep = parsedNextStep !== undefined ? parsedNextStep : current?.nextStep;
    if (lastVerified) nextTask.lastVerified = lastVerified;
    if (nextStep) nextTask.nextStep = nextStep;

    const nextList = current
      ? existing.map((item, i) => (i === index ? nextTask : item))
      : [...existing, nextTask];

    const openCount = nextList.filter((item) => isOpenStatus(item.status)).length;
    if (openCount > OPEN_TASKS_MAX_OPEN) {
      throw new OpenTaskValidationError(
        `Too many open tasks (limit is ${OPEN_TASKS_MAX_OPEN}). Mark finished or obsolete tasks done or cancelled first.`,
      );
    }

    const pruned = pruneOldClosedTasks(nextList, { now: now() });
    await writeRawTasks(botDir, pruned, maxFileBytes);
    return {
      task: nextTask,
      created: !current,
      tasks: pruned.filter((item) => isOpenStatus(item.status)),
    };
  });
}

/** Update an existing task's status (and optionally title, lastVerified, nextStep). Returns null if the task id doesn't exist. */
export async function patchOpenTask(
  botDir: string,
  id: unknown,
  patch: PatchOpenTaskInput,
  { now = () => Date.now(), maxFileBytes = OPEN_TASKS_MAX_FILE_BYTES }: { now?: () => number; maxFileBytes?: number } = {},
): Promise<{ task: OpenTask; tasks: OpenTask[] } | null> {
  const safeId = safeOpenTaskId(id);
  if (!patch || typeof patch !== "object") throw new OpenTaskValidationError("Patch must be an object.");
  const hasAny = patch.status !== undefined || patch.title !== undefined || patch.lastVerified !== undefined || patch.nextStep !== undefined;
  if (!hasAny) throw new OpenTaskValidationError("Provide at least one field to update (status, title, lastVerified, or nextStep).");
  if (patch.status !== undefined && !isOpenTaskStatus(patch.status)) {
    throw new OpenTaskValidationError(`status must be one of: ${OPEN_TASK_STATUSES.join(", ")}.`);
  }
  const reopen = parseReopen(patch.reopen);
  const parsedTitle = patch.title !== undefined ? parseTitle(patch.title) : undefined;
  const parsedLastVerified = parseOptionalNote(patch.lastVerified, "lastVerified");
  const parsedNextStep = parseOptionalNote(patch.nextStep, "nextStep");

  return withFileLock(openTasksFile(botDir), async () => {
    const read = await readRawTasks(botDir, maxFileBytes);
    if (read.kind === "unreadable") {
      throw new OpenTaskStorageError(`${read.reason} Refusing to overwrite open tasks.`);
    }
    const existing = read.tasks;
    const index = existing.findIndex((item) => item.id === safeId);
    if (index === -1) return null;
    const current = existing[index]!;
    const status: OpenTaskStatus = (patch.status as OpenTaskStatus | undefined) ?? current.status;

    if (!isOpenStatus(current.status) && isOpenStatus(status) && !reopen) {
      throw new OpenTaskConflictError(
        `Task "${current.id}" is already ${current.status}. Pass reopen: true to reopen a closed task.`,
      );
    }

    const nextTask: OpenTask = {
      id: current.id,
      title: parsedTitle ?? current.title,
      status,
      createdAt: current.createdAt,
      updatedAt: new Date(now()).toISOString(),
    };
    const lastVerified = parsedLastVerified !== undefined ? parsedLastVerified : current.lastVerified;
    const nextStep = parsedNextStep !== undefined ? parsedNextStep : current.nextStep;
    if (lastVerified) nextTask.lastVerified = lastVerified;
    if (nextStep) nextTask.nextStep = nextStep;

    const nextList = existing.map((item, i) => (i === index ? nextTask : item));
    const openCount = nextList.filter((item) => isOpenStatus(item.status)).length;
    if (openCount > OPEN_TASKS_MAX_OPEN) {
      throw new OpenTaskValidationError(
        `Too many open tasks (limit is ${OPEN_TASKS_MAX_OPEN}). Mark finished or obsolete tasks done or cancelled first.`,
      );
    }

    const pruned = pruneOldClosedTasks(nextList, { now: now() });
    await writeRawTasks(botDir, pruned, maxFileBytes);
    return {
      task: nextTask,
      tasks: pruned.filter((item) => isOpenStatus(item.status)),
    };
  });
}

/** Convenience helper to transition a single task's status. Returns null if not found. */
export async function updateOpenTaskStatus(
  botDir: string,
  id: unknown,
  status: OpenTaskStatus,
  options?: { now?: () => number; reopen?: boolean },
): Promise<OpenTask | null> {
  const result = await patchOpenTask(botDir, id, { status, reopen: options?.reopen }, options);
  return result?.task ?? null;
}
