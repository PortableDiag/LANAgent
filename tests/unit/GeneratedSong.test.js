import test from 'node:test';
import assert from 'node:assert/strict';
import { GeneratedSong } from '../../src/models/GeneratedSong.js';

test('generateWithRetry should attempt fallback providers on failure', async (t) => {
  const mockFn = (provider) => {
    if (provider === 'suno') throw new Error('Suno failed');
    if (provider === 'mubert') throw new Error('Mubert failed');
    return { success: true, provider };
  };

  const originalHealth = GeneratedSong.getProviderHealth;
  const originalUpdate = GeneratedSong.updateProviderHealth;
  const originalReset = GeneratedSong.resetProviderHealth;
  const originalHealthy = GeneratedSong.getHealthyProviders;

  GeneratedSong.getHealthyProviders = () => ['suno', 'mubert', 'soundverse'];
  GeneratedSong.updateProviderHealth = () => {};
  GeneratedSong.resetProviderHealth = () => {};

  try {
    const result = await GeneratedSong.generateWithRetry(mockFn, { provider: 'suno', retries: 1 });
    assert.equal(result.success, true);
    assert.equal(result.provider, 'soundverse');
  } finally {
    GeneratedSong.getProviderHealth = originalHealth;
    GeneratedSong.updateProviderHealth = originalUpdate;
    GeneratedSong.resetProviderHealth = originalReset;
    GeneratedSong.getHealthyProviders = originalHealthy;
  }
});

test('failStuckGenerations fails only old generating rows and leaves provider health alone', async () => {
  const originalUpdateMany = GeneratedSong.updateMany;
  const originalUpdateProviderHealth = GeneratedSong.updateProviderHealth;
  let healthCalls = 0;
  let seen;
  GeneratedSong.updateProviderHealth = () => { healthCalls++; };
  GeneratedSong.updateMany = async (filter, update) => { seen = { filter, update }; return { modifiedCount: 2 }; };
  try {
    const before = Date.now();
    const n = await GeneratedSong.failStuckGenerations(30);
    assert.equal(n, 2);
    assert.equal(seen.filter.status, 'generating');
    const cutoffAgeMs = before - seen.filter.createdAt.$lt.getTime();
    assert.ok(cutoffAgeMs >= 30 * 60000 - 50 && cutoffAgeMs <= 30 * 60000 + 1000, 'cutoff is 30 minutes ago');
    assert.equal(seen.update.$set.status, 'failed');
    assert.match(seen.update.$set.error, /timed out/);
    assert.equal(healthCalls, 0, 'an old orphan must not mark a provider unhealthy now');
  } finally {
    GeneratedSong.updateMany = originalUpdateMany;
    GeneratedSong.updateProviderHealth = originalUpdateProviderHealth;
  }
});

test('failStuckGenerations returns 0 when nothing is stuck', async () => {
  const originalUpdateMany = GeneratedSong.updateMany;
  GeneratedSong.updateMany = async () => ({ modifiedCount: 0 });
  try {
    assert.equal(await GeneratedSong.failStuckGenerations(), 0);
  } finally {
    GeneratedSong.updateMany = originalUpdateMany;
  }
});
