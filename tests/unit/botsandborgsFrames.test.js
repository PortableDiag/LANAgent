// AvatarX 0.4.72: pictures in a room's frames, owner-only, from an attached photo or a painted one.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import BotsAndBorgsPlugin, { pictureType, roomForFrame, roomNamed } from '../../src/api/plugins/botsandborgs.js';
import { PluginSettings } from '../../src/models/PluginSettings.js';

PluginSettings.getCached = async () => null;
PluginSettings.setCached = async () => {};

const jpg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(32, 7)]);
const owner = { userId: 'web-user' };

// A fake AvatarX behind the client's own fetchFn hook: nothing leaves the box.
let opts;
const SETS = [
  { id: 'grand-dining', title: 'Grand Dining Room', pictures: [{ node: 'Painting_Piano', label: 'painting over the piano' }], screens: [{ node: 'Screen_1', label: 'screen' }] },
  { id: 'board-room', title: 'Board Room at Night', screens: [{ node: 'Wall_TV', label: 'wall screen' }] },
  { id: 'arcade', title: 'Retro Arcade', screens: [{ node: 'A1', label: 'arcade screen 1' }, { node: 'A2', label: 'screen' }] },
  { id: 'bakery', title: 'Bakery' }];
function avatarx({ frames = [{ node: 'Painting_Piano', label: 'painting over the piano' }, { node: 'Screen_1', label: 'screen' }], status = 200, why = '', captures = [], background = 'grand-dining' } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ax-frames-'));
  fs.writeFileSync(path.join(dir, 'key'), 'k');
  const calls = [];
  const fetchFn = async (url, { method, body, headers }) => {
    calls.push({ method, url: String(url), type: headers?.['Content-Type'], size: body?.length });
    if (/\/video$/.test(url)) return selfieAnswer(JSON.parse(body));
    if (/\/state$/.test(url)) return { ok: true, status: 200, json: async () => ({ background, sets: SETS }) };
    if (/\/captures$/.test(url)) return { ok: true, status: 200, json: async () => ({ captures }) };
    const shot = String(url).match(/\/captures\/(.+)$/);
    if (shot) return { ok: true, status: 200, bytes: async () => Buffer.concat([jpg, Buffer.from(shot[1])]), type: 'image/jpeg' };
    const data = status !== 200 ? { error: why } : method === 'GET'
      ? { room: 'dining', title: 'Grand Dining Room', frames, rooms_with_frames: ['dining'] }
      : { ok: true, room: 'dining', frames: [frames[0]?.node], picture: method === 'POST' ? 'abc.jpg' : null };
    return { ok: status < 300, status, json: async () => data, text: async () => JSON.stringify(data) };
  };
  opts = { url: 'https://avatarx.test', keyFile: path.join(dir, 'key'), fetchFn };
  return calls;
}

let selfieAnswer = () => ({ ok: true, status: 200, bytes: async () => Buffer.from('PNGDATA'), type: 'image/png' });
const plugin = () => Object.assign(new BotsAndBorgsPlugin({ agentModel: {} }), { avatarxOpts: opts });

test('pictureType reads JPEG, PNG and WebP from the bytes, nothing else', () => {
  assert.equal(pictureType(jpg), 'image/jpeg');
  assert.equal(pictureType(Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47]), Buffer.alloc(16)])), 'image/png');
  assert.equal(pictureType(Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBP'), Buffer.alloc(8)])), 'image/webp');
  assert.equal(pictureType(Buffer.from('GIF89a' + 'x'.repeat(20))), null);
});

test('the attached photo goes up in the frame he named, as its own image type', async () => {
  const calls = avatarx();
  const r = await plugin().frameCommand({ frame: 'painting over the piano', _context: { ...owner, attachedFile: { filename: 'selfie.jpg', mimeType: 'image/jpeg', base64: jpg.toString('base64') } } });
  assert.equal(r.success, true, r.error);
  const post = calls.find(c => c.method === 'POST');
  assert.match(post.url, /\/agent\/v1\/pictures\?frame=painting\+over\+the\+piano$/, 'the room showing has it: no set named');
  assert.equal(post.type, 'image/jpeg');
  assert.equal(post.size, jpg.length);
  assert.match(r.result, /Only your own AvatarX page/);
});

test('only the owner changes his room: a contact, another agent or a meeting guest is refused before AvatarX is asked', async () => {
  for (const userId of ['person:pat', 'trellis-peer:Orbit', 'openai:avatarx-meet:x', undefined]) {
    const calls = avatarx();
    const r = await plugin().frameCommand({ frame: 'all', _context: { userId, attachedFile: { mimeType: 'image/jpeg', base64: jpg.toString('base64') } } });
    assert.equal(r.success, false, String(userId));
    assert.equal(calls.length, 0, String(userId));
  }
});

test('nothing attached, nothing to paint, no camera photo: asks for the picture; a non-image file is not taken as one', async () => {
  const calls = avatarx({ captures: [{ id: 'c1', kind: 'clip' }] });
  let r = await plugin().frameCommand({ _context: owner });
  assert.match(r.error, /Send me the picture/);
  r = await plugin().frameCommand({ _context: { ...owner, attachedFile: { filename: 'notes.pdf', mimeType: 'application/pdf', base64: 'JVBERi0=' } } });
  assert.match(r.error, /Send me the picture/);
  r = await plugin().frameCommand({ _context: { ...owner, attachedFile: { filename: 'x.jpg', mimeType: 'image/jpeg' } } });
  assert.match(r.error, /Send me the picture/, 'a file record without its bytes');
  assert.ok(!calls.some(c => c.method === 'POST'), 'nothing hung');
});

test('"put my selfie in the painting" with nothing attached: the newest photo from the AvatarX camera', async () => {
  const calls = avatarx({ captures: [{ id: 'v9', kind: 'clip' }, { id: 'p8', kind: 'photo' }, { id: 'p2', kind: 'photo' }] });
  const r = await plugin().frameCommand({ frame: 'painting over the piano', _context: owner });
  assert.equal(r.success, true, r.error);
  assert.ok(calls.some(c => /\/captures\/p8$/.test(c.url)), 'the newest photo, not the clip');
  assert.equal(calls.find(c => c.method === 'POST').size, jpg.length + 2);
});

test('a painted picture when he describes one', async () => {
  const calls = avatarx();
  const gen = (await import('../../src/services/media/imageGenerationService.js')).default;
  const was = { initialized: gen.initialized, generate: gen.generate };
  gen.initialized = true;
  let asked;
  gen.generate = async (p) => { asked = p; return { images: [{ buffer: jpg }] }; };
  try {
    const r = await plugin().frameCommand({ prompt: 'a sunset over the sea', frame: 'all', _context: owner });
    assert.equal(r.success, true, r.error);
    assert.equal(asked, 'a sunset over the sea');
    assert.match(calls.find(c => c.method === 'POST').url, /frame=all/);
  } finally { Object.assign(gen, was); }
});

test('take down, list, and AvatarX\'s own reason when a frame is unknown', async () => {
  let calls = avatarx();
  let r = await plugin().frameCommand({ take_down: true, frame: 'screen', set: 'the dining room', _context: owner });
  assert.equal(r.success, true);
  const del = calls.find(c => c.method === 'DELETE');
  assert.match(del.url, /\?set=grand-dining&frame=screen$/, 'his name for the room, AvatarX\'s id');
  avatarx();
  r = await plugin().frameCommand({ list: true });
  assert.match(r.result, /Grand Dining Room:\n- painting over the piano\n- screen/);
  avatarx({ frames: [{ node: 'P1', label: 'painting over the sideboard', picture: 'a.jpg' }, { node: 'P2', label: 'painting over the sideboard', picture: 'a.jpg' }, { node: 'P3', label: 'painting by the doors' }] });
  r = await plugin().frameCommand({ list: true });
  assert.match(r.result, /:\n- painting over the sideboard \(2 frames\) \(your picture\)\n- painting by the doors$/);
  avatarx({ frames: [] });
  r = await plugin().frameCommand({ list: true });
  assert.match(r.result, /no frames for pictures/);
  avatarx({ status: 400, why: 'no frame called "mirror" (frames: painting over the piano, screen)' });
  r = await plugin().frameCommand({ frame: 'mirror', _context: { ...owner, attachedFile: { mimeType: 'image/jpeg', base64: jpg.toString('base64') } } });
  assert.match(r.error, /AvatarX said: no frame called "mirror"/);
});

test('the room: his name for it, the room showing, or the one room that has the frame he named', () => {
  assert.deepEqual(roomForFrame({ room: 'the dining room' }, SETS, 'nebula'), { set: 'grand-dining' });
  assert.deepEqual(roomForFrame({ room: 'board room' }, SETS, 'nebula'), { set: 'board-room' });
  assert.deepEqual(roomForFrame({ room: 'Grand Dining Room' }, SETS, null), { set: 'grand-dining' });
  assert.match(roomForFrame({ room: 'kitchen' }, SETS, null).error, /can't find a room called "kitchen".*Grand Dining Room/);
  assert.match(roomForFrame({ room: 'bakery' }, SETS, null).error, /Bakery has no frames/);
  // The room showing has the frame: nothing named (AvatarX takes the room showing).
  assert.deepEqual(roomForFrame({ frame: 'painting over the piano' }, SETS, 'grand-dining'), { set: null });
  // A built-in background (nebula, no spec): the one room with that frame.
  assert.deepEqual(roomForFrame({ frame: 'the painting over the piano' }, SETS, 'nebula'), { set: 'grand-dining' });
  assert.deepEqual(roomForFrame({ frame: 'wall screen' }, SETS, 'arcade'), { set: 'board-room' }, 'the arcade has no wall screen');
  // Two rooms have a "screen": not guessed.
  assert.match(roomForFrame({ frame: 'screen' }, SETS, 'nebula').error, /Say which room/);
  assert.match(roomForFrame({}, SETS, 'nebula').error, /Say which room: Grand Dining Room, Board Room at Night, Retro Arcade/);
  assert.match(roomForFrame({}, SETS, 'bakery').error, /Say which room/);
});

test('"which frames are there" in a room without any names the rooms that have them', async () => {
  avatarx({ background: 'nebula' });
  const r = await plugin().frameCommand({ list: true });
  assert.equal(r.success, true);
  assert.match(r.result, /Say which room: Grand Dining Room, Board Room at Night, Retro Arcade/);
});

test('in nebula, "put my selfie in the painting over the piano" goes to the Grand Dining Room', async () => {
  const calls = avatarx({ background: 'nebula', captures: [{ id: 'p1', kind: 'photo' }] });
  const r = await plugin().frameCommand({ frame: 'painting over the piano', _context: owner });
  assert.equal(r.success, true, r.error);
  assert.match(calls.find(c => c.method === 'POST').url, /\?set=grand-dining&frame=painting\+over\+the\+piano$/);
});

// AvatarX 0.4.74: a selfie at any time (a server-side still), sent to the owner's own Telegram.
import { captureRequest } from '../../src/services/avatar/moveRequest.js';

function withTelegram(p) {
  const sent = [];
  p.agent.interfaces = new Map([['telegram', { authorizedUserId: 42, bot: { telegram: { sendPhoto: async (to, src, o) => { sent.push({ to, size: src.source.length, caption: o.caption }); } } } }]]);
  return sent;
}

test('a selfie: the personal body, portrait by default, in the room he named, sent to his Telegram', async () => {
  const calls = avatarx();
  let asked;
  selfieAnswer = (b) => { asked = b; return { ok: true, status: 200, bytes: async () => Buffer.from('PNGDATA'), type: 'image/png' }; };
  const p = plugin();
  const sent = withTelegram(p);
  const r = await p.captureByWords(captureRequest('take a selfie in the dining room'));
  assert.equal(r, 'Sent you a selfie in the Grand Dining Room on Telegram.');
  assert.deepEqual(asked, { name: 'nod', still: true, framing: 'portrait', role: 'personal', background: 'grand-dining' }, 'no camera phone on this page: the page camera');
  assert.deepEqual(sent, [{ to: 42, size: 7, caption: 'Me in the Grand Dining Room' }]);
  assert.ok(calls.some(c => /\/video$/.test(c.url)));
});

test('a selfie: unknown room, a render already running, and a meeting guest asking', async () => {
  avatarx();
  const p = plugin();
  const sent = withTelegram(p);
  assert.match(await p.captureByWords(captureRequest('send me a selfie in the kitchen')), /don't have a room called "kitchen"/);
  selfieAnswer = () => ({ ok: false, status: 409, text: async () => '{"error":"already making a video"}' });
  assert.match(await p.captureByWords(captureRequest('send me a selfie')), /middle of making a video/);
  assert.equal(await p.captureByWords(captureRequest('send me a selfie'), { inMeeting: true }), null);
  assert.equal(sent.length, 0);
});

test('selfie words: his own selfie or one the camera took are not the agent\'s selfie', () => {
  assert.equal(captureRequest('send me a selfie').action, 'selfie');
  assert.equal(captureRequest('a full body photo of you in the arcade').framing, 'full');
  assert.equal(captureRequest('a full body photo of you in the arcade').room, 'arcade');
  assert.equal(captureRequest('put my selfie in the painting over the piano'), null);
  assert.equal(captureRequest('send me the selfie you took').action, 'send');
  assert.equal(captureRequest('send me a video of you dancing'), null);
  assert.equal(roomNamed('dining', [{ id: 'grand-dining', title: 'Grand Dining Room' }]).id, 'grand-dining');
});

import { phoneFits } from '../../src/services/avatar/avatarx.js';
// AvatarX 0.4.75+: a selfie through the camera phone's front lens, only where the body holds the phone.
test('the camera phone: used when the body holds it, not for a hand too small, and not without the prop', () => {
  const props = [{ name: 'camera_phone', clips: { 'phone-selfie': {} }, fits: { shaT: { clips: { 'phone-selfie': {} } } },
    unsupported: [{ bodies: ['racer-blue'], clips: ['phone-selfie'], reason: 'hand too small' }] }];
  const st = (store, sha = 'x') => ({ role_avatars: { personal: 'a1' }, avatars: [{ id: 'a1', store, sha256: sha }], props });
  assert.equal(phoneFits(st('core')), true, 'the prop\'s own clip');
  assert.equal(phoneFits(st('racer-blue')), false, 'listed as too small');
  assert.equal(phoneFits(st('racer-blue', 'shaT')), true, 'its own fit says it holds one (the 0.6 phone)');
  assert.equal(phoneFits({ ...st('core'), props: [] }), false);
});

test('a selfie with the camera phone: the phone-selfie move through its front lens, in the room showing', async () => {
  const calls = avatarx();
  let asked;
  selfieAnswer = (b) => { asked = b; return { ok: true, status: 200, bytes: async () => Buffer.from('PNG'), type: 'image/png' }; };
  const p = plugin();
  withTelegram(p);
  const ax = await import('../../src/services/avatar/avatarx.js');
  const r = await ax.selfieOnAvatarX({ ...p.avatarxOpts, fetchFn: async (url, init) => /\/state$/.test(url)
    ? { ok: true, status: 200, json: async () => ({ background: 'arcade', animations: ['nod', 'phone-selfie'], role_avatars: { personal: 'a1' }, avatars: [{ id: 'a1', store: 'core' }], props: [{ name: 'camera_phone', clips: { 'phone-selfie': {} } }] }) }
    : p.avatarxOpts.fetchFn(url, init) });
  assert.deepEqual(asked, { name: 'phone-selfie', still: true, framing: 'portrait', role: 'personal', lens: 'front_lens', background: 'arcade' });
  assert.equal(r.lens, 'front_lens');
  assert.ok(calls.length);
});

test('"take a pic of us": the capture asks AvatarX for the frame with both of them', async () => {
  const ax = await import('../../src/services/avatar/avatarx.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ax-us-'));
  fs.writeFileSync(path.join(dir, 'key'), 'k');
  const bodies = [];
  const fetchFn = async (url, { body }) => { bodies.push(JSON.parse(body)); return { ok: true, status: 200, json: async () => ({ id: 'c1' }) }; };
  const o = { url: 'https://ax.test', keyFile: path.join(dir, 'key'), fetchFn };
  await ax.takeCaptureOnAvatarX('photo', { of: 'us', ...o });
  await ax.takeCaptureOnAvatarX('photo', o);
  await ax.takeCaptureOnAvatarX('clip', { of: 'us', seconds: 5, ...o });
  assert.deepEqual(bodies, [{ kind: 'photo', frame: 'us' }, { kind: 'photo' }, { kind: 'clip', seconds: 5 }]);
});
