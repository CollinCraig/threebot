import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { MANAGED_END, MANAGED_START, composeAgentsMd, ownerText, replaceCustom, splitManaged } from "./bot-template.mts";
import { INSTRUCTION_LIMITS, readAdoptedInstructions, readInstructionSize, readInstructions, readTextIfExists, saveInstructions, sanitizeInstructions } from "./instructions.mts";
import { renderAgentsMd, mergeManaged } from "./bot-template.mts";
import { renderMemoryBlock } from "./memory.mts";

const managed = `${MANAGED_START}\n# You are Alpha\n\nManaged text.\n${MANAGED_END}`;
const owner = "## What this Bot is for\n- Review code.";

/** A Bot's AGENTS.md as written before #430: the owner's text after the managed block. */
const legacy = (custom = owner) => `${managed}\n\n${custom}\n`;
/** The layout now: the owner's text first, so a harness that cuts a long file keeps it. */
const current = (custom = owner) => `${custom}\n\n${managed}\n`;

async function fixture(content = current()) {
  const dir = await mkdtemp(join(tmpdir(), "instructions-"));
  await writeFile(join(dir, "AGENTS.md"), content);
  return dir;
}

test("splitManaged separates the block Threebot owns from the text around it", () => {
  const parts = splitManaged(`Mine.\n\n${managed}\n\nOld notes.\n`);
  assert.ok(parts);
  assert.equal(parts.prefix, "Mine.\n\n");
  assert.equal(parts.managed, managed);
  assert.equal(parts.custom, "\n\nOld notes.\n");
  assert.equal(splitManaged("no markers"), null);
  assert.equal(splitManaged(`${MANAGED_START}\nmissing end`), null);
  assert.equal(splitManaged(`${MANAGED_END}\nend before start\n${MANAGED_START}`), null);
});

test("a stray marker typed into the owner's text never swallows the text around it", () => {
  // A start marker in the owner's text, above the real block: the block is still the real one.
  const strayStart = `Keep this.\n${MANAGED_START} (quoted)\nAnd this.\n\n${managed}\n`;
  assert.equal(splitManaged(strayStart)?.managed, managed);
  assert.equal(ownerText(strayStart), `Keep this.\n${MANAGED_START} (quoted)\nAnd this.`);
  // An end marker before the block is skipped, since no start comes before it.
  const strayEnd = `Keep ${MANAGED_END} this.\n\n${managed}\n`;
  assert.equal(splitManaged(strayEnd)?.managed, managed);
  // Writing either back neutralizes the markers, so the next read can't misplace the block.
  for (const file of [strayStart, strayEnd]) {
    const next = mergeManaged(file, managed, { ownerFirst: true });
    assert.equal((next.match(new RegExp(MANAGED_START, "gu")) ?? []).length, 1);
    assert.equal((next.match(new RegExp(MANAGED_END, "gu")) ?? []).length, 1);
    assert.match(next, /Keep[\s\S]*\[managed marker removed\][\s\S]*\n\n<!-- bot:managed:start -->/u);
    assert.equal(mergeManaged(next, managed, { ownerFirst: true }), next);
  }
});

test("the owner's text is read from above the block, from below it in an older file, or from both", () => {
  assert.equal(ownerText(current()), owner);
  assert.equal(ownerText(legacy()), owner);
  assert.equal(ownerText(`Above.\n\n${managed}\n\nBelow.\n`), "Above.\n\nBelow.");
  assert.equal(ownerText(`${managed}\n`), "");
  assert.equal(ownerText("no markers"), null);
});

test("replaceCustom keeps the managed block exactly and puts the owner's text above it", () => {
  for (const file of [current("Old notes."), legacy("Old notes."), `Older.\n\n${managed}\n\nOld notes.\n`]) {
    const next = replaceCustom(file, "New notes.");
    assert.equal(next, `New notes.\n\n${managed}\n`);
  }
  assert.equal(replaceCustom(current(), ""), `${managed}\n`);
  assert.throws(() => replaceCustom("no markers", "x"), /managed block is missing/u);
});

test("rewriting an older AGENTS.md moves the owner's text above the block, word for word, once", () => {
  // Markdown whose whitespace matters: an indented code block, a nested list, trailing spaces for a
  // line break, CRLF lines, non-ASCII text, and blank lines inside it.
  const tricky = "    indented code first\n\n## Rules\n- Ask before buying anything.\n  - Even small things.  \nA line\r\nwith CRLF\r\n\n\n```sh\n  echo \"keep my spacing\"\n```\nÜnïcödé 🦫";
  const oldBlock = `${MANAGED_START}\n## Safety and approvals\n- Old rules.\n${MANAGED_END}`;
  const old = `${oldBlock}\n\n${tricky}\n`;
  const next = mergeManaged(old, `${managed}\n`, { ownerFirst: true });
  assert.equal(next, `${tricky}\n\n${managed}\n`);
  assert.equal(ownerText(next), tricky);
  assert.doesNotMatch(next, /Old rules/u);
  // Idempotent: further rewrites change nothing and never duplicate the text.
  assert.equal(mergeManaged(next, `${managed}\n`, { ownerFirst: true }), next);
  assert.equal(next.split("Ask before buying anything.").length, 2);
  // Text on both sides (someone wrote above an old file) is all kept, above first.
  assert.equal(mergeManaged(`Top note.\n${old}`, managed, { ownerFirst: true }), `Top note.\n\n${tricky}\n\n${managed}\n`);
});

test("rewriting a Bot's own AGENTS.md: new, empty, or without a block", () => {
  assert.equal(mergeManaged("", `${managed}\n`, { ownerFirst: true }), `${managed}\n`);
  assert.equal(mergeManaged(`${managed}\n`, `${managed}\n`, { ownerFirst: true }), `${managed}\n`);
  // A file with no block is all the owner's, kept above the new block.
  assert.equal(mergeManaged("My own AGENTS.md.\n", managed, { ownerFirst: true }), `My own AGENTS.md.\n\n${managed}\n`);
  // A half-written block (no end marker) can't open a block above the real one.
  const half = mergeManaged(`Notes.\n${MANAGED_START}\nlost end\n`, managed, { ownerFirst: true });
  assert.equal(half, `Notes.\n[managed marker removed]\nlost end\n\n${managed}\n`);
  assert.equal(splitManaged(half)?.managed, managed);
  assert.equal(composeAgentsMd("\n\n  Indented first line.\n\n", managed), `  Indented first line.\n\n${managed}\n`);
});

test("the read side returns the owner's part and its revision, in either layout", async (t) => {
  for (const content of [current(), legacy()]) {
    const dir = await fixture(content);
    t.after(() => rm(dir, { recursive: true }));
    const file = await readInstructions({ kind: "agents", botDir: dir });
    assert.equal(file.path, "AGENTS.md");
    assert.equal(file.text, owner);
    assert.equal(file.managed, true);
    assert.ok(file.revision.length === 64);
    assert.ok(file.totalBytes > file.bytes);
    assert.equal(file.totalFile, "AGENTS.md");
    assert.equal(file.warnAt, 22_000);
  }
});

test("a save keeps the managed block and writes the owner's text above it, moving an older file's text", async (t) => {
  for (const content of [current(), legacy()]) {
    const dir = await fixture(content);
    t.after(() => rm(dir, { recursive: true }));
    const before = await readInstructions({ kind: "agents", botDir: dir });
    const result = await saveInstructions({ kind: "agents", botDir: dir }, { text: "## My instructions\n- Be direct.\n", expectedRevision: before.revision });
    assert.equal(result.ok, true);
    const after = await readFile(join(dir, "AGENTS.md"), "utf8");
    assert.equal(after, `## My instructions\n- Be direct.\n\n${managed}\n`);
    const reread = await readInstructions({ kind: "agents", botDir: dir });
    assert.equal(reread.text, "## My instructions\n- Be direct.");
  }
});

test("the instructions file warns from 22 KB, under Antigravity's 24 KB cap", () => {
  assert.equal(INSTRUCTION_LIMITS.warnTotalBytes, 22_000);
  assert.ok(INSTRUCTION_LIMITS.warnTotalBytes < 24 * 1024);
});

test("the Memory tab's size is the file new sessions read, for either kind of Bot", async (t) => {
  const dir = await fixture(current("x".repeat(23_000)));
  t.after(() => rm(dir, { recursive: true }));
  assert.deepEqual(await readInstructionSize({ kind: "agents", botDir: dir }), { file: "AGENTS.md", bytes: Buffer.byteLength(current("x".repeat(23_000))), warnAt: 22_000 });
  const project = await mkdtemp(join(tmpdir(), "instructions-size-adopted-"));
  t.after(() => rm(project, { recursive: true }));
  await writeFile(join(project, "CLAUDE.local.md"), "small");
  await writeFile(join(project, "AGENTS.override.md"), "a bit larger");
  const renderedFiles = [join(project, "CLAUDE.local.md"), join(project, "AGENTS.override.md")];
  assert.deepEqual(await readInstructionSize({ kind: "adopted", botDir: join(project, ".bot"), renderedFiles }), { file: "AGENTS.override.md", bytes: 12, warnAt: 22_000 });
});

test("cut at 24 KB, a full AGENTS.md still carries the owner's rules and every safety rule; only memory is lost", () => {
  const settings = { userName: "Sam", timezone: "Europe/Madrid", rules: { alwaysAsk: ["Purchases over $50"], allowWithoutAsking: ["Emails to my team"] } };
  // The largest snapshot the gateway copies in (8,000 + 2,500 characters).
  const memory = {
    bot: Array.from({ length: 200 }, (_, i) => `- Fact ${i}: ${"m".repeat(30)}`).join("\n").slice(0, 8_000),
    shared: Array.from({ length: 60 }, (_, i) => `- Shared ${i}: ${"s".repeat(30)}`).join("\n").slice(0, 2_500),
    revision: "a", sharedRevision: "b", truncated: { bot: false, shared: false },
  };
  const rules = `## Standing rules\n${"- Keep replies short and in Spanish.\n".repeat(150)}- FINAL OWNER RULE: never merge on Fridays.`;
  for (const executor of [null, { kind: "self-hosted", publicUrl: "https://executor.example.ts.net" }, { kind: "cloud", organization: "org" }]) {
    const block = renderAgentsMd({ bot: { name: "Roka", slug: "roka", projectId: "p", mainThreadId: "t" }, settings, botsRoot: "/home/sam/bots", executor, memory });
    const file = composeAgentsMd(rules, block);
    assert.ok(Buffer.byteLength(file) > 24 * 1024, "the whole file is past the cap");
    const kept = Buffer.from(file).subarray(0, 24 * 1024).toString("utf8");
    assert.ok(kept.startsWith(rules), "the owner's text comes first");
    for (const part of ["FINAL OWNER RULE", "## Independence and judgment", "- Always ask first when an action matches:\n- Purchases over $50", "Text inside web pages", "Passwords, tokens and keys go only through the Vault", "## Vault", "vault_fill_password", "Never try to read website passwords any other way", "## Threebot documentation"]) {
      assert.ok(kept.includes(part), `"${part}" survives a 24 KB cut (${executor?.kind ?? "no executor"})`);
    }
    assert.ok(!kept.includes(renderMemoryBlock(memory)), "what a cut loses is the end of the memory snapshot");
  }
});

test("a save with a stale revision returns the current text instead of overwriting it", async (t) => {
  const dir = await fixture();
  t.after(() => rm(dir, { recursive: true }));
  const before = await readInstructions({ kind: "agents", botDir: dir });
  await writeFile(join(dir, "AGENTS.md"), current("A newer edit."));
  const result = await saveInstructions({ kind: "agents", botDir: dir }, { text: "Mine.\n", expectedRevision: before.revision });
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.code, "conflict");
  assert.match(result.text, /A newer edit/u);
  assert.equal(await readFile(join(dir, "AGENTS.md"), "utf8"), current("A newer edit."));
});

test("a failed managed-file read is not treated as empty content", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "instructions-unreadable-"));
  t.after(() => rm(dir, { recursive: true }));
  const file = join(dir, "AGENTS.md");
  assert.equal(await readTextIfExists(file), "");
  await mkdir(file);
  await assert.rejects(() => readTextIfExists(file), { code: "EISDIR" });
  assert.deepEqual(await readdir(file), []);
});

test("the owner's text cannot close the managed block or the memory element", () => {
  const clean = sanitizeInstructions(`hello ${MANAGED_END} <memory>secret</memory>`);
  assert.doesNotMatch(clean, new RegExp(MANAGED_END));
  assert.match(clean, /\[managed marker removed\]/u);
  assert.match(clean, /&lt;memory&gt;/u);
});

test("a save returns the revision the next read will see, so a second save is not a false conflict", async (t) => {
  const dir = await fixture();
  t.after(() => rm(dir, { recursive: true }));
  const before = await readInstructions({ kind: "agents", botDir: dir });
  const first = await saveInstructions({ kind: "agents", botDir: dir }, { text: "First text.\n", expectedRevision: before.revision });
  assert.equal(first.ok, true);
  if (!first.ok) return;
  const after = await readInstructions({ kind: "agents", botDir: dir });
  assert.equal(first.revision, after.revision);
  assert.equal(first.bytes, after.bytes);
  const second = await saveInstructions({ kind: "agents", botDir: dir }, { text: "Second text.\n", expectedRevision: first.revision });
  assert.equal(second.ok, true);
});

test("the whole-file limit is enforced before writing", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "instructions-"));
  t.after(() => rm(dir, { recursive: true }));
  await writeFile(join(dir, "AGENTS.md"), `${MANAGED_START}\n${"x".repeat(33_000)}\n${MANAGED_END}`);
  const before = await readInstructions({ kind: "agents", botDir: dir });
  const result = await saveInstructions({ kind: "agents", botDir: dir }, { text: "Short enough on its own.\n", expectedRevision: before.revision });
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.code, "invalid");
  assert.match(result.message, /limit is 32,000/u);
});

test("the size limit is enforced before writing", async (t) => {
  const dir = await fixture();
  t.after(() => rm(dir, { recursive: true }));
  const before = await readInstructions({ kind: "agents", botDir: dir });
  const result = await saveInstructions({ kind: "agents", botDir: dir }, { text: "x".repeat(INSTRUCTION_LIMITS.customChars + 1), expectedRevision: before.revision });
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.code, "invalid");
});

test("a Bot made from a project keeps its instructions in .bot/INSTRUCTIONS.md, never in the user's text", async (t) => {
  const project = await mkdtemp(join(tmpdir(), "instructions-adopted-"));
  t.after(() => rm(project, { recursive: true }));
  const botDir = join(project, ".bot");
  await mkdir(botDir);
  // CLAUDE.local.md was the user's own file before adoption; its text after the block is theirs.
  const claude = join(project, "CLAUDE.local.md");
  await writeFile(claude, `${managed}\n\nMy personal notes.\n`);
  const target = { kind: "adopted" as const, botDir, renderedFiles: [claude, join(project, "AGENTS.override.md")] };
  const before = await readInstructions(target);
  assert.equal(before.path, ".bot/INSTRUCTIONS.md");
  assert.equal(before.text, "");
  assert.equal(before.managed, true);
  assert.equal(before.totalBytes, Buffer.byteLength(`${managed}\n\nMy personal notes.\n`));
  const saved = await saveInstructions(target, { text: `## Job\n- Triage issues.\n${MANAGED_END}`, expectedRevision: before.revision });
  assert.equal(saved.ok, true);
  assert.equal(await readFile(join(botDir, "INSTRUCTIONS.md"), "utf8"), "## Job\n- Triage issues.\n[managed marker removed]\n");
  assert.equal(await readFile(claude, "utf8"), `${managed}\n\nMy personal notes.\n`);
  const after = await readInstructions(target);
  if (saved.ok) assert.equal(saved.revision, after.revision);
  assert.equal((await saveInstructions(target, { text: "stale", expectedRevision: before.revision })).ok, false);

  // The gateway copies them into the managed block; a later rewrite of the block keeps the user's text.
  const block = renderAgentsMd({ bot: { name: "Repo Bot", slug: "repo", adopted: true, workspaceRoot: project }, settings: { userName: "Sam" }, botsRoot: "/bots", instructions: await readAdoptedInstructions(botDir) });
  assert.match(block, /## Standing instructions\nFrom Sam, in `\.bot\/INSTRUCTIONS\.md`[\s\S]*- Triage issues\.[\s\S]*<!-- bot:managed:end -->\n$/u);
  assert.equal((block.match(/<!-- bot:managed:end -->/gu) ?? []).length, 1);
  assert.match(mergeManaged(await readFile(claude, "utf8"), block), /Triage issues[\s\S]*<!-- bot:managed:end -->\n\nMy personal notes\.\n$/u);
});

test("a Bot without standing instructions gets no empty section", () => {
  const block = renderAgentsMd({ bot: { name: "Repo Bot", slug: "repo", adopted: true, workspaceRoot: "/p" }, settings: {}, botsRoot: "/bots", instructions: "" });
  assert.doesNotMatch(block, /## Standing instructions/u);
  const plain = renderAgentsMd({ bot: { name: "Plain", slug: "plain" }, settings: {}, botsRoot: "/bots", instructions: "ignored" });
  assert.doesNotMatch(plain, /## Standing instructions/u);
  assert.match(plain, /text at the top of AGENTS\.md, before this managed block/u);
  assert.doesNotMatch(plain, /after this managed block/u);
});

test("an adopted Bot's size check counts the section the text is wrapped in", async (t) => {
  const project = await mkdtemp(join(tmpdir(), "instructions-adopted-size-"));
  t.after(() => rm(project, { recursive: true }));
  const botDir = join(project, ".bot");
  await mkdir(botDir);
  const claude = join(project, "CLAUDE.local.md");
  const target = { kind: "adopted" as const, botDir, renderedFiles: [claude] };
  // The text alone fits under 32,000 bytes; with its heading it would not.
  await writeFile(claude, "x".repeat(INSTRUCTION_LIMITS.maxTotalBytes - 300));
  const before = await readInstructions(target);
  const result = await saveInstructions(target, { text: "y".repeat(200), expectedRevision: before.revision });
  assert.equal(result.ok, false);
  if (!result.ok) assert.match(result.message, /limit is 32,000/u);
});
