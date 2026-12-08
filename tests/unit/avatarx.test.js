// AvatarX is an extra body for the agent: the agent pushes which VRM it wears, reusing an entry it already uploaded.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pushModelToAvatarX, pushBlockedToAvatarX, setBlockedSource, blockedEntry, pushClipsToAvatarX, avatarxClipInfo, roomUsesOnAvatarX, useOnAvatarX, avatarxBusy, wearOnAvatarX, grabOnAvatarX, notifyWatchOnAvatarX, noticesOnAvatarX } from '../../src/services/avatar/avatarx.js';

function rig(state) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'avatarx-'));
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify([{ id: 'store-x', name: 'Racer', file: 'x.vrm' }]));
  fs.writeFileSync(path.join(dir, 'x.vrm'), 'vrm-bytes');
  const keyFile = path.join(dir, 'key');
  fs.writeFileSync(keyFile, 'secret\n');
  const calls = [];
  const fetchFn = async (url, o) => {
    calls.push({ url, method: o.method, auth: o.headers.Authorization, body: o.body });
    const json = o.method === 'GET' ? state : o.method === 'POST' ? { avatar: { id: 'new1' } } : {};
    return { ok: true, status: 200, json: async () => json };
  };
  return { opts: { url: 'http://127.0.0.1:8795/', keyFile, vrmDir: dir, fetchFn }, calls };
}

test('not set up: does nothing', async () => {
  assert.equal(await pushModelToAvatarX('store-x', { url: '', keyFile: '' }), 'not connected');
});

test('a new model is uploaded, then made active', async () => {
  const { opts, calls } = rig({ avatars: [] });
  assert.equal(await pushModelToAvatarX('store-x', opts), 'updated');
  assert.deepEqual(calls.map(c => c.method), ['GET', 'POST', 'PATCH']);
  assert.equal(calls[0].auth, 'Bearer secret');
  assert.match(calls[1].url, /\/agent\/v1\/avatars\?name=Racer$/);
  assert.equal(calls[1].body.toString(), 'vrm-bytes');
  assert.deepEqual(JSON.parse(calls[2].body), { active: 'new1' });
});

test('a model already there is reused, because uploads pile up', async () => {
  const { opts, calls } = rig({ avatars: [{ id: 'old7', name: 'Racer' }] });
  await pushModelToAvatarX('store-x', opts);
  assert.deepEqual(calls.map(c => c.method), ['GET', 'PATCH']);
  assert.deepEqual(JSON.parse(calls[1].body), { active: 'old7' });
});

test('a fixed file under the same name goes up and is shown; the same file shown already changes nothing', async () => {
  // 'vrm-bytes' is 9 bytes: a 12-byte copy named Racer is an older file (the store re-published it).
  const changed = rig({ active: 'old7', avatars: [{ id: 'old7', name: 'Racer', size: 12 }] });
  assert.equal(await pushModelToAvatarX('store-x', changed.opts), 'updated');
  assert.deepEqual(changed.calls.map(c => c.method), ['GET', 'POST', 'PATCH']);
  assert.deepEqual(JSON.parse(changed.calls[2].body), { active: 'new1' });
  const same = rig({ active: 'old7', avatars: [{ id: 'old7', name: 'Racer', size: 9 }] });
  assert.equal(await pushModelToAvatarX('store-x', same.opts), 'unchanged');
  assert.deepEqual(same.calls.map(c => c.method), ['GET']);
});

test('an unknown model and a refusal are reported', async () => {
  const { opts } = rig({ avatars: [] });
  await assert.rejects(() => pushModelToAvatarX('nope', opts), /not in the gallery/);
  await assert.rejects(() => pushModelToAvatarX('store-x', { ...opts, fetchFn: async () => ({ ok: false, status: 403 }) }), /403/);
  // AvatarX's reason is kept (the cinema's "1 to 16 marks" showed only as 400).
  await assert.rejects(() => pushModelToAvatarX('store-x', { ...opts, fetchFn: async () => ({ ok: false, status: 400, text: async () => '{"error":"set.json: 1 to 16 marks"}' }) }), /400 \(set\.json: 1 to 16 marks\)/);
});

// AvatarX 0.4.14: the clips the store says a body must not play are refused by AvatarX's own buttons too.
test('blocked clips: sent before the body shows, once, lifted with null; an older AvatarX changes nothing else', async () => {
  assert.equal(blockedEntry(null), null);
  assert.deepEqual(blockedEntry({ reason: 'no dancing', clips: new Set(['roger-rabbit', 'clap-2']) }).clips.filter(c => /^(roger-rabbit|clap_2)$/.test(c)), ['roger-rabbit', 'clap_2']);
  let not = { reason: 'no dancing', clips: new Set(['rumba']) };
  setBlockedSource(async (id) => (id === 'store-x' ? not : null));
  try {
    const t = rig({ avatars: [{ id: 'blk1', name: 'Racer', size: 9 }] });
    await pushModelToAvatarX('store-x', t.opts);
    assert.deepEqual(t.calls.map(c => c.body && JSON.parse(c.body)).filter(Boolean), [{ blocked: { blk1: { clips: ['rumba'], reason: 'no dancing' } } }, { active: 'blk1' }]);
    await pushBlockedToAvatarX('store-x', t.opts);
    assert.equal(t.calls.filter(c => /blocked/.test(c.body || '')).length, 1, 'the same list is not sent twice');
    not = null;
    assert.equal(await pushBlockedToAvatarX('store-x', t.opts), 'blk1');
    assert.deepEqual(JSON.parse(t.calls.at(-1).body), { blocked: { blk1: null } });
    const plain = rig({ avatars: [{ id: 'never', name: 'Racer', size: 9 }] });
    await pushModelToAvatarX('store-x', plain.opts);
    assert.ok(!plain.calls.some(c => /blocked/.test(c.body || '')), 'nothing to block and nothing to lift: not sent');
    not = { reason: 'r', clips: ['rumba'] };
    const old = rig({ avatars: [{ id: 'old1', name: 'Racer', size: 9 }] });
    const inner = old.opts.fetchFn;
    old.opts.fetchFn = async (u, o) => (/blocked/.test(o.body || '') ? { ok: false, status: 400, json: async () => ({}) } : inner(u, o));
    assert.equal(await pushModelToAvatarX('store-x', old.opts), 'updated');
  } finally { setBlockedSource(null); }
});

test('clip info (AvatarX 0.4.35 meeting moves): one call with every clip, only on the full list, keyed by AvatarX name', async () => {
  const { opts, calls } = rig({ gestures: ['wave'], animations: ['turn-left-90', 'handshake', 'wave', 'bnb-wave'] });
  const dir = path.dirname(opts.keyFile);
  const turn = avatarxClipInfo({ loop: false, faces: 'front', energy: 'calm', bodies: 'any' }, { root_motion: { turn_deg: 90 }, tags: ['turn'] });
  assert.deepEqual(turn, { dance: false, loop: false, faces: 'front', energy: 'calm', bodies: 'any', root_motion: { turn_deg: 90 } });
  const hand = avatarxClipInfo({ loop: false, energy: 'normal' }, { pair: { partner_facing: 180, same_clip: true } });
  assert.deepEqual(hand.pair, { partner_facing: 180, same_clip: true });
  assert.equal(avatarxClipInfo({ gesture: 'dance', loop: true }).dance, true);
  const clips = [
    { file: path.join(dir, 'turn-left-90.vrma'), info: turn },
    { file: path.join(dir, 'Handshake.vrma'), info: hand },
    { file: path.join(dir, 'wave.vrma'), info: { dance: false, loop: false } }
  ];
  // A partial push (a fixed clip, one clip to play) never sends clip-info: it would replace the whole file.
  await pushClipsToAvatarX(clips, opts);
  assert.ok(!calls.some(c => /clip-info/.test(c.url)));
  calls.length = 0;
  assert.deepEqual(await pushClipsToAvatarX(clips, { ...opts, allClips: true }), ['turn-left-90', 'handshake', 'bnb-wave']);
  const ci = calls.filter(c => /\/agent\/v1\/clip-info$/.test(c.url));
  assert.equal(ci.length, 1);
  assert.deepEqual(Object.keys(JSON.parse(ci[0].body)), ['turn-left-90', 'handshake', 'bnb-wave']);
  assert.deepEqual(JSON.parse(ci[0].body)['turn-left-90'].root_motion, { turn_deg: 90 });
  // An AvatarX before 0.4.35 (no route) still gets its clips.
  const old = rig({ gestures: [], animations: ['turn-left-90'] });
  const inner = old.opts.fetchFn;
  old.opts.fetchFn = async (u, o) => (/clip-info/.test(u) ? { ok: false, status: 404, json: async () => ({}) } : inner(u, o));
  assert.deepEqual(await pushClipsToAvatarX([clips[0]], { ...old.opts, allClips: true }), ['turn-left-90']);
});

test('room things (AvatarX 0.4.48): read from the room showing, label from uses/labels/verb; use posts the mark', async () => {
  const state = { background: 'shop', animations: ['sit-chair'], sets: [{ id: 'shop', title: 'Record Shop', labels: { deck: { label: 'record player' } },
    marks: [{ id: 'main' }, { id: 'chair', use: ['stand', 'sit'], uses: { node: 'chair', clip: 'sit-chair' } }, { id: 'turn', use: ['turntable'], uses: { node: 'deck', clip: 'dj-scratch' } }] }] };
  const { opts, calls } = rig(state);
  assert.deepEqual(await roomUsesOnAvatarX(opts), { room: 'Record Shop', held: [], things: [
    { mark: 'chair', label: 'sit', verbs: ['sit'], aka: ['chair'], clip: 'sit-chair', haveClip: true },
    { mark: 'turn', label: 'record player', verbs: ['turntable'], aka: ['record player', 'deck'], clip: 'dj-scratch', haveClip: false }],
    grabbables: [], props: [], worn: [] });
  await useOnAvatarX('chair', opts);
  const post = calls.find(c => /\/agent\/v1\/use$/.test(c.url));
  assert.deepEqual(JSON.parse(post.body), { mark: 'chair' });
  assert.deepEqual(await roomUsesOnAvatarX(rig({ background: 'nebula', sets: [] }).opts), { room: null, things: [], grabbables: [], props: [], worn: [], held: [] });
  // No room loaded: a store weapon can still be held, so props and worn are still read (2026-12-07).
  const bare = await roomUsesOnAvatarX(rig({ background: 'nebula', sets: [], props: [{ name: 'akm-rifle' }], worn: [{ name: 'akm-rifle' }] }).opts);
  assert.deepEqual([bare.props, bare.worn], [['akm-rifle'], ['akm-rifle']]);
});

test('places to stand (AvatarX 0.4.51): a later mark with stand and no clip; the first mark and main are not offered', async () => {
  const state = { background: 'board', animations: [], sets: [{ id: 'board', title: 'Board Room', labels: { 'table-top': { label: 'table top' } },
    marks: [{ id: 'door', use: ['stand'] }, { id: 'main', use: ['stand'] }, { id: 'table-top', use: ['stand'] }, { id: 'window', use: ['stand', 'talk'] }] }] };
  const r = await roomUsesOnAvatarX(rig(state).opts);
  assert.deepEqual(r.things.map(t => [t.mark, t.label, t.clip, t.haveClip]), [['table-top', 'table top', null, true], ['window', 'window', null, true]]);
});

test('avatarxBusy reads AvatarX 0.4.53 health busy; older or down is null', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'avx-busy-'));
  const keyFile = path.join(dir, 'key');
  fs.writeFileSync(keyFile, 'k\n');
  const with_ = (body, ok = true) => ({ url: 'http://127.0.0.1:8795', keyFile, fetchFn: async () => ({ ok, status: ok ? 200 : 500, json: async () => body }) });
  assert.deepEqual(await avatarxBusy(with_({ busy: { asks: 1, quiet_s: 2 } })), { asks: 1, quietS: 2, busy: true });
  assert.deepEqual(await avatarxBusy(with_({ busy: { asks: 0, quiet_s: 30 } })), { asks: 0, quietS: 30, busy: true });
  assert.deepEqual(await avatarxBusy(with_({ busy: { asks: 0, quiet_s: null } })), { asks: 0, quietS: null, busy: false });
  assert.deepEqual(await avatarxBusy(with_({ busy: { asks: 0, quiet_s: 600 } })), { asks: 0, quietS: 600, busy: false });
  assert.equal(await avatarxBusy(with_({ status: 'ok' })), null);
  assert.equal(await avatarxBusy(with_({}, false)), null);
  assert.equal(await avatarxBusy({ url: '', keyFile: '' }), null);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('clip-info carries tempo and the pole grip (AvatarX 0.4.55), validated', () => {
  const belly = avatarxClipInfo({ gesture: 'dance', loop: true }, { name: 'Belly Dance', bpm: 129.3, beat0: 0, beats: 36 });
  assert.deepEqual(belly, { dance: true, loop: true, bpm: 129.3, beat0: 0, beats: 36 });
  assert.equal(avatarxClipInfo({ gesture: 'dance' }, { bpm: 75, first_beat_s: 0.367 }).beat0, 0.367);
  // Out of AvatarX's range or malformed: left out, never sent.
  assert.equal(avatarxClipInfo({}, { bpm: 300, beat0: 0 }).bpm, undefined);
  assert.equal(avatarxClipInfo({}, { bpm: 'fast' }).bpm, undefined);
  assert.equal(avatarxClipInfo({}, { bpm: 100, beat0: -1 }).beat0, undefined);
  assert.deepEqual(avatarxClipInfo({}, { pole: { position: [0.1, 1.2, 0.3], axis: [0, 1, 0] } }).pole, { position: [0.1, 1.2, 0.3], axis: [0, 1, 0] });
  assert.equal(avatarxClipInfo({}, { pole: { position: [0.1, 1.2] } }).pole, undefined);
});

test('clip-info carries a clip posture (standing|seated|floor|perch), nothing else', () => {
  assert.equal(avatarxClipInfo({ loop: true }, { posture: 'seated' }).posture, 'seated');
  assert.equal(avatarxClipInfo({ loop: true, posture: 'floor' }, {}).posture, 'floor');
  assert.equal(avatarxClipInfo({}, { posture: 'lying' }).posture, undefined);
  assert.equal(avatarxClipInfo({}, {}).posture, undefined);
  assert.deepEqual(avatarxClipInfo({ loop: true }, { posture: 'seated', posture_role: 'talk' }), { dance: false, loop: true, posture: 'seated', posture_role: 'talk' });
  assert.equal(avatarxClipInfo({}, { role: 'in' }).role, undefined);
  assert.equal(avatarxClipInfo({}, { role: 'talk' }).posture_role, undefined);
});

test('AvatarX 0.4.59: room grabbables, props and worn are read; wear and grab post their bodies', async () => {
  const state = { background: 'night-train', worn: ['king_crown'], props: [{ name: 'king_crown' }, { name: 'mug' }],
    sets: [{ id: 'night-train', title: 'Night Train', marks: [{ id: 'main' }],
      grabbables: [{ node: 'mug', label: 'cup of coffee', about: 'warm', grip: {} }, { node: 'book' }] }] };
  const { opts, calls } = rig(state);
  const r = await roomUsesOnAvatarX(opts);
  assert.deepEqual(r.grabbables, [{ node: 'mug', label: 'cup of coffee', about: 'warm' }, { node: 'book', label: 'book', about: '' }]);
  assert.deepEqual(r.props, ['king_crown', 'mug']);
  assert.deepEqual(r.worn, ['king_crown']);
  await wearOnAvatarX('king_crown', { off: true, ...opts });
  await wearOnAvatarX('queen_crown', opts);
  await grabOnAvatarX('mug', opts);
  const bodies = (re) => calls.filter(c => re.test(c.url)).map(c => JSON.parse(c.body));
  assert.deepEqual(bodies(/\/agent\/v1\/wear$/), [{ prop: 'king_crown', off: true }, { prop: 'queen_crown' }]);
  assert.deepEqual(bodies(/\/agent\/v1\/grab$/), [{ thing: 'mug' }]);
});

test('escape room steps name their marks: open-jar on the niche is an aka', async () => {
  const state = { background: 'desert-tomb', animations: ['arcade-play-loop'], sets: [{ id: 'desert-tomb', title: 'Desert Tomb',
    marks: [{ id: 'main' }, { id: 'use-jar', use: ['play', 'stand'], uses: { clip: 'arcade-play-loop', label: 'stone niche', node: 'niche_frame' } }],
    adventure: { steps: [{ id: 'open-jar', mark: 'use-jar' }, { id: 'take-scarab', mark: 'use-jar' }, { id: 'dial', mark: 'use-dial' }] } }] };
  const r = await roomUsesOnAvatarX(rig(state).opts);
  assert.deepEqual(r.things[0].aka, ['niche frame', 'open jar', 'take scarab']);
});

test('AvatarX 0.4.62 captures: list, fetch bytes, delete, take; no page open is said so', async () => {
  const { capturesOnAvatarX, captureFileFromAvatarX, deleteCaptureOnAvatarX, takeCaptureOnAvatarX } = await import('../../src/services/avatar/avatarx.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'avx-cap-'));
  const keyFile = path.join(dir, 'key'); fs.writeFileSync(keyFile, 'k\n');
  const calls = []; let pageOpen = true;
  const fetchFn = async (url, o) => {
    calls.push({ url: String(url), method: o.method, raw: !!o.raw, body: o.body });
    if (o.method === 'POST' && !pageOpen) return { ok: false, status: 409, json: async () => ({}), text: async () => '{"error":"no page open"}' };
    if (o.raw) return { ok: true, status: 200, json: async () => null, bytes: async () => Buffer.from('JPEGDATA'), type: 'image/jpeg' };
    const json = o.method === 'GET' ? [{ id: 'c2', kind: 'photo', taken_at: '2026-12-04T19:05:00Z', by: 'owner', set: 'board-room' }] : { id: 'c3', kind: 'photo' };
    return { ok: true, status: 200, json: async () => json };
  };
  const opts = { url: 'http://127.0.0.1:8795', keyFile, fetchFn };
  assert.equal((await capturesOnAvatarX(opts))[0].id, 'c2');
  const f = await captureFileFromAvatarX('c2', opts);
  assert.equal(f.data.toString(), 'JPEGDATA'); assert.equal(f.type, 'image/jpeg');
  await deleteCaptureOnAvatarX('c2', opts);
  assert.deepEqual(await takeCaptureOnAvatarX('photo', opts), { id: 'c3', kind: 'photo' });
  await takeCaptureOnAvatarX('clip', { seconds: 90, ...opts });
  assert.deepEqual(JSON.parse(calls.at(-1).body), { kind: 'clip', seconds: 30 });
  pageOpen = false;
  assert.equal(await takeCaptureOnAvatarX('photo', opts), 'no page');
  assert.deepEqual(calls.map(c => [c.method, c.url.replace('http://127.0.0.1:8795', ''), c.raw]).slice(0, 3),
    [['GET', '/agent/v1/captures', false], ['GET', '/agent/v1/captures/c2', true], ['DELETE', '/agent/v1/captures/c2', false]]);
});

test('the real fetcher hands AvatarX refusal text to the error (2.25.973 promised it; 2.25.979 made it true)', async () => {
  const http = await import('node:http');
  const { capturesOnAvatarX, captureFileFromAvatarX } = await import('../../src/services/avatar/avatarx.js');
  const server = http.createServer((req, res) => {
    if (req.url === '/agent/v1/captures') { res.writeHead(400, { 'Content-Type': 'application/json' }); res.end('{"error":"set.json: 1 to 16 marks"}'); return; }
    res.writeHead(200, { 'Content-Type': 'image/png' }); res.end(Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  try {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'avx-real-'));
    const keyFile = path.join(dir, 'key'); fs.writeFileSync(keyFile, 'k\n');
    const opts = { url: `http://127.0.0.1:${server.address().port}`, keyFile };
    await assert.rejects(() => capturesOnAvatarX(opts), /400 \(set\.json: 1 to 16 marks\)/);
    const f = await captureFileFromAvatarX('x', opts);
    assert.deepEqual([...f.data], [0x89, 0x50, 0x4e, 0x47]); assert.equal(f.type, 'image/png');
  } finally { server.close(); }
});

test('a changed lent body replaces its older copies; other links and unlent bodies stay (2026-12-04: 4 Tsukushi)', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'avx-lent-'));
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify([{ id: 'store-t', name: 'Tsukushi', file: 't.vrm' }]));
  fs.writeFileSync(path.join(dir, 't.vrm'), 'new-bytes!');
  const keyFile = path.join(dir, 'key'); fs.writeFileSync(keyFile, 'k\n');
  const state = { active: 'old1', avatars: [
    { id: 'old1', name: 'Tsukushi', size: 3, link: 'lnk_a' }, { id: 'old2', name: 'Tsukushi', size: 4, link: 'lnk_a' },
    { id: 'other', name: 'Tsukushi', size: 5, link: 'lnk_b' }, { id: 'mine', name: 'Tsukushi', size: 6 }] };
  const calls = [];
  const fetchFn = async (url, o) => {
    calls.push(`${o.method} ${String(url).replace(/^http:\/\/[^/]+/, '').replace(/\?.*/, '')}`);
    return { ok: true, status: 200, json: async () => (o.method === 'GET' ? state : o.method === 'POST' ? { avatar: { id: 'new1' } } : {}) };
  };
  const opts = { url: 'http://127.0.0.1:8795', keyFile, vrmDir: dir, fetchFn, link: 'lnk_a' };
  assert.equal(await pushModelToAvatarX('store-t', opts), 'updated');
  const del = calls.filter(c => c.startsWith('DELETE'));
  assert.deepEqual(del, ['DELETE /agent/v1/avatars/old1', 'DELETE /agent/v1/avatars/old2']);
  assert.ok(calls.indexOf('PATCH /agent/v1/state') < calls.indexOf(del[0]), 'the new copy shows before the old goes');
});

test('watch notes (AvatarX 0.4.123): the same note still unread is not sent again; a read one is', async () => {
  const unread = rig({ notices: [{ id: 'n1', text: 'New from Bots & Borgs: akm-rifle.', read: false }], unread: 1 });
  assert.deepEqual(await notifyWatchOnAvatarX('New from **Bots & Borgs**: akm-rifle.', 'store', 'ALICE', unread.opts), { id: 'n1', already: true });
  assert.deepEqual(unread.calls.map(c => c.method), ['GET']);
  const read = rig({ notices: [{ id: 'n1', text: 'New from Bots & Borgs: akm-rifle.', read: true }], unread: 0 });
  await notifyWatchOnAvatarX('New from Bots & Borgs: akm-rifle.', 'store', 'ALICE', read.opts);
  assert.deepEqual(read.calls.map(c => c.method), ['GET', 'POST']);
  assert.deepEqual(await noticesOnAvatarX(read.opts), { notices: [{ id: 'n1', text: 'New from Bots & Borgs: akm-rifle.', read: true }], unread: 0 });
});
