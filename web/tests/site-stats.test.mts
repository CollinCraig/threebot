// threebot.dev's public stats: the shared chart module (web/public/welcome/img/stats-charts.js), the /stats/ page,
// the landing page's #pulse section, the bundled data.json and the deploy step that refreshes it. The module's
// data handling runs in a VM; nothing is fetched or drawn.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const site = fileURLToPath(new URL('../public/welcome/', import.meta.url));
const repo = fileURLToPath(new URL('../../', import.meta.url));
const read = (file: string) => readFileSync(site + file, 'utf8');
const source = read('img/stats-charts.js');

type Series = { key: string; label: string; color: string };
type Row = { day: string; values: Record<string, number> };
type Parsed = { day: string; total: number; vals: number[]; pcts: number[] };
type Clean = { days: Array<{ day: string } & Record<string, Record<string, number>>>; platformDays: Array<{ day: string; os: Record<string, number>; arch: Record<string, number> }>; latestDay: string | null; partialDay: string | null };
type Api = {
  LOGOS: Record<string, string>; LAB_SERIES: Series[]; OS_SERIES: Series[]; ARCH_SERIES: Series[];
  clean: (raw: unknown) => Clean;
  inRange: <T extends { day: string }>(rows: T[], range: number, latestDay: string | null) => T[];
  parse: (rows: Row[], series: Series[]) => Parsed[];
  ranking: (parsed: Parsed[], series: Series[], partialDay: string | null) => Array<Series & { total: number; share: number; shift: number | null }>;
};
const charts = (() => {
  const module = { exports: {} as Api };
  vm.runInNewContext(source, { module });
  return module.exports;
})();
const plain = <T,>(value: T): T => JSON.parse(JSON.stringify(value));

test('the chart module uses the approved lab and platform palettes, with a logo for every series', () => {
  const colors = (series: Series[]) => Object.fromEntries(series.map((s) => [s.key, s.color]));
  assert.deepEqual(plain(colors(charts.LAB_SERIES)), {
    'Anthropic': '#df9477', 'OpenAI': '#f1f3f5', 'Google': '#56ca80', 'Z.ai (GLM)': '#ecd36e', 'DeepSeek': '#52cdd2', 'xAI / Other': '#9b94ee',
  });
  assert.deepEqual(plain(colors(charts.OS_SERIES)), { macOS: '#f1f3f5', Linux: '#56ca80', Windows: '#9b94ee' });
  assert.deepEqual(plain(colors(charts.ARCH_SERIES)), { x64: '#52cdd2', arm64: '#ecd36e' });
  for (const s of [...charts.LAB_SERIES, ...charts.OS_SERIES, ...charts.ARCH_SERIES]) {
    assert.match(charts.LOGOS[s.key], /^<svg viewBox="[^"]+"[^>]*aria-hidden="true">[\s\S]+<\/svg>$/, `${s.key} logo`);
  }
  // Linux is Tux: a body, a dark belly, two eyes and a gold beak and feet.
  assert.match(charts.LOGOS.Linux, /<circle cx="10\.3" cy="6\.4"[\s\S]*<circle cx="13\.7" cy="6\.4"[\s\S]*fill="#f5b942"/);
  assert.ok(charts.LOGOS.Anthropic.includes('M13.827 3.52h3.603L24 20h-3.603l-6.57-16.48z'));
  assert.ok(charts.LOGOS.Google.includes('fill="#4285F4" d="M23.745 12.27c0-.79-.07-1.54-.19-2.27h-11.3v4.51h6.47c-.29 1.48-1.14 2.73-2.4 3.58v3h3.86c2.26-2.09 3.56-5.17 3.56-8.82z"'));
  // Same-origin data only: the module calls no other host.
  assert.deepEqual([...source.matchAll(/https?:\/\/[^"'\s)]+/g)].map((m) => m[0]).filter((u) => u !== 'http://www.w3.org/2000/svg'), []);
  assert.match(source, /\["\/stats\/data\.json", "\/welcome\/stats\/data\.json"\]/);
  assert.match(source, /credentials: "omit"/);
});

test('the chart module reads only known keys, real days and non-negative numbers from data.json', () => {
  const data = charts.clean({
    generatedAt: '2026-12-14T08:00:00Z',
    days: [
      { day: '2026-12-14', tokens: { Anthropic: 10, OpenAI: 5, Mystery: 99 }, output: { Anthropic: -4 }, turns: { Google: 'lots' }, installs: 7 },
      { day: '<img src=x onerror=alert(1)>', tokens: { Anthropic: 1 } },
      { day: '2026-12-13', tokens: { DeepSeek: 3 } },
    ],
    platformDays: [{ day: '2026-12-13', os: { macOS: 50, Linux: 50, BeOS: 10 }, arch: { x64: 100 } }],
  });
  assert.deepEqual(plain(data.days.map((d) => d.day)), ['2026-12-13', '2026-12-14']);
  assert.deepEqual(plain(data.days[1].tokens), { 'Anthropic': 10, 'OpenAI': 5, 'Google': 0, 'Z.ai (GLM)': 0, 'DeepSeek': 0, 'xAI / Other': 0 });
  assert.equal(data.days[1].output.Anthropic, 0);
  assert.equal(data.days[1].turns.Google, 0);
  assert.ok(!('installs' in data.days[1]) && !('Mystery' in data.days[1].tokens));
  assert.deepEqual(plain(data.platformDays[0].os), { macOS: 50, Linux: 50, Windows: 0 });
  assert.equal(data.latestDay, '2026-12-14');
  assert.equal(data.partialDay, '2026-12-14', 'made the same UTC day: the newest day is still being counted');
  assert.equal(charts.clean({ ...data, generatedAt: '2026-12-15T00:10:00Z', days: [{ day: '2026-12-14', tokens: { Anthropic: 1 } }] }).partialDay, null);
  // Only real calendar days as strings: 2026-99-99 or an array that stringifies to a day is dropped, not thrown on.
  const odd = charts.clean({ days: [{ day: '2026-99-99', tokens: { Anthropic: 1 } }, { day: ['2026-12-01'], tokens: { Anthropic: 1 } }, { day: '2026-02-30', tokens: { Anthropic: 1 } }], platformDays: [{ day: 20261201 }] });
  assert.deepEqual(plain(odd), { days: [], platformDays: [], latestDay: null, partialDay: null });
  assert.deepEqual(plain(charts.parse([{ day: '2026-12-01', values: { Anthropic: 1e308, OpenAI: 1e308 } }], charts.LAB_SERIES)), [], 'an overflowing total is left out');
  assert.deepEqual(plain(charts.clean(null)), { days: [], platformDays: [], latestDay: null, partialDay: null });
  assert.deepEqual(plain(charts.clean('nope')), { days: [], platformDays: [], latestDay: null, partialDay: null });
});

test('ranges are calendar days, shares are per day, and the sidebar shift leaves out the partial day', () => {
  const rows = ['2026-11-20', '2026-12-01', '2026-12-08', '2026-12-13', '2026-12-14'].map((day) => ({ day }));
  assert.deepEqual(plain(charts.inRange(rows, 14, '2026-12-14').map((r) => r.day)), ['2026-12-01', '2026-12-08', '2026-12-13', '2026-12-14']);
  assert.deepEqual(plain(charts.inRange(rows, 7, '2026-12-14').map((r) => r.day)), ['2026-12-08', '2026-12-13', '2026-12-14']);
  assert.equal(charts.inRange(rows, 0, '2026-12-14').length, 5, 'All time');
  const series = charts.OS_SERIES;
  const day = (d: string, macOS: number, Linux: number, Windows: number) => ({ day: d, values: { macOS, Linux, Windows } });
  const parsed = charts.parse([day('2026-12-08', 50, 50, 0), day('2026-12-09', 50, 50, 0), day('2026-12-10', 0, 0, 0), day('2026-12-11', 25, 75, 0), day('2026-12-12', 25, 75, 0), day('2026-12-13', 0, 0, 100)], series);
  assert.equal(parsed.length, 5, 'empty days are dropped');
  assert.deepEqual(plain(parsed[2].pcts), [25, 75, 0]);
  const ranks = charts.ranking(parsed, series, '2026-12-13');
  assert.deepEqual(plain(ranks.map((r) => r.key)), ['Linux', 'macOS', 'Windows']);
  const linux = ranks.find((r) => r.key === 'Linux')!;
  assert.equal(linux.share, 50);
  // 4 full days: 2-day windows at each end. Linux 50% -> 75%.
  assert.equal(linux.shift, 25);
  assert.equal(ranks.find((r) => r.key === 'Windows')!.shift, 0, 'the partial day is not in the shift');
  assert.equal(charts.ranking(parsed.slice(0, 1), series, null)[0].shift, null, 'one day has no shift');
});

test('/stats/ is the approved page: nav, header, three sections, 14 days and Area by default, and no swk.tools', () => {
  const html = read('stats/index.html');
  const nav = html.match(/<nav class="nav"[\s\S]*?<\/nav>/)?.[0] ?? '';
  assert.deepEqual([...nav.matchAll(/<a (?:class="[^"]*" )?href="([^"]+)"[^>]*>([^<]+)<\/a>/g)].map((m) => `${m[2]} ${m[1]}`), [
    'Product /#how', 'Catalog /catalog/', 'Stats /stats/', 'Roadmap /roadmap/', 'Docs /docs/', 'JSON Feed /stats/data.json',
    'Download https://github.com/swk-tools/threebot/releases/latest',
  ]);
  assert.match(nav, /<a href="\/stats\/" aria-current="page">Stats<\/a>/);
  assert.match(html, /<i class="live-dot" aria-hidden="true"><\/i>Open Telemetry · Live Public Stats/);
  assert.match(html, /<h1>Real usage, in the open\. <span class="dim">Every lab welcome\.<\/span><\/h1>/);
  assert.match(html, /<code>threebot\.dev\/stats\/data\.json<\/code>/);
  for (const id of ['labs', 'platforms', 'payload']) assert.match(html, new RegExp(`<section class="stat-section" id="${id}"`), id);
  assert.match(html, /data-metric="tokens">Tokens<\/button>[\s\S]*?data-metric="output">Output<\/button>[\s\S]*?data-metric="turns">Turns<\/button>/);
  assert.match(html, /data-dim="os">Operating system<\/button>[\s\S]*?data-dim="arch">CPU architecture<\/button>/);
  const ranges = [...html.matchAll(/<button type="button"( class="active")? data-range="(\d+)">([^<]+)<\/button>/g)];
  assert.deepEqual(ranges.map((m) => `${m[3]}${m[1] ? '*' : ''}`), ['All time', '14 days*', '7 days', 'All time', '14 days*', '7 days']);
  assert.equal([...html.matchAll(/class="active" data-style="area">Area<\/button>/g)].length, 2);
  assert.match(html, /range: 14, style: "area"[\s\S]*range: 14, style: "area"/, 'the scripts start on 14 days too');
  assert.doesNotMatch(html, /Lab Share Shift|kpi/i, 'no KPI boxes or share-shift table');
  // Join the chart: the exact ping, the schema, what is never collected and the in-app switch (off by default).
  assert.match(html, /<span class="kj">"cacheCreationTokens"<\/span>/);
  assert.match(html, /href="https:\/\/github\.com\/swk-tools\/threebot\/blob\/main\/telemetry\/src\/schema\.ts" rel="noopener">Read schema\.ts &rarr;<\/a>/);
  for (const item of ['No prompts or replies', 'No IP addresses (Worker logs disabled)', 'No file paths or repo names', 'No accounts or emails', 'No bot names or memory']) assert.ok(html.includes(`<li>✕ ${item}</li>`), item);
  assert.match(html, /Settings → General → Privacy[\s\S]*?Share anonymous usage stats[\s\S]*?role="switch" aria-checked="false"/);
  assert.match(html, /<link rel="stylesheet" href="\/welcome\/img\/stats-charts\.css" \/>/);
  assert.match(html, /<script src="\/welcome\/img\/stats-charts\.js"><\/script>/);
  assert.match(html, /"@type": "Dataset"[\s\S]*?"contentUrl": "https:\/\/threebot\.dev\/stats\/data\.json"/);
  for (const [file, text] of [['stats/index.html', html], ['img/stats-charts.js', source], ['img/stats-charts.css', read('img/stats-charts.css')]]) {
    assert.ok(!text.includes('swk.tools'), `${file} never names swk.tools`);
  }
});

test('the landing page shows the same chart as 06 · Open Telemetry, right before 07 · Roadmap', () => {
  const html = read('index.html');
  const pulse = html.slice(html.indexOf('<section class="sec" id="pulse">'), html.indexOf('<section class="sec" id="roadmap">'));
  assert.ok(pulse.length > 0 && html.indexOf('id="pulse"') < html.indexOf('id="roadmap"'), '#pulse comes right before #roadmap');
  assert.ok(html.indexOf('id="compare"') < html.indexOf('id="pulse"'));
  assert.match(pulse, /<span class="eyebrow">06 · Open Telemetry<\/span>/);
  assert.match(html, /<span class="eyebrow">07 · Roadmap<\/span>/);
  assert.doesNotMatch(html, /06 · Roadmap/);
  assert.match(pulse, /data-view="labs">AI Labs<\/button>[\s\S]*?data-view="os">OS<\/button>[\s\S]*?data-view="arch">Architecture<\/button>/);
  const ranges = [...pulse.matchAll(/<button type="button"( class="active")? data-range="(\d+)">([^<]+)<\/button>/g)];
  assert.deepEqual(ranges.map((m) => `${m[3]}${m[1] ? '*' : ''}`), ['30 days', '14 days*', '7 days']);
  assert.match(pulse, /class="active" data-style="area">Area<\/button>/);
  assert.match(pulse, /href="https:\/\/threebot\.dev\/stats\/">Explore full stats &rarr;<\/a>/);
  assert.match(pulse, /<b>Off by default\.<\/b>[\s\S]*?href="https:\/\/threebot\.dev\/stats\/#payload"/);
  assert.match(html, /const view = \{ kind: "labs", range: 14, style: "area" \}/);
  assert.match(html, /<a href="https:\/\/threebot\.dev\/stats\/">Stats<\/a>/, 'nav');
  assert.ok(!pulse.includes('swk.tools'));
});

test('the bundled data.json is a valid, empty schema-1 aggregate, and the deploy refreshes it every 4 hours', () => {
  const data = JSON.parse(read('stats/data.json'));
  assert.equal(data.schema, 1);
  assert.deepEqual(data.labs, ['Anthropic', 'OpenAI', 'Google', 'Z.ai (GLM)', 'DeepSeek', 'xAI / Other']);
  assert.ok(Array.isArray(data.days) && Array.isArray(data.platformDays));
  assert.doesNotMatch(read('stats/data.json'), /install_?id|"installs"/i);
  const workflow = readFileSync(repo + '.github/workflows/landing.yml', 'utf8');
  assert.match(workflow, /schedule:\s*\n\s*- cron: "17 \*\/4 \* \* \*"/);
  assert.ok(workflow.includes('cp -R web/public/welcome/stats _site/stats'));
  assert.match(workflow, /curl -fsSL --retry 2 --max-time 15 "https:\/\/stats\.swk\.tools\/v1\/public" -o "\$live"/);
  assert.match(workflow, /d\.schema === 1 && Array\.isArray\(d\.days\) && d\.days\.length > 0/);
  assert.match(workflow, /cp "\$live" _site\/stats\/data\.json\r?\n\s*cp "\$live" _site\/welcome\/stats\/data\.json\r?\n\s*else\r?\n\s*echo "Live public stats unavailable or invalid; keeping the bundled snapshot\."/);
  assert.match(workflow, /softwareVersion[^\n]*_site\/stats\/index\.html _site\/welcome\/stats\/index\.html/);
  // The public site lists it for search engines and agents.
  assert.ok(read('sitemap.xml').includes('<loc>https://threebot.dev/stats/</loc>'));
  for (const file of ['llms.txt', 'llms-full.txt']) assert.ok(read(file).includes('https://threebot.dev/stats/data.json'), file);
});
