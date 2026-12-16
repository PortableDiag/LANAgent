import test from 'node:test';
import assert from 'node:assert/strict';
import MapsPlugin from '../../src/api/plugins/maps.js';

function createPlugin() {
  return new MapsPlugin(null);
}

test('geocodeBatch rejects non-array and oversized input', async () => {
  const plugin = createPlugin();

  assert.deepEqual(
    await plugin.geocodeBatch({ queries: 'Eiffel Tower' }),
    { success: false, error: 'queries must be an array' }
  );

  assert.deepEqual(
    await plugin.geocodeBatch({
      queries: Array.from({ length: 26 }, (_, i) => `place ${i}`)
    }),
    { success: false, error: 'queries may contain at most 25 items' }
  );
});

test('reverseBatch rejects non-array and oversized input', async () => {
  const plugin = createPlugin();

  assert.deepEqual(
    await plugin.reverseBatch({ points: {} }),
    { success: false, error: 'points must be an array' }
  );

  assert.deepEqual(
    await plugin.reverseBatch({
      points: Array.from({ length: 26 }, () => [0, 0])
    }),
    { success: false, error: 'points may contain at most 25 items' }
  );
});

test('empty batches return successful ordered result collections without network calls', async () => {
  const plugin = createPlugin();

  assert.deepEqual(await plugin.geocodeBatch({ queries: [] }), {
    success: true,
    results: [],
    result: 'Nothing to look up.'
  });

  assert.deepEqual(await plugin.reverseBatch({ points: [] }), {
    success: true,
    results: [],
    result: 'Nothing to look up.'
  });
});

test('batch commands are exposed and executable through the plugin API', async () => {
  const plugin = createPlugin();

  assert.ok(plugin.commands.some(command => command.command === 'geocodeBatch'));
  assert.ok(plugin.commands.some(command => command.command === 'reverseBatch'));

  assert.deepEqual(await plugin.execute({
    action: 'geocodeBatch',
    queries: []
  }), {
    success: true,
    results: [],
    result: 'Nothing to look up.'
  });

  assert.deepEqual(await plugin.execute({
    action: 'reverseBatch',
    points: []
  }), {
    success: true,
    results: [],
    result: 'Nothing to look up.'
  });
});

test('a batch keeps per-item failures and summarises every item for chat', async () => {
  const plugin = createPlugin();
  // Points with no coordinates fail inside osm.reverse() before any network call.
  const out = await plugin.reverseBatch({ points: [{}, ['x', 'y']] });
  assert.equal(out.success, true);
  assert.equal(out.results.length, 2);
  assert.ok(out.results.every((r, i) => r.success === false && r.index === i));
  assert.match(out.result, /^1\. .*failed — /m);
  assert.match(out.result, /^2\. x, y: failed — /m);
});

// ---- elevation (Open-Meteo) — axios.get stubbed, no network ----
import axios from 'axios';
import { elevation } from '../../src/services/webtools/osm.js';

async function withAxiosGet(impl, fn) {
  const orig = axios.get;
  axios.get = impl;
  try { return await fn(); } finally { axios.get = orig; }
}

test('elevation action: lat/lon returns metres, feet and a chat line', async () => {
  let calls = 0;
  await withAxiosGet(async (url, cfg) => {
    calls++;
    assert.equal(url, 'https://api.open-meteo.com/v1/elevation');
    assert.deepEqual(cfg.params, { latitude: 39.7392, longitude: -104.9903 });
    return { data: { elevation: [1609.0] } };
  }, async () => {
    const r = await createPlugin().execute({ action: 'elevation', lat: 39.7392, lon: -104.9903 });
    assert.equal(r.success, true, r.error);
    assert.equal(r.elevationM, 1609);
    assert.equal(r.elevationFt, 5279);
    assert.match(r.result, /1609 m \(5279 ft\) above sea level/);
    // second call within the cache window does not hit the API
    await createPlugin().execute({ action: 'elevation', lat: 39.73921, lon: -104.99031 });
  });
  assert.equal(calls, 1);
});

test('elevation: sea level 0 is a real value, a missing value is an error', async () => {
  await withAxiosGet(async () => ({ data: { elevation: [0] } }), async () => {
    assert.equal(await elevation(10.1234, 10.1234), 0);
  });
  await withAxiosGet(async () => ({ data: { elevation: [] } }), async () => {
    const r = await createPlugin().execute({ action: 'elevation', lat: 11.5, lon: 11.5 });
    assert.equal(r.success, false);
    assert.match(r.error, /no elevation data/);
  });
});

test('elevation rejects invalid coordinates before any request', async () => {
  let called = false;
  await withAxiosGet(async () => { called = true; return { data: {} }; }, async () => {
    const r = await createPlugin().execute({ action: 'elevation', lat: 95, lon: 0 });
    assert.equal(r.success, false);
    assert.match(r.error, /not valid coordinates/);
  });
  assert.equal(called, false);
});

test('routeBatch validates input, keeps per-route failures and asks for no steps by default', async () => {
  const plugin = createPlugin();
  assert.deepEqual(await plugin.routeBatch({ routes: 'x' }), { success: false, error: 'routes must be an array' });
  assert.deepEqual(
    await plugin.routeBatch({ routes: Array.from({ length: 11 }, () => ({ from: 'a', to: 'b' })) }),
    { success: false, error: 'routes may contain at most 10 items' }
  );

  const calls = [];
  const routeFn = async (from, to, opts) => {
    calls.push({ from, to, opts });
    if (to === 'nowhere') throw new Error('could not find "nowhere"');
    return { from: { name: `${from} St` }, to: { name: `${to} Ave` }, mode: 'car', distanceKm: 3.2, durationMin: 75, directions: [] };
  };
  const r = await plugin.routeBatch({ routes: [
    { from: 'Home', to: 'Work' },
    { origin: { lat: 1, lon: 2 }, destination: 'nowhere', mode: 'foot' },
    { from: 'Home' }
  ] }, { routeFn });

  assert.equal(r.success, true);
  assert.equal(calls.length, 2, 'an item without a destination never reaches the router');
  assert.equal(calls[0].opts.steps, false);
  assert.equal(calls[1].opts.mode, 'foot');
  assert.equal(r.results[0].success, true);
  assert.match(r.results[0].result, /Driving: 3\.2 km, about 1 h 15 min/);
  assert.equal(r.results[1].success, false);
  assert.equal(r.results[2].error, 'each route needs a from and a to');
  const lines = r.result.split('\n');
  assert.equal(lines.length, 3);
  assert.match(lines[0], /^1\. Home → Work: Driving/);
  assert.match(lines[1], /^2\. 1,2 → nowhere: failed — could not find/);

  await plugin.routeBatch({ routes: [{ from: 'a', to: 'b' }], directions: true }, { routeFn });
  assert.equal(calls.at(-1).opts.steps, true);
});
