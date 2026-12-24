'use strict';
// node --test test/  - the selector rewriter + AST verification (no network)
const test = require('node:test');
const assert = require('node:assert');
const { rewrite, words, inspect, verifyAst } = require('../src/services/promql');
const M = ['job!="x"'];
const CASES = [
  ['up', 'up{job!="x"}'],
  ['up{}', 'up{job!="x"}'],
  ['up{a="b"}', 'up{a="b",job!="x"}'],
  ['up{a="b",}', 'up{a="b",job!="x"}'],
  ['{__name__=~"qa_.*"}', '{__name__=~"qa_.*",job!="x"}'],
  ['{"my.metric", a="b"}', '{"my.metric", a="b",job!="x"}'],
  ['sum by (job) (rate(up{job="a"}[5m] offset 1m)) / on(job) group_left count(foo:bar)', 'sum by (job) (rate(up{job="a",job!="x"}[5m] offset 1m)) / on(job) group_left count(foo:bar{job!="x"})'],
  ['max_over_time(qa_queue_depth[10m:1m]) + scalar(up)', 'max_over_time(qa_queue_depth{job!="x"}[10m:1m]) + scalar(up{job!="x"})'],
  ['sum without(a) (x)', 'sum without(a) (x{job!="x"})'],
  ['sum(x)by(job)', 'sum(x{job!="x"})by(job)'],
  ['a and b unless c', 'a{job!="x"} and b{job!="x"} unless c{job!="x"}'],
  ['topk(3, up) > inf', 'topk(3, up{job!="x"}) > inf'],
  ['x @ start()', 'x{job!="x"} @ start()'],
  ['up # comment {with braces}\n+ 1', 'up{job!="x"} # comment {with braces}\n+ 1'],
  ['label_replace(up,"x","$1","job","(.*)")', 'label_replace(up{job!="x"},"x","$1","job","(.*)")'],
  ['count_values("job", up)', 'count_values("job", up{job!="x"})'],
];
for (const [q, want] of CASES) test(`rewrite: ${q.replace(/\n/g, ' ').slice(0, 60)}`, () => assert.strictEqual(rewrite(q, M), want));

test('no matchers: the query is untouched', () => assert.strictEqual(rewrite('sum(up)', []), 'sum(up)'));
test('several matchers are all added', () => assert.strictEqual(rewrite('up', ['job!="x"', 'team!="f"']), 'up{job!="x",team!="f"}'));
test('words lists identifiers and strings (to refuse hidden label names)', () => { const w = words('sum by (customer_email) (up{a="b"})'); assert.ok(w.includes('customer_email') && w.includes('b')); });
test('a string with braces is not a selector', () => assert.strictEqual(rewrite('label_replace(up, "dst", "{x}", "job", "(.*)")', M), 'label_replace(up{job!="x"}, "dst", "{x}", "job", "(.*)")'));
test('unterminated string is refused', () => assert.throws(() => rewrite('up{a="b}', M), /unterminated|unbalanced/));
test('unbalanced braces are refused', () => assert.throws(() => rewrite('up{a="b"', M), /unbalanced/));

const sel = (extra = []) => ({ type: 'vectorSelector', matchers: [{ name: '__name__', type: '=', value: 'up' }, ...extra] });
test('verifyAst: every selector must carry every hide matcher', () => {
  const H = [{ name: 'job', type: '!=', value: 'x' }];
  assert.ok(verifyAst(inspect({ type: 'binaryExpr', lhs: sel(H), rhs: { type: 'call', args: [{ type: 'matrixSelector', range: 5, matchers: H }] } }), H));
  assert.ok(!verifyAst(inspect({ type: 'binaryExpr', lhs: sel(H), rhs: sel() }), H));
  assert.ok(!verifyAst(inspect({ type: 'vectorSelector', matchers: [{ name: 'job', type: '=', value: 'x' }] }), H));
});
test('inspect: range, subquery step, dynamic durations and node count', () => {
  const i = inspect({ type: 'call', args: [{ type: 'subquery', range: 3600000, step: 60000, expr: sel() }, { type: 'matrixSelector', range: 7200000, matchers: [] }] });
  assert.strictEqual(i.maxRangeMs, 7200000); assert.strictEqual(i.minSubStepMs, 60000); assert.ok(!i.dyn); assert.strictEqual(i.selectors.length, 2);
  assert.ok(inspect({ type: 'matrixSelector', rangeExpr: { x: 1 }, range: 1, matchers: [] }).dyn);
});
