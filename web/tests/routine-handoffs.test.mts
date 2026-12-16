import assert from 'node:assert/strict';
import { test, after, beforeEach, afterEach } from 'node:test';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { MessageChannel } from 'node:worker_threads';
import { Window } from 'happy-dom';
import { buildOnce, domWindow, entryChunk } from './support.mts';
const channels: MessageChannel[] = []; globalThis.MessageChannel = class extends MessageChannel { constructor() { super(); channels.push(this); } };
const window = domWindow(new Window({ url: 'http://routine-handoffs.test' }));
for (const key of ['window', 'document', 'navigator', 'HTMLElement', 'Element', 'Node', 'Event', 'MouseEvent', 'localStorage', 'requestAnimationFrame', 'cancelAnimationFrame', 'IntersectionObserver']) Object.defineProperty(globalThis, key, { configurable: true, value: (window as unknown as Record<string, unknown>)[key] });
globalThis.getComputedStyle = window.getComputedStyle.bind(window); (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const src = fileURLToPath(new URL('../src/', import.meta.url));
const entry = `export {createElement,act} from 'react'; export {createRoot} from 'react-dom/client';
export {RoutineDetail, RoutineRow} from ${JSON.stringify(src + 'components/Details.tsx')};
export {BotHandoffsActivity} from ${JSON.stringify(src + 'components/RoutineHandoffs.tsx')};
export {routineHandoffSummary, handoffStatus, readRoutineHandoffs} from ${JSON.stringify(src + 'lib/routineHandoffs.ts')};
export {useApp} from ${JSON.stringify(src + 'store.ts')}; export {t3} from ${JSON.stringify(src + 'lib/t3.ts')};`;
const bundle = await buildOnce({ configFile: false, logLevel: 'silent', define: { 'process.env.NODE_ENV': '"development"' }, plugins: [{ name: 'routine-handoffs-tests', resolveId: (id: string) => id.endsWith('virtual:routine-handoffs') ? '\0routine-handoffs' : undefined, load: (id: string) => id === '\0routine-handoffs' ? entry : undefined }], ssr: { noExternal: true }, build: { ssr: 'virtual:routine-handoffs', write: false, rollupOptions: { output: { codeSplitting: false } } } });
const temp = await mkdtemp(join(tmpdir(), 'bot-routine-handoffs-tests-')); const file = join(temp, 'test.mjs'); await writeFile(file, entryChunk(bundle).code);
const { createElement: h, act, createRoot, RoutineDetail, RoutineRow, BotHandoffsActivity, routineHandoffSummary, handoffStatus, readRoutineHandoffs, useApp, t3 } = await import(pathToFileURL(file).href);
after(async () => { for (const c of channels) { c.port1.close(); c.port2.close(); } await window.happyDOM.close(); await rm(temp, { recursive: true, force: true }); });

const model = { instanceId: 'provider', model: 'example', options: [] };
const scout = { slug: 'scout', name: 'Scout', projectId: 'project', mainThreadId: 'thread-scout', model, environmentId: 'local', color: 'teal', shape: 'sphere' };
const ledger = { slug: 'ledger', name: 'Ledger', projectId: 'project-2', mainThreadId: 'thread-ledger', model, environmentId: 'local', color: 'amber', shape: 'blob' };
const task = { id: 'routine-1', title: 'Hourly inbox sweep', prompt: 'Sweep', enabled: true, schedule: { type: 'interval', amount: 1, unit: 'hours' }, projectId: 'project', threadId: 'thread-scout', modelSelection: model, runtimeMode: 'auto', interactionMode: 'default', runCount: 3, lastRunAt: '2026-12-16T09:00:00Z', lastRunStatus: 'succeeded', lastRunError: null, nextRunAt: null };
const group = (patch: Record<string, unknown> = {}) => ({
  id: 'h_0123456789abcdef0123', originBotSlug: 'scout', recipientBotSlug: 'ledger', routineId: 'routine-1', routineTitle: 'Hourly inbox sweep', key: 'invoice-1042',
  lastAsked: 'Is invoice 1042 approved?', lastAskedAt: '2026-12-16T07:00:00.000Z',
  lastAnswer: 'Not yet: waiting on finance.', lastAnsweredAt: '2026-12-16T07:05:00.000Z', lastAnswerEvidenceRev: 'rev-1',
  lastEvidenceRev: 'rev-1', lastChangeSummary: 'Finance was cc’d.', lastWokeAt: '2026-12-16T07:00:00.000Z', lastUpdatedAt: '2026-12-16T09:00:00.000Z',
  counts: { woke: 1, skipped_unchanged: 2, record_only: 0, answered: 1, failed: 0 },
  events: [
    { at: '2026-12-16T07:00:00.000Z', kind: 'woke', evidenceRev: 'rev-1', text: 'Is invoice 1042 approved?' },
    { at: '2026-12-16T07:05:00.000Z', kind: 'answered', evidenceRev: 'rev-1', text: 'Not yet: waiting on finance.' },
    { at: '2026-12-16T08:00:00.000Z', kind: 'skipped_unchanged', evidenceRev: 'rev-1' },
    { at: '2026-12-16T09:00:00.000Z', kind: 'skipped_unchanged', evidenceRev: 'rev-1' },
  ],
  createdAt: '2026-12-16T07:00:00.000Z',
  ...patch,
});
const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
let root: { render(node: unknown): void; unmount(): void }, host: HTMLElement, fetches: string[], handoffReply: () => Promise<Response>;
beforeEach(() => {
  fetches = [];
  handoffReply = async () => reply({ handoffs: [group()], bots: { scout: { slug: 'scout', name: 'Scout' }, ledger: { slug: 'ledger', name: 'Ledger' } } });
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input); fetches.push(url);
    if (url.startsWith('/api/routine-handoffs?')) return handoffReply();
    if (url.startsWith('/api/routine-history')) return reply({ rows: [], observingSince: '2026-01-01T00:00:00Z', incomplete: false, observing: true });
    if (url.endsWith('/progress')) return reply({ available: true, status: 'ok', routineId: 'routine-1', progress: null, updatedAt: null, bytes: 0, maxBytes: 8192 });
    return new Response('{}', { status: 404 });
  }) as typeof fetch;
  t3.call = async () => ({}); t3.dispatch = async () => ({ sequence: 1 });
  useApp.setState({ bots: { scout, ledger }, threads: {}, machines: null, tasks: [structuredClone(task)], detailsTab: 'details', routineAlerts: {}, routineFocus: null, selected: null, exchangeBotSlug: null, settings: { ...useApp.getState().settings, timezone: 'UTC' } });
  host = document.createElement('main'); document.body.append(host); root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); document.body.replaceChildren(); });
const settle = async () => { for (let i = 0; i < 4; i++) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); }); };
const button = (text: string) => [...document.querySelectorAll('button')].find((el) => el.textContent?.trim() === text);
const renderDetail = async () => { await act(async () => root.render(h(RoutineDetail, { bot: scout, task, onBack() {}, onEdit() {} }))); await settle(); };

test('a routine with handoffs shows who asked whom, the last ask and answer, what changed, counts and a timeline', async () => {
  await renderDetail();
  assert.ok(fetches.includes('/api/routine-handoffs?routineId=routine-1'));
  const text = host.textContent ?? '';
  assert.match(text, /Bot handoffs/);
  const card = host.querySelector('article[id="routine-handoff-h_0123456789abcdef0123"]')!;
  assert.ok(card, 'the group has its own focusable card');
  assert.equal(card.getAttribute('aria-label'), 'Scout to Ledger, item invoice-1042');
  assert.match(card.textContent!, /Item invoice-1042/);
  assert.match(card.textContent!, /Last asked · .*2026/);
  assert.match(card.textContent!, /Is invoice 1042 approved\?/);
  assert.match(card.textContent!, /Not yet: waiting on finance\./);
  assert.match(card.textContent!, /What changed · evidence rev-1/);
  assert.match(card.textContent!, /Finance was cc’d\./);
  assert.match(card.textContent!, /Answered/);
  assert.match(card.textContent!, /1 wake · 2 skipped unchanged · 1 answer/);
  const toggle = button('Show timeline (4)')!;
  assert.equal(toggle.getAttribute('aria-expanded'), 'false');
  await act(async () => toggle.click());
  assert.equal(button('Hide timeline')!.getAttribute('aria-expanded'), 'true');
  const items = [...card.querySelectorAll('ol li')].map((li) => li.textContent);
  assert.equal(items.length, 4);
  assert.match(items[0]!, /^Skipped: nothing changed/, 'newest first');
  assert.match(items.at(-1)!, /^Woke Ledger/);
});

test('an unanswered group says so; a failed wake says the next run retries; links open the exchange and the other Bot', async () => {
  handoffReply = async () => reply({ handoffs: [group({ lastAnswer: undefined, lastAnsweredAt: undefined, lastFailure: { at: '2026-12-16T09:00:00.000Z', evidenceRev: 'rev-2', reason: 'unconfirmed' }, counts: { woke: 1, skipped_unchanged: 0, record_only: 0, answered: 0, failed: 1 } })], bots: {} });
  await renderDetail();
  const card = host.querySelector('article')!;
  assert.match(card.textContent!, /No answer recorded yet\./);
  assert.match(card.textContent!, /Not delivered/);
  assert.match(card.textContent!, /The last wake \(evidence rev-2\) wasn't delivered\. The next run will try again\./);
  await act(async () => button('Open exchange')!.click());
  assert.equal(useApp.getState().selected, 'scout');
  assert.equal(useApp.getState().exchangeBotSlug, 'ledger');
  await act(async () => button('Open Ledger')!.click());
  assert.equal(useApp.getState().selected, 'ledger');
});

test('no handoffs, or an older gateway without the route, keeps the section out of the routine', async () => {
  handoffReply = async () => reply({ handoffs: [], bots: {} });
  await renderDetail();
  assert.ok(!(host.textContent ?? '').includes('Bot handoffs'));
  await act(async () => root.unmount());
  root = createRoot(host);
  handoffReply = async () => new Response('{}', { status: 404 });
  await renderDetail();
  assert.ok(!(host.textContent ?? '').includes('Bot handoffs'));
  assert.deepEqual(await readRoutineHandoffs({ routineId: 'x' }), { handoffs: [], bots: {} });
});

test('a handoff link focuses its group once, then the request is spent', async () => {
  useApp.setState({ routineFocus: { slug: 'scout', routineId: 'routine-1', handoffId: 'h_0123456789abcdef0123' } });
  await renderDetail();
  assert.equal(document.activeElement?.id, 'routine-handoff-h_0123456789abcdef0123');
  assert.equal(useApp.getState().routineFocus, null);
});

test('the routine row carries a concise badge; each Bot\'s Activity lists both sides and opens the sending routine', async () => {
  await act(async () => root.render(h(RoutineRow, { task, onOpen() {}, handoffs: [group()], botSlug: 'scout' })));
  assert.match(host.textContent!, /1 handoff · 2 wakes saved/);
  await act(async () => root.render(h(RoutineRow, { task, onOpen() {}, handoffs: [group()], botSlug: 'ledger' })));
  assert.ok(!host.textContent!.includes('handoff'), 'only the sending Bot\'s routine shows the badge');

  await act(async () => root.render(h(BotHandoffsActivity, { bot: ledger })));
  await settle();
  assert.ok(fetches.includes('/api/routine-handoffs?bot=ledger'));
  assert.match(host.textContent!, /Routine handoffs/);
  assert.match(host.textContent!, /From Scout · Hourly inbox sweep/);
  await act(async () => root.render(h(BotHandoffsActivity, { bot: scout })));
  await settle();
  const row = [...host.querySelectorAll('button')].find((el) => el.textContent!.includes('Sent → Ledger'))!;
  assert.ok(row);
  assert.match(row.getAttribute('aria-label')!, /Sent → Ledger, Hourly inbox sweep, item invoice-1042: Answered\. Open the routine\./);
  await act(async () => row.click());
  assert.deepEqual(useApp.getState().routineFocus, { slug: 'scout', routineId: 'routine-1', handoffId: 'h_0123456789abcdef0123' });
  assert.equal(useApp.getState().selected, 'scout');
  assert.equal(useApp.getState().detailsOpen, true);
});

test('summary and status helpers', () => {
  const answered = group();
  const waiting = group({ id: 'h_1', key: 'b', lastAnsweredAt: '2026-12-16T06:00:00.000Z' });
  const recorded = group({ id: 'h_2', key: 'c', lastAsked: undefined, lastAskedAt: undefined, lastAnswer: undefined, lastAnsweredAt: undefined, counts: { woke: 0, skipped_unchanged: 0, record_only: 3, answered: 0, failed: 0 } });
  assert.equal(handoffStatus(answered), 'answered');
  assert.equal(handoffStatus(waiting), 'waiting');
  assert.equal(handoffStatus(recorded), 'recorded');
  assert.deepEqual(routineHandoffSummary([answered, waiting, recorded], 'routine-1', 'scout'), { groups: 3, skipped: 7, waiting: 1, failed: 0 });
});
