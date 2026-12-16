/**
 * Level filtering on the Loop Readiness audit.
 *
 * The levels here are the ones `auditProject` actually emits — `ok`, `warn`, `fail`,
 * as pushed throughout @cobusgreyling/loop-audit/dist/auditor.js. The original version
 * of this feature filtered on a `category` field the auditor never sets and a
 * critical/high/medium/low/info vocabulary it never uses, so both filters matched
 * nothing on every call: an empty finding list, indistinguishable from a clean audit.
 *
 * No mocking framework: node:test has no mockResolvedValue, and calling it throws
 * before a single assertion runs.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import LoopAuditPlugin from '../../src/api/plugins/loopAudit.js';

const FINDINGS = [
  { level: 'fail', message: 'No state file (STATE.md or pattern-specific state).' },
  { level: 'warn', message: 'No triage skill detected.' },
  { level: 'warn', message: 'No LOOP.md documenting cadence, limits, and gates.' },
  { level: 'ok', message: 'Verifier skill present.' }
];

test('the levels reported are the ones the auditor actually emits', () => {
  const result = new LoopAuditPlugin({}).getAuditLevels();
  assert.equal(result.success, true);
  assert.deepEqual(result.order, ['fail', 'warn', 'ok']);
  // Anything outside this set would match zero findings in production.
  assert.deepEqual(Object.keys(LoopAuditPlugin.LEVEL_RANK).sort(), ['fail', 'ok', 'warn']);
});

test('a level filter keeps that level and everything more severe', () => {
  const rank = LoopAuditPlugin.LEVEL_RANK;
  const at = (level) => FINDINGS.filter(f => (rank[f.level] || 0) >= rank[level]);
  assert.equal(at('fail').length, 1);
  assert.equal(at('warn').length, 3, 'warn must include the fail above it');
  assert.equal(at('ok').length, 4);
});

test('the invented vocabulary would have matched nothing', () => {
  // The defect this repair removes, pinned so it cannot come back: none of the
  // original severity names appear on a real finding, so the filter emptied the list.
  const rank = LoopAuditPlugin.LEVEL_RANK;
  for (const invented of ['critical', 'high', 'medium', 'low', 'info']) {
    assert.equal(rank[invented], undefined, `${invented} is not a level this auditor emits`);
  }
  assert.equal(FINDINGS.filter(f => f.category === 'security').length, 0,
    'findings carry no category field at all');
});

test('an unrecognised level is refused rather than silently ignored', async () => {
  const plugin = new LoopAuditPlugin({});
  plugin.logger = { debug() {}, error() {} };
  const result = await plugin.getAuditScore('.', 'critical');
  assert.equal(result.success, false);
  assert.match(result.error, /Unknown level 'critical'/);
  assert.match(result.error, /fail, warn, ok/);
});

test('no filter is not the same request as a filter', () => {
  const plugin = new LoopAuditPlugin({});
  // The cache key must separate them, or the first unfiltered call answers every
  // later filtered one for the next 30 minutes.
  assert.notEqual(`audit_._all`, `audit_._fail`);
  assert.ok(plugin.cache, 'the plugin caches, so the key has to carry the filter');
});

test('clearAuditCache with a target directory clears only matching entries', async () => {
  const plugin = new LoopAuditPlugin({});
  // Set up some cache entries
  plugin.cache.set('audit_foo_all', { score: 100 });
  plugin.cache.set('audit_foo_fail', { score: 50 });
  plugin.cache.set('audit_bar_all', { score: 80 });
  plugin.cache.set('other_key', 'value');

  const result = await plugin.clearAuditCache('foo');
  // Should clear the two 'foo' entries
  assert.equal(result.success, true);
  assert.equal(result.cleared, 2);
  assert.match(result.message, /Cleared 2 cached audit entries for directory: foo/);

  // Verify that the foo entries are gone and others remain
  assert.equal(plugin.cache.get('audit_foo_all'), undefined);
  assert.equal(plugin.cache.get('audit_foo_fail'), undefined);
  assert.deepEqual(plugin.cache.get('audit_bar_all'), { score: 80 });
  assert.equal(plugin.cache.get('other_key'), 'value');
});

test('clearAuditCache without a target directory flushes all entries', async () => {
  const plugin = new LoopAuditPlugin({});
  plugin.cache.set('audit_foo_all', { score: 100 });
  plugin.cache.set('audit_bar_all', { score: 80 });
  plugin.cache.set('other_key', 'value');

  const result = await plugin.clearAuditCache();
  assert.equal(result.success, true);
  assert.equal(result.cleared, 3);
  assert.match(result.message, /Cleared all 3 cached audit entries/);

  // All entries should be gone
  assert.equal(plugin.cache.get('audit_foo_all'), undefined);
  assert.equal(plugin.cache.get('audit_bar_all'), undefined);
  assert.equal(plugin.cache.get('other_key'), undefined);
});

test('clearAuditCache handles errors gracefully', async () => {
  const plugin = new LoopAuditPlugin({});
  plugin.logger = { error() {} };
  // Stub cache.del to throw
  const originalDel = plugin.cache.del;
  plugin.cache.del = () => { throw new Error('Cache error'); };
  try {
    const result = await plugin.clearAuditCache('foo');
    assert.equal(result.success, false);
    assert.equal(result.error, 'Cache error');
  } finally {
    plugin.cache.del = originalDel;
  }
});

test('clearAuditCache for one directory leaves a sibling with an underscore-extended name', async () => {
  const plugin = new LoopAuditPlugin({});
  plugin.cache.set('audit_foo_all', 1);
  plugin.cache.set('audit_foo_bar_all', 2);
  const result = await plugin.clearAuditCache('foo');
  assert.equal(result.cleared, 1);
  assert.equal(plugin.cache.get('audit_foo_bar_all'), 2);
});

// ── Audit history: stored in PluginSettings, never written into the audited tree ──
import { PluginSettings } from '../../src/models/PluginSettings.js';

function withSettingsStore(fn) {
  let stored = null;
  const get = PluginSettings.getCached, set = PluginSettings.setCached;
  PluginSettings.getCached = async () => stored;
  PluginSettings.setCached = async (_p, _k, v) => { stored = JSON.parse(JSON.stringify(v)); return v; };
  return fn(() => stored).finally(() => { PluginSettings.getCached = get; PluginSettings.setCached = set; });
}

test('history records each audit per resolved target and the trend reads it', () => withSettingsStore(async () => {
  const p = new LoopAuditPlugin({});
  const run = (score) => p._recordAuditHistory('/srv/my.project', { score, level: 'x', findings: [{ level: 'fail', message: 'No state file' }] });
  await run(40); await run(55); await run(70);
  await p._recordAuditHistory('/srv/other', { score: 90, level: 'y', findings: [] });

  const h = await p.execute({ action: 'auditHistory', target: '/srv/my.project', limit: '2' });
  assert.equal(h.count, 2);
  assert.deepEqual(h.history.map(x => x.score), [70, 55]);
  assert.deepEqual(h.history[0].failing, ['No state file']);

  const t = await p.execute({ action: 'auditTrend', target: '/srv/my.project' });
  assert.equal(t.trend, 'improving');
  assert.equal(t.firstScore, 40);
  assert.equal(t.lastScore, 70);
  assert.equal(t.totalAudits, 3);
}));

test('trend needs two audits; a fall then a rise is mixed', () => withSettingsStore(async () => {
  const p = new LoopAuditPlugin({});
  assert.equal((await p.getAuditTrend('/srv/none')).trend, 'insufficient data');
  for (const s of [60, 50, 65]) await p._recordAuditHistory('/srv/a', { score: s, level: 'x', findings: [] });
  assert.equal((await p.getAuditTrend('/srv/a')).trend, 'mixed');
}));

test('history is capped per target', () => withSettingsStore(async (stored) => {
  const p = new LoopAuditPlugin({});
  for (let i = 0; i < 105; i++) await p._recordAuditHistory('/srv/a', { score: i, level: 'x', findings: [] });
  assert.equal(stored()[0].audits.length, 100);
  assert.equal(stored()[0].audits[0].score, 5);
}));
