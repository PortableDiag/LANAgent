import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BaseProvider } from '../../src/providers/BaseProvider.js';

test('activate after deactivate restarts the token-usage flush timer', () => {
  const p = new BaseProvider('pat-test', { queueFlushInterval: 60000 });
  p.flushTokenUsageQueue = async () => {};
  assert.ok(p._flushTimer);
  p.deactivate();
  assert.equal(p._flushTimer, null);
  p.activate();
  assert.ok(p._flushTimer, 'timer is back after reactivation');
  const t = p._flushTimer;
  p.activate();
  assert.equal(p._flushTimer, t, 'a second activate does not stack timers');
  p.deactivate();
});
