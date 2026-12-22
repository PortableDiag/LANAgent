import { test } from 'node:test';
import assert from 'node:assert/strict';
import { agentSource, carriesOver } from '../../src/core/multiStep.js';
import { MemoryManager } from '../../src/core/memoryManager.js';
import { ReActAgent } from '../../src/services/reasoning/reactAgent.js';
import TextXPlugin from '../../src/api/plugins/textx.js';

const AGENTS = ['Orbit', 'Nexus'];
const RECIPE = 'Holiday Cookies\nIngredients:\n2 cubes butter\n3 eggs\n1½ cups sugar\n2 teaspoons vanilla\nProcedure:\nCream the butter and sugar, beat in the eggs, chill the dough and bake at 350 for ten minutes.';

test('a request that turns on what another agent sent is seen; a call with one, or a person, is not', () => {
  for (const t of ['Yes once you get the recipe from Orbit, reply to Mom with the recipe.', 'Did you get the recipe in the trellis channel from Orbit?',
    'text Pat the list Orbit sent', "read me Nexus's reply", 'has orbit posted the file yet? orbit already sent it', 'forward what @Orbit just shared to Sam'])
    assert.ok(agentSource(t, AGENTS), t);
  for (const t of ['Get the recipe from Mom', 'You and Orbit call Pat', 'call Pat and tell her that you and Orbit looked everywhere', 'call Pat with Orbit',
    'what is an orbit', 'tell Orbit good morning', 'how long does the moon orbit']) assert.equal(agentSource(t, AGENTS), null, t);
  assert.equal(agentSource('the recipe from Orbit', []), null);
});

test('a text that carries the agent\'s message is recognised; another text is not', () => {
  assert.ok(carriesOver(`Hi Mom, here it is:\n${RECIPE}`, RECIPE));
  assert.ok(!carriesOver('Hi Mom, the cookies need butter, flour, chocolate chips and a pinch of cinnamon', RECIPE));
  assert.ok(!carriesOver('butter and sugar', RECIPE));
});

test('a message is known from the moment it arrives, without the listener\'s note', async () => {
  const mm = Object.create(MemoryManager.prototype);
  mm.noteAgentMessage('Orbit', `${RECIPE}\n\n(Note for ALICE: this request is from Orbit)`);
  mm.noteAgentMessage('trellis', 'hi');
  assert.deepEqual(await mm.agentNames(), ['Orbit']);
  const got = await mm.agentMessages('Orbit');
  assert.equal(got.length, 1); assert.equal(got[0].content, RECIPE);
  assert.deepEqual(await mm.agentMessages('Nexus'), []);
});

test('the reasoning agent is shown it for the owner only, and is told never to phone the agent', async () => {
  const mm = Object.create(MemoryManager.prototype); mm.noteAgentMessage('Orbit', RECIPE);
  const r = Object.create(ReActAgent.prototype);
  r.agent = { memoryManager: mm, _isOwnerContext: (c) => c.userId === '42' };
  const ask = 'Yes once you get the recipe from Orbit, reply to Mom with the recipe.';
  const note = await r._fromAgentNote(ask, { userId: '42' });
  assert.ok(note.includes(RECIPE)); assert.match(note, /never phone or text it/); assert.match(note, /followup/);
  assert.equal(await r._fromAgentNote(ask, { userId: 'person:1' }), '');
  assert.equal(await r._fromAgentNote('text Mom hello', { userId: '42' }), '');
});

test('a passed-on text is known to be the agent\'s content; a made-up one still gets the fact check', async () => {
  const mm = Object.create(MemoryManager.prototype); mm.noteAgentMessage('Orbit', RECIPE);
  const p = Object.create(TextXPlugin.prototype);
  p.agent = { memoryManager: mm, _isOwnerContext: (c) => c.userId === '42' };
  const ask = 'once you get the recipe from Orbit, reply to Mom with it';
  assert.equal(await p.passedOn(`Here it is, Mom!\n${RECIPE}`, ask, { userId: '42' }), true);
  assert.equal(await p.passedOn('Our store has nine locations and opens at seven every single morning', ask, { userId: '42' }), false);
  assert.equal(await p.passedOn(RECIPE, 'text Mom the recipe', { userId: '42' }), false);
  assert.equal(await p.passedOn(RECIPE, ask, { userId: 'person:1' }), false);
});
