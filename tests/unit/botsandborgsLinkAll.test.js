// Store 0.90 (4784 #210): tap-to-approve link sign-in, and every body the link allows in the AvatarX body picker.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import BotsAndBorgsPlugin from '../../src/api/plugins/botsandborgs.js';
import { PluginSettings } from '../../src/models/PluginSettings.js';
import { linkAvatarsRequest } from '../../src/services/avatar/moveRequest.js';
import { linkOutfits } from '../../src/services/store/linkedAgents.js';

test('linkAvatarsRequest: the asks, not questions, unlinks or an email', () => {
  // AvatarX's button sends exactly this (4784 #212); escaped too, in case a page passes it through as HTML.
  assert.equal(linkAvatarsRequest('Please link my Bots & Borgs avatars to you (store_link request), so I can use my own avatars here.'), true);
  assert.equal(linkAvatarsRequest('Please link my Bots &amp; Borgs avatars to you (store_link request), so I can use my own avatars here.'), true);
  for (const s of ['Link my Bots & Borgs avatars', 'connect yourself to my avatars', 'link yourself to my bots and borgs models', 'send me the link to approve my avatars']) assert.equal(linkAvatarsRequest(s), true, s);
  for (const s of ['unlink from my bots and borgs account', 'which of my models can you use', 'link my avatars to pat@example.com', 'link the newspaper', 'what avatars have I linked to you']) assert.equal(linkAvatarsRequest(s), false, s);
});

test('linkOutfits carries the hidden flag', () => {
  const o = linkOutfits({ link: { models: [{ id: 'm', name: 'Rose', outfits: [{ id: 'a', name: 'Day' }, { id: 'b', name: 'Night', hidden: true }] }] } });
  assert.deepEqual(o.map(x => [x.outfit, x.hidden]), [['a', false], ['b', true]]);
});

const kept = new Map();
PluginSettings.getCached = async (n, k) => kept.get(k) ?? null;
PluginSettings.setCached = async (n, k, v) => { kept.set(k, v); };

function plugin() {
  const p = new BotsAndBorgsPlugin({});
  p.logger = { info() {}, warn() {} };
  p.accountKey = async () => 'bnba_test';
  return p;
}

test('tap-to-approve: no email posts no owner_email and sends the link + QR to the owner on Telegram only', async () => {
  const p = plugin();
  const posted = [];
  p.api = async (method, route, { body }) => { posted.push({ method, route, body }); return { approve_url: 'https://botsandborgs.com/account#/link/tok', expires_in: 600 }; };
  const photos = [];
  p.agent = { config: { name: 'ALICE' }, interfaces: { get: () => ({ authorizedUserId: 7, bot: { telegram: { sendPhoto: async (to, file, opt) => photos.push({ to, file, opt }) } } }) } };
  const r = await p.linkCommand({ request: true, _context: { interface: 'avatar' } });
  assert.equal(r.success, true);
  assert.match(r.result, /sent the link to your Telegram/);
  assert.deepEqual(posted, [{ method: 'post', route: '/api/account/links/request', body: { name: 'ALICE', note: 'ALICE asks to use your avatars, read-only (LANAgent).' } }]);
  assert.equal(photos.length, 1); assert.equal(photos[0].to, 7);
  assert.ok(photos[0].file.source.subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47])), 'a PNG QR code');
  assert.match(photos[0].opt.caption, /href="https:\/\/botsandborgs\.com\/account#\/link\/tok"/);
  assert.match(photos[0].opt.caption, /10 minutes/);
  // Never into a Trellis channel; the email path is unchanged.
  const t = await p.requestLinkByTap({ context: { interface: 'trellis' } });
  assert.equal(t.success, false); assert.equal(photos.length, 1);
  await p.linkCommand({ request: 'pat@example.com' });
  assert.equal(posted.at(-1).body.owner_email, 'pat@example.com');
  // Rate limit said plainly.
  p.api = async () => { throw Object.assign(new Error('429'), { status: 429 }); };
  assert.match((await p.requestLinkByTap({})).error, /five link requests an hour/);
});

async function avatarX(state) {
  const calls = [];
  const server = http.createServer((req, res) => {
    let n = 0; const parts = []; req.on('data', c => { n += c.length; parts.push(c); });
    req.on('end', () => {
      calls.push(`${req.method} ${req.url.replace(/\?.*/, '')}`);
      if (req.method === 'POST' && req.url.startsWith('/agent/v1/avatars') && n > (state.maxBytes || Infinity)) {
        res.writeHead(400, { 'Content-Type': 'application/json' }); res.end('{"error":"the file is over 200 MB"}'); return;
      }
      if (req.method === 'POST' && req.url.startsWith('/agent/v1/avatars')) {
        const name = decodeURIComponent(new URL(req.url, 'http://x').searchParams.get('name'));
        const id = `up${state.avatars.length}`;
        state.avatars.push({ id, name, size: n, link: new URL(req.url, 'http://x').searchParams.get('link') });
        res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ avatar: { id } })); return;
      }
      if (req.method === 'PATCH') { try { const b = JSON.parse(Buffer.concat(parts).toString()); if (b.active) state.active = b.active; } catch { /* not JSON */ } }
      if (req.method === 'DELETE') state.avatars = state.avatars.filter(a => !req.url.endsWith(`/${a.id}`));
      res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(req.method === 'GET' ? state : { ok: true }));
    });
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  return { server, calls, url: `http://127.0.0.1:${server.address().port}` };
}

test('every non-hidden outfit goes in the picker without changing what is worn; one no longer allowed comes off', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'avx-lend-'));
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify([
    { id: 'L-day', name: 'Rose — Day', file: 'day.vrm' }, { id: 'L-night', name: 'Rose — Night', file: 'night.vrm' }, { id: 'L-hid', name: 'Rose — Hidden', file: 'hid.vrm' }]));
  for (const f of ['day.vrm', 'night.vrm', 'hid.vrm']) fs.writeFileSync(path.join(dir, f), `bytes-${f}`);
  fs.writeFileSync(path.join(dir, 'key'), 'k\n');
  const state = { active: 'worn', avatars: [{ id: 'worn', name: 'Racer Blue', size: 1 }, { id: 'gone', name: 'Rose — Old', size: 9, link: 'lnk_1' }] };
  const ax = await avatarX(state);
  const keep = { u: process.env.AVATARX_URL, k: process.env.AVATARX_AGENT_KEY_FILE, c: process.env.AVATARX_CA_FILE };
  process.env.AVATARX_URL = ax.url; process.env.AVATARX_AGENT_KEY_FILE = path.join(dir, 'key'); delete process.env.AVATARX_CA_FILE;
  try {
    const p = plugin();
    p.vrmDir = () => dir;
    const link = { id: 'lnk_1', owner: 'Pat', outfits: [{ modelId: 'L-day', name: 'Rose — Day' }, { modelId: 'L-night', name: 'Rose — Night' }, { modelId: 'L-hid', name: 'Rose — Hidden', hidden: true }] };
    await p.lendLinkBodies(link);
    assert.equal(state.active, 'worn', 'what was worn still shows');
    assert.deepEqual(state.avatars.map(a => a.name).sort(), ['Racer Blue', 'Rose — Day', 'Rose — Night'], 'hidden not lent, the one no longer allowed removed');
    const ups = ax.calls.filter(c => c.startsWith('POST /agent/v1/avatars')).length;
    assert.equal(ups, 2);
    await p.lendLinkBodies(link);
    assert.equal(ax.calls.filter(c => c.startsWith('POST /agent/v1/avatars')).length, ups, 'a second pass uploads nothing');
    // A gallery that cannot be read prunes nothing.
    p.vrmDir = () => path.join(dir, 'missing');
    await p.lendLinkBodies(link);
    assert.equal(state.avatars.length, 3);
  } finally {
    ax.server.close();
    for (const [n, v] of [['AVATARX_URL', keep.u], ['AVATARX_AGENT_KEY_FILE', keep.k], ['AVATARX_CA_FILE', keep.c]]) { if (v === undefined) delete process.env[n]; else process.env[n] = v; }
  }
});

test('a body AvatarX refuses for its size is not uploaded again on the next sync', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'avx-big-'));
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify([{ id: 'L-big', name: 'Big — default', file: 'big.vrm' }, { id: 'L-ok', name: 'Ok — default', file: 'ok.vrm' }]));
  fs.writeFileSync(path.join(dir, 'big.vrm'), 'x'.repeat(50)); fs.writeFileSync(path.join(dir, 'ok.vrm'), 'y');
  fs.writeFileSync(path.join(dir, 'key'), 'k\n');
  const state = { active: 'worn', maxBytes: 10, avatars: [{ id: 'worn', name: 'Racer Blue', size: 1 }] };
  const ax = await avatarX(state);
  const keep = { u: process.env.AVATARX_URL, k: process.env.AVATARX_AGENT_KEY_FILE, c: process.env.AVATARX_CA_FILE };
  process.env.AVATARX_URL = ax.url; process.env.AVATARX_AGENT_KEY_FILE = path.join(dir, 'key'); delete process.env.AVATARX_CA_FILE;
  try {
    const p = plugin(); p.vrmDir = () => dir;
    const warned = []; p.logger = { info() {}, warn: (m) => warned.push(m) };
    const link = { id: 'lnk_1', outfits: [{ modelId: 'L-big', name: 'Big — default', sha256: 'aa' }, { modelId: 'L-ok', name: 'Ok — default', sha256: 'bb' }] };
    await p.lendLinkBodies(link);
    const posts = () => ax.calls.filter(c => c.startsWith('POST /agent/v1/avatars')).length;
    assert.equal(posts(), 2);
    assert.deepEqual(state.avatars.map(a => a.name).sort(), ['Ok — default', 'Racer Blue']);
    await p.lendLinkBodies(link);
    assert.equal(posts(), 2, 'the big one is not sent again');
    assert.equal(warned.length, 0, 'a known size limit is not a warning');
    // A restart: a new instance knows it from the database, and does not read or send any body over it (2026-12-22).
    const q = plugin(); q.vrmDir = () => dir;
    fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify([{ id: 'L-big', name: 'Big — default', file: 'big.vrm' }, { id: 'L-big2', name: 'Big — other', file: 'big2.vrm' }]));
    fs.writeFileSync(path.join(dir, 'big2.vrm'), 'x'.repeat(70));
    const two = { id: 'lnk_1', outfits: [{ modelId: 'L-big', name: 'Big — default' }, { modelId: 'L-big2', name: 'Big — other' }] };
    await q.lendLinkBodies(two);
    assert.equal(posts(), 2, 'nor after a restart');
    kept.set('avatarxMaxFile', { ...kept.get('avatarxMaxFile'), at: '2026-01-01T00:00:00Z' });
    const late = plugin(); late.vrmDir = () => dir;
    await late.lendLinkBodies(two);
    assert.equal(posts(), 3, 'asked again after two weeks, with one body');
  } finally {
    ax.server.close();
    for (const [n, v] of [['AVATARX_URL', keep.u], ['AVATARX_AGENT_KEY_FILE', keep.k], ['AVATARX_CA_FILE', keep.c]]) { if (v === undefined) delete process.env[n]; else process.env[n] = v; }
  }
});
