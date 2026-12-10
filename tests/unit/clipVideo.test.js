// A video of the agent's 3D body doing a clip: the designer's own page code is used, the length rule, and the send.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import BotsAndBorgsPlugin, { quotedWords } from '../../src/api/plugins/botsandborgs.js';
import { PluginSettings } from '../../src/models/PluginSettings.js';
import { designerMethods, videoSeconds, envelopeFromPcm } from '../../src/services/avatar/clipVideo.js';

test("the renderer lifts the designer's own loader, retarget and pole fit from avatar.html", () => {
  const html = fs.readFileSync(new URL('../../src/interfaces/web/public/avatar.html', import.meta.url), 'utf8');
  const code = designerMethods(html);
  for (const name of ['_getBone(vrm, name) {', 'async loadVRMA(url) {', '_fitPoleSpot(vrm, clip) {']) assert.ok(code.includes(name), name);
  assert.ok(code.includes('VRMExpression') || code.includes('exprByNode'), 'face tracks come along');
  // The lifted text is valid as object members.
  assert.doesNotThrow(() => new Function(`return {\n${code}\n};`));
  assert.throws(() => designerMethods('<html></html>'), /has no _getBone/);
});

test('how long a video runs', () => {
  assert.equal(videoSeconds(38.4, true), 38.4, 'the pole dance plays once through');
  assert.equal(videoSeconds(4, true), 8, 'a short loop plays until about 6 s, whole loops');
  assert.equal(videoSeconds(2.2, false), 2.8, 'a one-shot plus a beat');
  assert.equal(videoSeconds(90, true), 40, 'capped');
  assert.equal(videoSeconds(9.6, true, { seconds: 5 }), 5);
});

function rig() {
  const lib = fs.mkdtempSync(path.join(os.tmpdir(), 'clipvid-')), vrm = fs.mkdtempSync(path.join(os.tmpdir(), 'clipvid-'));
  fs.mkdirSync(path.join(vrm, 'animations'), { recursive: true });
  fs.writeFileSync(path.join(vrm, 'manifest.json'), JSON.stringify([{ id: 'store-racer', name: 'Racer Blue', file: 'store-racer.vrm' }]));
  fs.writeFileSync(path.join(vrm, 'animations', 'store.json'), JSON.stringify([{ file: 'store/pole/Pole-Dance.vrma', label: 'Pole Dance', loop: true, prop: { type: 'pole', x: -0.4, z: 0 } }]));
  const store = { library: { items: [{ variant: 'pole', title: 'VRM Pole Dance', kind: 'animation', files: [
    { name: 'Pole-Dance.vrma', kind: 'animation', label: 'Pole Dance', gesture: 'dance', loop: true },
    { name: 'Dance.vrma', kind: 'animation', label: 'Dance', gesture: 'dance', loop: true }] }] } };
  PluginSettings.getCached = async (_p, k) => store[k] ?? null;
  const videos = [];
  const tg = { authorizedUserId: 7, sendNotification: async () => {}, bot: { telegram: { sendVideo: async (chat, file, extra) => videos.push({ chat, file, extra }) } } };
  const p = new BotsAndBorgsPlugin({ config: { name: 'ALICE' }, agentModel: { activeVRMModel: 'store-racer' }, interfaces: new Map([['telegram', tg]]), providerManager: {} });
  p.libraryRoot = lib; p.vrmRoot = vrm;
  const renders = [];
  p.renderVideo = async (o) => { renders.push(o); return { video: Buffer.from('mp4'), seconds: 38.4, width: 720, height: 960, bytes: 3 }; };
  return { p, videos, renders, store };
}

test('"send me a video of you doing the pole dance": the pole dance, on the worn model, with its pole, to the owner on Telegram', async () => {
  const { p, videos, renders } = rig();
  const r = await p.execute({ action: 'use', wait: true, _context: { originalInput: 'send me a video of you doing the pole dance' } });
  assert.equal(r.success, true, r.error);
  assert.equal(r.clip, 'Pole Dance');
  assert.match(r.result, /Sent you a 38-second video of me doing Pole Dance/);
  assert.match(renders[0].modelPath, /store-racer\.vrm$/);
  assert.match(renders[0].clipPath, /animations\/store\/pole\/Pole-Dance\.vrma$/);
  assert.equal(renders[0].loop, true);
  assert.deepEqual(renders[0].prop, { type: 'pole', x: -0.4, z: 0 });
  assert.equal(videos[0].chat, 7);
  assert.equal(videos[0].file.filename, 'pole-dance.mp4');
  assert.equal(videos[0].extra.supports_streaming, true);
});

test('without waiting, the answer comes at once and the video follows; no worn model is a plain no', async () => {
  const { p, videos } = rig();
  const r = await p.execute({ action: 'use', as: 'video', clip: 'pole dance' });
  assert.match(r.result, /Filming me doing Pole Dance; I'll send you the video/);
  await new Promise(res => setTimeout(res, 20));
  assert.equal(videos.length, 1);
  p.agent.agentModel.activeVRMModel = null;
  assert.match((await p.execute({ action: 'use', as: 'video', clip: 'pole dance' })).error, /not wearing a 3D model/);
});

test('"do the pole dance" (no video) still plays it, and a failed render tells the owner', async () => {
  const { p } = rig();
  const told = [];
  p.agent.interfaces.get('telegram').sendNotification = async (t) => told.push(t);
  p.renderVideo = async () => { throw new Error('ffmpeg: exit 1'); };
  const r = await p.execute({ action: 'use', wait: true, _context: { originalInput: 'film yourself doing the pole dance' } });
  assert.match(r.error, /The video of Pole Dance failed: ffmpeg: exit 1/);
  await p.execute({ action: 'use', _context: { originalInput: 'send me a video of you dancing the pole dance' } });
  await new Promise(res => setTimeout(res, 20));
  assert.match(told[0], /video of Pole Dance didn't work/);
  const play = await p.execute({ action: 'use', _context: { originalInput: 'do the pole dance' } });
  assert.equal(play.clip, 'Pole Dance');
  assert.doesNotMatch(play.result || '', /video/i);
});

test('a voice-over: the agent\'s own TTS goes to the render, and the caption carries the words', async () => {
  const { p, videos, renders } = rig();
  const spoken = [];
  p.agent.ttsService = { generateSpeech: async (t) => { spoken.push(t); return { buffer: Buffer.from('mp3data'), format: 'mp3' }; } };
  const r = await p.execute({ action: 'use', wait: true, _context: { originalInput: 'send me a video of you doing the pole dance and saying "hi everyone, it\'s me" verbatim' } });
  assert.equal(r.success, true, r.error);
  assert.deepEqual(spoken, ["hi everyone, it's me"]);
  assert.equal(renders[0].voice.format, 'mp3');
  assert.equal(renders[0].voice.audio.toString(), 'mp3data');
  assert.match(videos[0].extra.caption, /"hi everyone, it's me"/);
  assert.match(r.result, /saying it in my voice/);
});

test('a voice-over that TTS cannot make fails the video, never sends it silent', async () => {
  const { p, videos } = rig();
  p.agent.ttsService = { generateSpeech: async () => null };
  const r = await p.execute({ action: 'use', as: 'video', clip: 'pole dance', say: 'hello', wait: true });
  assert.match(r.error, /couldn't make the voice-over/);
  assert.equal(videos.length, 0);
});

test('the mouth opens with the voice\'s loudness and shuts in silence', () => {
  const rate = 16000, fps = 10;
  const pcm = Buffer.alloc(rate * 2 * 2); // 2 s
  for (let i = 0; i < rate; i++) pcm.writeInt16LE(Math.round(Math.sin(i / 5) * 20000), i * 2); // 1 s loud, 1 s silent
  const { seconds, mouth } = envelopeFromPcm(pcm, rate, fps);
  assert.equal(seconds, 2);
  assert.equal(mouth.length, 20);
  assert.ok(mouth.slice(0, 10).every(v => v > 0.5));
  assert.ok(mouth.slice(10).every(v => v === 0));
});

test("a voice-over: the owner's quoted line is said as written (2026-11-23); anything unquoted the agent writes", async () => {
  // The owner's "Send Jo a video message explaining you have a new avatar": the router put the words in `say`, and they
  // were spoken as given. Now the agent writes its own line; nothing unquoted from the request is copied.
  for (const [input, say, line, calls] of [['Send Jo a video message explaining you have a new avatar', 'explaining you have a new avatar', 'Hi Jo, I am ALICE. I have a brand new look!', 1],
    ['send me a video of you saying "I have a new avatar"', undefined, 'I have a new avatar', 0]]) {
    const { p } = rig();
    const asked = [];
    p.agent.providerManager = { generateResponse: async (prompt) => { asked.push(prompt); return { content: 'Hi Jo, I am ALICE. I have a brand new look!' }; } };
    const spoken = [];
    p.agent.ttsService = { generateSpeech: async (txt) => { spoken.push(txt); return { buffer: Buffer.from('mp3'), format: 'mp3' }; } };
    const r = await p.execute({ action: 'use', as: 'video', to: 'me', wait: true, fromAI: true, ...(say ? { say } : {}), _context: { originalInput: input } });
    assert.equal(r.success, true, r.error);
    assert.deepEqual(spoken, [line], input);
    assert.equal(asked.length, calls);
  }
});

test('quoted words are found for the voice-over', () => {
  assert.equal(quotedWords('wave and say "Hi Lizzy!"'), 'Hi Lizzy!');
  assert.equal(quotedWords("wave saying 'good morning'"), 'good morning');
  assert.equal(quotedWords('wave at me'), '');
});

test('with a voice: 0.3 s lead-in, the line, 0.3 s tail, no longer (2119 #477); framing words', async () => {
  const { spokenSeconds, framingAsked } = await import('../../src/services/avatar/clipVideo.js');
  assert.equal(spokenSeconds(4, true, 5), 5.6);
  assert.equal(spokenSeconds(16, true, 8), 8.6);
  assert.equal(spokenSeconds(3, false, 1), 1.6);
  assert.equal(spokenSeconds(10, false, 6), 6.6);
  assert.equal(spokenSeconds(4, true, 0.2), 1.5);
  assert.equal(spokenSeconds(4, true, 90), 60);
  assert.equal(framingAsked('send me a video of you waving, waist up'), 'waist');
  assert.equal(framingAsked('a close-up video of you saying hi'), 'head');
  assert.equal(framingAsked('send me a video of you dancing'), 'full');
});

test('who sees which body in a video (2026-11-21): the owner his personal one unless he names another; a contact the assistant; a stranger the public', async () => {
  const cases = [
    ['send me a video of you pole dancing', 'me', 'personal', [], null],
    ['send me a video of you pole dancing in your assistant avatar', 'me', 'assistant', [], null],
    ['send me a video of you pole dancing as Racer Blue', 'me', null, [], 'store-racer'],
    ['send Jo a video of you pole dancing in your personal avatar', 'Jo', 'assistant', [{ _id: 'p1', name: 'Jo' }], null],
    ['send Sam a video of you pole dancing', 'Sam', 'public', [], null]
  ];
  for (const [input, to, want, people, modelId] of cases) {
    const { p } = rig();
    p._people = { byName: async () => people };
    p.contactModel = async () => null;
    const asked = [];
    p.modelFor = async (role) => { asked.push(role); return { id: `m-${role}`, name: role, file: 'x.vrm' }; };
    let filmed = null;
    p.chooseClip = async (a) => { filmed = a.modelId; return { error: 'stop here' }; };
    await p.sendClipVideo({ asked: input, to, clip: 'pole dance' });
    if (modelId) assert.equal(filmed, modelId, input);
    else assert.equal(asked.at(-1), want, input);
  }
});

test('audioPlan: the voice 0.3 s in, each sound at its moment, repeated per loop, capped, inside the video', async () => {
  const { audioPlan } = await import('../../src/services/avatar/clipVideo.js');
  assert.equal(audioPlan({ total: 5 }), null);
  const p = audioPlan({ voiceFile: 'v.mp3', sfx: [{ t: 0.2, file: 's.ogg', gain: 0.5 }], period: 1.5, total: 4 });
  assert.deepEqual(p.inputs, ['-i', 'v.mp3', '-i', 's.ogg', '-i', 's.ogg', '-i', 's.ogg']);
  assert.match(p.filter, /\[1:a\]adelay=300:all=1\[a1\]/);
  assert.match(p.filter, /\[2:a\]adelay=200:all=1,volume=0.5\[a2\];\[3:a\]adelay=1700:all=1,volume=0.5\[a3\];\[4:a\]adelay=3200/);
  assert.match(p.filter, /amix=inputs=4:normalize=0:dropout_transition=0,atrim=0:4.000\[aout\]$/);
  assert.deepEqual(p.map, ['-map', '0:v', '-map', '[aout]']);
  // Not looping: once. A fast looping fire clip in a long video stops at the cap.
  assert.equal(audioPlan({ sfx: [{ t: 0, file: 's.ogg' }], total: 10 }).inputs.length, 2);
  assert.equal(audioPlan({ sfx: [{ t: 0, file: 's.ogg' }], period: 0.1, total: 40, max: 24 }).inputs.length, 48);
  // Sounds alone (no voice): the first sound is input 1.
  assert.match(audioPlan({ sfx: [{ t: 0.5, file: 's.ogg' }], total: 2 }).filter, /^\[1:a\]adelay=500:all=1,volume=1\[a1\]/);
});
