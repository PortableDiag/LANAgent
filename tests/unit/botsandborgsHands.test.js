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

// AvatarX 0.4.64 "Show the agent" (4784 #214): the page sends this sentence as the owner.
test('captureRequest reads the page\'s "Show the agent" sentence for a photo and a video', async () => {
  const { captureRequest } = await import('../../src/services/avatar/moveRequest.js');
  assert.deepEqual(captureRequest('Have a look at this photo from the camera and tell me what you see: capture c_12ab (Diner booth).'),
    { action: 'look', kind: 'photo', id: 'c_12ab', name: 'Diner booth', count: 1 });
  assert.deepEqual(captureRequest('Have a look at this video from the camera and tell me what you see: capture v9.'),
    { action: 'look', kind: 'clip', id: 'v9', name: null, count: 1 });
});

test('a video becomes one 2x2 sheet of four frames (real ffmpeg), and the look answers from the vision model', async () => {
  const { spawnSync } = await import('node:child_process');
  const { videoContactSheet } = await import('../../src/api/plugins/botsandborgs.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cap-vid-'));
  const vid = path.join(dir, 'v.webm');
  const made = spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc=duration=2:size=320x240:rate=10', '-c:v', 'libvpx', '-y', vid]);
  assert.equal(made.status, 0, String(made.stderr));
  const sheet = await videoContactSheet(fs.readFileSync(vid));
  assert.ok(sheet.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff])), 'a JPEG');
  const probe = spawnSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=width,height', '-of', 'csv=p=0', '-'], { input: sheet });
  assert.equal(String(probe.stdout).trim(), '1280,960', 'four 640x480 frames, 2x2');

  const p = new BotsAndBorgsPlugin({});
  p.logger = { info() {}, warn() {} };
  const seen = [];
  p.agent = { config: { name: 'ALICE' }, providerManager: { analyzeImage: async (img, prompt, opt) => { seen.push({ img, prompt, opt }); return { content: 'You are in the diner, waving at the jukebox.' } } } };
  const av = { captureFileFromAvatarX: async (id) => (id === 'gone' ? Promise.reject(Object.assign(new Error('404'), { status: 404 })) : { data: id === 'v1' ? fs.readFileSync(vid) : Buffer.from([0xff, 0xd8, 0xff, 1]), type: id === 'v1' ? 'video/webm' : 'image/jpeg' }) };
  assert.equal(await p.lookAtCapture({ action: 'look', kind: 'photo', id: 'p1', name: 'Diner' }, av), 'You are in the diner, waving at the jukebox.');
  assert.equal(seen[0].opt.mimeType, 'image/jpeg'); assert.match(seen[0].prompt, /photo .*"Diner"/);
  await p.lookAtCapture({ action: 'look', kind: 'clip', id: 'v1' }, av);
  assert.match(seen[1].prompt, /four frames/); assert.ok(seen[1].img.subarray(0, 2).equals(Buffer.from([0xff, 0xd8])));
  assert.equal(await p.lookAtCapture({ action: 'look', kind: 'photo', id: 'gone' }, av), "That capture isn't there any more.");
});

test('captureRequest: "what did I write" is the marker (0.4.65), not an email or a song', async () => {
  const { captureRequest } = await import('../../src/services/avatar/moveRequest.js');
  for (const [said, write] of [['what did I write', true], ['can you read what I wrote?', true], ['what did I just draw', false], ['look at my drawing', false], ['read the marker', true]]) {
    assert.deepEqual(captureRequest(said), { action: 'drawing', kind: 'photo', count: 1, write }, said);
  }
  for (const said of ['what did I write in my email yesterday', 'what did I write in the message to Jo', 'I wrote a song', 'draw me a cat']) assert.equal(captureRequest(said), null, said);
});

test('reading the marker takes an ink capture and reads it with a handwriting prompt; no page and a meeting guest are said', async () => {
  let pageOpen = true; const posted = [];
  const server = http.createServer((req, res) => {
    let b = ''; req.on('data', c => { b += c; });
    req.on('end', () => {
      if (req.method === 'POST' && req.url === '/agent/v1/capture') {
        posted.push(JSON.parse(b));
        if (!pageOpen) { res.writeHead(409, { 'Content-Type': 'application/json' }); res.end('{"error":"no page open"}'); return; }
        res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('{"id":"ink1","kind":"photo"}'); return;
      }
      if (req.url === '/agent/v1/captures/ink1') { res.writeHead(200, { 'Content-Type': 'image/jpeg' }); res.end(Buffer.from([0xff, 0xd8, 0xff, 1])); return; }
      res.writeHead(404); res.end('{}');
    });
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'avx-ink-'));
  fs.writeFileSync(path.join(dir, 'key'), 'k\n');
  const keep = { u: process.env.AVATARX_URL, k: process.env.AVATARX_AGENT_KEY_FILE, c: process.env.AVATARX_CA_FILE };
  process.env.AVATARX_URL = `http://127.0.0.1:${server.address().port}`; process.env.AVATARX_AGENT_KEY_FILE = path.join(dir, 'key'); delete process.env.AVATARX_CA_FILE;
  try {
    const p = new BotsAndBorgsPlugin({});
    p.logger = { info() {}, warn() {} };
    const seen = [];
    p.agent = { config: { name: 'ALICE' }, providerManager: { analyzeImage: async (img, prompt) => { seen.push({ img, prompt }); return { content: 'It says "hello world".' }; } } };
    assert.equal(await p.captureByWords({ action: 'drawing', kind: 'photo', count: 1, write: true }), 'It says "hello world".');
    assert.deepEqual(posted, [{ kind: 'ink' }]);
    assert.match(seen[0].prompt, /wrote or drew with a marker/); assert.match(seen[0].prompt, /read out exactly what it says/);
    assert.ok(seen[0].img.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff])));
    assert.match(await p.captureByWords({ action: 'drawing', write: false }, { inMeeting: true }), /outside a meeting/);
    assert.equal(posted.length, 1, 'a meeting guest takes no capture');
    pageOpen = false;
    assert.match(await p.captureByWords({ action: 'drawing', write: false }), /no page is open/);
  } finally {
    server.close();
    for (const [n, v] of [['AVATARX_URL', keep.u], ['AVATARX_AGENT_KEY_FILE', keep.k], ['AVATARX_CA_FILE', keep.c]]) { if (v === undefined) delete process.env[n]; else process.env[n] = v; }
  }
});
