// "Film yourself doing X and send it to me" is one step (the agent's own 3D body, botsandborgs use as video), never a
// web search + download (2026-11-15: the planner fetched YouTube for "the phone call loop").
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isOneAvatarVideo } from '../../src/core/pluginChainProcessor.js';

test('a video of the agent itself is one step', () => {
  for (const t of ['film yourself doing the phone call loop and send it to me', 'send me a video of you doing your phone call loop animation',
    'Alice, send me a video of you doing the pole dance', 'record yourself waving and send it to Jo', 'make a clip of yourself drinking coffee',
    'send me a video of you saying "hi everyone"'])
    assert.equal(isOneAvatarVideo(t), true, t);
});

test('a web video, a link, or a later email is not', () => {
  for (const t of ['download the youtube video of the pole dance and send it to me', 'send me a video of cats', 'send me https://youtu.be/x',
    'film yourself waving then email it to Sam', 'find a video of a phone call animation', 'send me a video of the game'])
    assert.equal(isOneAvatarVideo(t), false, t);
});

// "Can you actually make a video of yourself or is that fake?" filmed a Book Read Flip (2026-12-10): a question about
// what the agent can do is answered, never acted on.
test('a capability question is not a video request', async () => {
  const { isCapabilityQuestion } = await import('../../src/core/pluginChainProcessor.js');
  for (const t of ['Can you actually make a video of yourself or is that fake?', 'Alice, are you able to film yourself?',
    'can you really record yourself?', 'Is it possible for you to make a video of you dancing?', 'how do you film yourself?',
    'you sent a video of you dancing, is that real?']) {
    assert.equal(isCapabilityQuestion(t), true, t);
    assert.equal(isOneAvatarVideo(t), false, t);
  }
  for (const t of ['can you send me a video of you waving?', 'could you film yourself doing the rumba?', 'send me a video of you doing the pole dance',
    'can you really quickly send me a video of you waving?', 'what is the weather?', 'can you turn on the lights?'])
    assert.equal(isCapabilityQuestion(t), false, t);
  assert.equal(isOneAvatarVideo('can you send me a video of you waving?'), true);
});
