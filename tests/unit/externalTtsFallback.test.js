import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { checkTtsRequest } from '../../src/api/external/routes/tts.js';

const cheap = 0.0000006;   // within the standard tier's margin (1 credit / 1K)
const pricey = 0.00002;    // past the margin for both tiers
const cat = (entries) => async () => new Map(entries.map(([id, prompt, voices = []]) => [id, { id, pricing: { prompt }, voices }]));

describe('checkTtsRequest allowFallback', () => {
  it('uses the requested model when it is available', async () => {
    const r = await checkTtsRequest({ text: 'Hi', model: 'hexgrad/kokoro-82m', allowFallback: true }, cat([['hexgrad/kokoro-82m', cheap, ['af_heart']]]));
    assert.equal(r.model, 'hexgrad/kokoro-82m');
    assert.equal(r.fallback, undefined);
  });

  it('refuses an unavailable model without allowFallback', async () => {
    const r = await checkTtsRequest({ text: 'Hi', model: 'hexgrad/kokoro-82m' }, cat([['hexgrad/kokoro-82m', pricey], ['canopylabs/orpheus-3b-0.1-ft', cheap]]));
    assert.equal(r.error.status, 503);
  });

  it('falls back within the same tier and swaps an unoffered voice for the new default', async () => {
    const r = await checkTtsRequest({ text: 'Hi', model: 'hexgrad/kokoro-82m', voice: 'af_heart', allowFallback: true },
      cat([['hexgrad/kokoro-82m', pricey, ['af_heart']], ['canopylabs/orpheus-3b-0.1-ft', cheap, ['tara', 'leah']]]));
    assert.equal(r.model, 'canopylabs/orpheus-3b-0.1-ft');
    assert.equal(r.info.tier, 'standard');
    assert.equal(r.voice, 'tara');
    assert.equal(r.fallback, true);
    assert.equal(r.originalModel, 'hexgrad/kokoro-82m');
  });

  it('never crosses into a dearer tier', async () => {
    const r = await checkTtsRequest({ text: 'Hi', model: 'hexgrad/kokoro-82m', allowFallback: 'true' },
      cat([['hexgrad/kokoro-82m', pricey], ['microsoft/mai-voice-2.1-flash', 0.00001]]));
    assert.equal(r.error.status, 503);
  });

  it('still refuses an unknown model, fallback or not', async () => {
    const r = await checkTtsRequest({ text: 'Hi', model: 'nope/x', allowFallback: true }, cat([['hexgrad/kokoro-82m', cheap]]));
    assert.equal(r.error.status, 400);
  });

  it('still refuses an unoffered voice on the requested model', async () => {
    const r = await checkTtsRequest({ text: 'Hi', model: 'hexgrad/kokoro-82m', voice: 'bad', allowFallback: true }, cat([['hexgrad/kokoro-82m', cheap, ['af_heart']]]));
    assert.equal(r.error.status, 400);
  });

  it('a catalog outage refuses rather than guessing', async () => {
    const r = await checkTtsRequest({ text: 'Hi', allowFallback: true }, async () => { throw new Error('down'); });
    assert.equal(r.error.status, 503);
  });
});
