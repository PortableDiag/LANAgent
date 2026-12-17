import { describe, it, before } from 'node:test';
import assert from 'node:assert/strict';
import { indicatorProvider } from '../../src/services/crypto/indicators/IndicatorProvider.js';

describe('IndicatorProvider - per-indicator cache TTL', () => {
  before(() => {
    // Remove built-in indicators to isolate tests
    indicatorProvider.indicators.clear();
    indicatorProvider.metadata.clear();
    indicatorProvider.clearCache();
  });

  it('should pass custom TTL from metadata to cache.set', async () => {
    const customTTL = 10;
    let capturedTTL;
    const originalSet = indicatorProvider.cache.set;
    indicatorProvider.cache.set = (key, value, ttl) => {
      capturedTTL = ttl;
      return originalSet.call(indicatorProvider.cache, key, value, ttl);
    };

    indicatorProvider.registerCustomIndicator('testCustomTTL', async () => 42, { ttl: customTTL });

    try {
      const value = await indicatorProvider.getValue('testCustomTTL', { network: 'eth', asset: 'ETH' });
      assert.equal(value, 42);
      assert.equal(capturedTTL, customTTL, 'Should use the custom TTL');
    } finally {
      indicatorProvider.cache.set = originalSet;
    }
  });

  it('should pass undefined TTL when metadata has no ttl, falling back to default', async () => {
    let capturedTTL;
    const originalSet = indicatorProvider.cache.set;
    indicatorProvider.cache.set = (key, value, ttl) => {
      capturedTTL = ttl;
      return originalSet.call(indicatorProvider.cache, key, value, ttl);
    };

    indicatorProvider.registerCustomIndicator('testDefaultTTL', async () => 100, {});

    try {
      const value = await indicatorProvider.getValue('testDefaultTTL', { network: 'eth', asset: 'ETH' });
      assert.equal(value, 100);
      assert.equal(capturedTTL, undefined, 'Should pass undefined TTL to use default');
    } finally {
      indicatorProvider.cache.set = originalSet;
    }
  });

  it('should return cached value without calling indicator function again within TTL', async () => {
    let callCount = 0;
    const fn = async () => {
      callCount++;
      return 'cached';
    };
    indicatorProvider.registerCustomIndicator('testCaching', fn, { ttl: 60 });

    const value1 = await indicatorProvider.getValue('testCaching', { network: 'eth', asset: 'ETH' });
    assert.equal(value1, 'cached');
    assert.equal(callCount, 1);

    const value2 = await indicatorProvider.getValue('testCaching', { network: 'eth', asset: 'ETH' });
    assert.equal(value2, 'cached');
    assert.equal(callCount, 1, 'Function should not be called again due to caching');
  });

  it('a zero, negative or non-numeric ttl uses the default, and a long one is capped at an hour', async () => {
    const seen = [];
    const originalSet = indicatorProvider.cache.set;
    indicatorProvider.cache.set = (key, value, ttl) => { seen.push(ttl); return originalSet.call(indicatorProvider.cache, key, value, ttl); };
    try {
      let i = 0;
      for (const ttl of [0, -5, 'soon', 86400]) {
        const name = `ttlCase${i++}`;
        indicatorProvider.registerCustomIndicator(name, async () => 1, { ttl });
        await indicatorProvider.getValue(name, { network: 'eth', asset: 'ETH' });
      }
      // node-cache reads 0 as "never expires": it must not get there
      assert.deepEqual(seen, [undefined, undefined, undefined, 3600]);
    } finally {
      indicatorProvider.cache.set = originalSet;
    }
  });
});
