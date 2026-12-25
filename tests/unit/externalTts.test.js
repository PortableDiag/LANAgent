import test from 'node:test';
import assert from 'node:assert/strict';
import { ttsCredits, withinMargin, modelInfo, TTS_TIERS, TTS_DEFAULT_MODEL, TTS_MAX_CHARS } from '../../src/api/external/routes/tts.js';

test('billed per started 1,000 characters, minimum one block', () => {
  assert.equal(ttsCredits(1, 1), 1);
  assert.equal(ttsCredits(1000, 1), 1);
  assert.equal(ttsCredits(1001, 1), 2);
  assert.equal(ttsCredits(TTS_MAX_CHARS, 1), 5);
  assert.equal(ttsCredits(TTS_MAX_CHARS, 3), 15);
  assert.equal(ttsCredits(250, 3), 3);
  assert.equal(ttsCredits(0, 1), null);
  assert.equal(ttsCredits(NaN, 1), null);
});

test('a model is sold only while its live cost leaves margin', () => {
  // 1 credit = $0.01 per 1K chars; the guard allows up to 90% of that
  assert.equal(withinMargin(0.000007, 1), true);   // orpheus $7/1M → $0.007/1K
  assert.equal(withinMargin(0.0000095, 1), false); // $0.0095/1K > $0.009
  assert.equal(withinMargin(0.00002, 3), true);    // eleven flash $0.02/1K vs $0.03
  assert.equal(withinMargin(0.00006, 3), false);   // minimax turbo would lose money
  assert.equal(withinMargin(NaN, 1), false);
});

test('tiers: the default model is standard, unknown models are not sold', () => {
  assert.equal(modelInfo(TTS_DEFAULT_MODEL).tier, 'standard');
  assert.equal(modelInfo('x-ai/grok-voice-tts-1.0').creditsPer1k, 3);
  assert.equal(modelInfo('minimax/speech-2.8-hd'), null);
  for (const t of Object.values(TTS_TIERS)) {
    for (const m of Object.values(t.models)) assert.ok(m.defaultVoice);
  }
});

// checkTtsRequest is the one gate for both the paid call and the free estimate.
import { checkTtsRequest } from '../../src/api/external/routes/tts.js';

const kokoro = () => new Map([[TTS_DEFAULT_MODEL, { pricing: { prompt: '0.0000006' }, voices: ['af_heart', 'am_adam'] }]]);

test('checkTtsRequest: defaults model and voice, quotes nothing it would refuse', async () => {
  const ok = await checkTtsRequest({ text: '  hello  ' }, async () => kokoro());
  assert.equal(ok.text, 'hello');
  assert.equal(ok.model, TTS_DEFAULT_MODEL);
  assert.equal(ok.voice, 'af_heart');
  assert.equal(ok.info.tier, 'standard');
});

test('checkTtsRequest: every refusal carries a status and creditsCharged 0', async () => {
  const cases = [
    [{ text: '' }, 400],
    [{ text: 'x'.repeat(TTS_MAX_CHARS + 1) }, 413],
    [{ text: 'hi', model: 'minimax/speech-2.8-hd' }, 400],
    [{ text: 'hi', speed: 3 }, 400],
    [{ text: 'hi', voice: 'nobody' }, 400],
  ];
  for (const [body, status] of cases) {
    const r = await checkTtsRequest(body, async () => kokoro());
    assert.equal(r.error?.status, status, JSON.stringify(body).slice(0, 60));
    assert.equal(r.error.body.success, false);
    assert.equal(r.error.body.creditsCharged, 0);
  }
});

test('checkTtsRequest: catalog down or price past the margin guard is 503', async () => {
  const down = await checkTtsRequest({ text: 'hi' }, async () => { throw new Error('offline'); });
  assert.equal(down.error.status, 503);
  const pricey = await checkTtsRequest({ text: 'hi' }, async () => new Map([[TTS_DEFAULT_MODEL, { pricing: { prompt: '0.001' }, voices: [] }]]));
  assert.equal(pricey.error.status, 503);
});

import { speakWithRetry } from '../../src/api/external/routes/tts.js';

test('speakWithRetry: a provider 429 is tried once more; other errors are not', async () => {
  let n = 0;
  const flaky = { generateSpeechOpenRouter: async () => { if (n++ === 0) throw new Error('OpenRouter TTS failed: Provider returned 429'); return { buffer: Buffer.from('ok') }; } };
  assert.equal(String((await speakWithRetry(flaky, 'hi', {}, 1)).buffer), 'ok');
  assert.equal(n, 2);

  let m = 0;
  const always = { generateSpeechOpenRouter: async () => { m++; throw new Error('Provider returned 429'); } };
  await assert.rejects(() => speakWithRetry(always, 'hi', {}, 1), /429/);
  assert.equal(m, 2);

  let k = 0;
  const broken = { generateSpeechOpenRouter: async () => { k++; throw new Error('no audio returned'); } };
  await assert.rejects(() => speakWithRetry(broken, 'hi', {}, 1), /no audio/);
  assert.equal(k, 1);
});
