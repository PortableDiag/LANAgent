import mongoose from 'mongoose';
import NodeCache from 'node-cache';
import { logger } from '../utils/logger.js';
import { jsonClone } from '../utils/jsonUtils.js';

/**
 * PluginSettings model with built-in caching using node-cache
 * 
 * Migration guide for existing code:
 * - Replace PluginSettings.findOne() with PluginSettings.getCached()
 * - Replace PluginSettings.findOneAndUpdate() with PluginSettings.setCached()
 * - Cache is automatically invalidated on updates
 *
 * Example:
 *   const settings = await PluginSettings.getCached('email', 'notificationSettings');
 *   await PluginSettings.setCached('email', 'notificationSettings', newSettings);
 */

// Initialize cache with 5-minute default TTL
const settingsCache = new NodeCache({
  stdTTL: 300, // 5 minutes default
  checkperiod: 60, // Check for expired keys every minute
  useClones: false // Don't clone for performance
});

// In-flight dedup for getCached — prevents cache stampedes on cold load
const inFlight = new Map();
function computeSoftExpiresAt(ttl) {
  // ±10% jitter avoids synchronized expiry across many keys
  const jitter = 1 + ((Date.now() % 1000) / 1000 - 0.5) * 0.2;
  return Date.now() + Math.max(0, Math.floor(ttl * 1000 * jitter));
}

// Log cache statistics periodically.
//
// unref()'d deliberately: this is a debug-only stats line, and a module-level
// ref'd interval makes merely IMPORTING this model enough to pin the event loop
// open forever. That is exactly what happened — `node --test tests/unit/` never
// terminated (8h+ before anyone killed it) because 20 of 100 test files import
// something that reaches this model, and each one then hung after its tests
// passed. A process should exit when its work is done; nothing whose only job is
// to log should be able to prevent that. In production the server holds the loop
// open on its own, so unref changes nothing there.
const cacheStatsTimer = setInterval(() => {
  const stats = settingsCache.getStats();
  if (stats.keys > 0) {
    logger.debug(`PluginSettings cache stats: ${stats.keys} keys, ${stats.hits} hits, ${stats.misses} misses`);
  }
}, 300000); // Every 5 minutes
cacheStatsTimer.unref();

const pluginSettingsSchema = new mongoose.Schema({
  // Plugin identifier
  pluginName: {
    type: String,
    required: true,
    index: true
  },
  
  // Settings key
  settingsKey: {
    type: String,
    required: true
  },
  
  // Settings value (stored as JSON)
  settingsValue: {
    type: mongoose.Schema.Types.Mixed,
    required: true
  },
  
  // Metadata
  createdAt: {
    type: Date,
    default: Date.now
  },
  
  updatedAt: {
    type: Date,
    default: Date.now
  },

  // Versioning
  version: {
    type: Number,
    default: 1
  },

  // History of changes
  history: {
    type: [mongoose.Schema.Types.Mixed],
    default: []
  }
}, {
  timestamps: true
});

// Create compound index for plugin and key
pluginSettingsSchema.index({ pluginName: 1, settingsKey: 1 }, { unique: true });

// Update the updatedAt field before saving
pluginSettingsSchema.pre('save', function(next) {
  this.updatedAt = new Date();
  next();
});

// Clear cache on save
pluginSettingsSchema.post('save', function(doc) {
  const cacheKey = `${doc.pluginName}:${doc.settingsKey}`;
  settingsCache.del(cacheKey);
  logger.debug(`Cleared cache for ${cacheKey} after save`);
});

// Clear cache on update
pluginSettingsSchema.post('findOneAndUpdate', function(doc) {
  if (doc) {
    const cacheKey = `${doc.pluginName}:${doc.settingsKey}`;
    settingsCache.del(cacheKey);
    inFlight.delete(cacheKey);
    logger.debug(`Cleared cache for ${cacheKey} after update`);
  }
});

// Clear cache on delete
pluginSettingsSchema.post('findOneAndDelete', function(doc) {
  if (doc) {
    const cacheKey = `${doc.pluginName}:${doc.settingsKey}`;
    settingsCache.del(cacheKey);
    inFlight.delete(cacheKey);
    logger.debug(`Cleared cache for ${cacheKey} after delete`);
  }
});

/**
 * Get cached settings for a plugin
 * @param {string} pluginName - Plugin name
 * @param {string} settingsKey - Settings key
 * @param {number} ttl - Optional TTL in seconds (default: 300)
 * @returns {Promise<any>} Settings value or null
 */
pluginSettingsSchema.statics.getCached = async function(pluginName, settingsKey, optionsOrTtl = 300) {
  // Backwards-compat: accept legacy `(name, key, ttl)` signature or new options object.
  const opts = typeof optionsOrTtl === 'number'
    ? { ttl: optionsOrTtl, staleWhileRevalidateSeconds: 120 }
    : { ttl: 300, staleWhileRevalidateSeconds: 120, ...optionsOrTtl };
  const { ttl, staleWhileRevalidateSeconds } = opts;
  const cacheKey = `${pluginName}:${settingsKey}`;
  const now = Date.now();
  
  // Cache hit path — entries are `{ value, softExpiresAt }`
  const cached = settingsCache.get(cacheKey);
  if (cached !== undefined) {
    const { value, softExpiresAt } = cached;
    if (typeof softExpiresAt === 'number' && now < softExpiresAt) {
      logger.debug(`Cache hit (fresh) for ${cacheKey}`);
      return value;
    }
    // Stale-while-revalidate: serve stale immediately, refresh in background
    logger.debug(`Cache hit (stale) for ${cacheKey}, kicking background refresh`);
    if (!inFlight.has(cacheKey)) {
      inFlight.set(cacheKey, (async () => {
        try {
          const doc = await this.findOne({ pluginName, settingsKey });
          const fresh = doc ? doc.settingsValue : null;
          settingsCache.set(cacheKey, { value: fresh, softExpiresAt: computeSoftExpiresAt(ttl) }, ttl + staleWhileRevalidateSeconds);
          return fresh;
        } catch (err) {
          logger.warn(`Background refresh failed for ${cacheKey}: ${err.message}`);
          return value;
        } finally {
          inFlight.delete(cacheKey);
        }
      })());
    }
    return value;
  }

  // Cold miss — dedup concurrent loads
  if (inFlight.has(cacheKey)) {
    logger.debug(`Awaiting in-flight load for ${cacheKey}`);
    return await inFlight.get(cacheKey);
  }

  logger.debug(`Cache miss for ${cacheKey}, loading from database`);
  const loadPromise = (async () => {
    try {
      const doc = await this.findOne({ pluginName, settingsKey });
      const value = doc ? doc.settingsValue : null;
      settingsCache.set(cacheKey, { value, softExpiresAt: computeSoftExpiresAt(ttl) }, ttl + staleWhileRevalidateSeconds);
      return value;
    } finally {
      inFlight.delete(cacheKey);
    }
  })();
  inFlight.set(cacheKey, loadPromise);
  return await loadPromise;
};

/**
 * Set cached settings for a plugin
 * @param {string} pluginName - Plugin name
 * @param {string} settingsKey - Settings key
 * @param {any} settingsValue - Settings value
 * @returns {Promise<any>} Updated document
 */
/**
 * Past values kept per setting. Unbounded, the history outgrew MongoDB's 16 MB document limit: the store library
 * (265 versions, 16.7 MB) failed every save on 2026-11-16, and MindSwarm's tokens had 19,550 versions (12.5 MB).
 */
export const HISTORY_KEEP = 20;
/**
 * And never more than this many bytes of them: at ~800 KB a value, 20 versions are 16.8 MB, so the store's library and
 * item list again failed every save (2026-12-26), re-taking one pack every 15 minutes and repeating the same
 * "I received" notice. The newest versions are kept first; a value bigger than this keeps no history.
 */
export const HISTORY_MAX_BYTES = 4 * 1024 * 1024;

const sizeOf = v => { try { return Buffer.byteLength(JSON.stringify(v) ?? ''); } catch { return HISTORY_MAX_BYTES + 1; } };

/** The newest history entries that fit HISTORY_KEEP and HISTORY_MAX_BYTES, oldest first. */
export function boundHistory(history, maxBytes = HISTORY_MAX_BYTES, keep = HISTORY_KEEP) {
  const out = [];
  let bytes = 0;
  for (let i = history.length - 1; i >= 0 && out.length < keep; i--) {
    bytes += sizeOf(history[i]?.settingsValue);
    if (bytes > maxBytes) break;
    out.unshift(history[i]);
  }
  return out;
}

/** How many past versions of a value this size fit the byte budget (0..HISTORY_KEEP). */
export function historyKeepFor(value, maxBytes = HISTORY_MAX_BYTES) {
  return Math.max(0, Math.min(HISTORY_KEEP, Math.floor(maxBytes / Math.max(1, sizeOf(value)))));
}

pluginSettingsSchema.statics.setCached = async function(pluginName, settingsKey, settingsValue) {
  const doc = await this.findOne({ pluginName, settingsKey });

  if (doc) {
    // Save current state to history
    const historyEntry = {
      version: doc.version,
      settingsValue: jsonClone(doc.settingsValue),
      updatedAt: doc.updatedAt
    };
    doc.history = boundHistory([...doc.history, historyEntry]);

    // Update document
    doc.settingsValue = settingsValue;
    doc.version += 1;
    doc.updatedAt = new Date();
    await doc.save();
  } else {
    // Create new document
    await this.create({
      pluginName,
      settingsKey,
      settingsValue,
      version: 1
    });
  }

  // Cache will be cleared by the post hook
  return doc;
};

/**
 * Atomically update settings when the stored version matches the expected version.
 *
 * A missing document can be created by passing expectedVersion 0. Creation uses
 * the existing unique compound index to protect against duplicate documents
 * created by concurrent workers.
 *
 * @param {string} pluginName - Plugin name
 * @param {string} settingsKey - Settings key
 * @param {any} settingsValue - New settings value
 * @param {number} expectedVersion - Version the caller read before updating
 * @param {object} options - Optional operation metadata
 * @param {string} options.operationId - Identifier for the update operation
 * @param {object} options.metadata - Additional operation metadata
 * @returns {Promise<object>} Result containing updated, conflict, and currentVersion
 */
pluginSettingsSchema.statics.updateIfVersion = async function(
  pluginName,
  settingsKey,
  settingsValue,
  expectedVersion,
  options = {}
) {
  if (!Number.isInteger(expectedVersion) || expectedVersion < 0) {
    throw new TypeError('expectedVersion must be a non-negative integer');
  }

  const now = new Date();
  const cacheKey = `${pluginName}:${settingsKey}`;
  // Past versions are about the new value's size: keep as many as fit the byte budget.
  const keep = historyKeepFor(settingsValue);
  const historyEntry = {
    version: '$version',
    settingsValue: '$settingsValue',
    updatedAt: '$updatedAt'
  };

  if (options.operationId !== undefined) {
    historyEntry.operationId = { $literal: options.operationId };
  }
  if (options.metadata !== undefined) {
    historyEntry.metadata = { $literal: options.metadata };
  }

  const updatePipeline = [{
    $set: {
      pluginName: { $literal: pluginName },
      settingsKey: { $literal: settingsKey },
      settingsValue: { $literal: settingsValue },
      updatedAt: { $literal: now },
      // Mongoose's timestamps plugin only appends `updatedAt` to an update
      // PIPELINE, and schema defaults are not applied to one, so an upsert
      // (expectedVersion 0) would otherwise insert a document with no createdAt.
      createdAt: { $ifNull: ['$createdAt', { $literal: now }] },
      version: {
        $add: [
          { $ifNull: ['$version', 0] },
          1
        ]
      },
      history: keep === 0 ? { $literal: [] } : {
        $cond: [
          { $ne: [{ $type: '$settingsValue' }, 'missing'] },
          {
            $slice: [
              {
                $concatArrays: [
                  { $ifNull: ['$history', []] },
                  [historyEntry]
                ]
              },
              -keep
            ]
          },
          { $slice: [{ $ifNull: ['$history', []] }, -keep] }
        ]
      }
    }
  }];

  try {
    // Deliberately NOT wrapped in a retry: a compare-and-set is not idempotent.
    // If the first attempt commits but its reply is lost, a retry no longer
    // matches `version: expectedVersion` and would report the caller's own write
    // as someone else's conflict. Surface the error and let the caller re-read.
    const updatedDocument = await this.findOneAndUpdate(
      {
        pluginName,
        settingsKey,
        version: expectedVersion
      },
      updatePipeline,
      {
        new: true,
        upsert: expectedVersion === 0
      }
    );

    if (updatedDocument) {
      return {
        updated: true,
        conflict: false,
        currentVersion: updatedDocument.version,
        document: updatedDocument
      };
    }

    const currentDocument = await this.findOne({ pluginName, settingsKey });
    return {
      updated: false,
      conflict: true,
      currentVersion: currentDocument ? currentDocument.version : null
    };
  } catch (error) {
    // Concurrent first-time creators may race on the unique compound index.
    // Treat the duplicate-key result as a version conflict rather than leaking
    // an implementation-specific MongoDB error to the caller.
    if (error?.code === 11000) {
      const currentDocument = await this.findOne({ pluginName, settingsKey });
      logger.debug(`Concurrent creation conflict for ${cacheKey}`);
      return {
        updated: false,
        conflict: true,
        currentVersion: currentDocument ? currentDocument.version : null
      };
    }

    logger.error(`Atomic settings update failed for ${cacheKey}: ${error.message}`);
    throw error;
  }
};

/**
 * Rollback to a specific version of settings
 * @param {string} pluginName - Plugin name
 * @param {string} settingsKey - Settings key
 * @param {number} version - Version number to rollback to
 * @returns {Promise<any>} Rolled back document
 */
pluginSettingsSchema.statics.rollbackToVersion = async function(pluginName, settingsKey, version) {
  const doc = await this.findOne({ pluginName, settingsKey });

  if (!doc) {
    throw new Error(`No settings found for plugin: ${pluginName}, key: ${settingsKey}`);
  }

  const historyEntry = doc.history.find(entry => entry.version === version);

  if (!historyEntry) {
    throw new Error(`Version ${version} not found in history for plugin: ${pluginName}, key: ${settingsKey}`);
  }

  // Rollback to the specified version
  doc.settingsValue = historyEntry.settingsValue;
  doc.version = historyEntry.version;
  doc.updatedAt = new Date();
  await doc.save();

  // Cache will be cleared by the post hook
  return doc;
};

/**
 * Get history of settings changes
 * @param {string} pluginName - Plugin name
 * @param {string} settingsKey - Settings key
 * @returns {Promise<Array>} History of changes
 */
pluginSettingsSchema.statics.getHistory = async function(pluginName, settingsKey) {
  const doc = await this.findOne({ pluginName, settingsKey });

  if (!doc) {
    throw new Error(`No settings found for plugin: ${pluginName}, key: ${settingsKey}`);
  }

  return doc.history;
};

/**
 * Compare two versions of settings and resolve conflicts
 * @param {string} pluginName - Plugin name
 * @param {string} settingsKey - Settings key
 * @param {number} version1 - First version number
 * @param {number} version2 - Second version number
 * @returns {Promise<object>} Comparison result and resolution options
 */
pluginSettingsSchema.statics.compareAndResolveVersions = async function(pluginName, settingsKey, version1, version2) {
  const doc = await this.findOne({ pluginName, settingsKey });

  if (!doc) {
    throw new Error(`No settings found for plugin: ${pluginName}, key: ${settingsKey}`);
  }

  const entry1 = doc.history.find(entry => entry.version === version1);
  const entry2 = doc.history.find(entry => entry.version === version2);

  if (!entry1 || !entry2) {
    throw new Error(`One or both versions not found in history for plugin: ${pluginName}, key: ${settingsKey}`);
  }

  // Compare settings values
  const differences = this.calculateDifferences(entry1.settingsValue, entry2.settingsValue);

  return {
    differences,
    resolutionOptions: {
      keepVersion1: () => this.rollbackToVersion(pluginName, settingsKey, version1),
      keepVersion2: () => this.rollbackToVersion(pluginName, settingsKey, version2),
      merge: (mergeFunction) => this.mergeVersions(pluginName, settingsKey, entry1, entry2, mergeFunction)
    }
  };
};

/**
 * Calculate differences between two settings values
 * @param {object} value1 - First settings value
 * @param {object} value2 - Second settings value
 * @returns {object} Differences between the two values
 */
pluginSettingsSchema.statics.calculateDifferences = function(value1, value2) {
  // Implement a real difference calculation logic
  // For simplicity, using JSON.stringify comparison (not suitable for complex objects)
  const diff = {};
  for (const key in value1) {
    if (value1[key] !== value2[key]) {
      diff[key] = { from: value1[key], to: value2[key] };
    }
  }
  for (const key in value2) {
    if (!(key in value1)) {
      diff[key] = { from: undefined, to: value2[key] };
    }
  }
  return diff;
};

/**
 * Merge two versions of settings using a custom merge function
 * @param {string} pluginName - Plugin name
 * @param {string} settingsKey - Settings key
 * @param {object} entry1 - First version entry
 * @param {object} entry2 - Second version entry
 * @param {function} mergeFunction - Custom merge function
 * @returns {Promise<any>} Merged document
 */
pluginSettingsSchema.statics.mergeVersions = async function(pluginName, settingsKey, entry1, entry2, mergeFunction) {
  const mergedValue = mergeFunction(entry1.settingsValue, entry2.settingsValue);
  return this.setCached(pluginName, settingsKey, mergedValue);
};

/**
 * Clear cache for specific plugin or all
 * @param {string} pluginName - Optional plugin name
 */
pluginSettingsSchema.statics.clearCache = function(pluginName) {
  if (pluginName) {
    const keys = settingsCache.keys();
    const pluginKeys = keys.filter(key => key.startsWith(`${pluginName}:`));
    pluginKeys.forEach(key => { settingsCache.del(key); inFlight.delete(key); });
    logger.info(`Cleared ${pluginKeys.length} cache entries for plugin ${pluginName}`);
  } else {
    settingsCache.flushAll();
    inFlight.clear();
    logger.info('Cleared all plugin settings cache');
  }
};

/**
 * Get cache statistics
 * @returns {object} Cache statistics
 */
pluginSettingsSchema.statics.getCacheStats = function() {
  return settingsCache.getStats();
};

export const PluginSettings = mongoose.model('PluginSettings', pluginSettingsSchema);
