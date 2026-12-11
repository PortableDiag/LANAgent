/**
 * The owner found goliath "slow as shit" while every hourly snapshot read healthy (2026-12-11). The performance
 * check reads cumulative stall counters (covering the whole hour), Jellyfin's reply time, and Jellyfin's own log.
 */
import test from 'node:test';
import assert from 'node:assert';
import { ServerMaintenanceAgent } from '../../src/services/subagents/ServerMaintenanceAgent.js';

function makeAgent(stdout, prevCounters) {
  const agentDoc = { name: 't', config: { domainConfig: {} }, state: { domainState: prevCounters ? { perfCounters: prevCounters } : {} }, save: async () => {} };
  const mainAgent = { apiManager: { executeAPI: async () => ({ success: true, data: { stdout } }) } };
  const a = new ServerMaintenanceAgent(mainAgent, agentDoc);
  a.sshConnectionId = 'root@host:22';
  return a;
}

const out = (o = {}) => [`T ${o.t ?? 7200}`, `P io ${o.io ?? 0}`, `P memory ${o.mem ?? 0}`, `S 975 ${o.swap ?? 100}`, `J ${o.j ?? '200 0.030'}`, `L ${o.l ?? '0 0 0'}`].join('\n');

test('an hour with 10% disk stalls, full swap paging, DB timeouts and a scan during playback: each is named', async () => {
  // 3600 s apart; io stalled 360 s (10%), memory 72 s (2%)
  const a = makeAgent(out({ io: 360e6, mem: 72e6, swap: 965, l: '2 3 1' }), { at: 3600, io: 0, memory: 0 });
  const r = await a.checkPerformance({});
  assert.equal(r.status, 'warning');
  assert.equal(r.data.ioStallPct, 10);
  assert.equal(r.data.memStallPct, 2);
  const all = r.issues.join(' | ');
  assert.match(all, /waited on disk 10% of the time over the last 60 min/);
  assert.match(all, /Swap 99% full and paging/);
  assert.match(all, /database timed out 2× in the last hour during a library scan/);
  assert.match(all, /library scan ran while someone was watching/);
  assert.doesNotMatch(all, /Memory stalls/); // 2% is under the 5% line
});

test('a quiet hour is ok; the first run has no baseline and makes no stall claim', async () => {
  let r = await makeAgent(out({ io: 10e6, mem: 1e6 }), { at: 3600, io: 0, memory: 0 }).checkPerformance({});
  assert.equal(r.status, 'ok');
  r = await makeAgent(out({ io: 999e9 }), null).checkPerformance({});
  assert.equal(r.data.ioStallPct, null);
  assert.equal(r.status, 'ok');
});

test('a slow or dead Jellyfin is reported', async () => {
  let r = await makeAgent(out({ j: '200 4.2' }), null).checkPerformance({});
  assert.match(r.issues.join(), /Jellyfin answered slowly \(4200 ms\)/);
  r = await makeAgent(out({ j: '000 15' }), null).checkPerformance({});
  assert.match(r.issues.join(), /Jellyfin answered with HTTP nothing/);
});
