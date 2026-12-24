'use strict';
/**
 * Prometheus upstream client (v3.x, HTTP API /api/v1). Optional HTTP Basic (web.config.file) - ONE operator credential. Prometheus has NO roles: every login can run any PromQL.
 *
 * ENV (operator only, never taken from a tool call):
 *   PROMETHEUS_URL               base URL, e.g. http://127.0.0.1:9090 (a sub path is fine)
 *   PROMETHEUS_USERNAME / PROMETHEUS_PASSWORD   optional, both or none (memory only; sent only as the Basic header to PROMETHEUS_URL; never returned, logged or put into an error message)
 *   PROMETHEUS_HIDDEN_JOBS       comma separated job names: series, targets, alerts, rules and metadata of these jobs are invisible
 *   PROMETHEUS_HIDDEN_PAIRS      comma separated label=value pairs (e.g. team=finance): series carrying them are invisible
 *   PROMETHEUS_HIDDEN_LABELS     comma separated label NAMES (e.g. customer_email): their values are removed from every answer and queries that mention them are refused
 *   PROMETHEUS_MAX_RANGE_HOURS (24) · PROMETHEUS_MIN_STEP_SECONDS (15) · PROMETHEUS_MAX_POINTS (1000) · PROMETHEUS_MAX_SERIES (200) · PROMETHEUS_QUERY_TIMEOUT_SECONDS (10)
 *
 * ISOLATION (verified live, Deep Research round 454): the hide-list is enforced HERE, by rewriting every selector of every PromQL query / match[] selector (promql.js) and verifying the
 * rewritten query with Prometheus' own parser (/api/v1/parse_query) - a query whose selectors do not all carry the hide matchers is refused (fail closed) - and then filtering and stripping every answer.
 * The client sends GET only to a fixed allow-list of 11 read paths (never /status/config, /status/flags, /status/tsdb, /admin/*, /-/reload|quit, /snapshot, remote read / write).
 * Paths are built from typed segments, the final URL is re-parsed and refused unless its path is byte-identical; redirects are never followed; answers are capped in bytes; timeouts everywhere.
 */
const fetch = require('node-fetch');
const { rewrite, words, inspect, verifyAst } = require('./promql');

const TIMEOUT_MS = 20000;
const MAX_BYTES = 6 * 1024 * 1024;
const fail = (message, code, statusCode) => Object.assign(new Error(message), { code, statusCode });
const bad = (m) => fail(m, 'validation_error', 422);
const arr = (x) => (Array.isArray(x) ? x : x === undefined || x === null ? [] : [x]);

const v = {
  text(val, k, max = 200, min = 1) {
    if (typeof val !== 'string' || val.length < min || val.length > max) throw bad(`${k} must be a string of ${min} to ${max} characters`);
    if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(val)) throw bad(`${k} contains control characters`); // eslint-disable-line no-control-regex
    return val;
  },
  int(val, k, min, max) { const n = typeof val === 'string' && /^-?\d{1,12}$/.test(val) ? Number(val) : val; if (!Number.isInteger(n) || n < min || n > max) throw bad(`${k} must be an integer ${min}..${max}`); return n; },
  oneOf(val, k, list) { if (typeof val !== 'string' || !list.includes(val)) throw bad(`${k} must be one of: ${list.join(', ')}`); return val; },
  label(val, k) { if (typeof val !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]{0,99}$/.test(val)) throw bad(`${k} must be a label name (letters, digits, underscore)`); return val; },
  /** unix seconds (number or numeric string) or RFC 3339 -> unix seconds (number) */
  time(val, k) {
    let s;
    if (typeof val === 'number' && Number.isFinite(val)) s = val;
    else if (typeof val === 'string' && /^\d{1,10}(\.\d{1,3})?$/.test(val)) s = Number(val);
    else if (typeof val === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?(Z|[+-]\d{2}:\d{2})$/.test(val)) s = Date.parse(val) / 1000;
    else throw bad(`${k} must be unix seconds or an RFC 3339 time`);
    if (!Number.isFinite(s) || s < 946684800 || s > 4102444800) throw bad(`${k} is out of range (2000..2100)`);
    return s;
  },
  /** "15s", "1m", "2h" or a number of seconds -> seconds */
  step(val, k) {
    let s;
    if (typeof val === 'number') s = val;
    else if (typeof val === 'string' && /^\d{1,6}(\.\d{1,3})?$/.test(val)) s = Number(val);
    else if (typeof val === 'string') { const m = /^(\d{1,6})(ms|s|m|h)$/.exec(val); if (!m) throw bad(`${k} must be a duration such as 15s, 1m, 1h or a number of seconds`); s = Number(m[1]) * { ms: 0.001, s: 1, m: 60, h: 3600 }[m[2]]; }
    else throw bad(`${k} must be a duration such as 15s, 1m, 1h or a number of seconds`);
    if (!Number.isFinite(s) || s <= 0) throw bad(`${k} must be positive`);
    return s;
  },
};

/** the ONLY paths this client can call (all GET) */
const ALLOWED = new Set(['/query', '/query_range', '/series', '/labels', '/label/:name/values', '/targets', '/scrape_pools', '/targets/metadata', '/rules', '/alerts', '/status/buildinfo', '/status/runtimeinfo', '/parse_query', '/-/ready']);
const JOB_LABELS = ['job', 'scrape_job', 'scrape_pool', 'config'];
const csv = (x) => String(x || '').split(',').map((s) => s.trim()).filter(Boolean);
const num = (x, def, min, max) => { const n = Number(x); return Number.isFinite(n) && n >= min && n <= max ? n : def; };
const qstr = (s) => JSON.stringify(String(s));
const reEsc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function config(env) {
  const jobs = csv(env.PROMETHEUS_HIDDEN_JOBS); const labels = new Set(csv(env.PROMETHEUS_HIDDEN_LABELS));
  const pairs = csv(env.PROMETHEUS_HIDDEN_PAIRS).map((p) => { const i = p.indexOf('='); return i > 0 ? [p.slice(0, i).trim(), p.slice(i + 1).trim()] : null; }).filter(Boolean);
  const matchers = []; const ast = [];
  // Prometheus' own metrics name every scrape pool in the labels scrape_job / scrape_pool / config (prometheus_target_scrape_pool_*, prometheus_sd_*): a hidden job is hidden there too (verified live)
  for (const label of JOB_LABELS) {
    if (jobs.length === 1) { matchers.push(`${label}!=${qstr(jobs[0])}`); ast.push({ name: label, type: '!=', value: jobs[0] }); }
    else if (jobs.length > 1) { const re = jobs.map(reEsc).join('|'); matchers.push(`${label}!~${qstr(re)}`); ast.push({ name: label, type: '!~', value: re }); }
  }
  for (const [k, val] of pairs) { matchers.push(`${k}!=${qstr(val)}`); ast.push({ name: k, type: '!=', value: val }); }
  return {
    base: String(env.PROMETHEUS_URL || '').replace(/\/+$/, ''), user: env.PROMETHEUS_USERNAME || '', password: env.PROMETHEUS_PASSWORD || '',
    hiddenJobs: new Set(jobs), hiddenLabels: labels, hiddenPairs: pairs, matchers, astMatchers: ast, active: matchers.length > 0 || labels.size > 0,
    maxRangeSec: num(env.PROMETHEUS_MAX_RANGE_HOURS, 24, 1, 720) * 3600, minStep: num(env.PROMETHEUS_MIN_STEP_SECONDS, 15, 1, 3600), maxPoints: num(env.PROMETHEUS_MAX_POINTS, 1000, 10, 5000),
    maxSeries: num(env.PROMETHEUS_MAX_SERIES, 200, 1, 1000), timeoutSec: num(env.PROMETHEUS_QUERY_TIMEOUT_SECONDS, 10, 1, 60),
  };
}

const isHiddenLabels = (c, m) => !!m && ((c.hiddenJobs.size > 0 && Object.values(m).some((val) => c.hiddenJobs.has(val))) || c.hiddenPairs.some(([k, val]) => m[k] === val));
const strip = (c, m) => { const r = {}; for (const [k, val] of Object.entries(m || {})) if (!c.hiddenLabels.has(k)) r[k] = val; return r; };
const hiddenWords = (c) => [...c.hiddenJobs, ...c.hiddenLabels, ...c.hiddenPairs.map((p) => p[1])].filter((w) => w.length > 0);
const mentionsHidden = (c, text) => { const t = String(text || '').toLowerCase(); return hiddenWords(c).some((w) => t.includes(w.toLowerCase())); };
const clip = (s, n) => { const t = String(s === undefined || s === null ? '' : s); return t.length > n ? t.slice(0, n) + '...' : t; };
const scrub = (s) => String(s).replace(/\/\/[^/@\s"]+@/g, '//***@').replace(/(password|token|secret|key)=[^&\s"]+/gi, '$1=***');

function createClient(env = process.env) {
  const cfg = () => config(env);

  async function get(apiPath, query, seg) {
    if (!ALLOWED.has(apiPath)) throw fail('internal: path is not on the allow-list', 'internal_error', 500);
    const c = cfg();
    if (!c.base) throw fail('PROMETHEUS_URL is not configured', 'config_error', 500);
    if (!!c.user !== !!c.password) throw fail('PROMETHEUS_USERNAME and PROMETHEUS_PASSWORD must be set together', 'config_error', 500);
    const baseUrl = new URL(c.base);
    const real = apiPath === '/-/ready' ? apiPath : '/api/v1' + apiPath.replace(':name', seg === undefined ? '' : encodeURIComponent(seg));
    const expected = baseUrl.pathname.replace(/\/+$/, '') + (apiPath === '/-/ready' ? apiPath : '/api/v1' + apiPath.replace(':name', seg === undefined ? '' : encodeURIComponent(seg)));
    const qs = new URLSearchParams();
    for (const [k, val] of Object.entries(query || {})) { if (val === undefined || val === null || val === '') continue; for (const x of arr(val)) qs.append(k, String(x)); }
    const url = `${c.base}${real}${qs.toString() ? `?${qs}` : ''}`;
    const parsed = new URL(url);
    if (parsed.pathname !== expected || parsed.origin !== baseUrl.origin) throw bad('refused: the request path would leave the intended API endpoint');
    const ctl = new AbortController(); const timer = setTimeout(() => ctl.abort(), TIMEOUT_MS);
    const headers = { Accept: 'application/json' }; if (c.user) headers.Authorization = 'Basic ' + Buffer.from(`${c.user}:${c.password}`).toString('base64');
    let res;
    try { res = await fetch(url, { method: 'GET', redirect: 'manual', signal: ctl.signal, headers }); } catch (e) { clearTimeout(timer); throw fail(`Prometheus is not reachable: ${e.name === 'AbortError' ? 'timeout' : 'connection failed'}`, 'upstream_unreachable', 502); }
    try {
      if ([301, 302, 303, 307, 308].includes(res.status)) throw fail(`Prometheus answered a redirect (${res.status})`, 'prometheus_error', 502);
      const chunks = []; let n = 0; let over = false;
      await new Promise((resolve, reject) => {
        res.body.on('data', (d) => { if (over) return; if (n + d.length > MAX_BYTES) { over = true; res.body.destroy(); reject(fail(`Prometheus answer is larger than ${MAX_BYTES} bytes`, 'too_large', 413)); return; } n += d.length; chunks.push(d); });
        res.body.on('end', resolve); res.body.on('close', resolve); res.body.on('error', (e) => (over ? resolve() : reject(e)));
      });
      const text = Buffer.concat(chunks).toString('utf8');
      if (res.status === 401) throw fail('Prometheus refused the service account (401)', 'upstream_auth_error', 502);
      if (res.status === 403) throw fail('Not allowed for the service account (403)', 'forbidden', 403);
      if (apiPath === '/-/ready') return { ready: res.ok };
      let json; try { json = JSON.parse(text); } catch (_e) { throw fail(`Prometheus answered HTTP ${res.status} with a non-JSON body`, 'prometheus_error', 502); }
      if (json && json.status === 'error') {
        const t = json.errorType || '';
        if (t === 'timeout') throw fail('The query took too long (query timeout)', 'query_timeout', 504);
        if (t === 'bad_data' || res.status === 400 || res.status === 422) throw fail(`Prometheus refused the request: ${clip(scrub(json.error), 240)}`, 'validation_error', 422);
        if (t === 'execution') throw fail(`The query could not be executed: ${clip(scrub(json.error), 240)}`, 'query_error', 422);
        throw fail(`Prometheus error (${clip(t, 40)})`, 'prometheus_error', 502);
      }
      if (!res.ok) throw fail(`Prometheus answered HTTP ${res.status}`, 'prometheus_error', 502);
      return json;
    } catch (e) { if (e.code) throw e; throw fail('Prometheus answer could not be read', 'prometheus_error', 502); } finally { clearTimeout(timer); }
  }

  /** PromQL -> {text} with the hide matchers added to every selector; verified with Prometheus' own parser. Also enforces the cost caps on range selectors / subqueries. */
  async function guardQuery(query, opts = {}) {
    const c = cfg();
    v.text(query, 'query', 2000);
    for (const w of words(query)) if (c.hiddenLabels.has(w)) throw bad('the query mentions a label that the operator hid');
    const text = rewrite(query, c.matchers);
    const ast = (await get('/parse_query', { query: text })).data;
    const info = inspect(ast);
    if (info.dyn) throw bad('duration expressions are not supported');
    if (info.nodes > 400) throw bad('the query is too complex (more than 400 nodes)');
    if (info.maxRangeMs / 1000 > c.maxRangeSec) throw bad(`a range selector or subquery is longer than ${c.maxRangeSec / 3600} hours`);
    if (info.minSubStepMs !== Infinity && info.minSubStepMs / 1000 < c.minStep) throw bad(`a subquery step is smaller than ${c.minStep} seconds`);
    if (c.astMatchers.length && !verifyAst(info, c.astMatchers)) throw fail('refused: the hide-list could not be enforced on this query', 'hide_list_error', 422);
    if (opts.selectorOnly && !(ast && (ast.type === 'vectorSelector'))) throw bad('match[] must be a plain series selector such as up{job="x"}');
    return text;
  }

  /** the selector that restricts any series / label / metadata call to visible series (Prometheus needs at least one non-empty matcher) */
  const baseSelector = () => { const c = cfg(); return `{__name__=~".+"${c.matchers.length ? ',' + c.matchers.join(',') : ''}}`; };

  function filterResult(data) {
    const c = cfg(); if (!data || !data.result) return data;
    if (data.resultType === 'vector') return { ...data, result: data.result.filter((s) => !isHiddenLabels(c, s.metric)).map((s) => ({ ...s, metric: strip(c, s.metric) })) };
    if (data.resultType === 'matrix') return { ...data, result: data.result.filter((s) => !isHiddenLabels(c, s.metric)).map((s) => ({ ...s, metric: strip(c, s.metric) })) };
    return data;
  }

  return { cfg, get, guardQuery, baseSelector, filterResult, strip: (m) => strip(cfg(), m), isHidden: (m) => isHiddenLabels(cfg(), m), mentionsHidden: (t) => mentionsHidden(cfg(), t) };
}

module.exports = { createClient, v, fail, bad, arr, clip, scrub, ALLOWED, config, isHiddenLabels, strip, mentionsHidden };
