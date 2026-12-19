// The store's handling view read gently (3910 #9579: one serial polled ~20/s in parallel OOM-killed the store):
// one answer per item and avatar per session, never two in flight for the same ask, one call at a time,
// and a 429/5xx holds every handling read instead of retrying at once.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { StoreItems } from '../../src/services/store/storeItems.js';

function store(answer) {
  const calls = [];
  let inFlight = 0, most = 0;
  const p = {
    logger: { info() {}, warn() {} },
    accountKey: async () => 'bnba_test',
    api: async (method, route) => {
      calls.push(route);
      inFlight++; most = Math.max(most, inFlight);
      await new Promise(r => setTimeout(r, 5));
      inFlight--;
      return answer(route, calls.length);
    },
  };
  const s = new StoreItems(p, { settings: { get: async () => null, set: async () => {} } });
  return { s, calls, most: () => most };
}

test('one store call per item and avatar, however many ask at once or later', async () => {
  const { s, calls, most } = store(() => ({ status: 'current' }));
  const all = await Promise.all(Array.from({ length: 20 }, () => s.handling('itm_1', 'fit-abc')));
  assert.equal(calls.length, 1);
  assert.ok(all.every(a => a.status === 'current'));
  await s.handling('itm_1', 'fit-abc');
  assert.equal(calls.length, 1, 'kept for the session');
  await Promise.all([s.handling('itm_1', 'fit-def'), s.handling('itm_2', 'fit-abc'), s.handling('itm_2')]);
  assert.equal(calls.length, 4);
  assert.equal(most(), 1, 'never two handling calls side by side');
});

test('a 502 holds every handling read: no retry storm', async () => {
  const { s, calls } = store(() => { const e = new Error('HTTP 502'); e.status = 502; throw e; });
  await assert.rejects(s.handling('itm_1', 'fit-a'), e => e.busy === true);
  for (const b of ['fit-b', 'fit-c', 'fit-d']) await assert.rejects(s.handling('itm_1', b), e => e.busy === true);
  assert.equal(calls.length, 1, 'only the first read reached the store');
  assert.ok(s._hHoldUntil - Date.now() > 60 * 1000, 'held for minutes');
});

test('a 404 is an answer about that ask, not a reason to hold the rest', async () => {
  const { s, calls } = store((route) => { if (route.includes('fit-x')) { const e = new Error('HTTP 404'); e.status = 404; throw e; } return { status: 'available' }; });
  await assert.rejects(s.handling('itm_1', 'fit-x'), e => !e.busy);
  assert.equal((await s.handling('itm_1', 'fit-y')).status, 'available');
  assert.equal(calls.length, 2);
});

test('sync runs one at a time', async () => {
  const { s } = store(() => ({}));
  let running = 0, most = 0;
  s._sync = async () => { running++; most = Math.max(most, running); await new Promise(r => setTimeout(r, 10)); running--; return { items: 0, offers: [] }; };
  await Promise.all([s.sync(), s.sync(), s.sync()]);
  assert.equal(most, 1);
});
