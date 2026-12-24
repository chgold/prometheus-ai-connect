'use strict';
// node --test test/  - unit tests against a fake Prometheus (no network). Live run: /workspace/platforms/sidecar-instances/qa/plans/prometheus.js
const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const kit = require('../src/lib/servio-sidecar-kit');
const { createApp } = require('../src/index');
const { v, ALLOWED, isHiddenLabels, config } = require('../src/services/promApi');
const { tools } = require('../src/tools');
const { testUsers, listen, token, call } = require('./helpers');

const seen = []; const PW = 'svc-password-XYZ'; const AUTH = 'Basic ' + Buffer.from(`service:${PW}`).toString('base64');
const L = (o) => ({ ...o });
const SERIES = [
  L({ __name__: 'up', job: 'api', instance: 'a:1', team: 'platform' }), L({ __name__: 'up', job: 'payroll', instance: 'p:1', team: 'hr' }),
  L({ __name__: 'http_total', job: 'api', instance: 'a:1', route: '/x', customer_email: 'alice@example.test', team: 'platform' }), L({ __name__: 'ledger_total', job: 'api', instance: 'a:2', team: 'finance' }),
];
// test-only stand-in for /parse_query: collects every name{matchers} of the text into selector nodes (the real Prometheus parser is used live)
function fakeAst(q, broken) {
  const nodes = []; const re = /([A-Za-z_:][A-Za-z0-9_:]*)?\{([^}]*)\}|([A-Za-z_:][A-Za-z0-9_:]*)(?!\()/g; let m;
  const rng = /\[(\d+)([smhd])\]/.exec(q);
  while ((m = re.exec(q))) {
    if (m[3] && ['sum', 'rate', 'by', 'and', 'or'].includes(m[3])) continue;
    const ms = []; if (m[1] || m[3]) ms.push({ name: '__name__', type: '=', value: m[1] || m[3] });
    for (const x of (m[2] || '').split(/,(?=\w+(?:=|!=|=~|!~))/).filter(Boolean)) { const mm = /^(\w+)(=~|!~|!=|=)"(.*)"$/.exec(x.trim()); if (mm) ms.push({ name: mm[1], type: mm[2], value: mm[3].replace(/\\\\/g, '\\') }); }
    nodes.push({ type: rng ? 'matrixSelector' : 'vectorSelector', range: rng ? Number(rng[1]) * { s: 1e3, m: 6e4, h: 36e5, d: 864e5 }[rng[2]] : undefined, matchers: broken ? ms.filter((x) => x.name !== 'job') : ms });
  }
  return nodes.length === 1 ? nodes[0] : { type: 'binaryExpr', lhs: nodes[0], rhs: nodes[1] || nodes[0] };
}
function matchesQuery(text, s) { // enough PromQL for the tests: name + {label op "v"} list
  const m = /^([A-Za-z_:]+)?(?:\{(.*)\})?$/.exec(text.trim()); if (!m) return true; if (m[1] && s.__name__ !== m[1]) return false;
  for (const x of (m[2] || '').split(/,(?=\w+(?:=|!=|=~|!~))/).filter(Boolean)) { const mm = /^(\w+)(=~|!~|!=|=)"(.*)"$/.exec(x.trim()); if (!mm) continue; const val = s[mm[1]] === undefined ? '' : s[mm[1]];
    const ok = mm[2] === '=' ? val === mm[3] : mm[2] === '!=' ? val !== mm[3] : mm[2] === '=~' ? new RegExp(`^(?:${mm[3]})$`).test(val) : !new RegExp(`^(?:${mm[3]})$`).test(val); if (!ok) return false; }
  return true;
}
let broken = false; let errBody = null;
function upstream() {
  const srv = http.createServer((req, res) => {
    seen.push({ method: req.method, url: req.url, auth: req.headers.authorization });
    const u = new URL(req.url, 'http://x'); const p = u.pathname; const send = (st, body) => { res.writeHead(st, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
    if (req.headers.authorization !== AUTH) return send(401, {});
    if (req.method !== 'GET') return send(405, {});
    if (errBody) return send(errBody.st, errBody.body);
    const q = u.searchParams.get('query') || ''; const ok = (data, extra) => send(200, { status: 'success', data, ...extra });
    if (p === '/-/ready') { res.writeHead(200); return res.end('ready'); }
    if (p === '/api/v1/status/buildinfo') return ok({ version: '3.17.0', revision: 'abcdef0123456789', goVersion: 'go1', buildDate: 'x', buildUser: 'root@secret-host' });
    if (p === '/api/v1/status/runtimeinfo') return ok({ startTime: 's', CWD: '/secret/dir', hostname: 'secret-host', serverTime: 't', reloadConfigSuccess: true, lastConfigTime: 'l', storageRetention: '2h', corruptionCount: 0, goroutineCount: 9 });
    if (p === '/api/v1/parse_query') return ok(fakeAst(q, broken));
    if (p === '/api/v1/query' || p === '/api/v1/query_range') { const rows = SERIES.filter((s) => matchesQuery(q, s)); const lim = Number(u.searchParams.get('limit') || 1e9); const sl = rows.slice(0, lim);
      return ok({ resultType: p.endsWith('range') ? 'matrix' : 'vector', result: sl.map((s) => (p.endsWith('range') ? { metric: s, values: [[1, '1']] } : { metric: s, value: [1, '1'] })) }, sl.length < rows.length ? { warnings: ['results truncated due to limit'] } : {}); }
    if (p === '/api/v1/series') return ok(SERIES.filter((s) => u.searchParams.getAll('match[]').every((m) => matchesQuery(m, s))));
    if (p === '/api/v1/labels') return ok([...new Set(SERIES.filter((s) => u.searchParams.getAll('match[]').every((m) => matchesQuery(m, s))).flatMap((s) => Object.keys(s)))]);
    if (p.startsWith('/api/v1/label/')) { const n = decodeURIComponent(p.split('/')[4]); return ok([...new Set(SERIES.filter((s) => u.searchParams.getAll('match[]').every((m) => matchesQuery(m, s))).map((s) => s[n]).filter(Boolean))]); }
    if (p === '/api/v1/scrape_pools') return ok({ scrapePools: ['api', 'payroll'] });
    if (p === '/api/v1/targets') return ok({ activeTargets: [
      { discoveredLabels: { __address__: 'secret' }, labels: { job: 'api', instance: 'a:1', team: 'platform' }, scrapePool: 'api', scrapeUrl: 'http://user:pw@a:1/metrics', globalUrl: 'http://g', lastError: '', lastScrape: 'ls', lastScrapeDuration: 0.1, health: 'up', scrapeInterval: '5s', scrapeTimeout: '5s' },
      { discoveredLabels: {}, labels: { job: 'payroll', instance: 'p:1', team: 'hr' }, scrapePool: 'payroll', scrapeUrl: 'http://p', lastError: 'Get "http://p:1/metrics": refused', health: 'down' },
      { discoveredLabels: {}, labels: { job: 'api', instance: 'a:2', team: 'finance' }, scrapePool: 'api', scrapeUrl: 'http://a2', lastError: '', health: 'up' }], droppedTargets: [{ discoveredLabels: { __address__: 'drop-secret' } }] });
    if (p === '/api/v1/targets/metadata') return ok([{ target: { job: 'api', team: 'platform' }, metric: 'http_total', type: 'counter', help: 'requests', unit: '' }, { target: { job: 'payroll' }, metric: 'salary_total', type: 'counter', help: 'pay', unit: '' }, { target: { job: 'api', team: 'finance' }, metric: 'ledger_total', type: 'counter', help: 'ledger', unit: '' }]);
    if (p === '/api/v1/rules') return ok({ groups: [{ name: 'g', file: '/etc/prometheus/rules.yml', interval: 5, rules: [{ name: 'r1', type: 'recording', query: 'sum(http_total)', health: 'ok', labels: {} }, { name: 'PayAlert', type: 'alerting', query: 'salary_total{job="payroll"} > 1', health: 'ok', labels: { severity: 'page' }, alerts: [] }] }] });
    if (p === '/api/v1/alerts') return ok({ alerts: [{ labels: { alertname: 'A', job: 'api', customer_email: 'alice@example.test', team: 'platform' }, annotations: { summary: 'user alice@example.test is slow', note: 'fine' }, state: 'firing', activeAt: 'x', value: '1' }, { labels: { alertname: 'P', job: 'payroll' }, annotations: {}, state: 'firing', value: '1' }] });
    return send(404, {});
  });
  return new Promise((r) => srv.listen(0, '127.0.0.1', () => r({ srv, url: `http://127.0.0.1:${srv.address().port}` })));
}
const HIDE = { PROMETHEUS_HIDDEN_JOBS: 'payroll', PROMETHEUS_HIDDEN_PAIRS: 'team=finance', PROMETHEUS_HIDDEN_LABELS: 'customer_email' };
async function setup(extra = {}) {
  broken = false; errBody = null;
  const up = await upstream();
  const app = createApp({ upstreamEnv: { PROMETHEUS_URL: up.url, PROMETHEUS_USERNAME: 'service', PROMETHEUS_PASSWORD: PW, ...extra }, env: {}, dataDir: null, users: testUsers(kit), clients: kit.loadClients({}) });
  const s = await listen(app); const tok = await token(s.base, { user: 'reader', scope: 'read' });
  return { up, s, tok, close: () => { s.srv.close(); up.srv.close(); } };
}
const run = async (x, name, body) => { const r = await call(x.s.base, `prometheus.${name}`, x.tok, body); return { status: r.status, text: await r.text() }; };
const data = (r) => JSON.parse(r.text).data;

test('manifest: 13 read-only tools, no write tool', () => {
  const t = tools({ cfg: () => ({}) });
  assert.strictEqual(t.length, 13);
  for (const x of t) { assert.strictEqual(x.required_scope, 'read'); assert.strictEqual(x.input_schema.additionalProperties, false); assert.ok(x.annotations.readOnlyHint); }
  assert.ok(!t.some((x) => /^prometheus\.(delete|create|update|set|add|snapshot|reload|quit|admin|write|remove)/i.test(x.name)));
  assert.ok(!t.some((x) => /config|flags|tsdb/i.test(x.name)));
});

test('no token -> 401; with token tools answer', async () => {
  const x = await setup();
  try { assert.strictEqual((await call(x.s.base, 'prometheus.getServerInfo', null, {})).status, 401); assert.strictEqual((await run(x, 'getServerInfo', {})).status, 200); } finally { x.close(); }
});

test('GET only, only allow-listed paths; the password goes only in the Basic header; the config / flags / tsdb / admin paths are never called', async () => {
  const x = await setup(HIDE);
  try {
    seen.length = 0;
    for (const [n, b] of [['getServerInfo', {}], ['getMyProfile', {}], ['getRuntimeInfo', {}], ['queryInstant', { query: 'up' }], ['queryRange', { query: 'up', start: '1798000000', end: '1798000600', step: '30s' }], ['listSeries', { match: ['up'] }], ['listLabelNames', {}], ['listLabelValues', { label: 'job' }], ['listJobs', {}], ['listTargets', {}], ['listRules', {}], ['listAlerts', {}], ['getMetricMetadata', {}]]) assert.strictEqual((await run(x, n, b)).status, 200, n);
    const norm = (u) => { const p = new URL(u, 'http://x').pathname; return p.startsWith('/api/v1/label/') ? '/label/:name/values' : p.replace('/api/v1', ''); };
    for (const s of seen) { assert.strictEqual(s.method, 'GET'); assert.ok(ALLOWED.has(norm(s.url)), s.url); assert.ok(!s.url.includes(PW)); assert.ok(!/status\/(config|flags|tsdb)|admin|snapshot|-\/(reload|quit)/.test(s.url)); }
  } finally { x.close(); }
});

test('hide-list: every selector of the query carries the matchers; hidden series vanish; aggregation is over visible series only', async () => {
  const x = await setup(HIDE);
  try {
    seen.length = 0;
    const r = data(await run(x, 'queryInstant', { query: 'up' }));
    assert.deepStrictEqual(r.result.map((s) => s.metric.job), ['api']);
    const sent = seen.filter((s) => s.url.startsWith('/api/v1/query?')).map((s) => new URL(s.url, 'http://x').searchParams.get('query'))[0];
    assert.ok(sent.includes('job!="payroll"') && sent.includes('scrape_job!="payroll"') && sent.includes('config!="payroll"') && sent.includes('team!="finance"'), sent);
    assert.strictEqual(data(await run(x, 'queryInstant', { query: 'ledger_total' })).series_count, 0);
    assert.strictEqual(data(await run(x, 'queryInstant', { query: '{job="payroll"}' })).series_count, 0);
    assert.ok(!(await run(x, 'queryInstant', { query: 'http_total' })).text.includes('alice@example.test'), 'hidden label value stripped');
    assert.strictEqual((await run(x, 'queryInstant', { query: 'http_total{customer_email="alice@example.test"}' })).status, 422);
    assert.strictEqual((await run(x, 'queryInstant', { query: 'sum by (customer_email) (http_total)' })).status, 422);
  } finally { x.close(); }
});

test('hide-list fails closed: if Prometheus\' own parser shows a selector without the matchers, the query is refused and never executed', async () => {
  const x = await setup(HIDE);
  try {
    broken = true; seen.length = 0;
    const r = await run(x, 'queryInstant', { query: 'up' });
    assert.strictEqual(r.status, 422); assert.ok(r.text.includes('hide_list_error') || r.text.includes('hide-list'));
    assert.ok(!seen.some((s) => s.url.startsWith('/api/v1/query?')));
  } finally { x.close(); }
});

test('hide-list: series, labels, label values, scrape pools, targets, metadata, rules, alerts', async () => {
  const x = await setup(HIDE);
  try {
    const s = data(await run(x, 'listSeries', { match: ['{__name__=~".+"}'] })); assert.ok(s.series.every((m) => m.job === 'api' && m.team !== 'finance' && !m.customer_email));
    const names = data(await run(x, 'listLabelNames', {})).names; assert.ok(!names.includes('customer_email'));
    assert.deepStrictEqual(data(await run(x, 'listLabelValues', { label: 'job' })).values, ['api']);
    assert.strictEqual((await run(x, 'listLabelValues', { label: 'customer_email' })).status, 422);
    assert.deepStrictEqual(data(await run(x, 'listJobs', {})).jobs, ['api']);
    const t = data(await run(x, 'listTargets', {})); assert.deepStrictEqual(t.targets.map((y) => y.instance), ['a:1']);
    const all = (await run(x, 'listTargets', {})).text; for (const bad of ['secret', 'user:pw', 'scrapeUrl', 'discovered', 'payroll', 'drop-secret']) assert.ok(!all.includes(bad), bad);
    const md = data(await run(x, 'getMetricMetadata', {})).metrics.map((m) => m.metric); assert.deepStrictEqual(md, ['http_total']);
    const rules = data(await run(x, 'listRules', {})); assert.deepStrictEqual(rules.groups[0].rules.map((r) => r.name), ['r1']); assert.ok(!(await run(x, 'listRules', {})).text.includes('/etc/prometheus'));
    const al = data(await run(x, 'listAlerts', {})); assert.strictEqual(al.count, 1); assert.ok(!JSON.stringify(al).includes('alice@example.test') && JSON.stringify(al).includes('(hidden)') && !('customer_email' in al.alerts[0].labels));
  } finally { x.close(); }
});

test('without a hide-list nothing is filtered and no matcher is added', async () => {
  const x = await setup();
  try {
    seen.length = 0;
    assert.strictEqual(data(await run(x, 'queryInstant', { query: 'up' })).series_count, 2);
    assert.strictEqual(new URL(seen.filter((s) => s.url.startsWith('/api/v1/query?'))[0].url, 'http://x').searchParams.get('query'), 'up');
    assert.deepStrictEqual(data(await run(x, 'listJobs', {})).jobs, ['api', 'payroll']);
  } finally { x.close(); }
});

test('cost caps: window, step, points, range selector, series - refused or truncated, odd values refused before the query runs', async () => {
  const x = await setup({ PROMETHEUS_MAX_SERIES: '1' });
  try {
    seen.length = 0; const now = 1798000000;
    for (const b of [{ start: now - 90000, end: now, step: '1m' }, { start: now - 600, end: now, step: '5s' }, { start: now - 3600, end: now, step: '1s' }, { start: now, end: now - 5, step: '15s' }, { start: now - 600, end: now, step: 'abc' }, { start: 'x', end: now, step: '15s' }, { start: now - 86000, end: now, step: '15s' }])
      assert.strictEqual((await run(x, 'queryRange', { query: 'up', ...b })).status, 422, JSON.stringify(b));
    assert.strictEqual(seen.length, 0);
    assert.strictEqual((await run(x, 'queryInstant', { query: 'rate(up[3d])' })).status, 422);
    assert.strictEqual((await run(x, 'queryInstant', { query: 'x'.repeat(2001) })).status, 422);
    const r = data(await run(x, 'queryInstant', { query: 'up' })); assert.strictEqual(r.series_count, 1); assert.ok(r.truncated);
    const sq = seen.filter((s) => s.url.startsWith('/api/v1/query?'))[0].url; assert.ok(/timeout=10s/.test(sq) && /limit=1/.test(sq));
  } finally { x.close(); }
});

test('validation: odd parameters are refused before any upstream call', async () => {
  const x = await setup();
  try {
    seen.length = 0;
    for (const [n, b] of [['queryInstant', {}], ['queryInstant', { query: 'up', time: 'yesterday' }], ['queryInstant', { query: 'up', timeout: '1h' }], ['queryInstant', { query: 'up', limit: 99999 }], ['listSeries', { match: [] }], ['listSeries', { match: ['a', 'b', 'c', 'd', 'e', 'f'] }],
      ['listSeries', { match: ['up'], limit: 0 }], ['listLabelValues', { label: 'a/b' }], ['listLabelValues', { label: '../x' }], ['listTargets', { health: 'x' }], ['listRules', { type: 'x' }], ['getMetricMetadata', { metric: 'a b' }], ['getServerInfo', { evil: 1 }], ['listAlerts', { path: '/api/v1/status/config' }]])
      assert.strictEqual((await run(x, n, b)).status, 422, `${n} ${JSON.stringify(b)}`);
    assert.strictEqual(seen.length, 0);
  } finally { x.close(); }
});

test('answers never carry paths, host names, scrape URLs, credentials', async () => {
  const x = await setup(HIDE);
  try {
    let all = ''; for (const n of ['getServerInfo', 'getMyProfile', 'getRuntimeInfo', 'listTargets', 'listRules', 'listAlerts', 'getMetricMetadata', 'listJobs']) all += (await run(x, n, {})).text;
    for (const bad of ['/secret/dir', 'secret-host', 'root@', PW, '/etc/prometheus', 'user:pw']) assert.ok(!all.includes(bad), bad);
  } finally { x.close(); }
});

test('upstream errors are generic', async () => {
  const x = await setup({ PROMETHEUS_PASSWORD: 'wrong-pw' });
  try { const r = await run(x, 'getServerInfo', {}); assert.strictEqual(r.status, 502); assert.ok(!r.text.includes('wrong-pw')); } finally { x.close(); }
  const y = await setup();
  try { errBody = { st: 422, body: { status: 'error', errorType: 'execution', error: 'expanding series: boom' } }; const r = await run(y, 'queryInstant', { query: 'up' }); assert.strictEqual(r.status, 422); errBody = { st: 503, body: { status: 'error', errorType: 'timeout', error: 'query timed out' } }; const t = await run(y, 'getServerInfo', {}); assert.strictEqual(t.status, 502); assert.ok(t.text.includes('query_timeout')); } finally { y.close(); }
});

test('helpers', () => {
  assert.strictEqual(v.int('5', 'n', 1, 9), 5);
  assert.strictEqual(v.step('15s', 's'), 15); assert.strictEqual(v.step('2m', 's'), 120); assert.strictEqual(v.step(30, 's'), 30); assert.throws(() => v.step('1d', 's'));
  assert.ok(v.time('2026-12-24T01:00:00Z', 't') > 1.7e9); assert.throws(() => v.time('1', 't'));
  const c = config({ PROMETHEUS_HIDDEN_JOBS: 'a.b,c', PROMETHEUS_HIDDEN_PAIRS: 'team=f', PROMETHEUS_HIDDEN_LABELS: 'x' });
  assert.deepStrictEqual(c.matchers.filter((m) => m.startsWith('job')), ['job!~"a\\\\.b|c"']); assert.ok(c.matchers.includes('scrape_job!~"a\\\\.b|c"') && c.matchers.includes('team!="f"'));
  assert.ok(isHiddenLabels(c, { job: 'c' }) && isHiddenLabels(c, { team: 'f' }) && !isHiddenLabels(c, { job: 'ok' }));
});
