import { test } from 'node:test';
import assert from 'node:assert/strict';
import FollowUpPlugin, { minutesUntil } from '../../src/api/plugins/followup.js';

function plugin({ running = true } = {}) {
  const jobs = [];
  const agent = running ? { scheduler: { agenda: { schedule: async (when, name, data) => { jobs.push({ when, name, data }); } } } } : {};
  return { p: new FollowUpPlugin(agent), jobs };
}

test('batch schedules each valid task and reports invalid ones per item', async () => {
  const { p, jobs } = plugin();
  const r = await p.execute({ action: 'batch', tasks: [{ task: 'check job 1', inMinutes: 5 }, { task: '  ' }, { task: 'check job 2', inMinutes: 30 }], _context: { userId: 'u1' } });
  assert.equal(r.success, true);
  assert.equal(jobs.length, 2);
  assert.equal(jobs[0].data.userId, 'u1');
  assert.deepEqual(r.scheduled.map(x => x.success), [true, false, true]);
  assert.match(r.result, /2 of 3/);
});

test('batch with nothing scheduled is a failure so the promised check-back safety net still fires', async () => {
  const { p } = plugin({ running: false });
  const r = await p.execute({ action: 'batch', tasks: [{ task: 'check job 1' }] });
  assert.equal(r.success, false);
  assert.equal(r.scheduled[0].success, false);
});

test('batch rejects an empty or oversized list; schedule still works', async () => {
  const { p, jobs } = plugin();
  assert.equal((await p.execute({ action: 'batch', tasks: [] })).success, false);
  assert.equal((await p.execute({ action: 'batch', tasks: Array.from({ length: 11 }, (_, i) => ({ task: `t${i}` })) })).success, false);
  assert.equal(jobs.length, 0);
  const r = await p.execute({ action: 'schedule', task: 'check again', inMinutes: 5 });
  assert.equal(r.success, true);
  assert.equal((await p.execute({ action: 'nope' })).success, false);
});

test('minutesUntil converts an absolute time and refuses past, unparseable or >24h times', () => {
  const now = Date.parse('2026-12-16T10:00:00Z');
  assert.equal(minutesUntil('2026-12-16T11:30:00Z', now).minutes, 90);
  assert.match(minutesUntil('2026-12-16T09:00:00Z', now).error, /future/);
  assert.match(minutesUntil('not a date', now).error, /ISO 8601/);
  assert.match(minutesUntil('2026-12-18T10:00:00Z', now).error, /24 hours/);
});

test('schedule with at runs at that time and takes precedence over inMinutes', async () => {
  const { p, jobs } = plugin();
  const at = new Date(Date.now() + 120 * 60000).toISOString();
  const r = await p.execute({ action: 'schedule', task: 'check the build', at, inMinutes: 5 });
  assert.equal(r.success, true);
  const delta = (jobs[0].when.getTime() - Date.now()) / 60000;
  assert.ok(delta > 118 && delta <= 120, `scheduled ~120 min ahead, got ${delta}`);
});

test('schedule with a past at schedules nothing', async () => {
  const { p, jobs } = plugin();
  const r = await p.execute({ action: 'schedule', task: 'x', at: '2000-01-01T00:00:00Z' });
  assert.equal(r.success, false);
  assert.equal(jobs.length, 0);
});

test('batch items can carry at; a bad one fails alone', async () => {
  const { p, jobs } = plugin();
  const at = new Date(Date.now() + 60 * 60000).toISOString();
  const r = await p.execute({ action: 'batch', tasks: [{ task: 'a', at }, { task: 'b', at: 'garbage' }] });
  assert.equal(jobs.length, 1);
  assert.equal(r.scheduled[1].success, false);
});
