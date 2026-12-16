// A Bot's standing instructions are the part of `AGENTS.md` outside the managed block: above it,
// or below it in files written before they moved up (the next rewrite moves them; see mergeManaged).
// Threebot owns the managed block; the owner owns the rest. This module reads and writes
// that part with a revision check, so neither side replaces the other's text silently.
import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { MANAGED_END, MANAGED_START, MARKER_REMOVED, ownerText, replaceCustom } from "./bot-template.mts";
import { withFileLock } from "./file-lock.mts";
import { writeTextAtomic } from "./memory.mts";
import { budgetProjectInstructions, projectInstructionWarning, warnProjectInstructions, type CodexInstructionFile } from "./project-instructions.mts";

/** What the Instructions tab may write, and when it warns. */
export const INSTRUCTION_LIMITS = Object.freeze({
  // The owner's part is prose, not a dump of the repository. This is far past a job description.
  customChars: 12_000,
  // Some harnesses read only the start of a long instructions file (Antigravity stops at 24 KB,
  // Codex at 32 KB). The owner's text and the rules come first, so a cut drops the memory snapshot
  // at the end; warn with room to spare. The managed block itself is about 15–17 KB.
  warnTotalBytes: 22_000,
  maxTotalBytes: 32_000,
});

export type InstructionFile = {
  path: string;
  text: string;
  revision: string;
  /** Bytes of the owner's part. */
  bytes: number;
  /** Bytes of the whole `AGENTS.md` (an adopted Bot: of the largest file its instructions are copied into). */
  totalBytes: number;
  /** The file `totalBytes` measures, by name. */
  totalFile: string;
  maxChars: number;
  /** Past this many bytes, the tabs warn that a harness may cut the end of the file. */
  warnAt: number;
  /** A hard save limit, only when the gateway doesn't budget the rendered file. */
  maxTotalBytes: number | null;
  projectDocWarning?: ReturnType<typeof projectInstructionWarning>;
  /** False when the file has no managed block yet; the gateway repairs it before reading. */
  managed: boolean;
};

export type InstructionSaveResult =
  | { ok: true; revision: string; bytes: number; totalBytes: number }
  | { ok: false; code: "conflict"; message: string; revision: string; text: string }
  | { ok: false; code: "invalid"; message: string };

const normalize = (value: string) => value.replace(/\r\n?/g, "\n");
const revisionOf = (content: string) => createHash("sha256").update(normalize(content)).digest("hex");

/** The custom text's limit, shared by the tab, creation and helper-Bot seeds. */
export function instructionTextError(text: string): string | null {
  return text.length > INSTRUCTION_LIMITS.customChars
    ? `Instructions are limited to ${INSTRUCTION_LIMITS.customChars.toLocaleString("en-US")} characters.`
    : null;
}

/** The whole file's limit, measured after the managed block and the owner's text are joined. */
export function instructionTotalError(totalBytes: number): string | null {
  return totalBytes > INSTRUCTION_LIMITS.maxTotalBytes
    ? `The file would be ${totalBytes.toLocaleString("en-US")} bytes; the limit is ${INSTRUCTION_LIMITS.maxTotalBytes.toLocaleString("en-US")}. Shorten the instructions.`
    : null;
}

/** The owner's text is plain prose. It can't close the managed block or the memory element. */
export function sanitizeInstructions(value: string): string {
  return normalize(value)
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/gu, "")
    .replaceAll(MANAGED_START, MARKER_REMOVED)
    .replaceAll(MANAGED_END, MARKER_REMOVED)
    .replaceAll("<memory>", "&lt;memory&gt;")
    .replaceAll("</memory>", "&lt;/memory&gt;");
}

export async function readTextIfExists(file: string): Promise<string> {
  try {
    return await fs.readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "";
    throw error;
  }
}

/** The owner's text without the blank lines that separate it from the managed block. */
function customText(existing: string): { managed: boolean; text: string } {
  const text = ownerText(existing);
  return text === null ? { managed: false, text: "" } : { managed: true, text };
}

/**
 * Where a Bot keeps its standing instructions.
 * - A Bot in its own folder: the text above the managed block in its `AGENTS.md` (the "free zone").
 * - A Bot made from a project: `.bot/INSTRUCTIONS.md`, which the gateway copies into the managed
 *   block of `CLAUDE.local.md` and `AGENTS.override.md`, right after its rules. The text after those blocks is the user's
 *   own file content from before adoption, so this tab never writes there.
 */
export type InstructionsTarget = (
  | { kind: "agents"; botDir: string }
  | { kind: "adopted"; botDir: string; renderedFiles: string[] }
) & { projectDoc?: { slug: string; file: CodexInstructionFile; path: string } };

export const ADOPTED_INSTRUCTIONS = "INSTRUCTIONS.md";

/** Room for the "Standing instructions" heading and attribution the template puts around the text (with a long user name). */
const ADOPTED_SECTION_OVERHEAD = 400;
const adoptedSectionBytes = (text: string) => text.trim() ? Buffer.byteLength(text, "utf8") + ADOPTED_SECTION_OVERHEAD : 0;

const targetFile = (target: InstructionsTarget) => path.join(target.botDir, target.kind === "agents" ? "AGENTS.md" : ADOPTED_INSTRUCTIONS);

/** An adopted Bot's instructions, sanitized, for the managed block. Empty when there are none. */
export async function readAdoptedInstructions(botDir: string): Promise<string> {
  return sanitizeInstructions(await readTextIfExists(path.join(botDir, ADOPTED_INSTRUCTIONS))).trim();
}

/** The largest file the instructions end up in, so the tabs can warn before a harness cuts it. */
async function renderedFile(target: InstructionsTarget, existing: string): Promise<{ file: string; bytes: number }> {
  if (target.kind === "agents") return { file: "AGENTS.md", bytes: Buffer.byteLength(existing, "utf8") };
  const sizes = await Promise.all(target.renderedFiles.map(async (file) => ({ file: path.basename(file), bytes: Buffer.byteLength(await readTextIfExists(file), "utf8") })));
  return sizes.reduce((largest, size) => size.bytes > largest.bytes ? size : largest, { file: path.basename(target.renderedFiles[0] ?? "AGENTS.override.md"), bytes: 0 });
}
const renderedBytes = async (target: InstructionsTarget, existing: string) => (await renderedFile(target, existing)).bytes;

/** The size of the instructions file a new session reads, with the size the tabs warn at. */
export type InstructionSize = { file: string; bytes: number; warnAt: number };

/** For the Memory tab: memory is copied into the same file, so it grows the file too. */
export async function readInstructionSize(target: InstructionsTarget): Promise<InstructionSize> {
  const { file, bytes } = await renderedFile(target, target.kind === "agents" ? await readTextIfExists(targetFile(target)) : "");
  return { file, bytes, warnAt: INSTRUCTION_LIMITS.warnTotalBytes };
}

async function current(target: InstructionsTarget) {
  const existing = await readTextIfExists(targetFile(target));
  if (target.kind === "agents") return { existing, ...customText(existing) };
  return { existing, managed: true, text: normalize(existing) };
}

/** What the Instructions tab loads: the owner's text, its revision, and the file's size. */
export async function readInstructions(target: InstructionsTarget): Promise<InstructionFile> {
  const { existing, managed, text } = await current(target);
  const { file: totalFile, bytes: totalBytes } = await renderedFile(target, existing);
  const projectDoc = target.projectDoc;
  const projectDocWarning = projectDoc && projectInstructionWarning(projectDoc.file, target.kind === "agents"
    ? totalBytes : Buffer.byteLength(await readTextIfExists(projectDoc.path), "utf8"));
  return {
    path: target.kind === "agents" ? "AGENTS.md" : `.bot/${ADOPTED_INSTRUCTIONS}`,
    text,
    revision: revisionOf(text),
    bytes: Buffer.byteLength(text, "utf8"),
    totalBytes,
    totalFile,
    maxChars: INSTRUCTION_LIMITS.customChars,
    warnAt: INSTRUCTION_LIMITS.warnTotalBytes,
    maxTotalBytes: projectDoc ? null : INSTRUCTION_LIMITS.maxTotalBytes,
    ...(projectDocWarning ? { projectDocWarning } : {}),
    managed,
  };
}

/**
 * Save the Instructions tab's text. The save only goes through if the owner's text still has
 * the revision the tab loaded; otherwise the Bot (or another tab) changed it, and the caller
 * gets the current text. The managed block is read from disk at save time.
 */
export function saveInstructions(target: InstructionsTarget, { text, expectedRevision }: {
  text: unknown; expectedRevision: unknown;
}): Promise<InstructionSaveResult> {
  if (typeof text !== "string" || typeof expectedRevision !== "string") {
    return Promise.resolve({ ok: false, code: "invalid", message: "text and expectedRevision are required" });
  }
  const textError = instructionTextError(text);
  if (textError) return Promise.resolve({ ok: false, code: "invalid", message: textError });
  const file = targetFile(target);
  return withFileLock(file, async () => {
    const { existing, managed, text: before } = await current(target);
    if (!managed) return { ok: false, code: "invalid", message: "The Bot's instructions file is missing its managed block. Reload the tab." };
    if (revisionOf(before) !== expectedRevision) {
      return { ok: false, code: "conflict", message: "The instructions changed since you opened them.", revision: revisionOf(before), text: before };
    }
    const next = sanitizeInstructions(text).trim();
    let content = target.kind === "agents" ? replaceCustom(existing, next) : next ? `${next}\n` : "";
    if (target.projectDoc && target.kind === "agents") content = budgetProjectInstructions(content);
    // An adopted Bot's text lands inside other files; estimate the largest one after the change.
    const totalBytes = target.kind === "agents"
      ? Buffer.byteLength(content, "utf8")
      : await renderedBytes(target, existing) - adoptedSectionBytes(before) + adoptedSectionBytes(content);
    const totalError = target.projectDoc ? null : instructionTotalError(totalBytes);
    if (totalError) return { ok: false, code: "invalid", message: totalError };
    // Keep the temp-and-rename write, so a reader never sees half a file.
    await writeTextAtomic(file, content);
    if (target.projectDoc && target.kind === "agents") warnProjectInstructions(target.projectDoc.slug, target.projectDoc.file, totalBytes);
    // Return what is actually on disk: the separator and trailing newline are added here, and a
    // revision that disagreed with the next read would turn the next save into a false 409.
    const saved = target.kind === "agents" ? customText(content).text : content;
    return {
      ok: true,
      revision: revisionOf(saved),
      bytes: Buffer.byteLength(saved, "utf8"),
      totalBytes,
    };
  });
}
