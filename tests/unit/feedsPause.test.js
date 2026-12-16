import assert from 'node:assert/strict';
import test from 'node:test';
import FeedsPlugin from '../../src/api/plugins/feeds.js';
import WebWatch from '../../src/models/WebWatch.js';

const plugin = () => new FeedsPlugin({ providerManager: null });

function fakeWatch(fields = {}) {
  return { _id: 'f1', kind: 'feed', name: 'Example Blog', url: 'https://blog.example/feed', active: true,
    intervalMin: 60, seen: ['a'], saved: 0, async save() { this.saved++; return this; }, ...fields };
}

async function withWatch(w, fn) {
  const orig = WebWatch.findOne;
  WebWatch.findOne = async () => w;
  try { return await fn(); } finally { WebWatch.findOne = orig; }
}

test('pause clears active and keeps interval and seen items', async () => {
  const w = fakeWatch();
  const r = await withWatch(w, () => plugin().execute({ action: 'pause', url: w.url }));
  assert.equal(r.success, true);
  assert.equal(w.active, false);
  assert.equal(w.intervalMin, 60);
  assert.deepEqual(w.seen, ['a']);
  assert.equal(w.saved, 1);
  assert.match(r.result, /Paused Example Blog/);
});

test('pause on an already-paused feed does not write', async () => {
  const w = fakeWatch({ active: false });
  const r = await withWatch(w, () => plugin().execute({ action: 'pause', url: w.url }));
  assert.equal(w.saved, 0);
  assert.match(r.result, /already paused/);
});

test('resume sets active and keeps the interval unless one is given', async () => {
  const w = fakeWatch({ active: false });
  let r = await withWatch(w, () => plugin().execute({ action: 'resume', url: w.url }));
  assert.equal(w.active, true);
  assert.equal(w.intervalMin, 60);
  w.active = false;
  r = await withWatch(w, () => plugin().execute({ action: 'resume', url: w.url, interval: 120 }));
  assert.equal(w.intervalMin, 120);
  assert.match(r.result, /every 120 min/);
});
