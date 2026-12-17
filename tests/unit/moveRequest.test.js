// The owner's evening on AvatarX, 2026-11-24, word for word as the voice passed it on: five turns for one Roger Rabbit,
// each cut by a salute after 3 s.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { comeHereRequest, npcRequest, sizeRequest, stayBySideRequest, whereAmIRequest, captureRequest, moveRequest, placeRequest, pointedAt, putOnRequest, secondsAsked, useRequest, wearRequest, grabRequest } from '../../src/services/avatar/moveRequest.js';
import { autoEmote, _resetEmoteClock } from '../../src/services/avatar/autoEmote.js';
import { talkInstructions } from '../../src/services/voiceTalk.js';
import BotsAndBorgsPlugin from '../../src/api/plugins/botsandborgs.js';
import { PluginSettings } from '../../src/models/PluginSettings.js';

const labels = ['Roger Rabbit', 'Groove', 'Dance', 'Can Can', 'Booty Shake', 'Jump', 'Wave', 'Cupcake Wish', 'Running Man'];
const kind = (t, o = {}) => { const r = moveRequest(t, { labels, ...o }); return r && [r.kind, r.label, r.seconds].filter(x => x !== undefined).join(' '); };

test('every sentence of that evening is a Roger Rabbit', () => {
  for (const [t, want] of [
    ['They asked: can you do the Roger Rabbit? Please answer with what I can and can\'t do, and any related capability notes.', 'named Roger Rabbit'],
    ['The owner says I have an animation API from Bots & Borgs and can do the Roger Rabbit. What can I actually trigger, and how should I do it? Please provide the exact capabilities and any steps or command format if available.', 'named Roger Rabbit'],
    ['They want me to make my current avatar play the Roger Rabbit animation. Please provide the exact command or action to engage it, including any API call format, identifiers, or parameters, and any constraints. If I cannot directly execute it from here, state that clearly and provide the steps they should use.', 'named Roger Rabbit'],
    ['They want me to play the Roger Rabbit animation again on my current avatar. Please run it again and confirm status.', 'named Roger Rabbit'],
    ['They want the Roger Rabbit animation to loop for about 10 to 15 seconds because it’s short. Please loop it appropriately on my current avatar and confirm status and any constraints, like exact duration or loop count if relevant.', 'named Roger Rabbit 15'],
    ['do the roger rabbit', 'named Roger Rabbit'], ['Roger Rabbit!', 'named Roger Rabbit'], ['can-can please', 'named Can Can'], ['do a jump', 'named Jump'], ['do the groove for a minute', 'named Groove 60'],
    ['can you dance?', 'dance'], ['Dance for me', 'dance'], ['Show me some dances', 'dance'], ['they want me to dance', 'dance'], ["let's see you dance", 'dance'], ['what dances can you do?', 'list'], ['which moves do you have', 'list']
  ]) assert.equal(kind(t), want, t);
});

test('after a move: another, again, longer; with none before they are nothing', () => {
  const recent = { label: 'Groove' };
  assert.equal(kind('Try another', { recent }), 'another'); assert.equal(kind('do a different one', { recent }), 'another'); assert.equal(kind('again!', { recent }), 'again');
  assert.equal(kind('keep going', { recent }), 'again 30'); assert.equal(kind('do it again for 20 seconds', { recent }), 'again 20');
  assert.equal(kind('Try another'), null); assert.equal(kind('again'), null);
});

test('talk about dancing, another medium or another day is not a move', () => {
  for (const t of ['send Jo a video of you doing the roger rabbit', 'what is the history of the roger rabbit', 'I went to a dance and it was great', 'tell me a story about a dancing bear', 'remind me to do the running man tomorrow',
    'play some dance music', 'do you know the roger rabbit?', 'why did you stop dancing?', 'how much does the Can Can cost', 'what is the weather', 'I will jump in the shower', 'did you do the Roger Rabbit?', '', 'call mom and dance']) assert.equal(kind(t, { recent: { label: 'Groove' } }), null, t);
});

test('how long', () => {
  for (const [t, n] of [['for 10 to 15 seconds', 15], ['20s', 20], ['for half a minute', 30], ['2 minutes', 120], ['a minute', 60], ['10 minutes', 120], ['longer', 30], ['dance', null]]) assert.equal(secondsAsked(t), n, t);
});

function rig({ takes = true } = {}) {
  PluginSettings.getCached = async () => null; PluginSettings.setCached = async () => {};
  const p = new BotsAndBorgsPlugin({ interfaces: new Map(), agentModel: { activeVRMModel: 'store-vrm-racer-red' } });
  p.logger = { info() {}, warn() {}, error() {}, debug() {} };
  p.vrmRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'move-')); fs.mkdirSync(path.join(p.vrmRoot, 'animations'));
  const f = (name, label, x = {}) => ({ kind: 'animation', name, label, tags: [], gesture: 'dance', loop: true, seconds: 4.8, ...x });
  const files = [f('roger.vrma', 'Roger Rabbit'), f('groove.vrma', 'Groove', { seconds: 4 }), f('roger-in.vrma', 'Roger Rabbit In', { role: 'in' }), f('cup.vrma', 'Cupcake Wish', { gesture: null, loop: false, seconds: 6 })];
  fs.writeFileSync(path.join(p.vrmRoot, 'animations', 'store.json'), JSON.stringify(files.map(x => ({ file: `store/pack/${x.name}`, label: x.label, loop: x.loop, seconds: x.seconds }))));
  p.libraryItems = async () => [{ variant: 'pack', title: 'Pack', files }];
  p.wornBody = async () => 'female'; p.bodyOf = async () => 'female'; p.unsupportedProps = async () => new Map(); p.requiredProps = async () => new Map(); p.storeOffer = async () => ''; p.propsForBody = async () => []; p.clipsNotFor = async () => null;
  const pages = []; p.playOnPages = async (c) => { pages.push(c); return 1; };
  return { p, pages };
}

test('a dance goes on for about 15 s of whole passes, as long as was asked, and a move that does not loop plays once', async () => {
  const { p, pages } = rig();
  assert.equal(await p.moveByWords('They asked: can you do the Roger Rabbit? Please answer with what I can.'), 'Doing the Roger Rabbit.');
  assert.ok(Math.abs(pages[0].seconds - 19.2) < 0.01, 'four passes of 4.8 s'); assert.ok(p._move.until > Date.now() + 20000);
  await p.moveByWords('do the roger rabbit for 10 seconds'); assert.ok(Math.abs(pages[1].seconds - 14.4) < 0.01);
  await p.moveByWords('make a cupcake wish, do the cupcake wish'); assert.equal(pages[2].seconds, undefined);
  assert.match(await p.moveByWords('what dances can you do?'), /^I can do Roger Rabbit and Groove\. Which one\?$/);
  await p.moveByWords('do the groove'); for (let i = 0; i < 6; i++) { await p.moveByWords('try another'); assert.notEqual(pages.at(-1).label, pages.at(-2).label); }
  assert.equal(await p.moveByWords('what is the weather'), null);
  assert.match(await p.bodyBrief(), /Dances you can do: Roger Rabbit, Groove\. Other moves: Cupcake Wish\./);
  clearTimeout(p._moveTimer);
});

test('an AvatarX that plays a clip once gets it again at the end of each pass, until another move', async () => {
  const { p } = rig(); const played = [];
  p._move = { label: 'x' }; p.repeatOnAvatarX('roger', 0.02, 0.08, async (n) => { played.push(n); });
  await new Promise(r => setTimeout(r, 200)); assert.equal(played.length, 3, 'four passes in all');
  p._move = { label: 'y' }; p.repeatOnAvatarX('roger', 0.02, 10, async (n) => { played.push(n); }); p._move = { label: 'z' };
  await new Promise(r => setTimeout(r, 80)); assert.equal(played.length, 3);
});

test('no emote over a move, the face still follows; with none moving the emote plays', async () => {
  const sent = []; const call = async (m, r, b) => { if (m === 'GET') return { animations: ['emote-salute'], gestures: [], moods: ['neutral', 'happy'], mood: 'neutral' }; sent.push(JSON.parse(b)); };
  const go = (moving) => { _resetEmoteClock(); sent.length = 0; return autoEmote({ userText: 'dance', replyText: 'Doing it.', call, generate: async () => ({ content: '{"move":"emote-salute","face":"happy"}' }), moving: () => moving }); };
  await go(true); assert.deepEqual(sent, [{ mood: 'happy' }]);
  await go(false); assert.deepEqual(sent, [{ mood: 'happy' }, { name: 'emote-salute' }]);
});

test('"the Roger Rabbit." with a full stop, and an item instead of words, are the Roger Rabbit; a question is a yes', async () => {
  const { p } = rig();
  assert.equal((await p.chooseClip({ asked: 'and can do the Roger Rabbit. What next?' })).choice.file.label, 'Roger Rabbit');
  assert.equal((await p.chooseClip({ item: 'Roger Rabbit', asked: 'run it' })).choice.file.label, 'Roger Rabbit');
  p.findClips = async () => ['Roger Rabbit', 'Roger Rabbit In', 'Roger Rabbit Once'].map(name => ({ name, owned: true }));
  assert.match((await p.findClipCommand({ clip: 'Roger Rabbit' })).result, /^Yes, I can do the Roger Rabbit\./);
  assert.match(talkInstructions({ name: 'A', owner: 'Pat', surface: 'avatar', body: 'You are on screen.' }), /You are on screen\. When Pat asks for a dance/);
});

test('AvatarX gets a length it takes, and its answer is passed on', async () => {
  const { playOnAvatarX } = await import('../../src/services/avatar/avatarx.js');
  const keyFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'axk-')), 'k'); fs.writeFileSync(keyFile, 'k');
  for (const [s, want] of [[124.8, 120], [0.2, 0.5], [19.2, 19.2], [null, undefined]]) {
    let sent, got; await playOnAvatarX('roger', { url: 'https://ax', keyFile, seconds: s, onAnswer: (r) => { got = r; }, fetchFn: async (u, o) => { sent = JSON.parse(o.body); return { ok: true, status: 200, json: async () => ({ ok: true, seconds: sent.seconds }) }; } });
    assert.equal(sent.seconds, want); assert.equal(got.seconds, want);
  }
});

// Said by voice, 2026-11-24 22:34: "do the twerk dance" did a plain Dance.
test('"do the twerk dance" is Twerk 2; a described dance is found by meaning, one it lacks is said; plain dancing needs no model', async () => {
  assert.deepEqual(moveRequest('do the twerk dance', { labels: ['Dance', 'Twerk 2', 'Can Can'] }), { kind: 'named', label: 'Twerk 2' });
  assert.deepEqual(moveRequest('dab', { labels: ['Dab'] }), { kind: 'named', label: 'Dab' });
  const { p, pages } = rig(); const lib = await p.libraryItems();
  lib[0].files.push({ kind: 'animation', name: 'twerk-2.vrma', label: 'Twerk 2', tags: [], gesture: 'dance', loop: true, seconds: 16.2 }, { kind: 'animation', name: 'dance.vrma', label: 'Dance', tags: [], gesture: 'dance', loop: true, seconds: 4 });
  let asked = 0, answer = '0';
  p.agent.providerManager = { getCurrentProvider: async () => ({}), providerNameOf: () => 'openrouter', generateResponse: async () => { asked++; return { content: answer }; } };
  await p.moveByWords('do the twerk dance'); assert.equal(pages.at(-1).label, 'Twerk 2');
  for (const t of ['dance for me', 'can you dance?', "let's see you dance", 'show me some dances']) { await p.moveByWords(t); }
  assert.equal(asked, 0);
  answer = '2'; await p.moveByWords('do that dance where you sway your hips'); assert.equal(asked, 1); assert.equal(pages.at(-1).label, 'Groove');
  answer = '-1'; assert.match(await p.moveByWords('do the moonwalk dance'), /^I have no move for that yet/);
  assert.equal((await p.chooseClip({ asked: 'do the twerk', clip: null })).choice.file.label, 'Twerk 2');
});

test('a head shake is never a booty shake', async () => {
  const { emotesHeld } = await import('../../src/services/avatar/autoEmote.js');
  assert.deepEqual(emotesHeld(['booty-shake', 'maracas-shake', 'bnb-booty-shake', 'booty-shake-facing-away']), []);
  for (const n of ['emote-shake', 'shake_head', 'bnb-shake', 'emote-head-shake']) assert.equal(emotesHeld([n])[0]?.key, 'shake_head', n);
});

test('room props (AvatarX 0.4.48): sit, play, stand up, and what is not a request', () => {
  const things = [
    { mark: 'chair', label: 'comfy chair', verbs: ['sit'] },
    { mark: 'deck', label: 'record player', verbs: ['turntable'] }
  ];
  assert.deepEqual(useRequest('sit in the comfy chair', things), { mark: 'chair' });
  assert.deepEqual(useRequest('go sit in the chair', things), { mark: 'chair' });
  assert.deepEqual(useRequest('take a seat', things), { mark: 'chair' });
  assert.deepEqual(useRequest('play the record player', things), { mark: 'deck' });
  assert.deepEqual(useRequest('stand up', things), { mark: 'none' });
  assert.deepEqual(useRequest('get off the chair', things), { mark: 'none' });
  assert.equal(useRequest('do you like the chair?', things), null);
  assert.equal(useRequest('play some music on youtube', things), null);
  assert.equal(useRequest('sit in the chair tomorrow', things), null);
  assert.equal(useRequest('sit in the chair', []), null);
  assert.equal(useRequest('what a nice room', things), null);
});

test('places to stand (AvatarX 0.4.51): "stand on the table top", while "stand up" still stands up', () => {
  const things = [{ mark: 'chair', label: 'comfy chair', verbs: ['sit'] }, { mark: 'table-top', label: 'table top', verbs: ['stand'] }];
  assert.deepEqual(useRequest('stand on the table top', things), { mark: 'table-top' });
  assert.deepEqual(useRequest('climb on the table', things), { mark: 'table-top' });
  assert.deepEqual(useRequest('stand up', things), { mark: 'none' });
});

test('a room named like another medium (live 2026-12-04): "go to the record shop" is a place, "record a video" is not', () => {
  const names = ['Record Shop', 'record shop', 'Observatory Dome at Night'];
  assert.equal(placeRequest('go to the record shop', names), 'go');
  assert.equal(placeRequest('go to the record shop'), null);
  assert.equal(placeRequest('record a video in the observatory', names), null);
});

test('room props: a thing the room lacks is named back, never swapped for the only seat (live 2026-12-04)', () => {
  const things = [{ mark: 'stool', label: 'listening stool', verbs: ['sit'] }, { mark: 'turntable', label: 'turntable', verbs: ['turntable'] }];
  assert.deepEqual(useRequest('sit in the hot tub', things), { missing: 'hot tub' });
  assert.deepEqual(useRequest('sit on the stool please', things), { mark: 'stool' });
  assert.deepEqual(useRequest('sit down', things), { mark: 'stool' });
  assert.deepEqual(useRequest('take a seat', things), { mark: 'stool' });
});

// AvatarX 0.4.46 pointing arrives as text on the owner's message. Read whole, "record" in the Record Shop's name read as
// "record a video" and every move or use said while pointing did nothing (2026-12-04).
test('pointing: the note is context, "there/that" is the pointed thing', () => {
  const things = [{ mark: 'stool', label: 'stool', verbs: ['sit'] }, { mark: 'deck', label: 'turntable', verbs: ['play'] }];
  const note = (l, about = 'a red bar stool by the counter') => ` (I am pointing at the ${l} in the Record Shop: ${about}.)`;
  assert.deepEqual(pointedAt('sit there' + note('bar stool')), { words: 'sit there', pointed: { label: 'bar stool', set: 'Record Shop', about: 'a red bar stool by the counter' } });
  assert.deepEqual(pointedAt('just words'), { words: 'just words', pointed: null });
  const use = (w, l, about) => { const r = pointedAt(w + note(l, about)); return useRequest(r.words, things, { pointed: r.pointed }); };
  assert.deepEqual(use('sit there', 'bar stool'), { mark: 'stool' });
  assert.deepEqual(use('sit on that', 'stool'), { mark: 'stool' });
  assert.deepEqual(use('play this', 'turntable', 'a belt-drive deck spinning a record, music on'), { mark: 'deck' });
  assert.deepEqual(use('sit there', 'counter'), { unusable: 'counter' });
  // The Record Shop as AvatarX lists it: the deck's node is "DJ counter"; the record on it says so in its note.
  const shop = [{ mark: 'turntable', label: 'turntable', aka: ['DJ counter', 'dj counter'], verbs: ['turntable'] }, { mark: 'stool', label: 'listening stool', aka: ['listening stool', 'stool'], verbs: ['sit'] }];
  const inShop = (w, l, about) => { const r = pointedAt(`${w} (I am pointing at the ${l} in the Record Shop: ${about}.)`); return useRequest(r.words, shop, { pointed: r.pointed }); };
  assert.deepEqual(inShop('play that', 'DJ counter', 'The shop counter with a record deck and an amplifier'), { mark: 'turntable' });
  assert.deepEqual(inShop('play that', 'record', 'A vinyl record on the turntable'), { mark: 'turntable' });
  assert.deepEqual(inShop('sit there', 'listening stool', 'A round stool by the counter'), { mark: 'stool' });
  assert.deepEqual(inShop('use that', 'shop window', ''), { unusable: 'shop window' });
  // Named in the words wins over the pointing.
  assert.deepEqual(use('play the turntable', 'counter'), { mark: 'deck' });
  // A question about the pointed thing is for the model.
  assert.equal(use('can you see this?', 'stool'), null);
  assert.equal(use('what do you think of that?', 'turntable'), null);
  // Moves and places read the words alone.
  const w = pointedAt('dance here' + note('stool')).words;
  assert.deepEqual(moveRequest(w, { labels: ['Dance'] }), { kind: 'dance' });
  assert.equal(placeRequest(pointedAt('what do you think of that?' + note('turntable')).words, ['Record Shop']), null);
});

// The club sets (Pole Stage Lounge, 2026-12-04): the pole is a mark with use ["dance","pole"]; catwalk is a dance mark
// AvatarX cannot walk to yet (400), so it stays a plain dance.
test('dance on the pole uses the room pole; other dances stay dances', () => {
  const club = [{ mark: 'main', label: 'the pole', aka: ['the pole', 'pole'], verbs: ['dance', 'pole'] },
    { mark: 'booth-l-1', label: 'left booth, outer seat', aka: ['left booth'], verbs: ['sit', 'viewer'] }];
  assert.deepEqual(useRequest('dance on the pole', club), { mark: 'main' });
  assert.deepEqual(useRequest('dance at the pole for me', club), { mark: 'main' });
  assert.deepEqual(useRequest('go to the pole', club), { mark: 'main' });
  assert.equal(useRequest('dance on the catwalk', club), null);
  assert.equal(useRequest('dance in the booth', club), null);
  assert.equal(useRequest('dance for me', club), null);
  assert.deepEqual(useRequest('sit in the booth', club), { mark: 'booth-l-1' });
  const r = pointedAt('dance there (I am pointing at the pole in the Pole Stage Lounge: a chrome pole.)');
  assert.deepEqual(useRequest(r.words, club, { pointed: r.pointed }), { mark: 'main' });
});

test('the seat sharing the most words wins (Velvet Club, 2026-12-04)', () => {
  const seats = ['ringside left armchair 1', 'ringside left armchair 2', 'ringside center armchair 1', 'ringside center armchair 2', 'ringside right armchair 1']
    .map((label, i) => ({ mark: `s${i}`, label, verbs: ['sit', 'viewer'] }));
  assert.deepEqual(useRequest('sit in the ringside center armchair', seats), { mark: 's2' });
  assert.deepEqual(useRequest('sit in center armchair 2', seats), { mark: 's3' });
  assert.deepEqual(useRequest('sit in the right armchair', seats), { mark: 's4' });
  assert.deepEqual(useRequest('sit in an armchair', seats), { mark: 's0' });
});

test('an unresolved point (raw mesh node) reads as words', () => {
  assert.equal(pointedAt('use that (I am pointing at the wall_right in the Space Station Cabin.)').pointed.label, 'wall right');
  const things = [{ mark: 'bunk', label: 'bunk', aka: ['bed'], verbs: ['sit'] }];
  const r = pointedAt('sit there (I am pointing at the room_outer in the Space Station Cabin.)');
  assert.deepEqual(useRequest(r.words, things, { pointed: r.pointed }), { unusable: 'room outer' });
});

test('table things: read, drink, pick up act only on a thing the room has', () => {
  const train = [{ mark: 'paper', label: 'newspaper', aka: ['folded newspaper'], verbs: ['read'] },
    { mark: 'cup', label: 'coffee cup', aka: ['mug'], verbs: ['drink'] }, { mark: 'seat-a', label: 'window seat', verbs: ['sit'] }];
  assert.deepEqual(useRequest('read the newspaper', train), { mark: 'paper' });
  assert.deepEqual(useRequest('drink your coffee', train), { mark: 'cup' });
  assert.deepEqual(useRequest('pick up the cup', train), { mark: 'cup' });
  assert.equal(useRequest('read me the news', train), null);
  assert.equal(useRequest('read the article on the website', train), null);
  assert.equal(useRequest('drink a toast to the team', train), null);
  const r = pointedAt('pick that up (I am pointing at the folded newspaper in the Night Train Carriage.)');
  assert.deepEqual(useRequest(r.words, train, { pointed: r.pointed }), { mark: 'paper' });
});

// Store 4784 #49: loops get role "talk"/"idle". Only in/out/once are companions; an "idle" loop still takes its
// companions' required prop (mug-sip-idle needs the mug).
test('requiredProps: an idle-role loop inherits its companions\' need', async () => {
  PluginSettings.getCached = async () => null;
  const p = new BotsAndBorgsPlugin({ interfaces: new Map(), agentModel: {} });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'req-'));
  p.libraryDir = () => dir;
  fs.mkdirSync(path.join(dir, 'vrm-props-pack-1'));
  fs.writeFileSync(path.join(dir, 'vrm-props-pack-1', 'clips.json'), JSON.stringify({ clips: [
    { file: 'mug-sip-idle.vrma', posture_role: 'idle', posture: 'standing' },
    { file: 'mug-sip-idle-in.vrma', role: 'in', props: [{ prop: 'mug', need: 'required' }] },
    { file: 'seated-talk-loop.vrma', posture_role: 'talk', posture: 'seated' }
  ] }));
  const need = await p.requiredProps('vrm-props-pack-1');
  assert.deepEqual(need.get('mug-sip-idle.vrma'), ['mug']);
  assert.equal(need.get('seated-talk-loop.vrma'), undefined);
  fs.rmSync(dir, { recursive: true, force: true });
});

// AvatarX 0.4.59 worn props (4784 #96/#135): a prop put on stays on until it is taken off.
test('wearRequest: put on, take off, all off; a placement or music is not a wear', () => {
  const props = ['king_crown', 'queen_crown', 'balloon', 'book', 'mug'];
  assert.deepEqual(wearRequest('put the crown on', props), { prop: 'king_crown' });
  assert.deepEqual(wearRequest('put your crown on please', props), { prop: 'king_crown' });
  assert.deepEqual(wearRequest('wear the queen crown', props), { prop: 'queen_crown' });
  assert.deepEqual(wearRequest('take the crown off', props, ['queen_crown']), { prop: 'queen_crown', off: true });
  assert.deepEqual(wearRequest('take it off', props, ['king_crown']), { prop: 'king_crown', off: true });
  assert.deepEqual(wearRequest('take everything off', props, ['king_crown', 'balloon']), { prop: 'none' });
  assert.deepEqual(wearRequest('wear the tiara', props), { missing: 'tiara' });
  for (const s of ['put the book on the table', 'put me on the stage', 'put on some music', 'put a dance on', 'take off your jacket', 'take a seat']) assert.equal(wearRequest(s, props), null, s);
});

// AvatarX 0.4.59 grabbables (4784 #110/#135): a room thing taken in the hand, and put back.
test('grabRequest: the room thing named, a drink or the paper, pointing; ordinary requests stay ordinary', () => {
  const train = [{ node: 'newspaper', label: 'newspaper' }, { node: 'mug', label: 'cup of coffee' }, { node: 'book', label: 'book' }];
  assert.deepEqual(grabRequest('pick up the newspaper', train), { thing: 'newspaper' });
  assert.deepEqual(grabRequest('read the paper', train), { thing: 'newspaper' });
  assert.deepEqual(grabRequest('drink your coffee', train), { thing: 'mug' });
  assert.deepEqual(grabRequest('pick up the cup', train), { thing: 'mug' });
  assert.deepEqual(grabRequest('grab the book', train), { thing: 'book' });
  assert.deepEqual(grabRequest('put it down', train), { thing: 'none' });
  assert.deepEqual(grabRequest('pick that up', train, { pointed: { label: 'newspaper' } }), { thing: 'newspaper' });
  for (const s of ['read me the news', 'take a seat', 'tell me about the book club']) assert.equal(grabRequest(s, train), null, s);
  assert.equal(grabRequest('pick up the newspaper', []), null);
});

// Escape rooms (adventure/1, Desert Tomb, 4784 #111/#142): the steps are uses of marks; players turn, open, push.
test('escape room: turn the dial, open the jar, turn the mirror; ordinary turns stay ordinary', () => {
  const tomb = [{ mark: 'use-dial', label: 'code dial', aka: ['dial panel', 'dial'], verbs: ['play'] },
    { mark: 'use-jar', label: 'stone niche', aka: ['niche frame', 'open jar', 'take scarab'], verbs: ['play'] },
    { mark: 'use-sarcophagus', label: 'sarcophagus lid', aka: ['sarcophagus', 'place scarab'], verbs: ['play'] },
    { mark: 'use-mirror', label: 'bronze mirror', aka: ['mirror pivot', 'mirror'], verbs: ['play'] },
    { mark: 'seat-bench', label: 'stone bench', verbs: ['sit'] }];
  assert.deepEqual(useRequest('turn the dial', tomb), { mark: 'use-dial' });
  assert.deepEqual(useRequest('open the jar', tomb), { mark: 'use-jar' });
  assert.deepEqual(useRequest('turn the mirror', tomb), { mark: 'use-mirror' });
  assert.deepEqual(useRequest('push the sarcophagus lid', tomb), { mark: 'use-sarcophagus' });
  for (const s of ['turn around', 'turn on the lights', 'pull up a chair', 'press play']) assert.equal(useRequest(s, tomb), null, s);
});

// AvatarX 0.4.61 (4784 #151): a place step fires when the agent uses the target's mark while holding the thing.
test('putOnRequest: put the held thing on a room thing; the body itself and unknown targets are not this', () => {
  const tomb = [{ mark: 'use-jar', label: 'stone niche', aka: ['niche frame', 'open jar'], verbs: ['play'] },
    { mark: 'use-sarcophagus', label: 'sarcophagus lid', aka: ['sarcophagus', 'place scarab'], verbs: ['play'] },
    { mark: 'seat-bench', label: 'stone bench', verbs: ['sit'] }];
  assert.deepEqual(putOnRequest('put the scarab on the sarcophagus', tomb), { mark: 'use-sarcophagus' });
  assert.deepEqual(putOnRequest('place the golden scarab onto the sarcophagus lid', tomb), { mark: 'use-sarcophagus' });
  assert.deepEqual(putOnRequest('put it in the niche', tomb), { mark: 'use-jar' });
  assert.deepEqual(putOnRequest('put it there', tomb, { pointed: { label: 'sarcophagus' } }), { mark: 'use-sarcophagus' });
  for (const s of ['put me on the bench', 'put the scarab on the moon', 'put it down', 'put it there']) assert.equal(putOnRequest(s, tomb), null, s);
});

// AvatarX 0.4.62 camera captures (4784 #166/#169/#187): the owner asks for his shots on Telegram, or for a new one.
test('captureRequest: take, send, delete, list; a new video of the agent is not a capture', () => {
  const cases = [
    ['take a picture of us', { action: 'take', kind: 'photo', count: 1, of: 'us' }],
    ['record a video for 10 seconds', { action: 'take', kind: 'clip', count: 1, seconds: 10 }],
    ['film us', { action: 'take', kind: 'clip', count: 1, seconds: null }],
    ['send me the last photo', { action: 'send', kind: 'photo', count: 1 }],
    ['send me that picture', { action: 'send', kind: 'photo', count: 1 }],
    ['send me those two pictures', { action: 'send', kind: 'photo', count: 2 }],
    ['send me the video', { action: 'send', kind: 'clip', count: 1 }],
    ['send me the pictures I took in VR', { action: 'send', kind: 'photo', count: 'all' }],
    ['send me the picture you took of us', { action: 'send', kind: 'photo', count: 1 }],
    ['delete the last two photos', { action: 'delete', kind: 'photo', count: 2 }],
    ['how many photos did I take', { action: 'list', kind: 'photo', count: 'all' }],
    ['what videos do we have', { action: 'list', kind: 'clip', count: 'all' }]
  ];
  for (const [s, want] of cases) assert.deepEqual(captureRequest(s), want, s);
  for (const s of ['send me a video of you dancing', 'take a seat', 'what is a photograph', 'I took a photo yesterday']) assert.equal(captureRequest(s), null, s);
  // A photo of the two of them (AvatarX 0.4.77): the agent posed beside the owner.
  for (const s of ['take a pic of us', 'take a picture of the two of us', 'take a photo with me', 'take us a selfie']) assert.deepEqual(captureRequest(s), { action: 'take', kind: 'photo', count: 1, of: 'us' }, s);
  assert.deepEqual(captureRequest('take a picture'), { action: 'take', kind: 'photo', count: 1 });
  // A new picture of the agent is a selfie (AvatarX 0.4.74 still), not a camera capture.
  assert.equal(captureRequest('send me a picture of you').action, 'selfie');
});

// AvatarX 0.4.81: hand a held thing back to the owner.
test('giveRequest: "hand it back" and "hand me the cocoa" give; "give me the weather" and "give it a try" do not', async () => {
  const { giveRequest } = await import('../../src/services/avatar/moveRequest.js');
  const held = [{ hand: 'right', thing: 'cocoa_mug' }];
  for (const s of ['hand it back', 'give it back to me', 'toss it to me', 'pass it over']) assert.deepEqual(giveRequest(s, held), { give: '' }, s);
  assert.deepEqual(giveRequest('hand me the cocoa', held), { give: 'cocoa_mug' });
  assert.deepEqual(giveRequest('give me the mug back', held), { give: 'cocoa_mug' });
  for (const s of ['give me the weather', 'give it a try', 'give me a minute', 'hand me the newspaper']) assert.equal(giveRequest(s, held), null, s);
  assert.equal(giveRequest('hand me the cocoa', []), null, 'nothing held, no "back": not a give');
});

// AvatarX 0.4.83: the owner asks to be seated.
test('seatOwnerRequest: "seat me", a named seat, "stand me up"; the agent\'s own "sit down" is not his', async () => {
  const { seatOwnerRequest } = await import('../../src/services/avatar/moveRequest.js');
  const th = [{ mark: 'seat-left', label: 'left dining chair', verbs: ['sit'] }, { mark: 'seat-right', label: 'right dining chair', verbs: ['sit'] }, { mark: 'piano', label: 'piano', verbs: ['play'] }];
  for (const s of ['seat me at the table', "I'd like to sit down", 'can I sit next to you', 'where should I sit']) assert.deepEqual(seatOwnerRequest(s, th), { mark: 'any' }, s);
  assert.deepEqual(seatOwnerRequest('sit me in the right dining chair', th), { mark: 'seat-right' });
  assert.deepEqual(seatOwnerRequest('seat me in the left chair', th), { mark: 'seat-left' });
  assert.deepEqual(seatOwnerRequest('stand me up', th), { mark: 'none' });
  for (const s of ['sit in the right dining chair', 'sit down', 'put me down for dinner', 'play the piano']) assert.equal(seatOwnerRequest(s, th), null, s);
});

// 4784 #337: a move with words; both halves kept.
test('moveWithSpeech: the move half and the words half, either order; a plain request is not one', async () => {
  const { moveWithSpeech } = await import('../../src/services/avatar/moveRequest.js');
  assert.deepEqual(moveWithSpeech('wave and say hi to everyone'), { move: 'wave', speech: 'say hi to everyone' });
  assert.deepEqual(moveWithSpeech('do the wave and tell them welcome to the party'), { move: 'do the wave', speech: 'tell them welcome to the party' });
  assert.deepEqual(moveWithSpeech('say goodbye and wave'), { move: 'wave', speech: 'say goodbye' });
  assert.deepEqual(moveWithSpeech('cheer, then announce we won'), { move: 'cheer', speech: 'announce we won' });
  for (const s of ['tell me a joke', 'say hi', 'what did you say and why', 'wave']) assert.equal(moveWithSpeech(s), null, s);
});

// AvatarX 0.4.96/0.4.97 (4784 #335/338/341): rooms been in, favourites, resets; only about rooms.
test('roomRequest: resets, favourites, somewhere new; other resets and favourites are not', async () => {
  const { roomRequest } = await import('../../src/services/avatar/moveRequest.js');
  const cases = {
    'reset me': { reset: 'owner' }, 'put me back': { reset: 'owner' }, 'reset the room': { reset: 'room' },
    'reset everything in here': { reset: 'both' }, 'mark this room as a favourite': { favourite: true },
    'this is my favorite': { favourite: true }, 'remove this from favourites': { favourite: false },
    'which are our favourite rooms': { list: true }, "take us somewhere we haven't been": { somewhereNew: true },
    'take me somewhere new': { somewhereNew: true },
  };
  for (const [s, want] of Object.entries(cases)) assert.deepEqual(roomRequest(s), want, s);
  for (const s of ['reset my password', 'reset the router', 'reset everything', 'what is your favourite colour', 'this is my favorite song', 'go to the diner']) assert.equal(roomRequest(s), null, s);
});

// AvatarX 0.4.102 (4784 #363): the owner stood anywhere in the room, not only seated; other rooms stay room changes.
test('seatOwnerRequest: stand him at the middle or by a thing here; another room is not this', async () => {
  const { seatOwnerRequest } = await import('../../src/services/avatar/moveRequest.js');
  const th = [{ mark: 'jb', label: 'the jukebox', verbs: ['play'] }, { mark: 's1', label: 'bar stool', verbs: ['sit'] }];
  assert.deepEqual(seatOwnerRequest('move me to the centre of the room', th), { mark: 'centre', stand: true });
  assert.deepEqual(seatOwnerRequest('put me in the middle', th), { mark: 'centre', stand: true });
  assert.deepEqual(seatOwnerRequest('put me by the jukebox', th), { mark: 'jb', stand: true });
  assert.deepEqual(seatOwnerRequest('put me on the bar stool', th), { mark: 's1' });
  for (const s of ['take me to the diner', 'take me to the beach', 'put me down for dinner']) assert.equal(seatOwnerRequest(s, th), null, s);
});

// AvatarX 0.4.105 (4784 #370): the agent points its laser at a named thing; without the laser named it is a gesture.
test('laserPointRequest: the thing named, only with the laser said', async () => {
  const { laserPointRequest } = await import('../../src/services/avatar/moveRequest.js');
  assert.deepEqual(laserPointRequest('point the laser at the piano'), { at: 'piano' });
  assert.deepEqual(laserPointRequest('shine your laser on the clock'), { at: 'clock' });
  assert.deepEqual(laserPointRequest('point at the mirror with the laser'), { at: 'mirror' });
  for (const s of ['point at the door', 'point the laser at me', 'what is the laser for']) assert.equal(laserPointRequest(s), null, s);
});

// AvatarX 0.4.139: a move can face a target (`at`); 0.4.138: the agent presses Play/End on the page's game.
test('a facing target is read off the move', async () => {
  const { facingRequest } = await import('../../src/services/avatar/moveRequest.js');
  const cases = { 'turn left and wave': ['left', ' wave '], 'shoot at the barrel': ['barrel', ' shoot '], 'aim your rifle at the old crate': ['old crate', ' aim your rifle '],
    'dance facing the door': ['door', ' dance '], 'face me and bow': ['owner', ' bow '], 'turn around and dance': ['away', ' dance '], 'turn 90 degrees and wave': ['90', ' wave '],
    'shoot at me': ['owner', ' shoot '], 'shoot me': ['owner', ' shoot '], 'aim your rifle at me': ['owner', ' aim your rifle '],
    'use the flamethrower on me': ['owner', ' use the flamethrower '], 'use the flamethrower on the barrel': ['barrel', ' use the flamethrower '] };
  for (const [t, [at, rest]] of Object.entries(cases)) assert.deepEqual(facingRequest(t), { at, rest }, t);
  for (const t of ['what are you facing?', 'point the laser at the piano', 'do the rumba', 'shoot me a text', 'use it on me']) assert.equal(facingRequest(t), null, t);
});

test('start and end the game, not questions about it', async () => {
  const { gameRequest } = await import('../../src/services/avatar/moveRequest.js');
  for (const t of ['start the game', "let's play scrapyard holdout", 'lets play']) assert.deepEqual(gameRequest(t), { action: 'play' }, t);
  for (const t of ['end the game', 'stop the game please']) assert.deepEqual(gameRequest(t), { action: 'end' }, t);
  for (const t of ['what games can you play', 'show the scrapyard holdout leaderboard', 'play the turntable']) assert.equal(gameRequest(t), null, t);
  for (const t of ['Scrapyard Holdout, now.', 'scrapyard holdout please']) assert.deepEqual(gameRequest(t), { action: 'play' }, t);
  assert.equal(gameRequest('scrapyard holdout leaderboard'), null);
});

test('comeHereRequest: walk to the owner or his side (AvatarX 0.4.169, 0.4.182)', () => {
  for (const t of ['come here', 'Come here, Alice.', 'come over here please', 'can you come here', 'come to me', 'come closer', 'get over here', 'walk over to me'])
    assert.equal(comeHereRequest(t), 'come here', t);
  for (const t of ['stand beside me', 'come and stand next to me', 'come stand by me', 'stand next to me', 'get beside me'])
    assert.equal(comeHereRequest(t), 'beside me', t);
  assert.equal(comeHereRequest('stand on my left'), 'on my left');
  assert.equal(comeHereRequest('go to my right side'), 'on my right');
  assert.equal(comeHereRequest('come and stand on my right'), 'on my right');
  for (const t of ['do you come here often', 'how did you come here', 'come to me with the report', 'when will the package come here', 'sit in the chair', 'here comes the bus', 'come on', 'turn to my left', 'what is on my left'])
    assert.equal(comeHereRequest(t), null, t);
});

test('npcRequest: enemies on AvatarX (0.4.171)', () => {
  const npcs = [{ id: 'zombie', title: 'Zombie' }, { id: 'patrol-bot', title: 'Patrol Bot' }, { id: 'hazmat-zombie', title: 'Hazmat Zombie' }];
  assert.deepEqual(npcRequest('spawn a zombie', npcs), { spawn: 'zombie', n: 1 });
  assert.deepEqual(npcRequest('Spawn three zombies, Alice.', npcs), { spawn: 'zombie', n: 3 });
  assert.deepEqual(npcRequest('send in two patrol bots', npcs), { spawn: 'patrol-bot', n: 2 });
  assert.deepEqual(npcRequest('spawn a hazmat zombie', npcs), { spawn: 'hazmat-zombie', n: 1 });
  assert.deepEqual(npcRequest('spawn some enemies', npcs), { spawn: 'any', n: 1 });
  assert.deepEqual(npcRequest('spawn 20 zombies', npcs), { spawn: 'zombie', n: 10 });
  assert.deepEqual(npcRequest('spawn a dragon', npcs), { missing: 'dragon' });
  for (const t of ['turn on attack mode', 'attack mode on', 'start the attack', 'send in the enemies']) assert.deepEqual(npcRequest(t, npcs), { attack: true }, t);
  for (const t of ['turn off attack mode', 'turn attack mode off', 'call off the attack', 'stop the waves', 'no more enemies']) assert.deepEqual(npcRequest(t, npcs), { attack: false }, t);
  assert.deepEqual(npcRequest('what enemies do you have', npcs), { list: true });
  for (const t of ['send in the report', 'bring in the laundry', 'how do I spawn a zombie', 'sit in the chair', 'attack that problem']) assert.equal(npcRequest(t, npcs), null, t);
});

test('npcRequest: fight beside the owner (AvatarX 0.4.175)', () => {
  for (const t of ['cover me', 'Cover me, Alice!', 'combat mode', 'switch to combat mode', 'help me fight', 'fight with me', 'shoot the zombies', 'take out those robots', 'defend me'])
    assert.deepEqual(npcRequest(t, []), { fight: true }, t);
  for (const t of ['help me', 'help me with my email', 'cover the table', 'fight club is a good movie', 'shoot me a text'])
    assert.notDeepEqual(npcRequest(t, []), { fight: true }, t);
});

test('npcRequest: the fight report', () => {
  for (const t of ['how did the fight go', 'How many did you kill?', 'fight report', "what's the score", 'how many are left', 'kill count', 'how many zombies are still alive'])
    assert.deepEqual(npcRequest(t, []), { report: true }, t);
});

test('useRequest: a place the room only names (AvatarX 0.4.193 state.places)', () => {
  const things = [{ mark: 'silos', label: 'silos', verbs: ['stand'] }, { mark: '@place:soy_field', label: 'soybean field', aka: ['soy field'], verbs: ['stand'], place: true }];
  assert.deepEqual(useRequest('go to the soybean field', things), { mark: '@place:soy_field' });
  assert.deepEqual(useRequest('go to the silos', things), { mark: 'silos' });
  assert.deepEqual(useRequest('go to the sky', things), { missing: 'sky' });
});

test('sizeRequest: the body size in VR (AvatarX 0.4.199)', () => {
  assert.deepEqual(sizeRequest('make yourself bigger'), { step: 1 });
  assert.deepEqual(sizeRequest('make yourself a bit smaller please'), { step: -1 });
  assert.deepEqual(sizeRequest('go back to your normal size'), { size: 1 });
  assert.deepEqual(sizeRequest('make your size 1x'), { size: 1 });
  assert.deepEqual(sizeRequest('make yourself twice as big'), { size: 2 });
  assert.deepEqual(sizeRequest('half size, Alice'), { size: 0.5 });
  assert.deepEqual(sizeRequest('make yourself half size'), { size: 0.5 });
  assert.deepEqual(sizeRequest('make yourself 1.5x'), { size: 1.5 });
  for (const t of ['make the text bigger', 'make the watch smaller', 'make the picture bigger', 'what size is the file', 'the room is bigger'])
    assert.equal(sizeRequest(t), null, t);
});

test('useRequest: places inside the room said any way, never another map (4784 #620)', () => {
  const things = [
    { mark: 'living-room', label: 'living room', verbs: ['stand'] }, { mark: 'kitchen', label: 'kitchen', verbs: ['stand'] },
    { mark: 'basement', label: 'basement', verbs: ['stand'] }, { mark: 'upstairs', label: 'upstairs', verbs: ['stand'] },
    { mark: 'lab', label: 'lab', verbs: ['stand'] }, { mark: 'shed', label: 'shed', verbs: ['stand'] },
    { mark: '@place:farmhouse', label: 'the farmhouse', aka: ['farmhouse'], verbs: ['stand'], place: true }];
  const at = (t) => useRequest(t, things)?.mark;
  assert.equal(at('go inside the farmhouse'), '@place:farmhouse');
  assert.equal(at('go down to the basement'), 'basement');
  assert.equal(at('go into the lab'), 'lab');
  assert.equal(at('meet me in the kitchen'), 'kitchen');
  assert.equal(at('go upstairs'), 'upstairs');
  assert.equal(at('head over to the shed'), 'shed');
  assert.deepEqual(useRequest('go to the power room', things), { missing: 'power room' }, 'room alone names nothing');
  assert.equal(useRequest('go out in the rain', things), null, 'not a place here, and not said to be missing');
});

test('stayBySideRequest: a standing setting, on and off (AvatarX 0.4.245)', () => {
  for (const on of ['stay by my side', 'Alice, stay by my side please', 'stay right beside me', 'follow me', 'keep by my side', 'turn on stay by my side', 'stay close to me', 'follow me around']) {
    assert.deepEqual(stayBySideRequest(on), { on: true }, on);
  }
  for (const off of ['you can walk freely', 'You can walk freely now.', 'stop following me', 'turn off stay by my side', 'stay by my side off', "you're free to roam around", 'walk freely', "don't stay by my side", 'you can go wherever']) {
    assert.deepEqual(stayBySideRequest(off), { on: false }, off);
  }
  for (const no of ['are you staying by my side', 'why do you follow me', 'follow me on the socials', 'she said stay by my side in the song and then the chorus came in and it went on for a long while after that', 'what does stay by my side do', 'stay here', 'come here', 'walk to the door', 'thanks for sticking with me']) {
    assert.equal(stayBySideRequest(no), null, no);
  }
});

test('whereAmIRequest: where the owner stands', () => {
  for (const yes of ['where am I', 'Where am I right now?', 'do you know where I am', 'how far am I from you', 'how far are you from me', "what's my position"]) assert.equal(whereAmIRequest(yes), true, yes);
  for (const no of ['where are you', 'where am I going wrong with this code', 'where is the door', 'how far is the moon from the earth']) assert.equal(whereAmIRequest(no), false, no);
});

test('captureRequest: a video from the web or a standing order is not a camera capture', () => {
  for (const t of [
    'Every morning at 7am send me the latest episode video from https://rumble.com/c/somechannel',
    'send me the latest video from that youtube channel',
    'send me the latest episode video',
    'every day send me the last video',
    'send me the newest video from example.com',
  ]) assert.equal(captureRequest(t), null, t);
  assert.equal(captureRequest('The video file, I need you to send me the video so disruptions stop interrupting my viewing'), null);
  assert.deepEqual(captureRequest('send me the last video'), { action: 'send', kind: 'clip', count: 1 });
  assert.equal(captureRequest('send me those photos from the camera')?.action, 'send');
});
