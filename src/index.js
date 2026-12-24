'use strict';
/**
 * Prometheus AI Connect - Servio sidecar for Prometheus (metrics / monitoring), over its HTTP API (v3.x).
 *
 * 2.0.0 is a rewrite (Deep Research round 454, 2026-12-24). 1.x had no inbound auth (anyone who reached the port could run any PromQL - with no limit on range, step or series - and read the
 * configuration, the command line flags with file paths and the cardinality of every metric), listened on 0.0.0.0, passed the caller's query timeout and limit through, and returned raw upstream answers.
 * Prometheus has no roles, so the isolation is enforced here. Now:
 *   - inbound: OAuth 2 + PKCE, scope check, per-user rate limit, 127.0.0.1 bind (servio-sidecar-kit 1.2.0, vendored in src/lib);
 *   - upstream: src/services/promApi.js + promql.js - GET only to 14 allow-listed paths, final URL re-checked, timeouts, size caps, operator hide-list for jobs / label pairs / label names enforced
 *     by rewriting and verifying every selector, cost caps (range, step, points, series, timeout), the login in memory only;
 *   - core = 13 READ tools (src/tools.js). Write / admin tools (delete series, snapshot, reload): Pro.
 * Run: PROMETHEUS_URL=... [PROMETHEUS_USERNAME=... PROMETHEUS_PASSWORD=...] [PROMETHEUS_HIDDEN_JOBS=a,b PROMETHEUS_HIDDEN_PAIRS=team=finance PROMETHEUS_HIDDEN_LABELS=customer_email]
 *      SERVIO_PUBLIC_URL=https://... SERVIO_USERS_FILE=... node src/index.js   (listens on 127.0.0.1:${PORT:-3274})
 */
const express = require('express');
const { createServio, listen } = require('./lib/servio-sidecar-kit');
const { createClient } = require('./services/promApi');
const { tools } = require('./tools');

const PORT = 3274;

function createApp(opts = {}) {
  const api = opts.api || createClient(opts.upstreamEnv || process.env);
  const servio = createServio({
    slug: 'prometheus-ai-connect',
    name: 'Prometheus AI Connect',
    version: require('../package.json').version,
    description: 'Prometheus monitoring (PromQL queries with cost caps, series, labels, targets, rules, alerts, metadata) as read-only Servio tools with an operator hide-list',
    tools: tools(api),
    port: PORT,
    env: opts.env,
    dataDir: opts.dataDir,
    users: opts.users,
    clients: opts.clients,
    execute: async (tool, params) => tool.handler(params || {}),
  });
  return servio.mount(express(), express);
}

if (require.main === module) {
  listen(createApp(), { port: Number(process.env.PORT || PORT), label: 'Prometheus AI Connect' });
}

module.exports = { createApp };
