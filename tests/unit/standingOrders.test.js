import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseStandingOrder, createStandingOrder, listStandingOrders, cancelStandingOrder, runStandingOrder, standingOrderQuestion, ordersText, latestVideoRequest, namedVideoQuality, STANDING_ORDER_JOB } from '../../src/services/standingOrders.js';
import { pretendsWork } from '../../src/core/pretendedWork.js';

function fakeAgenda() {
  const jobs = [];
  let n = 0;
  return {
    jobs: async (q = {}) => jobs.filter(j => !q.name || j.attrs.name === q.name),
    create(name, data) {
      const job = {
        attrs: { _id: (++n).toString(16).padStart(24, '0'), name, data },
        repeatEvery(cron, opts) { this.attrs.repeatInterval = cron; this.attrs.repeatTimezone = opts?.timezone; return this; },
        async save() { if (!jobs.includes(this)) jobs.push(this); return this; }
      };
      return job;
    },
    async cancel(q) { const i = jobs.findIndex(j => String(j.attrs._id) === String(q._id)); if (i >= 0) jobs.splice(i, 1); return i >= 0 ? 1 : 0; },
    _jobs: jobs
  };
}
const agentWith = (agenda, extra = {}) => ({ scheduler: { agenda }, ...extra });

test('parseStandingOrder: schedules in plain words', () => {
  const a = parseStandingOrder('Every morning at 7am send me the latest episode video from https://example.com/c/show');
  assert.equal(a.cron, '0 7 * * *');
  assert.equal(a.instruction, 'Send me the latest episode video from https://example.com/c/show');
  assert.equal(parseStandingOrder('every friday at 5:30 pm email me the weekly sales report').cron, '30 17 * * 5');
  assert.equal(parseStandingOrder('Check the backups every night').cron, '0 21 * * *');
  assert.equal(parseStandingOrder('daily at noon tell me the weather').cron, '0 12 * * *');
  assert.equal(parseStandingOrder('every evening at 7 turn on the porch light').cron, '0 19 * * *');
  assert.equal(parseStandingOrder('On Mondays at 9 summarize my inbox').cron, '0 9 * * 1');
  assert.equal(parseStandingOrder('every weekday morning send me the news').cron, '0 8 * * 1-5');
  assert.equal(parseStandingOrder('I need you to check the mail every day at 6:15am').cron, '15 6 * * *');
});

test('parseStandingOrder: questions, reminders, statements and one-offs are not orders', () => {
  for (const t of [
    'what do you do every morning?',
    'where is todays video from the cronjob ?',
    'remind me every day at 7 to stretch',
    'send me that video',
    'I go running every morning and my knee hurts',
    'every day',
    'did the daily job run?',
    ''
  ]) assert.equal(parseStandingOrder(t), null, t);
});

test('standingOrderQuestion: listing and cancelling', () => {
  assert.equal(standingOrderQuestion('what standing orders do I have'), 'list');
  assert.equal(standingOrderQuestion('list my scheduled jobs'), 'list');
  assert.equal(standingOrderQuestion('cancel the daily video job'), 'cancel');
  assert.equal(standingOrderQuestion('stop the cron job'), 'cancel');
  assert.equal(standingOrderQuestion('what is a cron expression'), null);
});

test('create, list and cancel a standing order', async () => {
  const agenda = fakeAgenda();
  const agent = agentWith(agenda);
  const made = await createStandingOrder(agent, { instruction: 'Send me the news', cron: '0 7 * * *', every: 'every day at 07:00', userId: 42 });
  assert.equal(made.instruction, 'Send me the news');
  assert.ok(made.nextRunAt instanceof Date && made.nextRunAt > new Date());
  assert.equal(agenda._jobs[0].attrs.name, STANDING_ORDER_JOB);
  assert.equal(agenda._jobs[0].attrs.repeatInterval, '0 7 * * *');

  const again = await createStandingOrder(agent, { instruction: 'send me the news', cron: '0 7 * * *' });
  assert.equal(again.existed, true);
  assert.equal(agenda._jobs.length, 1);

  await createStandingOrder(agent, { instruction: 'Check the backups', cron: '0 21 * * *', every: 'every day at 21:00' });
  const orders = await listStandingOrders(agent);
  assert.equal(orders.length, 2);
  assert.match(ordersText(orders), /has not run yet/);

  const unclear = await cancelStandingOrder(agent, 'cancel the standing order');
  assert.equal(unclear.cancelled, null);
  const done = await cancelStandingOrder(agent, 'cancel the backups job');
  assert.equal(done.cancelled.instruction, 'Check the backups');
  assert.equal((await listStandingOrders(agent)).length, 1);

  await assert.rejects(createStandingOrder(agent, { instruction: 'x y z w', cron: 'not a cron' }), /not a schedule/);
  await assert.rejects(createStandingOrder(agentWith(null), { instruction: 'Send me the news', cron: '0 7 * * *' }), /scheduler is not running/);
});

test('a run sends a file, sends text, and reports a failure', async () => {
  const agenda = fakeAgenda();
  const sent = [];
  const notices = [];
  let reply = { type: 'video', path: '/srv/downloads/ep.mp4', filename: 'ep.mp4' };
  const agent = agentWith(agenda, {
    interfaces: new Map([['telegram', { sendFileToOwner: async (p, o) => { sent.push({ p, ...o }); return { sent: 'links', sizeMB: 337.4 }; } }]]),
    notify: async (m, o) => { notices.push({ m, o }); },
    processNaturalLanguage: async (text, ctx) => { assert.equal(ctx.standingOrder, true); if (reply instanceof Error) throw reply; return reply; }
  });
  await createStandingOrder(agent, { instruction: 'Send me the latest episode', cron: '0 7 * * *', every: 'every day at 07:00' });
  const job = agenda._jobs[0];

  assert.deepEqual(await runStandingOrder(agent, job), { ok: true, note: 'sent video as download links on Telegram, 337MB' });
  assert.match(ordersText(await listStandingOrders(agent)), /done \(sent video as download links on Telegram, 337MB\)/);
  assert.equal(sent[0].p, '/srv/downloads/ep.mp4');
  assert.match(sent[0].caption, /every day at 07:00: Send me the latest episode/);
  assert.equal(job.attrs.data.lastOutcome.ok, true);
  assert.equal(job.attrs.data.runs, 1);

  reply = { type: 'text', content: 'Sunny, 20 degrees.' };
  assert.equal((await runStandingOrder(agent, job)).ok, true);
  assert.match(notices[0].m, /Sunny, 20 degrees\./);
  assert.equal(notices[0].o.urgent, true);

  reply = { type: 'text', content: 'Download failed: HTTP Error 403' };
  assert.equal((await runStandingOrder(agent, job)).ok, false);

  reply = new Error('the site is down');
  const failed = await runStandingOrder(agent, job);
  assert.equal(failed.ok, false);
  assert.match(notices.at(-1).m, /did not get done: the site is down/);
  assert.match(ordersText(await listStandingOrders(agent)), /FAILED \(the site is down\)/);
});

test('the same newest video twice: the second run sends a line, not the file (2026-12-19)', async () => {
  const agenda = fakeAgenda();
  const sent = [], notices = [], seen = [];
  const agent = agentWith(agenda, {
    interfaces: new Map([['telegram', { sendFileToOwner: async (p) => { sent.push(p); return { sent: 'links', sizeMB: 337 }; } }]]),
    notify: async (m, o) => { notices.push({ m, o }); },
    processNaturalLanguage: async (_t, ctx) => {
      seen.push(ctx.lastVideoUrl);
      const url = 'https://rumble.com/v7jz-ep-1794.html?e9s=x';
      if (ctx.lastVideoUrl && ctx.lastVideoUrl.split('?')[0] === url.split('?')[0]) return { type: 'text', content: 'No new video yet.', unchanged: true, sourceUrl: url };
      return { type: 'video', path: '/srv/ep1794.mp4', filename: 'ep1794.mp4', sourceUrl: url };
    }
  });
  await createStandingOrder(agent, { instruction: 'Send me the latest episode from https://rumble.com/c/show', cron: '0 7 * * *', every: 'every day at 07:00' });
  const job = agenda._jobs[0];
  await runStandingOrder(agent, job);
  assert.equal(sent.length, 1);
  assert.match(job.attrs.data.lastVideoUrl, /ep-1794/);
  const second = await runStandingOrder(agent, job);
  assert.deepEqual(second, { ok: true, note: 'no new video since the last one sent' });
  assert.equal(sent.length, 1, 'not sent again');
  assert.equal(seen[1], job.attrs.data.lastVideoUrl);
  assert.match(notices.at(-1).m, /No new video yet/);
  assert.ok(!notices.at(-1).o?.urgent, 'a repeat does not wake the owner');
});

test('pretendsWork: claimed and acted-out work, not explanations', () => {
  assert.equal(pretendsWork("In the meantime, I'm setting up that 7am Rumble job. Want the file or the link?"), true);
  assert.equal(pretendsWork("Fixing it now — I'm downloading the latest episode and I'll send it right away."), true);
  assert.equal(pretendsWork("I'll check the system's cron jobs.\n\n```bash\ncrontab -l\n```\n\nLooking at the crontab, I see a daily job at 6:00 AM"), true);
  assert.equal(pretendsWork("I've scheduled it for 7am."), true);
  assert.equal(pretendsWork('The standing order ran at 7:56 AM and shows as "done." I\'ll pull the latest video from the channel again right now and send it to you. One moment.'), true);
  assert.equal(pretendsWork('Let me check what happened with that job.'), true);
  assert.equal(pretendsWork('Give me a second.'), true);
  assert.equal(pretendsWork('After you asked the first time, I re-pulled the latest episode and re-sent it to your Telegram DM.'), true);
  assert.equal(pretendsWork("I'll keep that in mind."), false);
  assert.equal(pretendsWork('The standing order ran at 7:56 AM and its last run is marked done; the links went to your Telegram.'), false);
  assert.equal(pretendsWork('You can list your cron jobs yourself:\n\n```bash\ncrontab -l\n```\n\nEach line is one job.'), false);
  assert.equal(pretendsWork('I can schedule a daily 7am task for that. Want me to set that up now?'), false);
  assert.equal(pretendsWork("I haven't set that up: nothing was scheduled."), false);
  assert.equal(pretendsWork('The capital of France is Paris.'), false);
});

test('latestVideoRequest: a channel address and "latest episode", nothing else', () => {
  assert.deepEqual(latestVideoRequest('Send me the latest episode video from https://example.com/c/someshow'), { url: 'https://example.com/c/someshow', quality: '720p' });
  assert.equal(latestVideoRequest('download the newest video from https://www.youtube.com/@somechannel in 1080p').quality, '1080p');
  assert.equal(latestVideoRequest('get me the latest stream from https://www.youtube.com/@somechannel/streams best quality').quality, 'best');
  assert.equal(latestVideoRequest('send me the latest episode from https://example.com/v7abcde-some-title.html'), null);
  assert.equal(latestVideoRequest('summarize the latest video from https://example.com/c/someshow'), null);
  assert.equal(latestVideoRequest('what is the latest episode on https://example.com/c/someshow'), null);
  assert.equal(latestVideoRequest('send me the latest episode of that show'), null);
});

test('namedVideoQuality: the words, never a number in the link', () => {
  assert.equal(namedVideoQuality('send me https://example.com/v-1080-years.html'), null);
  assert.equal(namedVideoQuality('send me https://example.com/a in 4K'), '2160p');
  assert.equal(namedVideoQuality('send me https://example.com/a at 480p'), '480p');
  assert.equal(namedVideoQuality('https://example.com/a original quality please'), 'best');
});
