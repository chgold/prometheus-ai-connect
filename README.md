# Prometheus AI Connect (2.0.0)

Servio sidecar that lets an AI agent (goldnat, Claude, ChatGPT ...) **read** a self-hosted [Prometheus](https://github.com/prometheus/prometheus) (v3.x) through its HTTP API (`/api/v1`).
Free core = **13 read-only tools** (`prometheus.*`): server info, my profile (limits and hide-list counts), runtime info, instant query, range query, series, label names, label values, jobs, targets, rules, alerts and metric metadata.
Deleting series, snapshots, reload / quit, silences, rule files and every other change belong to the Pro package (user confirmation needed there). There is no write path in this client.

## Security
- Inbound: OAuth 2 + PKCE and a scope check (servio-sidecar-kit 1.2.0), per-user rate limit, binds `127.0.0.1` (put a TLS reverse proxy in front).
- Upstream: **GET only**, 14 allow-listed paths, final URL re-checked, redirects refused, answers size-capped. The optional login is kept in memory and sent only as the Basic header to `PROMETHEUS_URL`. No tool takes a URL, so there is no outbound fetch of caller-supplied addresses.
- **Isolation (verified live): Prometheus has no roles.** Every login can run any PromQL over every series, also inside aggregates. The sidecar enforces an operator hide-list itself:
  - `PROMETHEUS_HIDDEN_JOBS=a,b` - series, targets, alerts, rules and metadata of these jobs are invisible. Prometheus' own pool metrics name every job in `scrape_job` / `scrape_pool` / `config`; those labels are covered too.
  - `PROMETHEUS_HIDDEN_PAIRS=team=finance` - series carrying the label value are invisible.
  - `PROMETHEUS_HIDDEN_LABELS=customer_email` - the label's values are removed from every answer and queries that mention the name are refused.
  - Every selector of every PromQL query and `match[]` selector is rewritten with the hide matchers, the rewritten query is verified with Prometheus' own parser (`/api/v1/parse_query`: every selector must carry every matcher, otherwise the query is refused - fail closed), then results are filtered and stripped.
- **Cost caps** (operator tunable): window 24 h (`PROMETHEUS_MAX_RANGE_HOURS`), step 15 s (`PROMETHEUS_MIN_STEP_SECONDS`), 1000 points per series (`PROMETHEUS_MAX_POINTS`), 200 series (`PROMETHEUS_MAX_SERIES`), query timeout 10 s (`PROMETHEUS_QUERY_TIMEOUT_SECONDS`), range selectors / subqueries longer than the window and queries over 400 nodes are refused.
- Never returned: `/status/config`, `/status/flags`, `/status/tsdb` (these show every job, target address, file path and the cardinality of every metric), scrape URLs, discovered labels, dropped targets, rule file paths, working directory and host name, exemplars, the admin API (`delete_series`, `snapshot`, `clean_tombstones`), lifecycle (`/-/reload`, `/-/quit`), remote read / write.
- Give the sidecar its own Prometheus login if Prometheus runs with `--web.config.file` (rotate it independently).

## Run
```
PROMETHEUS_URL=http://127.0.0.1:9090 [PROMETHEUS_USERNAME=service PROMETHEUS_PASSWORD=...] [PROMETHEUS_HIDDEN_JOBS=payroll PROMETHEUS_HIDDEN_PAIRS=team=finance PROMETHEUS_HIDDEN_LABELS=customer_email] SERVIO_PUBLIC_URL=https://your-host/sidecars/prometheus-ai-connect SERVIO_USERS_FILE=users.json node src/index.js
```
Listens on `127.0.0.1:3274`. `npm test` runs the unit tests against a fake Prometheus.
