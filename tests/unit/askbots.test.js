import { test } from 'node:test';
import assert from 'node:assert/strict';
import { splitBotsArg, installAgentCommands, MAX_ASKBOTS } from '../../src/interfaces/telegram/agentCommands.js';

test('splitBotsArg parses, de-duplicates and caps the bot list', () => {
  assert.deepEqual(splitBotsArg('/askbots @PatBot @jo_bot what time is it'),
    { bots: ['PatBot', 'jo_bot'], rest: 'what time is it', dropped: [] });
  assert.deepEqual(splitBotsArg('/askbots @PatBot @PatBot hi').bots, ['PatBot']);
  const many = splitBotsArg('/askbots @a1bot @a2bot @a3bot @a4bot @a5bot @a6bot q');
  assert.equal(many.bots.length, MAX_ASKBOTS);
  assert.deepEqual(many.dropped, ['a6bot']);
  assert.equal(splitBotsArg('/askbots @PatBot'), null, 'no question');
  assert.equal(splitBotsArg('/askbots what'), null, 'no bot');
  assert.throws(() => splitBotsArg('/askbots @pat_user hi'), /not a bot username/);
});

function harness({ ask }) {
  const handlers = {};
  const bot = { command: (name, fn) => { handlers[name] = fn; }, action: () => {} };
  const asked = [];
  installAgentCommands(bot, {
    isMaster: () => true,
    getLink: () => ({ ask: async (u, q) => { asked.push([u, q]); return ask(u, q); } }),
    getBotInfo: async () => ({})
  });
  const replies = [];
  const ctx = (text) => ({
    message: { text }, chat: { id: 1 },
    telegram: { callApi: async () => { throw new Error('no rich'); } },
    reply: async (t) => { replies.push(t); }
  });
  return { run: (text) => handlers.askbots(ctx(text)), asked, replies };
}

test('/askbots asks each bot once, in parallel, and reports failures per bot', async () => {
  const h = harness({ ask: async (u) => { if (u === 'jo_bot') throw new Error('timed out'); return `hi from ${u}`; } });
  await h.run('/askbots @PatBot @jo_bot status?');
  assert.deepEqual(h.asked, [['PatBot', 'status?'], ['jo_bot', 'status?']]);
  const out = h.replies.join('\n');
  assert.match(out, /@PatBot answered:\n\nhi from PatBot/);
  assert.match(out, /@jo_bot failed: timed out/);
});

test('/askbots plain fallback keeps each message inside the Telegram limit', async () => {
  const h = harness({ ask: async () => 'x'.repeat(9000) });
  await h.run('/askbots @PatBot @JoBot long?');
  assert.ok(h.replies.every(r => r.length <= 4096));
});
