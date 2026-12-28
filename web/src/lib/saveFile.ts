import { useCallback, useEffect, useRef, useState } from "react";
import { promptly } from "./assetCopies";
import { isIOSWebKit } from "./browserDictation";

/** The file is held in memory until it is saved, and iOS ends a page that holds too much. */
export const MAX_SAVE_BYTES = 100 * 1024 * 1024;

/** This browser can't save this file: trying again won't help. */
class UnsavableFileError extends Error {}

/**
 * Whether files are saved with the share sheet: only in the iPhone or iPad Home Screen app. Its one window has no
 * back button, so a link to a file, `download` or not, replaces Threebot with the file for good. Safari tabs, other
 * browsers and the native apps (whose web views don't set `standalone`) keep the ordinary download.
 */
export const savesByShare = () => (navigator as Navigator & { standalone?: boolean }).standalone === true && isIOSWebKit();

async function fetchFile(url: string, name: string, signal: AbortSignal): Promise<File> {
  const response = await fetch(url, { signal, redirect: "error" });
  if (!response.ok || !response.body) throw new Error(`Asset HTTP ${response.status}`);
  const chunks: Uint8Array<ArrayBuffer>[] = [];
  const reader = response.body.getReader();
  for (let bytes = Number(response.headers.get("content-length") ?? 0), read = 0; ;) {
    if (Math.max(bytes, read) > MAX_SAVE_BYTES) { void reader.cancel().catch(() => {}); throw new UnsavableFileError(); }
    const { done, value } = await reader.read();
    if (done) break;
    read += value.byteLength;
    chunks.push(value);
  }
  const type = (response.headers.get("content-type") ?? "").split(";")[0].trim();
  const file = new File(chunks, name, { type: type || "application/octet-stream" });
  if (!navigator.canShare?.({ files: [file] })) throw new UnsavableFileError();
  return file;
}

export type SaveState = "idle" | "saving" | "ready" | "failed" | "unsupported";

/** What to tell the user once `useSaveFile` stops, if anything. */
export const saveFileNote = (state: SaveState) => state === "idle" || state === "saving" ? null : `chat.saveFile.${state}` as const;

/**
 * Saves a file with the share sheet. iOS only opens it for a recent tap, so a slow download stops at `ready` and
 * the next `save` opens it. `key` names the file: another one, or closing its view, drops the save in progress.
 */
export function useSaveFile(key: string) {
  const [state, setState] = useState<SaveState>("idle");
  const running = useRef<AbortController | null>(null);
  const ready = useRef<File | null>(null);
  useEffect(() => () => {
    running.current?.abort();
    running.current = ready.current = null;
    setState("idle");
  }, [key]);
  /** `sign` answers with a URL signed now: the one on screen may have expired. */
  const save = useCallback(async (name: string, sign: () => Promise<string>) => {
    if (running.current) return;
    const { signal } = running.current = new AbortController();
    const kept = ready.current;
    let next: SaveState = "idle";
    setState("saving");
    try {
      const file = kept ?? await fetchFile(await promptly(sign), name, signal);
      if (signal.aborted) return;
      ready.current = file;
      await navigator.share({ files: [file] });
    } catch (error) {
      const reason = (error as Error | null)?.name;
      // AbortError: the share sheet was closed without saving. NotAllowedError: the tap is too long ago.
      if (reason === "NotAllowedError" && ready.current && !kept) next = "ready";
      else if (reason !== "AbortError") next = error instanceof UnsavableFileError ? "unsupported" : "failed";
    }
    if (signal.aborted) return;
    if (next !== "ready") ready.current = null;
    running.current = null;
    setState(next);
  }, []);
  return { state, save };
}
