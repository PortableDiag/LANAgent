import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import axios from 'axios';
import { isOfferedAction } from '../../src/api/external/routes/plugins.js';
import HuggingFacePlugin from '../../src/api/plugins/huggingface.js';

after(() => setTimeout(() => process.exit(), 50).unref());

const plugin = { commands: [
  { command: 'price' },
  { command: 'balance', offerAsService: false },
  { name: 'faucet', offerAsService: false }
] };

test('a paid caller cannot run an action marked not for sale', () => {
  assert.equal(isOfferedAction(plugin, 'balance'), false);
  assert.equal(isOfferedAction(plugin, 'faucet'), false);
  assert.equal(isOfferedAction(plugin, 'status'), false);
});

test('listed and unlisted ordinary actions still run', () => {
  assert.equal(isOfferedAction(plugin, 'price'), true);
  assert.equal(isOfferedAction(plugin, 'somethingElse'), true);
  assert.equal(isOfferedAction(undefined, 'price'), true);
});

test('the real chainlink and huggingface hidden actions are refused', async () => {
  const hf = new HuggingFacePlugin({});
  assert.equal(isOfferedAction(hf, 'textGeneration'), false);
  assert.equal(isOfferedAction(hf, 'listModels'), false);
  assert.equal(isOfferedAction(hf, 'sentimentAnalysis'), true);
});

const withPost = async (fake, fn) => {
  const real = axios.post; axios.post = fake;
  try { return await fn(); } finally { axios.post = real; }
};

test('text generation goes through the router chat endpoint', async () => {
  const hf = new HuggingFacePlugin({}); hf.config.apiKey = 'k';
  let sent;
  const r = await withPost(async (url, body) => { sent = { url, body }; return { status: 200, data: { choices: [{ message: { content: 'Hi there friend' } }] } }; },
    () => hf.textGeneration({ inputs: 'Say hi', max_new_tokens: 20 }));
  assert.equal(sent.url, 'https://router.huggingface.co/v1/chat/completions');
  assert.equal(sent.body.model, 'meta-llama/Llama-3.1-8B-Instruct');
  assert.equal(sent.body.max_tokens, 20);
  assert.deepEqual(sent.body.messages, [{ role: 'user', content: 'Say hi' }]);
  assert.deepEqual([r.success, r.result], [true, 'Hi there friend']);
});

test('an unsupported model fails with a way forward, and a bad id never leaves', async () => {
  const hf = new HuggingFacePlugin({}); hf.config.apiKey = 'k';
  const r = await withPost(async () => ({ status: 400, data: { error: { message: 'The requested model is not supported.', code: 'model_not_supported' } } }),
    () => hf.textGeneration({ inputs: 'x', model: 'google/gemma-2-2b-it' }));
  assert.equal(r.success, false);
  assert.match(r.error, /Leave "model" out to use meta-llama\/Llama-3.1-8B-Instruct/);
  let called = false;
  const bad = await withPost(async () => { called = true; return { status: 200, data: {} }; },
    () => hf.textGeneration({ inputs: 'x', model: '../../evil?x=1' }));
  assert.equal(bad.success, false); assert.equal(called, false);
});
