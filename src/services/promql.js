'use strict';
/**
 * PromQL selector rewriting for the operator hide-list. Prometheus has no roles: ANY PromQL can read ANY series. The only way to keep hidden series out of aggregations
 * (sum(up) must not count a hidden job) is to add the hide matchers to EVERY vector / matrix selector of the query BEFORE Prometheus runs it (the prom-label-proxy approach).
 *
 * rewrite(query, matchers) is a small tokenizer, NOT a trust anchor: the caller must verify the rewritten query with Prometheus' own parser (GET /api/v1/parse_query) and
 * accept it only when every selector of the AST carries every hide matcher (verifyAst). A tokenizer mistake therefore fails closed (422), never leaks.
 */
const KEYWORDS = new Set(['and', 'or', 'unless', 'bool', 'offset', 'atan2', 'inf', 'nan', 'anchored', 'smoothed', 'by', 'without', 'on', 'ignoring', 'group_left', 'group_right']);
const LABEL_LIST_KW = new Set(['by', 'without', 'on', 'ignoring', 'group_left', 'group_right']);
const bad = (m) => Object.assign(new Error(m), { code: 'validation_error', statusCode: 422 });

/** -> [{t:'id'|'str'|'num'|'op', v, s, e}] (s/e = offsets). Comments and white space are dropped. */
function tokenize(q) {
  const out = []; let i = 0; const n = q.length;
  while (i < n) {
    const c = q[i];
    if (/\s/.test(c)) { i++; continue; }
    if (c === '#') { while (i < n && q[i] !== '\n') i++; continue; }
    if (c === '"' || c === "'" || c === '`') {
      let j = i + 1; while (j < n && q[j] !== c) { if (q[j] === '\\' && c !== '`') j++; j++; }
      if (j >= n) throw bad('unterminated string in the query');
      out.push({ t: 'str', v: q.slice(i + 1, j), s: i, e: j + 1 }); i = j + 1; continue;
    }
    if (c === '[') { const j = q.indexOf(']', i); if (j < 0) throw bad('unterminated [ in the query'); out.push({ t: 'br', v: q.slice(i, j + 1), s: i, e: j + 1 }); i = j + 1; continue; }
    if (/[A-Za-z_:]/.test(c)) { let j = i + 1; while (j < n && /[A-Za-z0-9_:]/.test(q[j])) j++; out.push({ t: 'id', v: q.slice(i, j), s: i, e: j }); i = j; continue; }
    if (/[0-9]/.test(c) || (c === '.' && /[0-9]/.test(q[i + 1] || ''))) {
      let j = i + 1; while (j < n && (/[0-9A-Za-z_.]/.test(q[j]) || ((q[j] === '+' || q[j] === '-') && /[eE]/.test(q[j - 1]) && !/^0[xX]/.test(q.slice(i, j))))) j++;
      out.push({ t: 'num', v: q.slice(i, j), s: i, e: j }); i = j; continue;
    }
    out.push({ t: 'op', v: c, s: i, e: i + 1 }); i++;
  }
  return out;
}

/** every string / identifier of the query (to refuse hidden label names) */
function words(q) { return tokenize(q).filter((x) => x.t === 'id' || x.t === 'str').map((x) => x.v); }

/** add the hide matchers (array of 'label!="v"' text) to every selector. Returns the new query text. */
function rewrite(q, matchers) {
  if (!matchers.length) return q;
  const toks = tokenize(q); const inserts = []; // [{at, text}]
  const extra = matchers.join(',');
  for (let k = 0; k < toks.length; k++) {
    const x = toks[k]; const nx = toks[k + 1];
    if (x.t === 'op' && x.v === '{') {
      let depth = 1; let j = k + 1; while (j < toks.length && depth) { if (toks[j].t === 'op' && toks[j].v === '{') depth++; if (toks[j].t === 'op' && toks[j].v === '}') depth--; j++; }
      if (depth) throw bad('unbalanced braces in the query');
      const close = toks[j - 1]; const before = toks[j - 2];
      inserts.push({ at: close.s, text: (before && before.t === 'op' && (before.v === '{' || before.v === ',') ? '' : ',') + extra });
      k = j - 1; continue;
    }
    if (x.t !== 'id') continue;
    const low = x.v.toLowerCase();
    if (nx && nx.t === 'op' && nx.v === '(') {
      if (LABEL_LIST_KW.has(low)) { let depth = 0; let j = k + 1; for (; j < toks.length; j++) { if (toks[j].t === 'op' && toks[j].v === '(') depth++; if (toks[j].t === 'op' && toks[j].v === ')') { depth--; if (!depth) break; } } k = j; }
      continue; // a function call
    }
    if (KEYWORDS.has(low)) continue;
    if (nx && nx.t === 'id' && (nx.v.toLowerCase() === 'by' || nx.v.toLowerCase() === 'without')) continue; // aggregation operator: sum by (...) (expr)
    if (nx && nx.t === 'op' && nx.v === '{') { // name{...}: the {...} branch above adds to it
      continue;
    }
    inserts.push({ at: x.e, text: `{${extra}}` }); // bare metric name
  }
  let out = q; inserts.sort((a, b) => b.at - a.at);
  for (const ins of inserts) out = out.slice(0, ins.at) + ins.text + out.slice(ins.at);
  return out;
}

/** walk a Prometheus parse_query AST; returns {selectors, nodes, maxRangeMs, minSubStepMs, dyn} */
function inspect(ast) {
  const r = { selectors: [], nodes: 0, maxRangeMs: 0, minSubStepMs: Infinity, dyn: false };
  (function walk(n) {
    if (Array.isArray(n)) { n.forEach(walk); return; }
    if (!n || typeof n !== 'object') return;
    r.nodes++;
    if (n.type === 'vectorSelector' || n.type === 'matrixSelector') r.selectors.push(n.matchers || []);
    if (n.type === 'matrixSelector' || n.type === 'subquery') { if (Number(n.range) > r.maxRangeMs) r.maxRangeMs = Number(n.range); }
    if (n.type === 'subquery' && Number(n.step) > 0 && Number(n.step) < r.minSubStepMs) r.minSubStepMs = Number(n.step);
    if ((n.rangeExpr || n.stepExpr || n.offsetExpr)) r.dyn = true;
    for (const k of Object.keys(n)) if (n[k] && typeof n[k] === 'object') walk(n[k]);
  })(ast);
  return r;
}

/** every selector must contain every hide matcher {name,type,value} */
function verifyAst(info, hide) {
  if (!info.selectors.length) return true;
  return info.selectors.every((ms) => hide.every((h) => ms.some((m) => m.name === h.name && m.type === h.type && m.value === h.value)));
}

module.exports = { tokenize, words, rewrite, inspect, verifyAst, KEYWORDS };
