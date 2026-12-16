import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { test } from "node:test";
import { buildOnce, entryChunk } from "./support.mts";

async function load(path: string) {
  const bundle = await buildOnce({
    configFile: false,
    logLevel: "silent",
    build: { ssr: fileURLToPath(new URL(path, import.meta.url)), write: false },
    ssr: { noExternal: true },
  });
  const directory = await mkdtemp(join(tmpdir(), "bot-browser-dictation-"));
  try {
    const file = join(directory, "module.mjs");
    await writeFile(file, entryChunk(bundle).code);
    return await import(pathToFileURL(file).href);
  } finally {
    await rm(directory, { recursive: true });
  }
}

const {
  isIOSWebKit,
  shouldProbeMicrophoneForBrowserSpeech,
  startBrowserDictation,
  QUICK_END_MS,
  MAX_QUICK_ENDS,
  RESTART_BASE_DELAY_MS,
  QUICK_END_BACKOFF_MS,
} = await load("../src/lib/browserDictation.ts");
const { appendDictation } = await load("../src/lib/t3Speech.ts");

function captureLogs() {
  const info: unknown[][] = [];
  const debug: unknown[][] = [];
  const originalInfo = console.info;
  const originalDebug = console.debug;
  console.info = (...args: unknown[]) => { info.push(args); };
  console.debug = (...args: unknown[]) => { debug.push(args); };
  return {
    info,
    debug,
    restore() {
      console.info = originalInfo;
      console.debug = originalDebug;
    },
  };
}

function createHarness({
  initialText = "",
  lang = "en-US",
  iosWebKit = true,
  maxEmptyRestarts,
  onStart,
}: {
  initialText?: string;
  lang?: string;
  iosWebKit?: boolean;
  maxEmptyRestarts?: number;
  onStart?: (index: number, rec: any) => void;
} = {}) {
  let draftText = initialText;
  let time = 10_000;
  const listeners = new Set<() => void>();
  const recognitions: any[] = [];
  const errors: string[] = [];
  const ends: string[] = [];
  const scheduled: Array<{ run: () => void; ms: number; cancelled: boolean }> = [];

  const setExternalText = (next: string) => {
    draftText = next;
    for (const listener of [...listeners]) listener();
  };

  const session = startBrowserDictation({
    createRecognition: () => {
      const index = recognitions.length;
      const rec: any = {
        continuous: false,
        interimResults: false,
        lang: "",
        onresult: null,
        onerror: null,
        onend: null,
        started: 0,
        stopped: 0,
        aborted: 0,
        start() {
          this.started += 1;
          onStart?.(index, this);
        },
        stop() {
          this.stopped += 1;
        },
        abort() {
          this.aborted += 1;
        },
      };
      recognitions.push(rec);
      return rec;
    },
    lang,
    iosWebKit,
    getDraftText: () => draftText,
    setDraftText: (next: string) => {
      draftText = next;
      for (const listener of [...listeners]) listener();
    },
    appendText: appendDictation,
    subscribeDraft: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    onError: (message: string) => errors.push(message),
    onEnd: (reason: string) => ends.push(reason),
    now: () => time,
    schedule: (run: () => void, ms: number) => {
      const entry = { run, ms, cancelled: false };
      scheduled.push(entry);
      return () => { entry.cancelled = true; };
    },
    ...(maxEmptyRestarts !== undefined ? { maxEmptyRestarts } : {}),
  });

  const flushNextRestart = () => {
    const next = scheduled.find((item) => !item.cancelled);
    assert.ok(next, "expected a scheduled restart");
    next.cancelled = true;
    time += next.ms;
    next.run();
    return next.ms;
  };

  return {
    session,
    recognitions,
    errors,
    ends,
    scheduled,
    get text() { return draftText; },
    advance(ms: number) { time += ms; },
    setExternalText,
    flushNextRestart,
    pendingRestarts: () => scheduled.filter((item) => !item.cancelled),
  };
}

test("iOS WebKit detection skips getUserMedia pre-probe on iOS while keeping it on Android and desktop", () => {
  const iphoneSafari = { userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_3 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.3 Mobile/15E148 Safari/604.1", platform: "iPhone", maxTouchPoints: 5 };
  const iphonePwa = { userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 27_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148", platform: "iPhone", maxTouchPoints: 5 };
  const iphoneChrome = { userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/131.0.0.0 Mobile/15E148 Safari/604.1", platform: "iPhone", maxTouchPoints: 5 };
  const ipadDesktopMode = { userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15", platform: "MacIntel", maxTouchPoints: 5 };
  const androidChrome = { userAgent: "Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36", platform: "Linux armv8l", maxTouchPoints: 5 };
  const macDesktop = { userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15", platform: "MacIntel", maxTouchPoints: 0 };

  assert.equal(isIOSWebKit(iphoneSafari), true);
  assert.equal(shouldProbeMicrophoneForBrowserSpeech(iphoneSafari), false);
  assert.equal(isIOSWebKit(iphonePwa), true);
  assert.equal(shouldProbeMicrophoneForBrowserSpeech(iphonePwa), false);
  assert.equal(isIOSWebKit(iphoneChrome), true);
  assert.equal(shouldProbeMicrophoneForBrowserSpeech(iphoneChrome), false);
  assert.equal(isIOSWebKit(ipadDesktopMode), true);
  assert.equal(shouldProbeMicrophoneForBrowserSpeech(ipadDesktopMode), false);

  assert.equal(isIOSWebKit(androidChrome), false);
  assert.equal(shouldProbeMicrophoneForBrowserSpeech(androidChrome), true);
  assert.equal(isIOSWebKit(macDesktop), false);
  assert.equal(shouldProbeMicrophoneForBrowserSpeech(macDesktop), true);
});

test("premature onend auto-restarts and preserves committed text across multiple segments without duplication", (t) => {
  const logs = captureLogs();
  t.after(() => logs.restore());

  const h = createHarness({ initialText: "Note:" });
  assert.ok(h.session?.active);
  assert.equal(h.recognitions.length, 1);
  assert.equal(h.recognitions[0].continuous, true);
  assert.equal(h.recognitions[0].interimResults, true);
  assert.equal(h.recognitions[0].lang, "en-US");

  // Segment 1: interim -> final -> premature iOS onend after 1.5s
  h.recognitions[0].onresult({ resultIndex: 0, results: [{ isFinal: false, 0: { transcript: "check the" } }] });
  assert.equal(h.text, "Note: check the");
  h.recognitions[0].onresult({ resultIndex: 0, results: [{ isFinal: true, 0: { transcript: "check the build" } }] });
  assert.equal(h.text, "Note: check the build");
  h.advance(1500);
  h.recognitions[0].onend();

  assert.equal(h.ends.length, 0, "premature onend keeps dictation active");
  assert.equal(h.flushNextRestart(), RESTART_BASE_DELAY_MS);
  assert.equal(h.recognitions.length, 2);

  // Segment 2: fresh results array starting at index 0, plus an unfinalized trailing interim when onend fires
  h.recognitions[1].onresult({
    resultIndex: 0,
    results: [
      { isFinal: true, 0: { transcript: "and ship" } },
      { isFinal: false, 0: { transcript: "the fix" } },
    ],
  });
  assert.equal(h.text, "Note: check the build and ship the fix");
  h.advance(1200);
  h.recognitions[1].onend();

  assert.equal(h.flushNextRestart(), RESTART_BASE_DELAY_MS);
  assert.equal(h.recognitions.length, 3);

  // Segment 3: sparse resultIndex=1 update after resultIndex=0 final
  h.recognitions[2].onresult({
    resultIndex: 0,
    results: [{ isFinal: true, 0: { transcript: "today" } }],
  });
  h.recognitions[2].onresult({
    resultIndex: 1,
    results: [undefined, { isFinal: true, 0: { transcript: "please" } }],
  });
  assert.equal(h.text, "Note: check the build and ship the fix today please");

  // Explicit stop ends cleanly without restarting
  h.session!.stop();
  assert.equal(h.session!.active, false);
  assert.equal(h.recognitions[2].stopped, 1);
  assert.deepEqual(h.ends, ["user-stop"]);
  assert.equal(h.pendingRestarts().length, 0);
  assert.equal(h.errors.length, 0);

  // Late events after stop are ignored
  h.recognitions[2].onend?.();
  assert.equal(h.recognitions.length, 3);

  const startLog = logs.info.find((entry) => entry[0] === "[dictation]" && entry[1] === "start");
  const endLog = logs.info.find((entry) => entry[0] === "[dictation]" && entry[1] === "end");
  const restartLogs = logs.debug.filter((entry) => entry[0] === "[dictation]" && entry[1] === "restart");
  assert.ok(startLog);
  assert.equal((startLog[2] as any).continuous, true);
  assert.equal(restartLogs.length, 2);
  assert.equal((restartLogs[1][2] as any).restartCount, 2);
  assert.ok(endLog);
  assert.equal((endLog[2] as any).reason, "user-stop");
  assert.equal((endLog[2] as any).restartCount, 2);
  assert.equal((endLog[2] as any).hadText, true);
});

test("spaceless languages join across restarts without inserting ASCII spaces", (t) => {
  const logs = captureLogs();
  t.after(() => logs.restore());

  const h = createHarness({ initialText: "修正", lang: "ja-JP" });
  h.recognitions[0].onresult({ results: [{ isFinal: true, 0: { transcript: "テスト" } }] });
  h.advance(1500);
  h.recognitions[0].onend();
  h.flushNextRestart();
  h.recognitions[1].onresult({ results: [{ isFinal: true, 0: { transcript: "完了" } }] });
  assert.equal(h.text, "修正テスト完了");
  h.session!.stop();
});

test("typing or clearing the draft aborts dictation immediately without overwriting edits or restarting", (t) => {
  const logs = captureLogs();
  t.after(() => logs.restore());

  const h = createHarness();
  h.recognitions[0].onresult({ results: [{ isFinal: true, 0: { transcript: "hello" } }] });
  assert.equal(h.text, "hello");

  // User types while listening
  h.setExternalText("hello world!");
  assert.equal(h.session!.active, false);
  assert.equal(h.recognitions[0].aborted, 1);
  assert.deepEqual(h.ends, ["draft-changed"]);
  assert.equal(h.text, "hello world!");

  // Even during a pending restart timer, editing the draft cancels the restart cleanly
  const h2 = createHarness();
  h2.recognitions[0].onresult({ results: [{ isFinal: true, 0: { transcript: "first" } }] });
  h2.advance(1200);
  h2.recognitions[0].onend();
  assert.equal(h2.pendingRestarts().length, 1);
  h2.setExternalText(""); // draft cleared / sent
  assert.equal(h2.session!.active, false);
  assert.equal(h2.pendingRestarts().length, 0);
  assert.equal(h2.recognitions.length, 1);
  assert.deepEqual(h2.ends, ["draft-changed"]);
  assert.equal(h2.text, "");
});

for (const [code, expectedPattern] of [
  ["not-allowed", /allow microphone access/i],
  ["service-not-allowed", /not allowed|isn't allowed/i],
  ["audio-capture", /microphone isn't available/i],
] as const) {
  test(`fatal error '${code}' stops immediately with a clear error and never restarts`, (t) => {
    const logs = captureLogs();
    t.after(() => logs.restore());

    const h = createHarness();
    h.recognitions[0].onerror({ error: code });
    // Even if onend fires right after onerror, it must not restart or log twice
    h.recognitions[0].onend?.();

    assert.equal(h.session!.active, false);
    assert.equal(h.recognitions.length, 1);
    assert.equal(h.pendingRestarts().length, 0);
    assert.deepEqual(h.ends, ["fatal-error"]);
    assert.equal(h.errors.length, 1);
    assert.match(h.errors[0], expectedPattern);

    const errLog = logs.info.find((entry) => entry[0] === "[dictation]" && entry[1] === "error");
    assert.ok(errLog);
    assert.equal((errLog[2] as any).code, code);
    assert.equal((errLog[2] as any).fatal, true);
  });
}

test("quick-end loop guard backs off and stops cleanly after repeated immediate empty onend events", (t) => {
  const logs = captureLogs();
  t.after(() => logs.restore());

  const h = createHarness();
  const delays: number[] = [];
  for (let i = 0; i < MAX_QUICK_ENDS - 1; i++) {
    h.advance(100); // < QUICK_END_MS
    h.recognitions.at(-1).onend();
    assert.equal(h.session!.active, true, `still retries before attempt ${MAX_QUICK_ENDS}`);
    delays.push(h.flushNextRestart());
  }
  assert.deepEqual(delays, [QUICK_END_BACKOFF_MS, QUICK_END_BACKOFF_MS * 2, QUICK_END_BACKOFF_MS * 3]);
  assert.equal(h.recognitions.length, MAX_QUICK_ENDS);

  // The 4th immediate empty end trips the guard
  h.advance(100);
  h.recognitions.at(-1).onend();

  assert.equal(h.session!.active, false);
  assert.equal(h.pendingRestarts().length, 0);
  assert.equal(h.recognitions.length, MAX_QUICK_ENDS);
  assert.deepEqual(h.ends, ["quick-end-limit"]);
  assert.equal(h.errors.length, 1);
  assert.match(h.errors[0], /isn't responding/i);

  const endLog = logs.info.find((entry) => entry[0] === "[dictation]" && entry[1] === "end");
  assert.ok(endLog);
  assert.equal((endLog[2] as any).reason, "quick-end-limit");
  assert.equal((endLog[2] as any).restartCount, MAX_QUICK_ENDS - 1);
});

test("speech in a segment resets the quick-end guard, while prolonged empty pauses stay bounded", (t) => {
  const logs = captureLogs();
  t.after(() => logs.restore());

  const h = createHarness({ maxEmptyRestarts: 3 });

  // 2 quick empty ends, then a valid short spoken segment resets both counters
  for (let i = 0; i < 2; i++) {
    h.advance(50);
    h.recognitions.at(-1).onend();
    h.flushNextRestart();
  }
  h.recognitions.at(-1).onresult({ results: [{ isFinal: true, 0: { transcript: "still going" } }] });
  h.advance(50);
  h.recognitions.at(-1).onend();
  assert.equal(h.flushNextRestart(), RESTART_BASE_DELAY_MS, "spoken segment resets backoff");

  // Now 3 slow no-speech pauses (> QUICK_END_MS) trip maxEmptyRestarts quietly (preserving spoken text)
  for (let i = 0; i < 3; i++) {
    h.recognitions.at(-1).onerror({ error: "no-speech" });
    h.advance(QUICK_END_MS + 500);
    h.recognitions.at(-1).onend();
    if (i < 2) h.flushNextRestart();
  }
  assert.equal(h.session!.active, false);
  assert.deepEqual(h.ends, ["empty-restart-limit"]);
  assert.equal(h.text, "still going");
  assert.equal(h.errors.length, 0, "does not spam a toast when text was already captured");
});

test("stopping during a pending restart cancels the timer cleanly without creating another instance", (t) => {
  const logs = captureLogs();
  t.after(() => logs.restore());

  const h = createHarness();
  h.recognitions[0].onresult({ results: [{ isFinal: true, 0: { transcript: "one moment" } }] });
  h.advance(1500);
  h.recognitions[0].onend();
  assert.equal(h.pendingRestarts().length, 1);

  h.session!.stop();
  assert.equal(h.session!.active, false);
  assert.equal(h.pendingRestarts().length, 0);
  assert.equal(h.recognitions.length, 1);
  assert.deepEqual(h.ends, ["user-stop"]);
  assert.equal(h.text, "one moment");
});

test("synchronous start errors on initial start and on restart end cleanly with diagnostics", (t) => {
  const logs = captureLogs();
  t.after(() => logs.restore());

  // Initial start throws
  const h1 = createHarness({
    onStart: () => { throw new Error("audio unavailable"); },
  });
  assert.equal(h1.session, null);
  assert.deepEqual(h1.ends, ["start-error"]);
  assert.equal(h1.errors.length, 1);
  assert.match(h1.errors[0], /Could not start voice input: audio unavailable/);

  // Restart throws after capturing text
  const h2 = createHarness({
    onStart: (index) => {
      if (index === 1) throw Object.assign(new Error("permission revoked"), { name: "NotAllowedError" });
    },
  });
  assert.ok(h2.session?.active);
  h2.recognitions[0].onresult({ results: [{ isFinal: true, 0: { transcript: "kept text" } }] });
  h2.advance(1500);
  h2.recognitions[0].onend();
  h2.flushNextRestart();

  assert.equal(h2.session!.active, false);
  assert.equal(h2.text, "kept text");
  assert.deepEqual(h2.ends, ["restart-error"]);
  assert.equal(h2.errors.length, 1);
  assert.match(h2.errors[0], /Allow microphone access/i);
});
