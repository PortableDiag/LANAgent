import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { TopicTitler } from '../../src/interfaces/telegram/topics.js';

const dir = mkdtempSync(path.join(os.tmpdir(), 'topics-test-'));
const telegramStub = (calls) => ({ callApi: async (method, params) => { calls.push({ method, params }); return {}; } });
const created = { chat: { id: 42 }, message_thread_id: 7, forum_topic_created: { name: 'New Topic' } };
const msg = { chat: { id: 42 }, message_thread_id: 7 };

test('a topic created before a restart is still titled after it, exactly once', async () => {
  const storagePath = path.join(dir, 'a.json');
  const calls = [];
  const first = new TopicTitler({ telegram: telegramStub(calls), storagePath });
  first.noteCreated(created);
  await first.save();
  assert.deepEqual(JSON.parse(readFileSync(storagePath, 'utf8')), { '42:7': 'New Topic' });

  const restarted = new TopicTitler({ telegram: telegramStub(calls), storagePath });
  assert.equal(await restarted.maybeTitle(msg, 'Discuss deployment health'), 'Discuss deployment health');
  assert.equal(calls.length, 1);
  await restarted.save();
  assert.deepEqual(JSON.parse(readFileSync(storagePath, 'utf8')), {}, 'titled topics are dropped from the file');

  const again = new TopicTitler({ telegram: telegramStub(calls), storagePath });
  assert.equal(await again.maybeTitle(msg, 'more'), null);
  assert.equal(calls.length, 1);
});

test('topics created with a real name are not persisted', async () => {
  const storagePath = path.join(dir, 'b.json');
  const t = new TopicTitler({ telegram: telegramStub([]), storagePath });
  t.noteCreated({ ...created, forum_topic_created: { name: 'Taxes 2026' } });
  await t.save();
  assert.deepEqual(JSON.parse(readFileSync(storagePath, 'utf8')), {});
});

test('a missing or corrupt file starts empty; no storagePath writes nothing', async () => {
  const bad = path.join(dir, 'c.json');
  await import('node:fs/promises').then(f => f.writeFile(bad, '{not json'));
  assert.equal(new TopicTitler({ telegram: telegramStub([]), storagePath: bad }).names.size, 0);
  assert.equal(new TopicTitler({ telegram: telegramStub([]), storagePath: path.join(dir, 'none.json') }).names.size, 0);
  const plain = new TopicTitler({ telegram: telegramStub([]) });
  plain.noteCreated(created);
  await plain.save();
  assert.equal(existsSync(path.join(dir, 'undefined')), false);
});
