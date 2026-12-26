import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import * as mod from '../../src/services/pluginDevelopment.js';

const Service = mod.PluginDevelopmentService || mod.default;
const proto = typeof Service === 'function' ? Service.prototype : Object.getPrototypeOf(Service);
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
after(() => setTimeout(() => process.exit(), 50).unref());

const make = (extract, areas = ['a', 'b', 'c']) => Object.assign(Object.create(proto), {
  config: { focusAreas: areas, excludeAPIs: [] },
  attempted: [],
  loadDeduplicationData: async () => ({ completed_apis: [], excluded_apis: [], attempted_apis: [] }),
  recordAttemptedAPI: async function (x) { this.attempted.push(x); },
  performWebSearch: async () => [{ title: 'x' }],
  extractAPIsFromSearchResults: extract,
  getStoredGitHubPluginIdeas: async () => [{ name: 'Stored Idea' }]
});

test('running out of time keeps the candidates already found', async () => {
  let n = 0;
  const s = make(async () => { if (n++) await wait(5000); return [{ name: 'First' }]; });
  const found = await s.searchForAPICandidates([], { totalMs: 150, areaMs: 100 });
  assert.ok(found.some((c) => c.name === 'First'));
});

test('a failure part-way keeps the candidates already found', async () => {
  const s = make(async () => [{ name: 'First' }]);
  s.recordAttemptedAPI = async () => { throw new Error('db down'); };
  let n = 0;
  s.extractAPIsFromSearchResults = async () => (n++ ? [] : [{ name: 'First' }]);
  assert.deepEqual((await s.searchForAPICandidates([], { totalMs: 2000, areaMs: 500 })).map((c) => c.name), ['First']);
});

test('slow areas still leave time for the stored ideas', async () => {
  const s = make(async (_r, area) => { await wait(60); return [{ name: `API ${area}` }]; }, [...'abcdefghij']);
  const names = (await s.searchForAPICandidates([], { totalMs: 300, areaMs: 100 })).map((c) => c.name);
  assert.ok(names.includes('Stored Idea'));
  assert.ok(names.length > 2 && names.length < 11);
});

test('the same API from two areas is returned once', async () => {
  const names = ['Bit.ly', 'Bitly', 'Resend'];
  const s = make(async () => [{ name: names.shift() }]);
  assert.deepEqual((await s.searchForAPICandidates([])).map((c) => c.name), ['Bit.ly', 'Resend', 'Stored Idea']);
});

test('the next check counts from the stored last run, not from boot', () => {
  const H = 3600 * 1000, now = Date.parse('2026-12-26T09:00:00Z');
  const s = Object.assign(Object.create(proto), { config: { checkIntervalHours: 24 } });
  s.lastCheckTime = null;
  assert.equal(s.msUntilNextCheck(now), 24 * H);
  s.lastCheckTime = new Date(now - 20 * H);
  assert.equal(s.msUntilNextCheck(now), 4 * H);
  s.lastCheckTime = new Date(now - 31 * H);
  assert.equal(s.msUntilNextCheck(now), Service.MIN_BOOT_DELAY_MS);
  s.lastCheckTime = new Date(now + 5 * H);
  assert.equal(s.msUntilNextCheck(now), 24 * H);
});

test('a failed plugin build is logged with its reason', () => {
  const d = mod.describeDevelopFailure;
  assert.equal(d({ success: false, reason: 'validation_failed', errors: ['Plugin lacks real API endpoint implementations'] }),
    'validation_failed: Plugin lacks real API endpoint implementations');
  assert.equal(d({ success: false, reason: 'pr_exists' }), 'pr_exists');
  assert.equal(d({ success: false, reason: 'error', error: 'boom' }), 'boom');
  assert.equal(d(undefined), 'no result');
});
