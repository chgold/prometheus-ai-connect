'use strict';
/**
 * Prometheus AI Connect - core (free) tools. READ ONLY: every tool has required_scope 'read'. Deleting series, snapshots, reload / quit, rule or config changes belong to the Pro package
 * (separate; user confirmation there) - none of them exists in this client. Built against Prometheus v3.17.0 - Deep Research round 454; every endpoint was called live.
 * ISOLATION (verified live): Prometheus has no roles - any login can run any PromQL. The operator hide-list (PROMETHEUS_HIDDEN_JOBS / _PAIRS / _LABELS, see services/promApi.js) is enforced here:
 * every selector of every query is rewritten + verified with Prometheus' own parser, every answer is filtered and stripped. Cost caps: range, step, points, series, timeout.
 * NOT offered (secrets, topology or free text): /status/config (scrape targets, job names, credential file paths), /status/flags (paths, enabled admin API), /status/tsdb (metric names and cardinality
 * of every series), discoveredLabels and scrape URLs, dropped targets, exemplars, remote read / write, the admin API (delete_series, snapshot), lifecycle (reload / quit).
 */
const { v, bad, arr, clip, scrub } = require('./services/promApi');

const intIn = (p, k, def, min, max) => (p[k] === undefined || p[k] === null || p[k] === '' ? def : v.int(p[k], k, min, max));
const TOP = 500;

function tools(api) {
  const T = [];
  const add = (name, description, properties, required, handler) => T.push({
    name: `prometheus.${name}`, description, required_scope: 'read',
    input_schema: { type: 'object', properties, required, additionalProperties: false },
    annotations: { readOnlyHint: true, destructiveHint: false },
    handler: async (params) => {
      const p = params || {};
      for (const k of Object.keys(p)) if (!Object.prototype.hasOwnProperty.call(properties, k) && k !== 'confirmation_id') throw bad(`unknown parameter: ${k}`);
      return handler(p);
    },
  });
  const matches = (p) => { if (p.match === undefined || p.match === null) return []; const m = typeof p.match === 'string' ? [p.match] : p.match; if (!Array.isArray(m) || m.length < 1 || m.length > 5) throw bad('match must be 1 to 5 series selectors'); return m; };
  const window = (p, c) => {
    const now = Date.now() / 1000;
    const end = p.end === undefined ? now : v.time(p.end, 'end'); const start = p.start === undefined ? end - 3600 : v.time(p.start, 'start');
    if (start >= end) throw bad('start must be before end');
    if (end - start > c.maxRangeSec) throw bad(`the window may not be longer than ${c.maxRangeSec / 3600} hours`);
    return { start, end };
  };
  const warnings = (c, j) => arr(j.warnings).concat(arr(j.infos)).filter((w) => !api.mentionsHidden(w)).map((w) => clip(scrub(w), 200)).slice(0, 5);
  const shapeResult = (c, j) => {
    const d = api.filterResult(j.data); const trunc = arr(j.warnings).some((w) => /truncat/i.test(w));
    if (Array.isArray(d.result)) { const total = d.result.length; const result = d.result.slice(0, c.maxSeries); return { result_type: d.resultType, series_count: result.length, truncated: trunc || total > result.length, result, warnings: warnings(c, j) }; }
    return { result_type: d.resultType, result: d.result, warnings: warnings(c, j) };
  };

  add('getServerInfo', 'Check that Prometheus answers and report its version, build revision and whether it is ready. (Addresses, paths, flags and the configuration are not returned.)', {}, [], async () => {
    const [b, r] = await Promise.all([api.get('/status/buildinfo'), api.get('/-/ready')]);
    return { reachable: true, ready: !!r.ready, version: b.data.version, revision: clip(b.data.revision, 12), go_version: b.data.goVersion, build_date: b.data.buildDate };
  });

  add('getMyProfile', 'How the sidecar reaches Prometheus and what the operator allows: the login name (if any), the query limits, and how many jobs, label pairs and label names the operator hid. NOTE: Prometheus has no roles or users - every login can run any PromQL; this sidecar enforces the limits and the hide-list itself.', {}, [], async () => {
    const c = api.cfg();
    return { login: c.user || null, role: 'none (Prometheus has no roles or users; the sidecar only sends read requests and enforces the hide-list itself)',
      hidden: { jobs: c.hiddenJobs.size, label_pairs: c.hiddenPairs.length, label_names: c.hiddenLabels.size },
      limits: { max_range_hours: c.maxRangeSec / 3600, min_step_seconds: c.minStep, max_points_per_series: c.maxPoints, max_series: c.maxSeries, query_timeout_seconds: c.timeoutSec } };
  });

  add('getRuntimeInfo', 'Runtime state of Prometheus: start time, whether the last configuration reload worked, storage retention and corruption count. (Working directory, host name and paths are not returned.)', {}, [], async () => {
    const d = (await api.get('/status/runtimeinfo')).data;
    return { start_time: d.startTime, server_time: d.serverTime, last_config_time: d.lastConfigTime, reload_config_success: !!d.reloadConfigSuccess, storage_retention: d.storageRetention, corruption_count: d.corruptionCount, goroutines: d.goroutineCount };
  });

  add('queryInstant', 'Run an instant PromQL query (optionally at a past time). Series of jobs / labels the operator hid are never part of the result, also not inside sums. Costs are capped: a range or subquery longer than the limit, too many series (truncated is reported) and long running queries are refused. The query may not exceed 2000 characters.',
    { query: { type: 'string', description: 'PromQL expression (1-2000 characters), e.g. sum by (job) (rate(http_requests_total[5m]))' }, time: { type: 'string', description: 'evaluation time: unix seconds or RFC 3339 (default now)' } }, ['query'], async (p) => {
      const c = api.cfg(); const time = p.time === undefined ? undefined : v.time(p.time, 'time'); const text = await api.guardQuery(p.query);
      const j = await api.get('/query', { query: text, time, timeout: `${c.timeoutSec}s`, limit: c.maxSeries });
      return shapeResult(c, j);
    });

  add('queryRange', 'Run a range PromQL query. start, end and step are required; the window, the step and the number of points are capped by the operator (default max 24 h, min step 15 s, max 1000 points per series, max 200 series). Hidden jobs / labels never appear in the result.',
    { query: { type: 'string', description: 'PromQL expression (1-2000 characters)' }, start: { type: 'string', description: 'start: unix seconds or RFC 3339' }, end: { type: 'string', description: 'end: unix seconds or RFC 3339' }, step: { type: 'string', description: 'resolution: 15s, 1m, 5m, 1h or a number of seconds' } }, ['query', 'start', 'end', 'step'], async (p) => {
      const c = api.cfg(); const start = v.time(p.start, 'start'); const end = v.time(p.end, 'end'); const step = v.step(p.step, 'step');
      if (start >= end) throw bad('start must be before end');
      if (end - start > c.maxRangeSec) throw bad(`the window may not be longer than ${c.maxRangeSec / 3600} hours`);
      if (step < c.minStep) throw bad(`step may not be smaller than ${c.minStep} seconds`);
      if ((end - start) / step + 1 > c.maxPoints) throw bad(`too many points: (end - start) / step must be at most ${c.maxPoints}; use a larger step`);
      const text = await api.guardQuery(p.query);
      const j = await api.get('/query_range', { query: text, start, end, step, timeout: `${c.timeoutSec}s`, limit: c.maxSeries });
      return shapeResult(c, j);
    });

  add('listSeries', 'List the series (label sets) that match one to five selectors such as up{job="api"} in a time window (default the last hour, never longer than the operator limit). Hidden jobs / labels are not listed. At most 200 series.',
    { match: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 5, description: 'series selectors, e.g. ["up", "http_requests_total{code=~\\"5..\\"}"]' }, start: { type: 'string', description: 'window start (unix seconds or RFC 3339), default end - 1 h' }, end: { type: 'string', description: 'window end, default now' }, limit: { type: 'integer', description: 'series (default 100, max 200)' } }, ['match'], async (p) => {
      const c = api.cfg(); const m = matches(p); if (!m.length) throw bad('match is required');
      const w = window(p, c); const limit = intIn(p, 'limit', 100, 1, c.maxSeries);
      const sel = []; for (const s of m) sel.push(await api.guardQuery(s, { selectorOnly: true }));
      const j = await api.get('/series', { 'match[]': sel, start: w.start, end: w.end, limit });
      const rows = arr(j.data).filter((s) => !api.isHidden(s)).map((s) => api.strip(s)).slice(0, limit);
      return { count: rows.length, series: rows, truncated: arr(j.warnings).some((x) => /truncat/i.test(x)) };
    });

  add('listLabelNames', 'List the label names that exist on visible series (optionally only series that match selectors). Labels the operator hid are not listed.',
    { match: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 5, description: 'optional series selectors' }, start: { type: 'string', description: 'window start (default end - 1 h)' }, end: { type: 'string', description: 'window end (default now)' } }, [], async (p) => {
      const c = api.cfg(); const w = window(p, c); const sel = []; const m = matches(p);
      for (const s of m) sel.push(await api.guardQuery(s, { selectorOnly: true }));
      const j = await api.get('/labels', { 'match[]': sel.length ? sel : (c.active ? [api.baseSelector()] : undefined), start: w.start, end: w.end, limit: TOP + 1 });
      const names = arr(j.data).filter((n) => !c.hiddenLabels.has(n)); return { count: Math.min(names.length, TOP), names: names.slice(0, TOP), truncated: names.length > TOP };
    });

  add('listLabelValues', 'List the values of one label (for example job or instance) on visible series, optionally only on series that match selectors. Hidden jobs and hidden label names never appear. At most 500 values.',
    { label: { type: 'string', description: 'label name, e.g. job, instance, __name__ (metric names)' }, match: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 5, description: 'optional series selectors' }, start: { type: 'string', description: 'window start (default end - 1 h)' }, end: { type: 'string', description: 'window end (default now)' } }, ['label'], async (p) => {
      const c = api.cfg(); const label = v.label(p.label, 'label'); if (c.hiddenLabels.has(label)) throw bad('that label is hidden by the operator');
      const w = window(p, c); const sel = [];
      for (const s of matches(p)) sel.push(await api.guardQuery(s, { selectorOnly: true }));
      const j = await api.get('/label/:name/values', { 'match[]': sel.length ? sel : (c.active ? [api.baseSelector()] : undefined), start: w.start, end: w.end, limit: TOP + 1 }, label);
      const vals = arr(j.data).filter((x) => !(label === 'job' && c.hiddenJobs.has(x)) && !c.hiddenPairs.some(([k, val]) => k === label && val === x)).map((x) => clip(x, 200));
      return { label, count: Math.min(vals.length, TOP), values: vals.slice(0, TOP), truncated: vals.length > TOP };
    });

  add('listJobs', 'List the scrape pools (jobs) Prometheus collects from. Hidden jobs are not listed.', {}, [], async () => {
    const c = api.cfg(); const r = arr((await api.get('/scrape_pools')).data.scrapePools).filter((x) => !c.hiddenJobs.has(x)).slice(0, TOP); return { count: r.length, jobs: r };
  });

  add('listTargets', 'List the active scrape targets: job, instance, labels, health (up / down / unknown), last scrape time and duration, last error. Scrape URLs, discovered labels and dropped targets are not returned; targets of hidden jobs / labels are not listed. Filter by job or health. At most 200.',
    { job: { type: 'string', description: 'only this job (scrape pool)' }, health: { type: 'string', enum: ['up', 'down', 'unknown'], description: 'only targets in this state' }, limit: { type: 'integer', description: 'targets (default 100, max 200)' } }, [], async (p) => {
      const c = api.cfg(); const limit = intIn(p, 'limit', 100, 1, 200);
      const job = p.job === undefined ? undefined : v.text(p.job, 'job', 100); const health = p.health === undefined ? undefined : v.oneOf(p.health, 'health', ['up', 'down', 'unknown']);
      const j = await api.get('/targets', { state: 'active', scrapePool: job });
      let rows = arr(j.data.activeTargets).filter((t) => !api.isHidden(t.labels) && !c.hiddenJobs.has(t.scrapePool) && (!health || t.health === health));
      const total = rows.length; rows = rows.slice(0, limit).map((t) => ({ job: t.labels && t.labels.job, instance: t.labels && t.labels.instance, labels: api.strip(t.labels), health: t.health, last_scrape: t.lastScrape, last_scrape_duration_seconds: t.lastScrapeDuration,
        scrape_interval: t.scrapeInterval, scrape_timeout: t.scrapeTimeout, last_error: t.lastError && !api.mentionsHidden(t.lastError) ? clip(scrub(t.lastError), 200) : (t.lastError ? '(hidden)' : '') }));
      return { count: rows.length, truncated: total > rows.length, targets: rows };
    });

  add('listRules', 'List the alerting and recording rule groups: group, rule name, type, health, last evaluation, the PromQL expression, state and labels. Rules that refer to a hidden job / label are not listed. File paths are not returned. At most 300 rules.',
    { type: { type: 'string', enum: ['alert', 'record'], description: 'only alerting or only recording rules' } }, [], async (p) => {
      const type = p.type === undefined ? undefined : v.oneOf(p.type, 'type', ['alert', 'record']); const c = api.cfg(); let n = 0; let truncated = false;
      const j = await api.get('/rules', { type });
      const groups = [];
      for (const g of arr(j.data.groups)) {
        const rules = [];
        for (const r of arr(g.rules)) {
          if (api.mentionsHidden(r.name) || api.mentionsHidden(r.query) || api.isHidden(r.labels) || c.hiddenLabels.size && Object.keys(r.labels || {}).some((k) => c.hiddenLabels.has(k))) continue;
          if (n >= 300) { truncated = true; break; } n++;
          rules.push({ name: r.name, type: r.type, health: r.health, query: clip(r.query, 1000), last_evaluation: r.lastEvaluation, evaluation_seconds: r.evaluationTime, state: r.state, for_seconds: r.duration, labels: api.strip(r.labels),
            alerts_firing_or_pending: arr(r.alerts).filter((a) => !api.isHidden(a.labels)).length, last_error: r.lastError && !api.mentionsHidden(r.lastError) ? clip(scrub(r.lastError), 200) : undefined });
        }
        if (rules.length) groups.push({ group: g.name, interval_seconds: g.interval, rules });
      }
      return { group_count: groups.length, rule_count: n, truncated, groups };
    });

  add('listAlerts', 'List the alerts that are pending or firing: name, state, since when, labels, annotations and value. Alerts that carry a hidden job / label are not listed; annotations that quote a hidden label value are replaced. At most 200.', {}, [], async () => {
    const c = api.cfg(); const j = await api.get('/alerts'); const out = [];
    for (const a of arr(j.data.alerts)) {
      if (api.isHidden(a.labels)) continue;
      const hiddenVals = [...c.hiddenLabels].map((k) => (a.labels || {})[k]).filter(Boolean);
      const ann = {}; for (const [k, val] of Object.entries(a.annotations || {})) ann[k] = hiddenVals.some((h) => String(val).includes(h)) || api.mentionsHidden(val) ? '(hidden)' : clip(val, 300);
      out.push({ name: (a.labels || {}).alertname, state: a.state, active_at: a.activeAt, value: a.value, labels: api.strip(a.labels), annotations: ann });
      if (out.length >= 200) break;
    }
    return { count: out.length, alerts: out };
  });

  add('getMetricMetadata', 'Metric metadata (type, help text, unit) of the metrics that visible targets expose, optionally for one metric name. Metrics of hidden jobs / labels are not listed. At most 200 metrics.',
    { metric: { type: 'string', description: 'metric name, e.g. http_requests_total' }, limit: { type: 'integer', description: 'metrics (default 100, max 200)' } }, [], async (p) => {
      const c = api.cfg(); const limit = intIn(p, 'limit', 100, 1, 200);
      const metric = p.metric === undefined ? undefined : v.text(p.metric, 'metric', 200);
      if (metric !== undefined && !/^[A-Za-z_:][A-Za-z0-9_:]*$/.test(metric)) throw bad('metric must be a metric name');
      const sel = `{job=~".+"${c.matchers.length ? ',' + c.matchers.join(',') : ''}}`;
      const j = await api.get('/targets/metadata', { match_target: sel, metric, limit: 5000 });
      const seen = new Map();
      for (const m of arr(j.data)) { if (api.isHidden(m.target)) continue; const name = m.metric || metric; const key = `${name}|${m.type}|${m.help}`; if (!seen.has(key)) seen.set(key, { metric: name, type: m.type, help: clip(m.help, 300), unit: m.unit || '' }); }
      const all = [...seen.values()].sort((a, b) => (a.metric < b.metric ? -1 : a.metric > b.metric ? 1 : 0)); const rows = all.slice(0, limit); return { count: rows.length, truncated: all.length > rows.length, metrics: rows };
    });

  return T;
}

module.exports = { tools };
