// Resilient browser SpeechRecognition dictation for the chat composer.
//
// iOS Safari / standalone Home Screen PWAs frequently end webkitSpeechRecognition
// sessions after 1–2 seconds even with `continuous = true`, and calling
// `getUserMedia()` + `track.stop()` immediately before `start()` can trigger
// AVAudioSession contention that cuts recognition short. This module handles:
//   1. Platform-aware mic pre-probing (skip on iOS WebKit, keep on Android).
//   2. Resilient session continuation across premature `onend` events while
//      preserving committed transcripts cleanly without duplication.
//   3. Bounded quick-end / empty-restart loop protection with backoff.
//   4. Concise structured `[dictation]` console diagnostics.

export type DictationEngineId = "browser" | "t3" | `cloud-${string}`;

export type DictationLogEvent = "select" | "start" | "restart" | "error" | "end";

export type DictationEndReason =
  | "user-stop"
  | "draft-changed"
  | "unmount"
  | "thread-change"
  | "fatal-error"
  | "start-error"
  | "restart-error"
  | "quick-end-limit"
  | "empty-restart-limit";

export interface SpeechRecognitionAlternativeLike {
  transcript?: string;
}

export interface SpeechRecognitionResultLike {
  isFinal?: boolean;
  readonly length?: number;
  0?: SpeechRecognitionAlternativeLike;
}

export interface SpeechRecognitionEventLike {
  resultIndex?: number;
  results?: ArrayLike<SpeechRecognitionResultLike | undefined>;
}

export interface SpeechRecognitionErrorEventLike {
  error?: string;
  message?: string;
}

export interface DictationRecognitionLike {
  continuous: boolean;
  interimResults: boolean;
  lang: string;
  onresult: ((event: SpeechRecognitionEventLike) => void) | null;
  onerror: ((event: SpeechRecognitionErrorEventLike) => void) | null;
  onend: (() => void) | null;
  start: () => void;
  stop?: () => void;
  abort?: () => void;
}

export type NavigatorLike = Pick<Navigator, "userAgent"> &
  Partial<Pick<Navigator, "platform" | "maxTouchPoints">>;

export const QUICK_END_MS = 1000;
export const MAX_QUICK_ENDS = 4;
export const MAX_EMPTY_RESTARTS = 12;
export const RESTART_BASE_DELAY_MS = 150;
export const QUICK_END_BACKOFF_MS = 200;

const RECOVERABLE_SPEECH_ERRORS = new Set(["no-speech", "aborted"]);

/**
 * True on iPhone, iPad, iPod, and iPadOS desktop-mode Safari/WebKit.
 * Every browser on iOS runs WebKit and shares AVAudioSession, where an immediate
 * `getUserMedia()` + `track.stop()` probe before `webkitSpeechRecognition.start()`
 * can contend with audio capture and prematurely end dictation.
 */
export function isIOSWebKit(
  nav: NavigatorLike | undefined = typeof navigator !== "undefined" ? navigator : undefined,
): boolean {
  if (!nav) return false;
  const ua = nav.userAgent ?? "";
  if (/iPad|iPhone|iPod/i.test(ua)) return true;
  const platform = nav.platform ?? "";
  const touchPoints = nav.maxTouchPoints ?? 0;
  return (/Macintosh/i.test(ua) || platform === "MacIntel") && touchPoints > 1;
}

/**
 * Android browsers do not reliably prompt for microphone access from SpeechRecognition
 * alone, so we pre-probe via `getUserMedia()`. On iOS WebKit we skip that pre-probe
 * before `webkitSpeechRecognition.start()` to avoid AVAudioSession contention and
 * preserve user-gesture activation.
 */
export function shouldProbeMicrophoneForBrowserSpeech(nav?: NavigatorLike): boolean {
  return !isIOSWebKit(nav);
}

export function isFatalSpeechError(code: string): boolean {
  return !RECOVERABLE_SPEECH_ERRORS.has(code);
}

export function formatBrowserSpeechError(code: string, lang: string): string {
  switch (code) {
    case "not-allowed":
      return "Allow microphone access to use voice input.";
    case "service-not-allowed":
      return "Voice input isn't allowed on this device. Check Safari microphone and Dictation settings.";
    case "audio-capture":
      return "The microphone isn't available. Check your audio input and try again.";
    case "network":
      return "Voice input lost its network connection. Try again.";
    case "language-not-supported":
      return `Voice input doesn't support this language (${lang}).`;
    default:
      return `Voice input error: ${code}`;
  }
}

export function logDictation(
  event: DictationLogEvent,
  details: Record<string, unknown>,
  level: "info" | "debug" = event === "restart" ? "debug" : "info",
): void {
  const fn = level === "debug" ? console.debug : console.info;
  fn("[dictation]", event, details);
}

export type ScheduleFn = (run: () => void, ms: number) => () => void;

const defaultSchedule: ScheduleFn = (run, ms) => {
  const id = setTimeout(run, ms);
  return () => clearTimeout(id);
};

export interface BrowserDictationOptions {
  createRecognition: () => DictationRecognitionLike;
  lang: string;
  getDraftText: () => string;
  setDraftText: (text: string) => void;
  appendText: (base: string, spoken: string, lang: string) => string;
  subscribeDraft?: (listener: () => void) => () => void;
  onError: (message: string) => void;
  onEnd: (reason: DictationEndReason) => void;
  iosWebKit?: boolean;
  now?: () => number;
  schedule?: ScheduleFn;
  quickEndMs?: number;
  maxQuickEnds?: number;
  maxEmptyRestarts?: number;
  restartBaseDelayMs?: number;
  quickEndBackoffMs?: number;
}

export interface BrowserDictationHandle {
  /** Explicitly ends dictation at the user's request without restarting. */
  stop: () => void;
  /** Immediately aborts dictation (e.g., draft edit, thread switch, unmount). */
  abort: (reason?: DictationEndReason) => void;
  /** True while the session is still active (listening or scheduled to restart). */
  readonly active: boolean;
}

/**
 * Starts a resilient browser SpeechRecognition dictation session.
 * Returns null if the very first `rec.start()` throws synchronously.
 */
export function startBrowserDictation(options: BrowserDictationOptions): BrowserDictationHandle | null {
  const {
    createRecognition,
    lang,
    getDraftText,
    setDraftText,
    appendText,
    subscribeDraft,
    onError,
    onEnd,
    iosWebKit = isIOSWebKit(),
    now = () => Date.now(),
    schedule = defaultSchedule,
    quickEndMs = QUICK_END_MS,
    maxQuickEnds = MAX_QUICK_ENDS,
    maxEmptyRestarts = MAX_EMPTY_RESTARTS,
    restartBaseDelayMs = RESTART_BASE_DELAY_MS,
    quickEndBackoffMs = QUICK_END_BACKOFF_MS,
  } = options;

  const baseText = getDraftText();
  const sessionStartedAt = now();
  let written = baseText;
  let committedSpoken = "";
  let currentSegmentText = "";
  let everHeardText = false;
  let ended = false;
  let restartCount = 0;
  let quickEnds = 0;
  let emptyRestarts = 0;
  let segmentStartedAt = sessionStartedAt;
  let lastRecoverableError: string | null = null;
  let currentRec: DictationRecognitionLike | null = null;
  let cancelRestart: (() => void) | null = null;
  let unsubscribeDraft: (() => void) | null = null;

  const clearPendingRestart = () => {
    if (cancelRestart) {
      const cancel = cancelRestart;
      cancelRestart = null;
      cancel();
    }
  };

  const detachRecognition = (rec: DictationRecognitionLike | null) => {
    if (!rec) return;
    rec.onresult = null;
    rec.onerror = null;
    rec.onend = null;
  };

  const finish = (
    reason: DictationEndReason,
    action: "none" | "stop" | "abort",
    errorMessage?: string,
  ) => {
    if (ended) return;
    ended = true;
    clearPendingRestart();
    if (unsubscribeDraft) {
      const unsub = unsubscribeDraft;
      unsubscribeDraft = null;
      unsub();
    }
    const rec = currentRec;
    currentRec = null;
    detachRecognition(rec);
    if (rec && action !== "none") {
      try {
        if (action === "stop") {
          if (rec.stop) rec.stop();
          else rec.abort?.();
        } else {
          rec.abort?.();
        }
      } catch {
        // Ignore teardown errors on already-stopped recognition instances.
      }
    }
    logDictation("end", {
      engine: "browser",
      lang,
      reason,
      durationMs: Math.max(0, now() - sessionStartedAt),
      restartCount,
      hadText: everHeardText,
    });
    if (errorMessage) onError(errorMessage);
    onEnd(reason);
  };

  const startSegment = (isInitial: boolean): boolean => {
    if (ended) return false;
    if (getDraftText() !== written) {
      finish("draft-changed", "none");
      return false;
    }

    const rec = createRecognition();
    currentRec = rec;
    segmentStartedAt = now();
    currentSegmentText = "";
    lastRecoverableError = null;
    const instanceFinals = new Map<number, string>();

    let continuousEnabled = false;
    try {
      rec.continuous = true;
      continuousEnabled = rec.continuous === true;
    } catch {
      continuousEnabled = false;
    }
    rec.interimResults = true;
    rec.lang = lang;

    rec.onresult = (event) => {
      if (ended || currentRec !== rec) return;
      // Typing, clearing, or sending while listening wins: stop rather than overwrite or refill.
      if (getDraftText() !== written) {
        finish("draft-changed", "abort");
        return;
      }
      const results = event?.results;
      if (!results || typeof results.length !== "number") return;

      const startIndex =
        typeof event.resultIndex === "number" && event.resultIndex >= 0
          ? Math.min(event.resultIndex, results.length)
          : 0;

      // Backfill earlier finalized entries if a browser jumps directly to a later resultIndex.
      for (let i = 0; i < startIndex; i++) {
        if (!instanceFinals.has(i)) {
          const earlier = results[i]?.[0]?.transcript?.trim() ?? "";
          if (earlier) instanceFinals.set(i, earlier);
        }
      }

      // Drop stale cached slots if the engine shrank the results list.
      for (const key of instanceFinals.keys()) {
        if (key >= results.length) instanceFinals.delete(key);
      }

      const interims = new Map<number, string>();
      for (let i = startIndex; i < results.length; i++) {
        const item = results[i];
        const piece = item?.[0]?.transcript?.trim() ?? "";
        if (item?.isFinal) {
          if (piece) instanceFinals.set(i, piece);
          else instanceFinals.delete(i);
        } else {
          instanceFinals.delete(i);
          if (piece) interims.set(i, piece);
        }
      }

      let segmentText = "";
      for (let i = 0; i < results.length; i++) {
        const piece = instanceFinals.get(i) ?? interims.get(i) ?? "";
        if (piece) {
          segmentText = segmentText ? appendText(segmentText, piece, lang) : piece;
        }
      }

      currentSegmentText = segmentText;
      const combinedSpoken = committedSpoken
        ? currentSegmentText
          ? appendText(committedSpoken, currentSegmentText, lang)
          : committedSpoken
        : currentSegmentText;

      if (combinedSpoken) {
        everHeardText = true;
        const nextWritten = appendText(baseText, combinedSpoken, lang);
        if (nextWritten !== written) {
          written = nextWritten;
          setDraftText(nextWritten);
        }
      }
    };

    rec.onerror = (event) => {
      if (ended || currentRec !== rec) return;
      const code = typeof event?.error === "string" && event.error ? event.error : "unknown";
      const fatal = isFatalSpeechError(code);
      logDictation("error", { engine: "browser", lang, code, fatal, restartCount });
      if (fatal) {
        finish("fatal-error", "abort", formatBrowserSpeechError(code, lang));
        return;
      }
      lastRecoverableError = code;
    };

    rec.onend = () => {
      if (ended || currentRec !== rec) return;
      currentRec = null;
      detachRecognition(rec);

      if (getDraftText() !== written) {
        finish("draft-changed", "none");
        return;
      }

      const segmentHadText = currentSegmentText.length > 0;
      if (segmentHadText) {
        committedSpoken = committedSpoken
          ? appendText(committedSpoken, currentSegmentText, lang)
          : currentSegmentText;
        currentSegmentText = "";
        everHeardText = true;
      }

      const segmentDurationMs = Math.max(0, now() - segmentStartedAt);
      if (segmentHadText) {
        quickEnds = 0;
        emptyRestarts = 0;
      } else {
        emptyRestarts += 1;
        quickEnds = segmentDurationMs < quickEndMs ? quickEnds + 1 : 0;
      }

      if (quickEnds >= maxQuickEnds) {
        const message = everHeardText
          ? "Voice input stopped responding. Tap the microphone to continue."
          : lastRecoverableError === "no-speech"
            ? `Didn't hear anything (${lang})`
            : "Voice input isn't responding on this device. Try again.";
        finish("quick-end-limit", "none", message);
        return;
      }

      if (emptyRestarts >= maxEmptyRestarts) {
        finish(
          "empty-restart-limit",
          "none",
          everHeardText ? undefined : `Didn't hear anything (${lang})`,
        );
        return;
      }

      restartCount += 1;
      const delayMs = quickEnds > 0 ? quickEndBackoffMs * quickEnds : restartBaseDelayMs;
      logDictation("restart", {
        engine: "browser",
        lang,
        restartCount,
        quickEnds,
        emptyRestarts,
        delayMs,
        segmentDurationMs,
        hadText: segmentHadText,
      });
      cancelRestart = schedule(() => {
        cancelRestart = null;
        startSegment(false);
      }, delayMs);
    };

    if (isInitial) {
      logDictation("start", {
        engine: "browser",
        lang,
        continuous: continuousEnabled,
        iosWebKit,
      });
    }

    try {
      rec.start();
      return true;
    } catch (error) {
      const code = error instanceof Error && error.name ? error.name : "start-failed";
      const detail = error instanceof Error ? error.message : String(error);
      logDictation("error", { engine: "browser", lang, code, fatal: true, restartCount });
      const message =
        code === "NotAllowedError"
          ? formatBrowserSpeechError("not-allowed", lang)
          : isInitial
            ? `Could not start voice input: ${detail}`
            : `Voice input stopped: ${detail}`;
      finish(isInitial ? "start-error" : "restart-error", "none", message);
      return false;
    }
  };

  if (subscribeDraft) {
    unsubscribeDraft = subscribeDraft(() => {
      if (ended) return;
      if (getDraftText() !== written) {
        finish("draft-changed", "abort");
      }
    });
  }

  if (!startSegment(true)) return null;

  return {
    stop() {
      finish("user-stop", "stop");
    },
    abort(reason: DictationEndReason = "unmount") {
      finish(reason, "abort");
    },
    get active() {
      return !ended;
    },
  };
}
