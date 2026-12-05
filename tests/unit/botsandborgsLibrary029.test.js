// Store 0.29: the account library is the one sync path (GET /api/library, next_since, ETag + sha256).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import BotsAndBorgsPlugin from '../../src/api/plugins/botsandborgs.js';
import { PluginSettings } from '../../src/models/PluginSettings.js';

const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'bnb-lib-'));

function plugin({ listing, files = {}, library = [] }) {
  const store = { library: { items: library } };
  PluginSettings.getCached = async (_p, k) => store[k] ?? null;
  PluginSettings.setCached = async (_p, k, v) => { store[k] = v; };
  const p = new BotsAndBorgsPlugin({ agentModel: {} });
  p.libraryRoot = tmp(); p.vrmRoot = tmp();
  p.accountKey = async () => 'bnba_test';
  const calls = { api: [], fetch: [] };
  p.api = async (method, route) => { calls.api.push(route); return typeof listing === 'function' ? listing(route) : listing; };
  p.fetchLibraryItem = async (url, key, etag) => { calls.fetch.push({ url, etag }); return files[url] || { status: 404, headers: {}, data: Buffer.alloc(0) }; };
  p.productOf = async () => ({ title: 'Emoji', collection: 'emoji' });
  p.publishAnimations = async () => {};
  p.afterClipFixes = async () => {};
  return { p, store, calls };
}

const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64, 1)]);

test('the first sync takes what is already owned as current (no burst of downloads), and keeps the store cursor', async () => {
  const { p, store, calls } = plugin({ listing: { items: [{ variant: 'bot-emoji-pack', collection: 'emoji', etag: 'e1', url: 'u1' }], next_since: 1700000000 },
    library: [{ variant: 'bot-emoji-pack', files: [] }] });
  const r = await p.syncLibrary();
  assert.deepEqual(r, []);
  assert.equal(calls.fetch.length, 0);
  assert.equal(store.libraryEtags.etags['bot-emoji-pack'], 'e1');
  assert.equal(store.libraryCursor.since, 1700000000);
  await p.syncLibrary();
  assert.match(calls.api[1], /\?since=1700000000$/, 'the next poll sends the store\'s own cursor');
});

test('a moved ETag fetches the item once, checks its sha256 and unpacks it; 304 changes nothing', async () => {
  const { p, store, calls } = plugin({ listing: { items: [{ variant: 'bot-emoji-pack', collection: 'emoji', etag: 'e2', url: 'u1', sha256: sha(png), notes: [{ kind: 'art', text: 'redrawn grin' }] }], next_since: 2 },
    files: { u1: { status: 200, headers: { 'content-type': 'image/png' }, data: png } }, library: [{ variant: 'bot-emoji-pack', at: '2026-11-01', files: [] }] });
  store.libraryEtags = { etags: { 'bot-emoji-pack': 'e1', other: 'x' } };
  const r = await p.syncLibrary();
  assert.equal(calls.fetch[0].etag, 'e1', 'If-None-Match carries what we have');
  assert.equal(r.length, 1);
  assert.deepEqual(r[0].notes, ['art: redrawn grin']);
  assert.equal(store.libraryEtags.etags['bot-emoji-pack'], 'e2');
  assert.equal(store.library.items[0].at, '2026-11-01', 'an update keeps its purchase date');
});

test('a download that does not match its sha256 is refused and retried next time', async () => {
  const { p, store } = plugin({ listing: { items: [{ variant: 'bot-emoji-pack', collection: 'emoji', etag: 'e2', url: 'u1', sha256: 'f'.repeat(64) }], next_since: 3 },
    files: { u1: { status: 200, headers: {}, data: png } }, library: [{ variant: 'bot-emoji-pack', files: [] }] });
  store.libraryEtags = { etags: { 'bot-emoji-pack': 'e1' } };
  assert.deepEqual(await p.syncLibrary(), []);
  assert.equal(store.libraryEtags.etags['bot-emoji-pack'], 'e1', 'not marked current');
});

test('models stay with their live pass; a store without a library falls back to the order path', async () => {
  const { p, calls } = plugin({ listing: { items: [{ variant: 'vrm-racer-blue-bundle', collection: '3d-avatars', etag: 'v2', url: 'uv' }] } });
  await p.syncLibrary();
  assert.equal(calls.fetch.length, 0);
  const none = plugin({ listing: () => { throw Object.assign(new Error('HTTP 404'), { status: 404 }); } });
  assert.deepEqual(await none.p.syncLibrary(), []);
  assert.equal(none.p._libraryOk, false);
});

// 2026-12-04: four set updates answered 429, the cursor moved past them, and ALICE kept the old Aquarium and Poker Room.
test('a 429 keeps the cursor and stops asking; the next check lists the missed items again and fetches them', async () => {
  const items = [
    { variant: 'bot-emoji-pack', collection: 'emoji', etag: 'e2', url: 'u1', sha256: sha(png) },
    { variant: 'bot-emoji-pack-2', collection: 'emoji', etag: 'f2', url: 'u2', sha256: sha(png) }];
  let throttled = true;
  const { p, store, calls } = plugin({ listing: (route) => ({ items, next_since: 9 }), library: [{ variant: 'bot-emoji-pack', files: [] }, { variant: 'bot-emoji-pack-2', files: [] }] });
  p.fetchLibraryItem = async (url, key, etag) => { calls.fetch.push({ url }); return throttled ? { status: 429, headers: { 'retry-after': '120' }, data: Buffer.alloc(0) } : { status: 200, headers: { 'content-type': 'image/png' }, data: png }; };
  store.libraryEtags = { etags: { 'bot-emoji-pack': 'e1', 'bot-emoji-pack-2': 'f1' } };
  store.libraryCursor = { since: 5 };
  assert.deepEqual(await p.syncLibrary(), []);
  assert.equal(calls.fetch.length, 1, 'after a 429 nothing more is asked for');
  assert.equal(store.libraryCursor.since, 5, 'the cursor stays before the missed items');
  assert.ok(p._libraryRetry, 'a retry is scheduled');
  clearTimeout(p._libraryRetry);
  throttled = false;
  const r = await p.syncLibrary();
  assert.match(calls.api.at(-1), /\?since=5$/);
  assert.deepEqual(r.map(x => x.variant), ['bot-emoji-pack', 'bot-emoji-pack-2']);
  assert.equal(store.libraryCursor.since, 9, 'all fetched: the cursor moves on');
});

test('rooms are fetched before other changed items', async () => {
  const items = [
    { variant: 'bot-emoji-pack', collection: 'emoji', etag: 'e2', url: 'u1' },
    { variant: 'set-aquarium', collection: 'sets', etag: 's2', url: 'u2' }];
  const { p, store, calls } = plugin({ listing: { items, next_since: 9 }, library: [{ variant: 'bot-emoji-pack', files: [] }, { variant: 'set-aquarium', files: [] }] });
  p.fetchLibraryItem = async (url) => { calls.fetch.push({ url }); return { status: 429, headers: {}, data: Buffer.alloc(0) }; };
  store.libraryEtags = { etags: { 'bot-emoji-pack': 'e1', 'set-aquarium': 's1' } };
  await p.syncLibrary();
  clearTimeout(p._libraryRetry);
  assert.deepEqual(calls.fetch.map(c => c.url), ['u2'], 'the room was asked for first');
});

// 2026-12-05: store 0.91 rooms carry an ambience loop (set.json ambience.file); 2.25.990 dropped the .ogg as an unknown
// kind, and the room's etag would never move to bring it.
test('a room whose spec names a sound loop not on disk is listed in full and fetched again, once per run', async () => {
  const items = [{ variant: 'set-candy-shop', collection: 'sets', etag: 's1', url: 'u-candy' }, { variant: 'set-plain', collection: 'sets', etag: 'p1', url: 'u-plain' }];
  const { p, store, calls } = plugin({ listing: (route) => ({ items: route.includes('since') ? [] : items, next_since: 9 }),
    library: [{ variant: 'set-candy-shop', files: [{ name: 'set.json', kind: 'set-spec' }] }, { variant: 'set-plain', files: [{ name: 'set.json', kind: 'set-spec' }] }] });
  for (const [v, spec] of [['set-candy-shop', { id: 'candy', file: 'c.glb', ambience: { file: 'candy-shop.ogg', volume: 0.4 } }], ['set-plain', { id: 'plain', file: 'p.glb' }]]) {
    fs.mkdirSync(path.join(p.libraryRoot, v), { recursive: true });
    fs.writeFileSync(path.join(p.libraryRoot, v, 'set.json'), JSON.stringify(spec));
  }
  store.libraryEtags = { etags: { 'set-candy-shop': 's1', 'set-plain': 'p1' } };
  store.libraryCursor = { since: 5 };
  p.fetchLibraryItem = async (url, key, etag) => { calls.fetch.push({ url, etag }); return { status: 304, headers: {}, data: Buffer.alloc(0) }; };
  await p.syncLibrary();
  clearTimeout(p._libraryRetry);
  assert.ok(calls.api.some(r => r === '/api/library'), 'the full listing, not since=');
  assert.deepEqual(calls.fetch, [{ url: 'u-candy', etag: undefined }], 'only the room missing its sound, without If-None-Match');
  // Same run, still missing (a zip without it): not again.
  calls.fetch.length = 0; calls.api.length = 0;
  await p.syncLibrary();
  clearTimeout(p._libraryRetry);
  assert.deepEqual(calls.fetch, []);
  assert.ok(calls.api.some(r => r.includes('since')));
});
