import test from 'node:test';
import assert from 'node:assert/strict';
import { chatCredits, checkChatRequest, parseJsonReply, runChat, CHAT_DEFAULT_MODEL, CHAT_MODELS } from '../../src/api/external/routes/chat.js';

test('priced per started 4,000 tokens, known before charging', () => {
  assert.equal(chatCredits(1800, 60), 1);          // a typical NPC line: ~600 prompt + 60 reply
  assert.equal(chatCredits(9000, 1024), 2);
  assert.equal(chatCredits(24000, 1024), 3);
  assert.equal(chatCredits(0, 1), 1);
});

test('checkChatRequest: defaults, system prompt first, refusals carry creditsCharged 0', () => {
  const ok = checkChatRequest({ system: 'Be a dwarf.', messages: [{ role: 'user', content: 'Hi' }] });
  assert.equal(ok.model, CHAT_DEFAULT_MODEL);
  assert.deepEqual(ok.messages[0], { role: 'system', content: 'Be a dwarf.' });
  assert.equal(ok.maxTokens, 256);
  assert.equal(ok.json, false);
  assert.equal(checkChatRequest({ messages: [{ role: 'user', content: 'x' }], response_format: { type: 'json_object' } }).json, true);
  for (const bad of [{}, { messages: [] }, { messages: [{ role: 'tool', content: 'x' }] },
    { messages: [{ role: 'assistant', content: 'x' }] }, { model: 'gpt-9', messages: [{ role: 'user', content: 'x' }] },
    { messages: [{ role: 'user', content: 'x' }], max_tokens: 5000 }, { messages: [{ role: 'user', content: 'x' }], temperature: 3 },
    { messages: [{ role: 'user', content: 'x'.repeat(24001) }] }]) {
    const r = checkChatRequest(bad);
    assert.ok(r.error, JSON.stringify(bad).slice(0, 60));
    assert.equal(r.error.body.creditsCharged, 0);
  }
});

test('parseJsonReply accepts a fenced object and refuses prose', () => {
  assert.deepEqual(parseJsonReply('```json\n{"reply":"Aye"}\n```'), { reply: 'Aye' });
  assert.equal(parseJsonReply('Aye, bring it here.'), null);
});

const reply = (content) => ({ choices: [{ message: { content } }], usage: { prompt_tokens: 600, completion_tokens: 40 } });

test('runChat answers from the asked model and reports usage', async () => {
  const calls = [];
  const out = await runChat(checkChatRequest({ messages: [{ role: 'user', content: 'Hi' }], max_tokens: 60 }),
    { openrouterKey: 'k', post: async (url, key, body) => { calls.push(body); return reply('Aye.'); } });
  assert.equal(out.text, 'Aye.');
  assert.equal(out.model, CHAT_DEFAULT_MODEL);
  assert.deepEqual(out.usage, { prompt_tokens: 600, completion_tokens: 40 });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].max_tokens, 60);
  assert.equal(out.fallback, undefined);
});

test('runChat falls to a different model on a failure, and on JSON asked for but not returned', async () => {
  const seen = [];
  const out = await runChat(checkChatRequest({ messages: [{ role: 'user', content: 'Hi' }], json: true }), {
    openrouterKey: 'k', hfKey: 'h',
    post: async (url, key, body) => {
      seen.push(body.model);
      if (seen.length === 1) throw new Error('HTTP 429: rate limited');
      if (seen.length === 2) return reply('Sure! Here you go.');
      return reply('{"reply":"Aye","mood":"calm"}');
    }
  });
  assert.equal(new Set(seen).size, 3, 'each attempt is a different model');
  assert.deepEqual(out.json, { reply: 'Aye', mood: 'calm' });
  assert.equal(out.fallback, true);
  assert.equal(out.originalModel, CHAT_DEFAULT_MODEL);
});

test('runChat ends on the HuggingFace router, then gives up with the last error', async () => {
  const urls = [];
  await assert.rejects(() => runChat(checkChatRequest({ messages: [{ role: 'user', content: 'Hi' }] }), {
    openrouterKey: 'k', hfKey: 'h', post: async (url) => { urls.push(url); throw new Error('HTTP 503: down'); }
  }), /503/);
  assert.equal(urls.length, Object.keys(CHAT_MODELS).length + 1);
  assert.match(urls.at(-1), /router\.huggingface\.co/);
});
