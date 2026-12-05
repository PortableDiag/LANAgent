// Store anatomy setting (2026-12-05): an owner who confirmed 18+ may set an avatar to "detailed" in a signed-in
// browser; the store then serves that account the detailed file at the same URLs, with nothing in it that says so.
// ALICE keeps it as a separate private model that is never worn, never in a role, and never anywhere others see.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import BotsAndBorgsPlugin, { PRIVATE_BODY, ownerChannel } from '../../src/api/plugins/botsandborgs.js';
import { PluginSettings } from '../../src/models/PluginSettings.js';
import { isPrivateModel, detailedModelId } from '../../src/services/store/assetLibrary.js';
import { avatars } from '../../src/services/avatar/liveAvatar.js';
import { standardBodyOnAvatarX, setDetailOnAvatarX, clearDetailOnAvatarX, adultViewOnAvatarX } from '../../src/services/avatar/avatarx.js';
import crypto from 'node:crypto';
import { encrypt } from '../../src/utils/encryption.js';

delete process.env.AVATARX_URL; // no real AvatarX from a test

function glb(json) {
  const body = Buffer.from(JSON.stringify(json));
  const head = Buffer.alloc(20);
  head.write('glTF', 0, 'latin1'); head.writeUInt32LE(2, 4); head.writeUInt32LE(20 + body.length, 8);
  head.writeUInt32LE(body.length, 12); head.write('JSON', 16, 'latin1');
  return Buffer.concat([head, body]);
}
const vrm = (name) => glb({ extensions: { VRMC_vrm: { meta: { name }, humanoid: { humanBones: { hips: {}, head: {} } }, expressions: { preset: { happy: {} } } } } });
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'bnb-anat-'));
const manifest = (p) => JSON.parse(fs.readFileSync(path.join(p.vrmRoot, 'manifest.json'), 'utf8'));

function plugin({ anatomy = { adult_confirmed: true, avatars: [] } } = {}) {
  const store = {};
  PluginSettings.getCached = async (_p, k) => store[k] ?? null;
  PluginSettings.setCached = async (_p, k, v) => { store[k] = v; };
  const p = new BotsAndBorgsPlugin({ agentModel: { activeVRMModel: 'store-vrm-aa-core' } });
  p.libraryRoot = tmp(); p.vrmRoot = tmp();
  fs.writeFileSync(path.join(p.vrmRoot, 'manifest.json'), '[]');
  p.productOf = async () => ({ title: 'Core — VRM Avatar', collection: '3d-avatars', variants: [{ id: 'vrm-aa-core' }, { id: 'vrm-aa-core-live30' }] });
  p.accountKey = async () => 'bnba_test';
  p.syncLiveClips = async () => null; p.syncLiveMedia = async () => []; p.syncLibrary = async () => []; p.takeNewPacks = async () => [];
  const calls = [];
  p.api = async (method, route) => {
    calls.push(route);
    if (route === '/api/account/anatomy') { if (anatomy instanceof Error) throw anatomy; return anatomy; }
    return {};
  };
  return { p, store, calls };
}
const err = (status) => Object.assign(new Error(`HTTP ${status}`), { status });

async function ownStandard(p, store) {
  // The standard Core, owned and worn, as a live pass.
  await p.replaceModel({ variant: 'vrm-aa-core', title: 'Core', kind: 'vrm', files: [], livePass: 'vrm-aa-core-live30' }, vrm('Core standard'));
  store.live = { passes: [{ slug: 'vrm-aa-core', variant: 'vrm-aa-core-live30', key: encrypt('bnbl_x'), vrmUrl: 'https://botsandborgs.com/api/live/vrm-aa-core/vrm', etag: '"std1"' }] };
}
const stdBytes = (p) => fs.readFileSync(path.join(p.libraryRoot, 'vrm-aa-core', 'vrm-aa-core.vrm'));

test('the store list: detailed products; a store without the route has none; any other failure is unknown', async () => {
  assert.deepEqual([...(await plugin({ anatomy: { avatars: [{ product: 'vrm-aa-core', anatomy: 'detailed' }, { product: 'vrm-b', anatomy: 'standard' }] } }).p.anatomyDetailed()).detailed], ['vrm-aa-core']);
  const none = await plugin({ anatomy: err(404) }).p.anatomyDetailed();
  assert.equal(none.ok, true); assert.equal(none.detailed.size, 0);
  assert.equal((await plugin({ anatomy: err(500) }).p.anatomyDetailed()).ok, false);
});

test('a detailed live file becomes the private copy; the standard model and the worn one are untouched', async () => {
  const { p, store } = plugin({ anatomy: { avatars: [{ product: 'vrm-aa-core', anatomy: 'detailed' }] } });
  await ownStandard(p, store);
  const before = stdBytes(p);
  const got = [];
  p.fetchLive = async (url, h) => { got.push(h['If-None-Match'] || null); return { status: 200, headers: { etag: '"det1"' }, data: vrm('Core detailed') }; };
  const r = await p.syncLive();
  assert.equal(r[0].status, 'updated'); assert.equal(r[0].detailed, true);
  const id = detailedModelId('vrm-aa-core');
  const entry = manifest(p).find(m => m.id === id);
  assert.equal(entry.private, true);
  assert.match(entry.name, /\(detailed\)$/);
  assert.ok(stdBytes(p).equals(before), 'the standard library file is not overwritten');
  assert.ok(manifest(p).find(m => m.id === 'store-vrm-aa-core' && !m.private), 'the standard gallery model stays, not private');
  assert.equal(p.agent.agentModel.activeVRMModel, 'store-vrm-aa-core', 'still wearing the standard one');
  const pass = (await p.livePasses())[0];
  assert.equal(pass.etag, '"std1"', 'the standard ETag is kept for when detailed is turned off');
  assert.equal(pass.detailedEtag, '"det1"');
  // Next check: the detailed copy asks with its own ETag.
  p._anatomy = null;
  p.fetchLive = async (url, h) => { got.push(h['If-None-Match'] || null); return { status: 304, headers: {} }; };
  assert.equal((await p.syncLive())[0].status, 'unchanged');
  assert.equal(got.at(-1), '"det1"');
});

test('anatomy unknown: no live model is fetched or installed (fails closed)', async () => {
  const { p, store } = plugin({ anatomy: err(503) });
  await ownStandard(p, store);
  let fetched = 0;
  p.fetchLive = async () => { fetched++; return { status: 200, headers: { etag: '"x"' }, data: vrm('maybe detailed') }; };
  const r = await p.syncLive();
  assert.equal(fetched, 0);
  assert.equal(r[0].status, 'error');
});

test('turned back to standard: the private copy leaves the gallery, the standard file updates as before', async () => {
  const { p, store } = plugin({ anatomy: { avatars: [{ product: 'vrm-aa-core', anatomy: 'detailed' }] } });
  await ownStandard(p, store);
  p.fetchLive = async () => ({ status: 200, headers: { etag: '"det1"' }, data: vrm('Core detailed') });
  await p.syncLive();
  assert.ok(manifest(p).some(m => m.id === detailedModelId('vrm-aa-core')));
  p._anatomy = null;
  p.api = async (m, route) => route === '/api/account/anatomy' ? { avatars: [{ product: 'vrm-aa-core', anatomy: 'standard' }] } : {};
  p.fetchLive = async () => ({ status: 200, headers: { etag: '"std2"' }, data: vrm('Core standard v2') });
  const r = await p.syncLive();
  assert.equal(r[0].status, 'updated');
  assert.ok(!manifest(p).some(m => m.id === detailedModelId('vrm-aa-core')), 'private copy removed');
  assert.ok(!fs.existsSync(path.join(p.vrmRoot, `${detailedModelId('vrm-aa-core')}.vrm`)));
  assert.ok(stdBytes(p).equals(vrm('Core standard v2')));
});

test('a purchase or renewal download of a detailed avatar never lands in the standard item', async () => {
  const { p, store } = plugin({ anatomy: { avatars: [{ product: 'vrm-aa-core', anatomy: 'detailed' }] } });
  await ownStandard(p, store);
  const before = stdBytes(p);
  const item = await p.ingest({ order: { id: 'o2', token: 't' }, downloads: [{ buffer: vrm('Core detailed'), type: 'model/gltf-binary', filename: 'core.vrm' }], variant: 'vrm-aa-core' });
  assert.ok(stdBytes(p).equals(before));
  assert.ok(item.files.some(f => f.kind === 'vrm' && f.modelId === 'store-vrm-aa-core'), 'the item keeps its standard model');
  assert.equal(manifest(p).find(m => m.id === detailedModelId('vrm-aa-core'))?.private, true);
  // A non-model purchase never asks about anatomy.
  const q = plugin({ anatomy: err(500) });
  q.p.productOf = async () => ({ title: 'Pack', collection: 'animations' });
  await q.p.ingest({ order: { id: 'o3' }, downloads: [], variant: 'vrm-agent-animations-9' });
  assert.ok(!q.calls.includes('/api/account/anatomy'));
});

test('a private body is never worn, never given a role, never offered on the live avatar page', async () => {
  const { p, store } = plugin({ anatomy: { avatars: [{ product: 'vrm-aa-core', anatomy: 'detailed' }] } });
  await ownStandard(p, store);
  p.fetchLive = async () => ({ status: 200, headers: { etag: '"det1"' }, data: vrm('Core detailed') });
  await p.syncLive();
  const id = detailedModelId('vrm-aa-core');
  assert.equal(await isPrivateModel(id, p.vrmRoot), true);
  assert.equal(await isPrivateModel('store-vrm-aa-core', p.vrmRoot), false);
  await assert.rejects(() => p.wearGalleryModel(id), (e) => e.message === PRIVATE_BODY);
  assert.equal(p.agent.agentModel.activeVRMModel, 'store-vrm-aa-core');
  const r = await p.rolesCommand({ role: 'assistant', modelId: id });
  assert.equal(r.success, false); assert.equal(r.error, PRIVATE_BODY);
  assert.equal(store.settings?.avatarRoles?.assistant, undefined);
  const live = await avatars({ vrm: p.vrmRoot });
  assert.ok(live.some(a => a.id === 'store-vrm-aa-core'));
  assert.ok(!live.some(a => a.id === id));
});

test('a meeting: a private body showing on AvatarX is swapped for the worn standard one', async () => {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify([{ id: 'store-vrm-aa-core', name: 'Core', file: 'c.vrm' }]));
  fs.writeFileSync(path.join(dir, 'c.vrm'), 'std');
  fs.writeFileSync(path.join(dir, 'key'), 'k');
  const state = { active: 'det', avatars: [{ id: 'det', name: 'Core (detailed)', link: 'detailed-vrm-aa-core', size: 9 }, { id: 'std', name: 'Core', size: 3 }] };
  const patches = [];
  const fetchFn = async (url, o) => {
    if (o.method === 'PATCH') { patches.push(JSON.parse(o.body)); Object.assign(state, JSON.parse(o.body)); }
    return { ok: true, status: 200, json: async () => (o.method === 'GET' ? state : {}) };
  };
  const opts = { url: 'http://127.0.0.1:8795', keyFile: path.join(dir, 'key'), vrmDir: dir, fetchFn };
  assert.equal(await standardBodyOnAvatarX('store-vrm-aa-core', opts), 'swapped');
  assert.equal(state.active, 'std');
  assert.equal(await standardBodyOnAvatarX('store-vrm-aa-core', opts), 'fine');
  assert.equal(patches.filter(x => x.active).length, 1);
});

test('turned on between the first look and the download: the re-check sends the file to the private copy', async () => {
  const { p, store } = plugin();
  await ownStandard(p, store);
  const before = stdBytes(p);
  let asks = 0;
  p.api = async (m, route) => {
    if (route !== '/api/account/anatomy') return {};
    asks++;
    return { avatars: [{ product: 'vrm-aa-core', anatomy: asks === 1 ? 'standard' : 'detailed' }] };
  };
  p.fetchLive = async () => ({ status: 200, headers: { etag: '"det1"' }, data: vrm('Core detailed') });
  const r = await p.syncLive();
  assert.equal(r[0].detailed, true);
  assert.ok(stdBytes(p).equals(before), 'the standard copy is untouched');
  assert.equal(manifest(p).find(m => m.id === detailedModelId('vrm-aa-core'))?.private, true);
});

test('a file the store marks X-Anatomy: detailed is private even when the list says standard', async () => {
  const { p, store } = plugin({ anatomy: { avatars: [{ product: 'vrm-aa-core', anatomy: 'standard' }] } });
  await ownStandard(p, store);
  const before = stdBytes(p);
  p.fetchLive = async () => ({ status: 200, headers: { etag: '"d"', 'x-anatomy': 'detailed' }, data: vrm('Core detailed') });
  await p.syncLive();
  assert.ok(stdBytes(p).equals(before));
  assert.ok(manifest(p).some(m => m.id === detailedModelId('vrm-aa-core') && m.private));
});

test('the anatomy command: lists; back to standard removes the private copy', async () => {
  const { p, store } = plugin({ anatomy: { adult_confirmed: false, avatars: [] } });
  const r = await p.anatomyCommand();
  assert.match(r.result, /Every avatar of mine is standard/);
  const q = plugin({ anatomy: { adult_confirmed: true, avatars: [{ product: 'vrm-aa-core', title: 'Core', anatomy: 'detailed' }] } });
  await ownStandard(q.p, q.store);
  q.p.fetchLive = async () => ({ status: 200, headers: { etag: '"det1"' }, data: vrm('Core detailed') });
  await q.p.syncLive();
  const puts = [];
  const base = q.p.api;
  q.p.api = async (m, route, o) => { if (m === 'put') { puts.push([route, o.body]); return {}; } return base(m, route, o); };
  const off = await q.p.anatomyCommand({ standard: true });
  assert.deepEqual(puts, [['/api/account/anatomy/vrm-aa-core', { anatomy: 'standard' }]]);
  assert.match(off.result, /Core/);
  assert.ok(!manifest(q.p).some(m => m.id === detailedModelId('vrm-aa-core')));
});

test('switch to detailed: one call with the 18+ words, only from the owner; then shown on AvatarX, never worn', async () => {
  process.env.TELEGRAM_USER_ID = '111';
  const { p, store } = plugin({ anatomy: { adult_confirmed: true, avatars: [{ product: 'vrm-aa-core', anatomy: 'standard' }] } });
  await ownStandard(p, store);
  p.wornBase = () => 'vrm-aa-core';
  const puts = [];
  let on = false;
  p.api = async (m, route, o) => {
    if (m === 'put') { puts.push([route, o.body]); on = true; return {}; }
    if (route === '/api/account/anatomy') return { adult_confirmed: true, avatars: [{ product: 'vrm-aa-core', anatomy: on ? 'detailed' : 'standard' }] };
    return {};
  };
  p.fetchLive = async () => ({ status: 200, headers: { etag: '"det1"' }, data: vrm('Core detailed') });
  // Another agent, a meeting, a person's thread, an MCP client, no one: refused, and nothing is sent to the store.
  for (const ctx of [{ userId: 'trellis-peer:Orbit' }, { userId: 'openai:avatarx-meet:m1' }, { userId: 'person:abc' }, { userId: 'mcp:tool' }, {}, { userId: '999' }]) {
    const r = await p.anatomyCommand({ detailed: true, _context: ctx });
    assert.equal(r.success, false, JSON.stringify(ctx));
  }
  assert.equal(puts.length, 0);
  const r = await p.anatomyCommand({ detailed: true, _context: { userId: '111' } });
  assert.equal(r.success, true, r.error);
  assert.deepEqual(puts, [['/api/account/anatomy/vrm-aa-core', { anatomy: 'detailed', confirm: 'I am 18 or older' }]]);
  assert.equal(manifest(p).find(m => m.id === detailedModelId('vrm-aa-core'))?.private, true);
  assert.equal(p.agent.agentModel.activeVRMModel, 'store-vrm-aa-core', 'the worn model is still the standard one');
  for (const id of ['111', 'web-user', 'openai:avatarx', 'textx:dev1', 'dialx-owner']) assert.equal(ownerChannel({ userId: id }), true, id);
});

test('AvatarX 0.4.71: the detailed file is the standard body\'s private detail, sent once, removed on standard; adult_view', async () => {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify([{ id: 'store-vrm-aa-core', name: 'Core', file: 'c.vrm' }]));
  fs.writeFileSync(path.join(dir, 'c.vrm'), 'std');
  fs.writeFileSync(path.join(dir, 'd.vrm'), 'detailed-bytes');
  fs.writeFileSync(path.join(dir, 'key'), 'k');
  const state = { active: 'std', adult_view: false, avatars: [{ id: 'std', name: 'Core', size: 3 }] };
  const calls = [];
  const fetchFn = async (url, o) => {
    const route = url.replace('http://127.0.0.1:8795', '');
    calls.push(`${o.method} ${route}`);
    if (o.method === 'POST' && route.endsWith('/detail')) state.avatars[0].detail = crypto.createHash('sha256').update(o.body).digest('hex');
    if (o.method === 'DELETE' && route.endsWith('/detail')) delete state.avatars[0].detail;
    if (o.method === 'PATCH') Object.assign(state, JSON.parse(o.body));
    return { ok: true, status: 200, json: async () => (o.method === 'GET' ? state : {}) };
  };
  const opts = { url: 'http://127.0.0.1:8795', keyFile: path.join(dir, 'key'), vrmDir: dir, fetchFn };
  assert.equal(await setDetailOnAvatarX('store-vrm-aa-core', path.join(dir, 'd.vrm'), opts), 'set');
  assert.ok(calls.includes('POST /agent/v1/avatars/std/detail'));
  assert.ok(!calls.some(c => c.startsWith('POST /agent/v1/avatars?')), 'never a body of its own');
  assert.equal(state.active, 'std', 'the shown body is not changed');
  assert.equal(await setDetailOnAvatarX('store-vrm-aa-core', path.join(dir, 'd.vrm'), opts), 'unchanged');
  assert.equal(calls.filter(c => c.endsWith('/detail')).length, 1);
  assert.equal(await adultViewOnAvatarX(true, opts), 'on'); assert.equal(state.adult_view, true);
  assert.equal(await clearDetailOnAvatarX('store-vrm-aa-core', opts), 'cleared');
  assert.equal(state.avatars[0].detail, undefined);
  // An AvatarX older than 0.4.71 (no adult_view in its state): nothing is sent.
  delete state.adult_view; calls.length = 0;
  assert.equal(await setDetailOnAvatarX('store-vrm-aa-core', path.join(dir, 'd.vrm'), opts), 'unsupported');
  assert.ok(!calls.some(c => c.endsWith('/detail')));
});
