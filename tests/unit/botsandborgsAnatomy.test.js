// Store anatomy setting (2026-12-05): an owner who confirmed 18+ may set an avatar to "detailed" in a signed-in
// browser; the store then serves that account the detailed file at the same URLs, with nothing in it that says so.
// ALICE keeps it as a separate private model that is never worn, never in a role, and never anywhere others see.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import BotsAndBorgsPlugin, { PRIVATE_BODY, ownerChannel, standardUrl, isPublicLook, servedLook, clothingValue, outfitChoices } from '../../src/api/plugins/botsandborgs.js';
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
// The store 0.93: ?anatomy=standard serves the standard file; the plain URL serves what the owner's setting says.
// Each answer names its file (X-Anatomy).
function store093(p, { on = () => true, std = vrm('Core standard'), det = vrm('Core detailed'), stdEtag = '"std1"', seen = [] } = {}) {
  p.fetchLive = async (url, h) => {
    const standard = /[?&]anatomy=standard/.test(url);
    seen.push({ standard, inm: h['If-None-Match'] || null });
    if (standard) return h['If-None-Match'] === stdEtag ? { status: 304, headers: { 'x-anatomy': 'standard' } } : { status: 200, headers: { etag: stdEtag, 'x-anatomy': 'standard' }, data: std };
    return on() ? { status: 200, headers: { etag: '"det1"', 'x-anatomy': 'detailed' }, data: det } : { status: 200, headers: { etag: stdEtag, 'x-anatomy': 'standard' }, data: std };
  };
  return seen;
}
const stdBytes = (p) => fs.readFileSync(path.join(p.libraryRoot, 'vrm-aa-core', 'vrm-aa-core.vrm'));

test('the store list: detailed products; a store without the route has none; any other failure is unknown', async () => {
  assert.deepEqual([...(await plugin({ anatomy: { avatars: [{ product: 'vrm-aa-core', anatomy: 'detailed' }, { product: 'vrm-b', anatomy: 'standard' }] } }).p.anatomyDetailed()).detailed], ['vrm-aa-core']);
  const none = await plugin({ anatomy: err(404) }).p.anatomyDetailed();
  assert.equal(none.ok, true); assert.equal(none.detailed.size, 0);
  assert.equal((await plugin({ anatomy: err(500) }).p.anatomyDetailed()).ok, false);
});

test('a detailed live file becomes the private copy; the standard copy keeps updating via ?anatomy=standard', async () => {
  const { p, store } = plugin({ anatomy: { avatars: [{ product: 'vrm-aa-core', anatomy: 'detailed' }] } });
  await ownStandard(p, store);
  const seen = store093(p, { std: vrm('Core standard v2'), stdEtag: '"std2"' });
  await p.syncLive();
  const id = detailedModelId('vrm-aa-core');
  const entry = manifest(p).find(m => m.id === id);
  assert.equal(entry?.private, true);
  assert.match(entry.name, /\(detailed\)$/);
  assert.ok(stdBytes(p).equals(vrm('Core standard v2')), 'the standard copy took the new STANDARD file');
  assert.ok(manifest(p).find(m => m.id === 'store-vrm-aa-core' && !m.private));
  assert.equal(p.agent.agentModel.activeVRMModel, 'store-vrm-aa-core');
  const pass = (await p.livePasses())[0];
  assert.equal(pass.etag, '"std2"'); assert.equal(pass.detailedEtag, '"det1"');
  assert.deepEqual(seen.map(x => x.standard).sort(), [false, true]);
  // Next check: each asks with its own ETag.
  seen.length = 0;
  p.fetchLive = async (url, h) => { seen.push({ standard: /anatomy=standard/.test(url), inm: h['If-None-Match'] }); return { status: 304, headers: {} }; };
  await p.syncLive();
  assert.deepEqual(seen.map(x => x.inm).sort(), ['"det1"', '"std2"']);
});

test('a standard fetch the store marks detailed is never installed; with no header and unknown settings, neither', async () => {
  const { p, store } = plugin({ anatomy: { avatars: [] } });
  await ownStandard(p, store);
  const before = stdBytes(p);
  p.fetchLive = async () => ({ status: 200, headers: { etag: '"x"', 'x-anatomy': 'detailed' }, data: vrm('Core detailed') });
  let r = await p.syncLive();
  assert.equal(r[0].status, 'error');
  assert.ok(stdBytes(p).equals(before));
  const q = plugin({ anatomy: err(503) });
  await ownStandard(q.p, q.store);
  q.p.fetchLive = async () => ({ status: 200, headers: { etag: '"x"' }, data: vrm('who knows') });
  r = await q.p.syncLive();
  assert.equal(r[0].status, 'error');
  assert.ok(stdBytes(q.p).equals(before));
  assert.ok(!manifest(q.p).some(m => m.private), 'nothing private installed either');
});

test('turned back to standard: the private copy leaves the gallery, the standard file updates as before', async () => {
  const { p, store } = plugin({ anatomy: { avatars: [{ product: 'vrm-aa-core', anatomy: 'detailed' }] } });
  await ownStandard(p, store);
  store093(p);
  await p.syncLive();
  assert.ok(manifest(p).some(m => m.id === detailedModelId('vrm-aa-core')));
  p.api = async (m, route) => route === '/api/account/anatomy' ? { avatars: [{ product: 'vrm-aa-core', anatomy: 'standard' }] } : {};
  store093(p, { on: () => false, std: vrm('Core standard v2'), stdEtag: '"std2"' });
  await p.syncLive();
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
  store093(p);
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

test('the list says standard but the plain URL now serves detailed: only the header decides, standard copy safe', async () => {
  const { p, store } = plugin({ anatomy: { avatars: [{ product: 'vrm-aa-core', anatomy: 'standard' }] } });
  await ownStandard(p, store);
  const before = stdBytes(p);
  store093(p, { stdEtag: '"std1"' });
  await p.syncLive();
  assert.ok(stdBytes(p).equals(before), 'the standard copy took only the ?anatomy=standard file');
});

test('detailed in the list but the store serves standard on the plain URL (just turned off): nothing private installed', async () => {
  const { p, store } = plugin({ anatomy: { avatars: [{ product: 'vrm-aa-core', anatomy: 'detailed' }] } });
  await ownStandard(p, store);
  store093(p, { on: () => false });
  await p.syncLive();
  assert.ok(!manifest(p).some(m => m.private));
});

test('the anatomy command: lists; back to standard removes the private copy', async () => {
  const { p, store } = plugin({ anatomy: { adult_confirmed: false, avatars: [] } });
  const r = await p.anatomyCommand();
  assert.match(r.result, /none of mine has a look to choose yet/);
  const q = plugin({ anatomy: { adult_confirmed: true, avatars: [{ product: 'vrm-aa-core', title: 'Core', anatomy: 'detailed' }] } });
  await ownStandard(q.p, q.store);
  store093(q.p);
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
  store093(p, { on: () => on });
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

// Store 0.94: a clothing choice per avatar (default = the sold outfit, none = skin only, wardrobe:<build>). Any look but
// the standard body in the sold outfit is private; the public body keeps the sold outfit.
test('the public copy is asked for in its sold outfit, and the look is read from both headers', () => {
  assert.match(standardUrl('https://botsandborgs.com/api/live/vrm-aa-core/vrm'), /\?anatomy=standard&clothing=default$/);
  assert.equal(isPublicLook({ anatomy: 'standard', clothing: 'default' }), true);
  assert.equal(isPublicLook({ anatomy: 'standard' }), true, 'a store before 0.94 says nothing of clothing');
  assert.equal(isPublicLook({ anatomy: 'standard', clothing: 'none' }), false);
  assert.equal(isPublicLook({ anatomy: 'detailed', clothing: 'default' }), false);
  assert.equal(servedLook({ 'x-anatomy': 'standard', 'x-clothing': 'wardrobe:racer-red-cheerleader' }), 'private');
  assert.equal(servedLook({ 'x-anatomy': 'standard', 'x-clothing': 'default' }), 'public');
  assert.equal(servedLook({}), null);
});

test('the public fetch served in other clothing (skin only) is never installed as the public body', async () => {
  const { p, store } = plugin({ anatomy: { avatars: [{ product: 'vrm-aa-core', anatomy: 'standard', clothing: 'default' }] } });
  await ownStandard(p, store);
  const before = stdBytes(p);
  p.fetchLive = async () => ({ status: 200, headers: { etag: '"x"', 'x-anatomy': 'standard', 'x-clothing': 'none' }, data: vrm('Core skin only') });
  const r = await p.syncLive();
  assert.equal(r[0].status, 'error');
  assert.match(r[0].error, /private look/);
  assert.ok(stdBytes(p).equals(before));
});

test('clothing none on the standard body: the private copy, and the public body keeps its outfit', async () => {
  const { p, store } = plugin({ anatomy: { avatars: [{ product: 'vrm-aa-core', anatomy: 'standard', clothing: 'none' }] } });
  await ownStandard(p, store);
  p.fetchLive = async (url, h) => /clothing=default/.test(url)
    ? { status: 200, headers: { etag: '"std2"', 'x-anatomy': 'standard', 'x-clothing': 'default' }, data: vrm('Core standard v2') }
    : { status: 200, headers: { etag: '"skin"', 'x-anatomy': 'standard', 'x-clothing': 'none' }, data: vrm('Core skin only') };
  await p.syncLive();
  assert.ok(stdBytes(p).equals(vrm('Core standard v2')));
  const entry = manifest(p).find(m => m.id === detailedModelId('vrm-aa-core'));
  assert.equal(entry?.private, true);
  assert.equal(p.agent.agentModel.activeVRMModel, 'store-vrm-aa-core');
});

const RED = { product: 'vrm-racer-red', title: 'Racer Red', anatomy: 'standard', clothing: 'default',
  options: { bodies: ['standard', 'detailed'], outfits: [{ id: 'wardrobe:racer-red-cheerleader-v2rtscs-h165', title: 'Cheerleader' }, { id: 'racer-red-swim-x', title: 'Swimsuit' }] } };

test('the owner\'s words for clothing become the store\'s value', () => {
  assert.deepEqual(outfitChoices(RED).map(o => o.value), ['wardrobe:racer-red-cheerleader-v2rtscs-h165', 'wardrobe:racer-red-swim-x']);
  assert.equal(clothingValue('none', RED), 'none');
  assert.equal(clothingValue('skin only', RED), 'none');
  assert.equal(clothingValue('her normal outfit', RED), 'default');
  assert.equal(clothingValue('cheerleader', RED), 'wardrobe:racer-red-cheerleader-v2rtscs-h165');
  assert.equal(clothingValue('the Swimsuit outfit', RED), 'wardrobe:racer-red-swim-x');
  assert.equal(clothingValue('tuxedo', RED), null);
  assert.equal(clothingValue('wardrobe:not-mine', RED), null, 'only an outfit the owner holds');
});

test('changing clothing: only the owner; one PUT with the store value, and refusals reach nobody', async () => {
  const { p } = plugin({ anatomy: { adult_confirmed: false, avatars: [RED] } });
  const puts = [];
  const get = p.api;
  p.api = async (m, route, o) => { if (m === 'put') { puts.push({ route, body: o.body }); return {}; } return get(m, route, o); };
  p.syncLive = async () => [];
  let r = await p.anatomyCommand({ clothing: 'cheerleader', model: 'vrm-racer-red', _context: { userId: 'trellis-peer:Orbit' } });
  assert.equal(r.success, false);
  assert.equal(puts.length, 0);
  r = await p.anatomyCommand({ clothing: 'cheerleader', model: 'vrm-racer-red', _context: { userId: 'web-user' } });
  assert.equal(r.success, true, r.error);
  assert.deepEqual(puts, [{ route: '/api/account/anatomy/vrm-racer-red', body: { clothing: 'wardrobe:racer-red-cheerleader-v2rtscs-h165' } }]);
  assert.match(r.result, /private/);
  r = await p.anatomyCommand({ clothing: 'tuxedo', model: 'vrm-racer-red', _context: { userId: 'web-user' } });
  assert.match(r.error, /Cheerleader, Swimsuit/);
  assert.equal(puts.length, 1);
});

// 2026-12-05: the list was hidden behind adult_confirmed, so ALICE (never confirmed) showed none of its avatars or outfits.
test('the look list shows every avatar and its clothing whether or not 18+ was ever confirmed', async () => {
  const { p } = plugin({ anatomy: { adult_confirmed: false, avatars: [
    { product: 'vrm-racer-blue', title: 'Racer Blue', anatomy: 'standard', clothing: 'default', options: { anatomy: ['standard'], clothing: ['default', 'none'] } },
    { product: 'vrm-aa-core', title: 'Core', anatomy: 'standard', clothing: 'none', options: { clothing: ['default', 'none'] } }] } });
  const r = await p.anatomyCommand({});
  assert.equal(r.avatars.length, 2);
  assert.match(r.result, /- Racer Blue: standard body, its sold outfit\n- Core: standard body, no clothing \(skin only\)/);
});
