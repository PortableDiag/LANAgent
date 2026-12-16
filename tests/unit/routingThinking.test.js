// Routing calls (the intent pick, the multi-step plan) ran at the model's default thinking: 4 to 21 s for a
// one-number answer, and one plan that thought for 35 s and answered nothing (2026-12-15). One request can
// choose (the dry run compares both); otherwise ROUTING_REASONING decides.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { routingThinksLess } from '../../src/utils/routingThinking.js';
import { PluginChainProcessor } from '../../src/core/pluginChainProcessor.js';

const withEnv = (value, fn) => {
  const was = process.env.ROUTING_REASONING;
  if (value === undefined) delete process.env.ROUTING_REASONING; else process.env.ROUTING_REASONING = value;
  try { return fn(); } finally { if (was === undefined) delete process.env.ROUTING_REASONING; else process.env.ROUTING_REASONING = was; }
};

test('one request decides for itself, whatever the setting says', () => {
  withEnv('on', () => assert.equal(routingThinksLess({ routeReasoning: false }), true));
  withEnv('off', () => assert.equal(routingThinksLess({ routeReasoning: true }), false));
});

test('the setting decides when the request does not', () => {
  withEnv('off', () => assert.equal(routingThinksLess({}, 'pick'), true));
  withEnv('on', () => assert.equal(routingThinksLess({}, 'plan'), false));
});

test('unset, the plan skips the thinking and the pick keeps it', () => {
  withEnv(undefined, () => {
    assert.equal(routingThinksLess({}, 'plan'), true);
    assert.equal(routingThinksLess({}, 'pick'), false);
    assert.equal(routingThinksLess({}), false);
  });
});

test('the plan is asked the way the request says', async () => {
  const asked = [];
  const agent = { apiManager: { apis: new Map() }, providerManager: { generateResponse: async (_p, o) => { asked.push(o); return { content: '{"isMultiStep": false, "singleIntent": "x"}' }; } } };
  const chain = new PluginChainProcessor(agent);
  await chain.analyzeComplexTask('look up the weather and email it to Pat', { routeReasoning: false });
  await chain.analyzeComplexTask('look up the weather and email it to Pat', { routeReasoning: true });
  assert.equal(asked[0].noReasoning, true);
  assert.ok(asked[0].maxTokens >= 1500);
  assert.equal(asked[1].noReasoning, false);
});
