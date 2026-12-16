// The voice read "ALICE" with the weight of capitals (the owner, 2026-11-23): it is given "Alice"; what is written stays.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { nameAsSpoken as say, getNamePattern } from '../../src/services/spokenName.js';
import { TTSService } from '../../src/services/tts.js';
import { realtimeVoiceAudio } from '../../src/services/textx/dialxRealtime.js';

test('a name in capitals is spoken as a word, wherever it stands', () => {
  assert.equal(say("Hi Jo, I’m ALICE, Pat’s AI assistant. ALICE's here. ALICE.", 'ALICE', ''), "Hi Jo, I’m Alice, Pat’s AI assistant. Alice's here. Alice.");
  for (const t of ['MALICE ALICES ALICE_KEY ALICE@x.io alice.ALICE.dev', 'the NASA thing', '', null]) assert.equal(say(t, 'ALICE', ''), t);
  assert.equal(say('I am LANAgent', 'LANAgent', ''), 'I am LANAgent', 'not all capitals');
  assert.equal(say('I am ADA', 'ADA', ''), 'I am ADA', 'short: may be an acronym');
  assert.equal(say('I am ALICE', 'ALICE', 'Al-iss'), 'I am Al-iss'); assert.equal(say('I am ALICE', 'ALICE', 'ALICE'), 'I am ALICE'); assert.equal(say('I am ALICE', '', ''), 'I am ALICE');
});

test('every provider gets the spoken form, and the phone voice too', async () => {
  const was = process.env.AGENT_NAME; process.env.AGENT_NAME = 'ALICE'; delete process.env.AGENT_NAME_SPOKEN;
  try {
    const tts = Object.create(TTSService.prototype); const got = [];
    tts.agent = { config: { name: 'ALICE' } };
    for (const [provider, fn] of [['openrouter', 'generateSpeechOpenRouter'], ['openai', 'generateSpeechOpenAI'], ['huggingface', 'generateSpeechHuggingFace']]) {
      tts.getVoiceSettings = async () => ({ provider }); tts[fn] = async (t) => { got.push(t); return { buffer: Buffer.from('x'), format: 'mp3' }; };
      await tts.generateSpeech('I am ALICE.', { source: 'video' });
    }
    assert.deepEqual(got, ['I am Alice.', 'I am Alice.', 'I am Alice.']);
    let body; await realtimeVoiceAudio('This is ALICE.', { env: { OPENAI_API_KEY: 'k' }, fetch: async (u, o) => { body = JSON.parse(o.body); return { ok: false }; } });
    assert.equal(body.input, 'This is Alice.');
  } finally { if (was === undefined) delete process.env.AGENT_NAME; else process.env.AGENT_NAME = was; }
});

test('getNamePattern matches whole words with Unicode boundaries', () => {
  const pattern = getNamePattern('ALICE');
  assert.ok(pattern instanceof RegExp);
  assert.equal(pattern.flags, 'gu');
  // whole word matches – use match() to avoid lastIndex issues with global regex
  assert.ok('I am ALICE.'.match(pattern));
  assert.ok('ALICE is here'.match(pattern));
  assert.ok('Hello, ALICE!'.match(pattern));
  assert.ok('(ALICE)'.match(pattern));
  assert.ok('"ALICE"'.match(pattern));
  assert.ok('ALICE'.match(pattern));
  // does not match substrings or attached punctuation/characters
  assert.equal('MALICE'.match(pattern), null);
  assert.equal('ALICES'.match(pattern), null);
  assert.equal('ALICE_KEY'.match(pattern), null);
  assert.equal('ALICE@x.io'.match(pattern), null);
  assert.equal('alice.ALICE.dev'.match(pattern), null);
  // multiple occurrences
  const matches = 'ALICE and ALICE'.match(pattern);
  assert.equal(matches.length, 2);
});

test('getNamePattern handles special regex characters', () => {
  const pattern = getNamePattern('A.LICE');
  assert.ok(pattern instanceof RegExp);
  assert.ok('A.LICE is here'.match(pattern));
  assert.equal('AALICE'.match(pattern), null);
  assert.equal('A.LICES'.match(pattern), null);
  const pattern2 = getNamePattern('A*LICE');
  assert.ok('A*LICE'.match(pattern2));
  assert.equal('AALICE'.match(pattern2), null);
});

test('getNamePattern returns empty regex for empty name', () => {
  const pattern = getNamePattern('');
  assert.ok(pattern instanceof RegExp);
  assert.equal('anything'.match(pattern), null);
  assert.equal(''.match(pattern), null);
  const pattern2 = getNamePattern(null);
  assert.equal('anything'.match(pattern2), null);
  const pattern3 = getNamePattern(undefined);
  assert.equal('anything'.match(pattern3), null);
});
