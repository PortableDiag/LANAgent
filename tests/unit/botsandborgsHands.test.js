// Hands on AvatarX and the clip a gesture word picks (2026-12-04 live test on ALICE).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import BotsAndBorgsPlugin, { clipsByTags, byGestureWord } from '../../src/api/plugins/botsandborgs.js';

const clip = (label, tags, gesture = 'wave') => ({ file: { label, tags, gesture } });
const POOL = [clip('Handshake', ['handshake', 'greet', 'meet', 'hello']), clip('Wave', ['greet', 'hello', 'goodbye', 'wave']), clip('Thumbs Up', ['yes', 'good'], 'approve')];

test('"waving" names the 4-letter tag "wave" (Handshake was sent for it)', () => {
  assert.deepEqual(clipsByTags(POOL, 'send me a video of you waving').map(p => p.file.label), ['Wave']);
  assert.deepEqual(clipsByTags(POOL, 'wave at me').map(p => p.file.label), ['Wave']);
  // Still not any word that merely starts the same.
  assert.deepEqual(clipsByTags(POOL, 'the waveform'), []);
});

test('a gesture fallback prefers clips that say the gesture, else keeps them all', () => {
  const waves = POOL.filter(p => p.file.gesture === 'wave');
  assert.deepEqual(byGestureWord(waves, 'wave').map(p => p.file.label), ['Wave']);
  assert.deepEqual(byGestureWord([POOL[0]], 'wave').map(p => p.file.label), ['Handshake']);
});

async function withAvatarX(state, fn) {
  const calls = [];
  const server = http.createServer((req, res) => {
    calls.push(`${req.method} ${req.url}`);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(req.method === 'GET' ? state : { ok: true, ...(state.page_open === false ? { page_open: false } : {}) }));
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'avx-hands-'));
  fs.writeFileSync(path.join(dir, 'key'), 'k\n');
  const keep = { u: process.env.AVATARX_URL, k: process.env.AVATARX_AGENT_KEY_FILE, c: process.env.AVATARX_CA_FILE };
  process.env.AVATARX_URL = `http://127.0.0.1:${server.address().port}`;
  process.env.AVATARX_AGENT_KEY_FILE = path.join(dir, 'key');
  delete process.env.AVATARX_CA_FILE;
  try { return await fn(calls); } finally {
    server.close();
    for (const [n, v] of [['AVATARX_URL', keep.u], ['AVATARX_AGENT_KEY_FILE', keep.k], ['AVATARX_CA_FILE', keep.c]]) { if (v === undefined) delete process.env[n]; else process.env[n] = v; }
  }
}

test('"pick up the newspaper" with nothing to pick up is answered, never sent on to the reasoning loop', async () => {
  const p = new BotsAndBorgsPlugin({});
  p.logger = { info() {}, warn() {} };
  await withAvatarX({ background: 'nebula', sets: [] }, async (calls) => {
    assert.match(await p.handsByWords('pick up the newspaper'), /nothing to pick up where I am.*Night Train/);
    assert.equal(await p.handsByWords('hold that thought'), null);
    assert.equal(await p.handsByWords('tell me a joke'), null);
    assert.ok(!calls.some(c => c.startsWith('POST')), 'nothing was grabbed');
  });
  const train = { background: 'night-train', held: [{ hand: 'right', thing: 'newspaper', from: 'room' }],
    sets: [{ id: 'night-train', title: 'Night Train Carriage', marks: [], grabbables: [{ node: 'newspaper', label: 'newspaper' }, { node: 'mug', label: 'cup of coffee' }] }] };
  await withAvatarX(train, async () => {
    assert.equal(await p.handsByWords('pick up the umbrella'), "There's no umbrella here. In the Night Train Carriage I can pick up the newspaper, the cup of coffee.");
    assert.equal(await p.handsByWords('what are you holding?'), "I'm holding the newspaper in my right hand.");
  });
});

test('a grab with no page open says so instead of claiming to hold it (page_open, AvatarX 4784 #191)', async () => {
  const p = new BotsAndBorgsPlugin({});
  p.logger = { info() {}, warn() {} };
  const room = (extra) => ({ background: 'night-train', ...extra, sets: [{ id: 'night-train', title: 'Night Train Carriage', marks: [], grabbables: [{ node: 'newspaper', label: 'newspaper' }] }] });
  await withAvatarX(room({ page_open: false }), async () => {
    assert.match(await p.handsByWords('pick up the newspaper'), /page isn't open.*hold the newspaper/);
  });
  await withAvatarX(room({}), async () => {
    assert.equal(await p.handsByWords('pick up the newspaper'), 'Holding the newspaper.');
  });
});
