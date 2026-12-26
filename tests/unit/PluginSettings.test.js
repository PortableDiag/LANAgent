import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PluginSettings } from '../../src/models/PluginSettings.js';

test('updateIfVersion atomically updates a matching version', async () => {
  const originalUpdate = PluginSettings.findOneAndUpdate;
  const originalFind = PluginSettings.findOne;
  let filter;
  let pipeline;
  let options;

  try {
    PluginSettings.findOneAndUpdate = async (actualFilter, actualPipeline, actualOptions) => {
      filter = actualFilter;
      pipeline = actualPipeline;
      options = actualOptions;
      return {
        pluginName: 'email',
        settingsKey: 'notificationSettings',
        settingsValue: { enabled: false },
        version: 4
      };
    };
    PluginSettings.findOne = async () => {
      throw new Error('findOne must not be called after a successful CAS update');
    };

    const result = await PluginSettings.updateIfVersion(
      'email',
      'notificationSettings',
      { enabled: false },
      3,
      { operationId: 'worker-1' }
    );

    assert.equal(result.updated, true);
    assert.equal(result.conflict, false);
    assert.equal(result.currentVersion, 4);
    assert.deepEqual(filter, {
      pluginName: 'email',
      settingsKey: 'notificationSettings',
      version: 3
    });
    assert.equal(options.new, true);
    assert.equal(options.upsert, false);
    assert.equal(pipeline.length, 1);
    assert.deepEqual(pipeline[0].$set.settingsValue, {
      $literal: { enabled: false }
    });
    assert.deepEqual(pipeline[0].$set.version, {
      $add: [{ $ifNull: ['$version', 0] }, 1]
    });
  } finally {
    PluginSettings.findOneAndUpdate = originalUpdate;
    PluginSettings.findOne = originalFind;
  }
});

test('updateIfVersion reports a conflict when a newer version exists', async () => {
  const originalUpdate = PluginSettings.findOneAndUpdate;
  const originalFind = PluginSettings.findOne;
  let attemptedFilter;

  try {
    PluginSettings.findOneAndUpdate = async (filter) => {
      attemptedFilter = filter;
      return null;
    };
    PluginSettings.findOne = async () => ({
      pluginName: 'email',
      settingsKey: 'notificationSettings',
      settingsValue: { enabled: true },
      version: 5
    });

    const result = await PluginSettings.updateIfVersion(
      'email',
      'notificationSettings',
      { enabled: false },
      4
    );

    assert.equal(result.updated, false);
    assert.equal(result.conflict, true);
    assert.equal(result.currentVersion, 5);
    assert.deepEqual(attemptedFilter, {
      pluginName: 'email',
      settingsKey: 'notificationSettings',
      version: 4
    });
  } finally {
    PluginSettings.findOneAndUpdate = originalUpdate;
    PluginSettings.findOne = originalFind;
  }
});

test('updateIfVersion rejects invalid expected versions', async () => {
  await assert.rejects(
    () => PluginSettings.updateIfVersion('email', 'notificationSettings', {}, -1),
    { name: 'TypeError' }
  );
});

test('history is bounded by bytes as well as count', async () => {
  const { boundHistory, historyKeepFor, HISTORY_KEEP, HISTORY_MAX_BYTES } = await import('../../src/models/PluginSettings.js');
  const big = 'x'.repeat(800 * 1024); // ~800 KB: 21 of these were 16.8 MB, over MongoDB's document limit
  const history = Array.from({ length: 25 }, (_, i) => ({ version: i, settingsValue: { big } }));
  const kept = boundHistory(history);
  assert.ok(kept.length < HISTORY_KEEP);
  assert.equal(kept.length, Math.floor(HISTORY_MAX_BYTES / (Buffer.byteLength(JSON.stringify({ big })))));
  assert.equal(kept.at(-1).version, 24, 'the newest version is kept');
  assert.deepEqual(kept.map(h => h.version), [...kept.map(h => h.version)].sort((a, b) => a - b), 'oldest first');
  // Small values keep the full 20.
  const small = Array.from({ length: 30 }, (_, i) => ({ version: i, settingsValue: { n: i } }));
  assert.equal(boundHistory(small).length, HISTORY_KEEP);
  // A value bigger than the budget keeps none.
  assert.equal(boundHistory([{ version: 1, settingsValue: 'y'.repeat(HISTORY_MAX_BYTES + 10) }]).length, 0);
  assert.equal(historyKeepFor({ n: 1 }), HISTORY_KEEP);
  assert.equal(historyKeepFor('y'.repeat(HISTORY_MAX_BYTES + 10)), 0);
});

test('updateIfVersion keeps only the history that fits a large value', async () => {
  const originalUpdate = PluginSettings.findOneAndUpdate;
  let pipeline;
  try {
    PluginSettings.findOneAndUpdate = async (_f, p) => { pipeline = p; return { version: 2 }; };
    await PluginSettings.updateIfVersion('store', 'library', { big: 'x'.repeat(5 * 1024 * 1024) }, 1);
    assert.deepEqual(pipeline[0].$set.history, { $literal: [] });
    await PluginSettings.updateIfVersion('store', 'library', { big: 'x'.repeat(1024 * 1024) }, 1);
    assert.equal(pipeline[0].$set.history.$cond[1].$slice[1], -3);
  } finally {
    PluginSettings.findOneAndUpdate = originalUpdate;
  }
});
