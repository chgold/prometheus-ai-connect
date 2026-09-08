const express = require('express');
const fetch = require('node-fetch');

/**
 * Prometheus sidecar over its HTTP API. Verified gotchas from prometheus.io docs:
 *  - AUTH: none by default (open on port 9090). We send optional HTTP Basic only
 *    when PROMETHEUS_USER/PASSWORD are set (for reverse-proxy deployments).
 *  - Base path /api/v1/. Envelope {status:"success"|"error", data, errorType,
 *    error}. A 200 HTTP status can STILL be status:"error" (e.g. bad PromQL that
 *    reached the handler) — we translate status!=="success" into a thrown error.
 *  - match[] is a REPEATABLE param (series/labels selectors). Timestamps are unix
 *    SECONDS (float), not ms. Sample values arrive as STRINGS ("1.5"/"NaN"/"Inf").
 *  - step is MANDATORY on query_range.
 *
 * Env:
 *   PROMETHEUS_BASE_URL   e.g. http://localhost:9090
 *   PROMETHEUS_USER + PROMETHEUS_PASSWORD  (optional HTTP Basic)
 */
function baseUrl() {
  const u = process.env.PROMETHEUS_BASE_URL;
  if (!u) throw new Error('PROMETHEUS_BASE_URL not set');
  return u.replace(/\/$/, '');
}
function authHeader() {
  const u = process.env.PROMETHEUS_USER, p = process.env.PROMETHEUS_PASSWORD;
  if (u && p) return 'Basic ' + Buffer.from(`${u}:${p}`).toString('base64');
  return null;
}

async function prom(path, params) {
  const headers = { Accept: 'application/json' };
  const a = authHeader();
  if (a) headers.Authorization = a;
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(params || {})) {
    if (v == null) continue;
    if (Array.isArray(v)) v.forEach((x) => qs.append(k, String(x)));
    else qs.append(k, String(v));
  }
  const s = qs.toString();
  const res = await fetch(`${baseUrl()}/api/v1${path}${s ? `?${s}` : ''}`, { headers });
  const text = await res.text();
  let json;
  try { json = JSON.parse(text); } catch (_e) {
    const err = new Error(text ? text.slice(0, 300) : `Prometheus ${res.status}`);
    err.statusCode = res.status; err.code = 'prometheus_error';
    throw err;
  }
  if (!res.ok || (json && json.status && json.status !== 'success')) {
    const err = new Error(json && json.error ? json.error : `Prometheus ${res.status}`);
    err.statusCode = res.ok ? 400 : res.status; err.code = json.errorType || 'prometheus_error';
    throw err;
  }
  return json.data;
}

const tools = [
  {
    name: 'prometheus.queryInstant',
    description: 'Run an instant PromQL query. Optional time (unix seconds or RFC3339).',
    input_schema: { type: 'object', required: ['query'], properties: { query: { type: 'string' }, time: { type: 'string' }, timeout: { type: 'string' }, limit: { type: 'integer' } } },
    required_scope: 'read',
    handler: (p) => prom('/query', { query: p.query, time: p.time, timeout: p.timeout, limit: p.limit }),
  },
  {
    name: 'prometheus.queryRange',
    description: 'Run a range PromQL query. start, end, step (e.g. 15s) all required.',
    input_schema: { type: 'object', required: ['query', 'start', 'end', 'step'], properties: { query: { type: 'string' }, start: { type: 'string' }, end: { type: 'string' }, step: { type: 'string' }, timeout: { type: 'string' } } },
    required_scope: 'read',
    handler: (p) => prom('/query_range', { query: p.query, start: p.start, end: p.end, step: p.step, timeout: p.timeout }),
  },
  {
    name: 'prometheus.getSeries',
    description: 'Find series by selector(s). match is a string or array of selectors. Optional start/end.',
    input_schema: { type: 'object', required: ['match'], properties: { match: {}, start: { type: 'string' }, end: { type: 'string' }, limit: { type: 'integer' } } },
    required_scope: 'read',
    handler: (p) => prom('/series', { 'match[]': Array.isArray(p.match) ? p.match : [p.match], start: p.start, end: p.end, limit: p.limit }),
  },
  {
    name: 'prometheus.getLabels',
    description: 'List label names. Optional match (selectors), start, end.',
    input_schema: { type: 'object', properties: { match: {}, start: { type: 'string' }, end: { type: 'string' } } },
    required_scope: 'read',
    handler: (p) => prom('/labels', { 'match[]': p.match ? (Array.isArray(p.match) ? p.match : [p.match]) : undefined, start: p.start, end: p.end }),
  },
  {
    name: 'prometheus.getLabelValues',
    description: 'List values for a label name. Optional match, start, end.',
    input_schema: { type: 'object', required: ['name'], properties: { name: { type: 'string' }, match: {}, start: { type: 'string' }, end: { type: 'string' } } },
    required_scope: 'read',
    handler: (p) => prom(`/label/${encodeURIComponent(p.name)}/values`, { 'match[]': p.match ? (Array.isArray(p.match) ? p.match : [p.match]) : undefined, start: p.start, end: p.end }),
  },
  {
    name: 'prometheus.getTargets',
    description: 'List scrape targets. Optional state (active|dropped|any), scrapePool.',
    input_schema: { type: 'object', properties: { state: { type: 'string' }, scrapePool: { type: 'string' } } },
    required_scope: 'read',
    handler: (p) => prom('/targets', { state: p.state, scrapePool: p.scrapePool }),
  },
  {
    name: 'prometheus.getRules',
    description: 'List alerting/recording rules. Optional type (alert|record).',
    input_schema: { type: 'object', properties: { type: { type: 'string' } } },
    required_scope: 'read',
    handler: (p) => prom('/rules', { type: p.type }),
  },
  {
    name: 'prometheus.getAlerts',
    description: 'List active alerts.',
    input_schema: { type: 'object', properties: {} },
    required_scope: 'read',
    handler: () => prom('/alerts'),
  },
  {
    name: 'prometheus.getMetricMetadata',
    description: 'Get metric metadata. Optional metric, limit.',
    input_schema: { type: 'object', properties: { metric: { type: 'string' }, limit: { type: 'integer' } } },
    required_scope: 'read',
    handler: (p) => prom('/metadata', { metric: p.metric, limit: p.limit }),
  },
  {
    name: 'prometheus.getStatusConfig',
    description: 'Get the current prometheus.yml config.',
    input_schema: { type: 'object', properties: {} },
    required_scope: 'read',
    handler: () => prom('/status/config'),
  },
  {
    name: 'prometheus.getStatusFlags',
    description: 'Get the command-line flags in effect.',
    input_schema: { type: 'object', properties: {} },
    required_scope: 'read',
    handler: () => prom('/status/flags'),
  },
  {
    name: 'prometheus.getRuntimeInfo',
    description: 'Get runtime info (start time, reload status, goroutines).',
    input_schema: { type: 'object', properties: {} },
    required_scope: 'read',
    handler: () => prom('/status/runtimeinfo'),
  },
  {
    name: 'prometheus.getBuildInfo',
    description: 'Get build info (version, revision, go version).',
    input_schema: { type: 'object', properties: {} },
    required_scope: 'read',
    handler: () => prom('/status/buildinfo'),
  },
  {
    name: 'prometheus.getTSDBStatus',
    description: 'Get TSDB head stats (series counts, cardinality).',
    input_schema: { type: 'object', properties: {} },
    required_scope: 'read',
    handler: () => prom('/status/tsdb'),
  },
];

function loadPro() {
  try {
    const Pro = require('prometheus-ai-connect-pro');
    return typeof Pro === 'function' ? Pro({ prom }) : (Array.isArray(Pro) ? Pro : []);
  } catch (_e) { return []; }
}

function buildManifest(all) {
  return {
    protocol: 'servio/1.0',
    plugin: { slug: 'prometheus-ai-connect', name: 'Prometheus AI Connect', version: require('../package.json').version },
    tools: all.map((t) => ({ name: t.name, description: t.description, input_schema: t.input_schema, required_scope: t.required_scope })),
  };
}

function createApp() {
  const app = express();
  app.use(express.json({ limit: '2mb' }));
  const all = [...tools, ...loadPro()];
  const byName = Object.fromEntries(all.map((t) => [t.name, t]));
  app.get('/api/aiconnect-manifest', (req, res) => res.json(buildManifest(all)));
  app.post('/api/aiconnect-tools/:name', async (req, res) => {
    const t = byName[req.params.name];
    if (!t) return res.status(404).json({ success: false, code: 'not_found', error: 'Tool not found' });
    try { res.json({ success: true, data: await t.handler(req.body || {}) }); }
    catch (err) { res.status(err.statusCode || 500).json({ success: false, code: err.code || 'error', error: err.message }); }
  });
  app.get('/health', (req, res) => res.json({ ok: true, tools: all.length }));
  return app;
}

if (require.main === module) {
  const port = Number(process.env.PORT || 3274);
  createApp().listen(port, '0.0.0.0', () => console.log(`Prometheus AI Connect on ${port}`));
}

module.exports = { createApp, prom, tools };
