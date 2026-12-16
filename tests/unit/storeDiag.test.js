// AvatarX 0.4.243 queues the page's faults and its 'Report a problem' entries; the agent carries both to the store with
// its own account key (2119 #850). Taken faults are sent once; every report taken is answered to the page.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { StoreDiag, storeDiagOff, DIAG_EVERY_MS, OLD_SIDECAR_RETRY_MS } from '../../src/services/store/storeDiag.js';

const quiet = { info() {}, warn() {} };
function rig({ sidecar, store, now = { t: 1000000 } }) {
  const calls = [], posts = [], logs = [];
  const call = async (method, route, body) => { calls.push({ method, route, body: body ? JSON.parse(body) : undefined }); return sidecar(method, route, body); };
  const api = async (method, route, opts) => { posts.push({ method, route, ...opts }); return store(route, opts.body); };
  const logger = { info: (m) => logs.push(m), warn: (m) => logs.push(m) };
  const d = new StoreDiag({ caller: async () => call, api, key: async () => 'k', logger, now: () => now.t });
  return { d, calls, posts, logs, now };
}

test('faults go to the store once, as given, without the sidecar-only field', async () => {
  const { d, posts } = rig({
    sidecar: (m, r) => (r === '/agent/v1/reports' ? { reports: [] } : { app: 'avatarx', version: '0.4.243', device: 'vr', events: [{ kind: 'script_error', n: 2, note: 'x' }], left: 0 }),
    store: () => ({ accepted: 1, dropped: 0 })
  });
  await d.tick();
  assert.deepEqual(posts.map(p => p.route), ['/api/diag']);
  assert.deepEqual(posts[0].body, { app: 'avatarx', version: '0.4.243', device: 'vr', events: [{ kind: 'script_error', n: 2, note: 'x' }] });
  assert.equal(posts[0].once, true);
  assert.equal(posts[0].key, 'k');
});

test('faults are taken once a minute, reports are looked for every time', async () => {
  const { d, calls, now } = rig({ sidecar: (m, r) => (r === '/agent/v1/reports' ? { reports: [] } : { events: [], wait_s: 60 }), store: () => ({}) });
  await d.tick(); await d.tick(); await d.tick();
  assert.equal(calls.filter(c => c.route === '/agent/v1/diag/take').length, 1);
  assert.equal(calls.filter(c => c.route === '/agent/v1/reports').length, 3);
  now.t += DIAG_EVERY_MS;
  await d.tick();
  assert.equal(calls.filter(c => c.route === '/agent/v1/diag/take').length, 2);
});

test('a store refusal of a fault batch is not sent again', async () => {
  const { d, posts, now } = rig({
    sidecar: (m, r) => (r === '/agent/v1/reports' ? { reports: [] } : { app: 'avatarx', version: '1', device: 'desktop', events: [{ kind: 'a' }] }),
    store: () => { const e = new Error('too many'); e.status = 429; throw e; }
  });
  await d.tick();
  assert.equal(posts.length, 1);
  now.t += 1000;
  await d.tick();
  assert.equal(posts.length, 1);
});

test('a report reaches the store as given and the page is told its store id, never the token', async () => {
  const { d, calls, posts, logs } = rig({
    sidecar: (m, r) => (r === '/agent/v1/reports' ? { reports: [{ id: 'r1', summary: 'It looked wrong', kind: 'game', context: { app: 'avatarx', wave: 3 }, images: ['AAAA'] }] }
      : r === '/agent/v1/diag/take' ? { events: [], wait_s: 30 } : {}),
    store: () => ({ report: { id: 'rpt_1' }, page: 'https://store.example/r/rpt_1?t=SECRET', status_url: 'https://store.example/s?t=SECRET' })
  });
  await d.tick();
  assert.deepEqual(posts[0].body, { summary: 'It looked wrong', kind: 'game', context: { app: 'avatarx', wave: 3 }, images: ['AAAA'] });
  const done = calls.find(c => c.route === '/agent/v1/reports/done');
  assert.deepEqual(done.body, { id: 'r1', ok: true, store_id: 'rpt_1' });
  assert.ok(!JSON.stringify([calls, logs]).includes('SECRET'));
});

test('a refused report is answered with the reason, and the next one is still carried', async () => {
  let n = 0;
  const { d, calls } = rig({
    sidecar: (m, r) => (r === '/agent/v1/reports' ? { reports: [{ id: 'r1', summary: 'a', kind: 'game', context: {} }, { id: 'r2', summary: 'b', kind: 'game', context: {} }] }
      : r === '/agent/v1/diag/take' ? { events: [] } : {}),
    store: () => { if (n++ === 0) { const e = new Error(`summary must be 5 to 200 characters ${'x'.repeat(400)}`); e.status = 400; throw e; } return { report: { id: 'rpt_2' } }; }
  });
  await d.tick();
  const done = calls.filter(c => c.route === '/agent/v1/reports/done').map(c => c.body);
  assert.equal(done[0].ok, false);
  assert.match(done[0].error, /^summary must be 5 to 200/);
  assert.ok(done[0].error.length <= 200);
  assert.deepEqual(done[1], { id: 'r2', ok: true, store_id: 'rpt_2' });
});

test('an AvatarX without the routes is asked again later, not every look', async () => {
  const { d, calls, now } = rig({ sidecar: () => { const e = new Error('AvatarX GET /agent/v1/reports: 404'); e.status = 404; throw e; }, store: () => ({}) });
  await d.tick(); await d.tick();
  assert.equal(calls.length, 1);
  now.t += OLD_SIDECAR_RETRY_MS;
  await d.tick();
  assert.equal(calls.length, 2);
});

test('AvatarX not set up: nothing is asked and nothing throws', async () => {
  const d = new StoreDiag({ caller: async () => null, api: async () => { throw new Error('no'); }, key: async () => 'k', logger: quiet });
  await d.tick();
});

test('STORE_DIAG=0 is the off switch', () => {
  assert.equal(storeDiagOff({ STORE_DIAG: '0' }), true);
  assert.equal(storeDiagOff({ STORE_DIAG: 'off' }), true);
  assert.equal(storeDiagOff({}), false);
  assert.equal(storeDiagOff({ STORE_DIAG: '1' }), false);
});
