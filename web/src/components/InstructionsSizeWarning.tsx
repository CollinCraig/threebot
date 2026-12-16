import { TriangleAlert } from "lucide-react";

export const formatKB = (bytes: number) => `${(bytes / 1024).toFixed(1)} KB`;

/**
 * The Instructions and Memory tabs' size note. A Bot's instructions file holds its standing
 * instructions, Threebot's rules and a copy of its memory, and some AI providers read only the start
 * of a long one. The memory copy comes last, so that is what a provider would cut.
 */
export function InstructionsSizeWarning({ botName, file, bytes, warnAt, fix }: {
  botName: string;
  /** The file new sessions read, like AGENTS.md. */
  file: string;
  bytes: number;
  warnAt: number;
  /** What to trim, in this tab's words. */
  fix: string;
}) {
  if (!(bytes > warnAt)) return null;
  return <p role="status" className="instructions-size-warning mb-3 rounded-xl border border-line p-3 text-[13px] leading-relaxed text-attention">
    <TriangleAlert size={12} className="mr-1 inline-block align-[-2px]" aria-hidden="true" />
    {botName}’s instructions file ({file}) is {formatKB(bytes)}. Some AI providers read only the start of a long one: Antigravity stops at 24 KB and Codex at 32 KB. Your instructions and the safety rules come first, so what gets cut is the end, where {botName}’s memory is. {fix}
  </p>;
}
