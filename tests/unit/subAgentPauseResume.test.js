import { test } from 'node:test';
import assert from 'node:assert/strict';
import SubAgent from '../../src/models/SubAgent.js';

function make(status) {
  const doc = new SubAgent({ name: 'Pat agent', type: 'task', domain: 'test', status });
  doc.save = async function() { this._saved = (this._saved || 0) + 1; return this; };
  return doc;
}

test('pause records reason and previous status', async () => {
  const doc = make('running');
  assert.equal(await doc.pause('maintenance'), true);
  assert.equal(doc.status, 'paused');
  const h = doc.history.at(-1);
  assert.equal(h.event, 'paused');
  assert.deepEqual(h.details, { reason: 'maintenance', previousStatus: 'running' });
  assert.equal(doc._saved, 1);
});

test('pause on a paused agent is a no-op', async () => {
  const doc = make('paused');
  assert.equal(await doc.pause('x'), false);
  assert.equal(doc.history.length, 0);
  assert.equal(doc._saved, undefined);
});

test('resume always returns to idle so canRun is not blocked', async () => {
  const doc = make('running');
  await doc.pause();
  assert.equal(await doc.resume(), true);
  assert.equal(doc.status, 'idle');
  assert.equal(doc.history.at(-1).event, 'resumed');
});

test('resume on a non-paused agent is a no-op', async () => {
  const doc = make('idle');
  assert.equal(await doc.resume(), false);
  assert.equal(doc.status, 'idle');
});
