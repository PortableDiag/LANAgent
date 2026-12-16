import test from 'node:test';
import assert from 'node:assert/strict';
import { sendSkillNotices, sendSkillNotice } from '../../src/services/skills/skillNotice.js';

const tgAgent = (sent) => ({ interfaces: new Map([['telegram', { sendNotification: async (text, opts) => sent.push({ text, opts }) }]]) });
const cb = (msg) => msg.opts.reply_markup.inline_keyboard.flat().map(b => b.callback_data);

test('skills that arrived together go out as one message with per-skill buttons and the bulk buttons once', async () => {
  const sent = [];
  let pendingCalls = 0;
  const service = { pending: async () => { pendingCalls++; return [1, 2, 3]; } };
  const origin = 'Bob taught me 3 skills in Trellis (card 7)';
  const ok = await sendSkillNotices(tgAgent(sent), [
    { skill: { name: 'a', description: 'A', meta: { status: 'pending' } }, origin },
    { skill: { name: 'b', description: 'B', meta: { status: 'active' } }, origin },
    { skill: null, origin },
    { skill: { name: 'c', description: 'C', meta: { status: 'pending' } }, origin }
  ], { service });
  assert.equal(ok, true);
  assert.equal(sent.length, 1);
  assert.equal(pendingCalls, 1);
  assert.equal(sent[0].text.split(origin).length - 1, 1, 'origin printed once');
  assert.match(sent[0].text, /a — A/);
  assert.match(sent[0].text, /b — B\n\nAuto-approved/);
  assert.deepEqual(cb(sent[0]), ['skill_ok:a', 'skill_no:a', 'skill_no:b', 'skill_ok:c', 'skill_no:c', 'skill_auto_off', 'skill_ok_all', 'skill_no_all', 'skill_auto_on']);
});

test('a single notice is unchanged: active offers Reject + auto-off, pending offers the full set', async () => {
  const sent = [];
  const service = { pending: async () => [1, 2] };
  await sendSkillNotice(tgAgent(sent), { name: 'x', description: 'd', meta: { status: 'active' } }, 'Installed a skill from a link', { service });
  await sendSkillNotice(tgAgent(sent), { name: 'y', description: 'd', meta: { status: 'pending' } }, 'Installed a skill from a link', { service });
  assert.deepEqual(cb(sent[0]), ['skill_no:x', 'skill_auto_off']);
  assert.deepEqual(cb(sent[1]), ['skill_ok:y', 'skill_no:y', 'skill_ok_all', 'skill_no_all', 'skill_auto_on']);
  assert.equal(sent[1].text, "🧠 Installed a skill from a link:\n\ny — d\n\nIt is pending: I won't use it until you approve it.");
});

test('caps the list and says how many were left out', async () => {
  const sent = [];
  const notices = Array.from({ length: 4 }, (_, i) => ({ skill: { name: `s${i}`, description: 'd', meta: { status: 'active' } }, origin: 'o' }));
  await sendSkillNotices(tgAgent(sent), notices, { service: { pending: async () => [] }, maxSkills: 2 });
  assert.match(sent[0].text, /…and 2 more/);
  assert.doesNotMatch(sent[0].text, /s2 —/);
});

test('without Telegram or valid skills nothing is sent', async () => {
  assert.equal(await sendSkillNotices({}, [{ skill: { name: 'z' }, origin: 'x' }], { service: { pending: async () => [] } }), false);
  assert.equal(await sendSkillNotices(tgAgent([]), [{ skill: {}, origin: 'x' }], { service: { pending: async () => [] } }), false);
  assert.equal(await sendSkillNotices(tgAgent([]), 'nope', { service: { pending: async () => [] } }), false);
});

test('reject all pending button is included when there are pending skills', async () => {
  const sent = [];
  const service = { pending: async () => [1, 2, 3] };
  await sendSkillNotice(tgAgent(sent), { name: 'z', description: 'd', meta: { status: 'pending' } }, 'Test', { service });
  const keyboard = sent[0].opts.reply_markup.inline_keyboard;
  const buttons = keyboard.flat();
  const rejectAll = buttons.find(b => b.callback_data === 'skill_no_all');
  assert.ok(rejectAll, 'should have reject all button');
  assert.match(rejectAll.text, /🗑 Reject all pending \(\d+\)/);
  const approveAll = buttons.find(b => b.callback_data === 'skill_ok_all');
  assert.ok(approveAll, 'should have approve all button');
  assert.match(approveAll.text, /✅ Approve all pending \(\d+\)/);
});

test('reject all pending button is omitted when no skills are pending', async () => {
  const sent = [];
  const service = { pending: async () => [] };
  await sendSkillNotice(tgAgent(sent), { name: 'x', description: 'd', meta: { status: 'active' } }, 'Test', { service });
  const keyboard = sent[0].opts.reply_markup.inline_keyboard;
  const buttons = keyboard.flat();
  assert.equal(buttons.find(b => b.callback_data === 'skill_no_all'), undefined);
  assert.equal(buttons.find(b => b.callback_data === 'skill_ok_all'), undefined);
});

test('rejectAll rejects only the pending skills and returns the names it removed', async () => {
  const { SkillsService } = await import('../../src/services/skills/skillsService.js');
  const rejected = [];
  const fake = {
    pending: async () => [{ name: 'p1' }, { name: 'p2' }],
    reject: async (n) => { rejected.push(n); return n === 'p1'; }
  };
  const names = await SkillsService.prototype.rejectAll.call(fake);
  assert.deepEqual(rejected, ['p1', 'p2']);
  assert.deepEqual(names, ['p1'], 'a skill reject() refused is not reported as rejected');
});
