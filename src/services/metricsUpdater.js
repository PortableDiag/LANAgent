import { logger } from '../utils/logger.js';
import ImprovementMetrics from '../models/ImprovementMetrics.js';
import cron from 'node-cron';
import { retryOperation } from '../utils/retryUtils.js';
import NodeCache from 'node-cache';

/** Local calendar day, YYYY-MM-DD: ImprovementMetrics stores each day at local midnight. */
const dayKey = (d) => {
  const x = new Date(d);
  return `${x.getFullYear()}-${String(x.getMonth() + 1).padStart(2, '0')}-${String(x.getDate()).padStart(2, '0')}`;
};

/**
 * Service for updating pre-computed metrics
 */
export class MetricsUpdaterService {
  constructor(options = {}) {
    this.updateInterval = '0 */15 * * * *'; // Every 15 minutes
    this.dailyUpdateInterval = '5 0 * * *'; // 12:05 AM daily
    this.isRunning = false;
    this.scheduledTasks = new Map();
    this._initialized = false;
    this._initializePromise = null;
    // Per-job overrun flags. Cron ticks that arrive while a previous run is
    // still in progress are skipped instead of stacking. Sufficient for
    // single-process deployments; multi-process cluster locking would need
    // a database-backed mutex (the existing file-based selfModLock is shared
    // with self-mod / bug-fix runs and isn't a good fit for metrics).
    this._runningCurrent = false;
    this._runningPrev = false;

    // Configuration with environment overrides
    this.config = {
      // 0 turns the backfill off.
      reconcileLookbackDays: Number.isFinite(parseInt(process.env.METRICS_RECONCILE_LOOKBACK_DAYS, 10))
        ? parseInt(process.env.METRICS_RECONCILE_LOOKBACK_DAYS, 10) : 30,
      ...options
    };

    // Cache for expensive metric computations (5 min TTL)
    this.cache = new NodeCache({ stdTTL: 300, checkperiod: 60 });
  }

  /**
   * Initialize the metrics updater service
   */
  async initialize() {
    if (this._initialized) {
      this.start();
      return;
    }

    if (this._initializePromise) {
      return this._initializePromise;
    }

    this._initializePromise = (async () => {
      try {
        logger.info('[MetricsUpdater] Initializing metrics updater service', {
          service: 'metrics-updater'
        });

        // Update metrics immediately on startup
        await this.updateCurrentMetrics();

        // Schedule periodic updates
        this.start();

        this._initialized = true;

        // Backfill days with no record (the agent was down at the 00:05 run). In the background:
        // initialize() is awaited by the boot chain, and a failed backfill must never stop the
        // regular schedule.
        this.reconcileMissingDays().catch(err =>
          logger.warn(`[MetricsUpdater] missing-day reconciliation failed: ${err.message}`, { service: 'metrics-updater' }));

        logger.info('[MetricsUpdater] Metrics updater service initialized successfully', {
          service: 'metrics-updater'
        });
      } catch (error) {
        this.isRunning = false;
        this._initialized = false;
        logger.error('[MetricsUpdater] Failed to initialize:', error, {
          service: 'metrics-updater'
        });
        throw error;
      } finally {
        this._initializePromise = null;
      }
    })();

    return this._initializePromise;
  }

  /**
   * Start scheduled metric updates.
   *
   * Cron tasks are created on the first start only; later starts resume the
   * existing handles, so no duplicate cron jobs are ever registered.
   */
  start() {
    if (this.isRunning) {
      return;
    }

    try {
      if (this.scheduledTasks.size === 0) {
        this.scheduleUpdates();
      } else {
        for (const task of this.scheduledTasks.values()) {
          if (task && typeof task.start === 'function') {
            task.start();
          }
        }
      }

      this.isRunning = true;
      logger.info('[MetricsUpdater] Metric update scheduling started', {
        service: 'metrics-updater',
        scheduledTasks: this.scheduledTasks.size
      });
    } catch (error) {
      this.isRunning = false;
      logger.error('[MetricsUpdater] Failed to start metric update scheduling:', error, {
        service: 'metrics-updater'
      });
      throw error;
    }
  }

  /**
   * Stop scheduled metric updates.
   *
   * Task handles are kept and resumed by start(). node-cron 3 has no
   * destroy() and keeps every task it ever scheduled in its global storage,
   * so re-creating tasks on each stop/start cycle would leak stopped tasks.
   */
  stop() {
    if (!this.isRunning) {
      return;
    }

    this.isRunning = false;

    for (const [name, task] of this.scheduledTasks.entries()) {
      try {
        if (task && typeof task.stop === 'function') {
          task.stop();
        }
      } catch (error) {
        logger.error(`[MetricsUpdater] Failed to stop ${name} metric task:`, error, {
          service: 'metrics-updater',
          task: name
        });
      }
    }

    logger.info('[MetricsUpdater] Metric update scheduling stopped', {
      service: 'metrics-updater'
    });
  }

  /**
   * Restart scheduled metric updates.
   */
  restart() {
    this.stop();
    this.start();
  }

  /**
   * Schedule periodic metric updates
   */
  scheduleUpdates() {
    if (this.scheduledTasks.size > 0) {
      logger.debug('[MetricsUpdater] Metric updates are already scheduled', {
        service: 'metrics-updater',
        scheduledTasks: this.scheduledTasks.size
      });
      return;
    }

    try {
      // Update current day metrics every 15 minutes
      const currentTask = cron.schedule(this.updateInterval, async () => {
        if (!this.isRunning) {
          return;
        }
        if (this._runningCurrent) {
          logger.debug('[MetricsUpdater] Skipping tick — current run still in progress');
          return;
        }
        try {
          await this.updateCurrentMetrics();
        } catch (error) {
          logger.error('[MetricsUpdater] Failed to update current metrics:', error);
        }
      });

      this.scheduledTasks.set('current', currentTask);

      // Update previous day metrics at midnight
      const previousTask = cron.schedule(this.dailyUpdateInterval, async () => {
        if (!this.isRunning) {
          return;
        }
        if (this._runningPrev) {
          logger.debug('[MetricsUpdater] Skipping tick — previous-day run still in progress');
          return;
        }
        try {
          await this.updatePreviousDayMetrics();
        } catch (error) {
          logger.error('[MetricsUpdater] Failed to update previous day metrics:', error);
        }
      });

      this.scheduledTasks.set('previous', previousTask);

      logger.info('[MetricsUpdater] Scheduled metric updates', {
        service: 'metrics-updater',
        currentInterval: this.updateInterval,
        dailyInterval: this.dailyUpdateInterval
      });
    } catch (error) {
      for (const task of this.scheduledTasks.values()) {
        try {
          if (task && typeof task.stop === 'function') {
            task.stop();
          }
          if (task && typeof task.destroy === 'function') {
            task.destroy();
          }
        } catch (cleanupError) {
          logger.error('[MetricsUpdater] Failed to clean up partially scheduled task:', cleanupError, {
            service: 'metrics-updater'
          });
        }
      }
      this.scheduledTasks.clear();
      throw error;
    }
  }

  /**
   * Update metrics for current day
   */
  async updateCurrentMetrics() {
    if (this._runningCurrent) {
      logger.debug('[MetricsUpdater] updateCurrentMetrics called while previous run still active; skipping');
      return null;
    }
    this._runningCurrent = true;
    try {
      const today = new Date();
      const metrics = await retryOperation(
        () => ImprovementMetrics.updateMetrics(today),
        { retries: 3, context: 'updateCurrentMetrics' }
      );

      logger.debug('[MetricsUpdater] Updated current day metrics', {
        service: 'metrics-updater',
        date: today.toISOString().split('T')[0],
        totalImprovements: metrics.cumulative.total,
        todayImprovements: metrics.daily.total
      });

      return metrics;
    } catch (error) {
      logger.error('[MetricsUpdater] Error updating current metrics:', error);
      throw error;
    } finally {
      this._runningCurrent = false;
    }
  }

  /**
   * Update metrics for previous days (backfill)
   */
  async updatePreviousDayMetrics() {
    if (this._runningPrev) {
      logger.debug('[MetricsUpdater] updatePreviousDayMetrics called while previous run still active; skipping');
      return null;
    }
    this._runningPrev = true;
    try {
      const yesterday = new Date();
      yesterday.setDate(yesterday.getDate() - 1);

      const metrics = await retryOperation(
        () => ImprovementMetrics.updateMetrics(yesterday),
        { retries: 3, context: 'updatePreviousDayMetrics' }
      );

      logger.info('[MetricsUpdater] Updated previous day metrics', {
        service: 'metrics-updater',
        date: yesterday.toISOString().split('T')[0],
        improvements: metrics.daily.total
      });

      return metrics;
    } catch (error) {
      logger.error('[MetricsUpdater] Error updating previous day metrics:', error);
      throw error;
    } finally {
      this._runningPrev = false;
    }
  }

  /**
   * Backfill metrics for a date range
   */
  async backfillMetrics(startDate, endDate) {
    const wasRunning = this.isRunning;

    if (wasRunning) {
      this.stop();
    }

    try {
      logger.info('[MetricsUpdater] Starting metrics backfill', {
        service: 'metrics-updater',
        startDate: startDate.toISOString().split('T')[0],
        endDate: endDate.toISOString().split('T')[0]
      });

      const current = new Date(startDate);
      const end = new Date(endDate);
      let count = 0;

      while (current <= end) {
        await retryOperation(
          () => ImprovementMetrics.updateMetrics(new Date(current)),
          { retries: 3, context: 'backfillMetrics' }
        );
        count++;
        current.setDate(current.getDate() + 1);
      }

      logger.info('[MetricsUpdater] Metrics backfill completed', {
        service: 'metrics-updater',
        daysProcessed: count
      });

      return count;
    } catch (error) {
      logger.error('[MetricsUpdater] Error during backfill:', error);
      throw error;
    } finally {
      if (wasRunning) {
        this.start();
      }
    }
  }

  /**
   * Reconcile missing days in the metrics history.
   *
   * Examines a configurable lookback window (default 30 days) and recalculates
   * any dates that have no usable metric record. Optionally forces recalculation
   * of all dates in the window.
   *
   * @param {Object} [options={}]
   * @param {number} [options.lookbackDays] - Number of days to look back (overrides config default)
   * @param {Date}   [options.startDate]    - Explicit start of window (overrides lookbackDays)
   * @param {Date}   [options.endDate]      - Explicit end of window (defaults to today)
   * @param {boolean}[options.force=false]  - If true, recalculate every date in the window
   * @returns {Promise<Object>} Report with examined, recalculated, skipped, and failed dates
   */
  async reconcileMissingDays(options = {}) {
    const lookbackDays = options.lookbackDays ?? this.config.reconcileLookbackDays;
    const force = options.force === true;
    if (!options.startDate && !(lookbackDays > 0)) {
      return { examinedDates: [], recalculatedDates: [], skippedDates: [], failures: [] };
    }

    // Determine the date window
    const endDate = options.endDate ? new Date(options.endDate) : new Date();
    endDate.setHours(23, 59, 59, 999);

    let startDate;
    if (options.startDate) {
      startDate = new Date(options.startDate);
    } else {
      startDate = new Date(endDate);
      startDate.setDate(startDate.getDate() - lookbackDays + 1);
    }
    startDate.setHours(0, 0, 0, 0);

    logger.info('[MetricsUpdater] Starting missing-day reconciliation', {
      service: 'metrics-updater',
      startDate: dayKey(startDate),
      endDate: dayKey(endDate),
      force
    });

    // Fetch existing metrics for the window
    let existingMetrics;
    try {
      existingMetrics = await ImprovementMetrics.getMetricsForRange(startDate, endDate);
    } catch (error) {
      logger.error('[MetricsUpdater] Failed to fetch metrics for reconciliation range', error, {
        service: 'metrics-updater'
      });
      throw error;
    }

    // Build a set of dates that already have a metric record
    const existingDates = new Set();
    if (existingMetrics && Array.isArray(existingMetrics)) {
      for (const metric of existingMetrics) {
        if (metric && metric.date) {
          existingDates.add(dayKey(metric.date));
        }
      }
    }

    const report = {
      examinedDates: [],
      recalculatedDates: [],
      skippedDates: [],
      failures: []
    };

    // Walk each day in the window
    const current = new Date(startDate);
    while (current <= endDate) {
      const dateStr = dayKey(current);
      report.examinedDates.push(dateStr);

      const needsRecalc = force || !existingDates.has(dateStr);

      if (!needsRecalc) {
        report.skippedDates.push(dateStr);
        current.setDate(current.getDate() + 1);
        continue;
      }

      try {
        // updateMetrics retries its own reads.
        await ImprovementMetrics.updateMetrics(new Date(current));
        report.recalculatedDates.push(dateStr);
        logger.debug('[MetricsUpdater] Reconciled missing metrics', {
          service: 'metrics-updater',
          date: dateStr
        });
      } catch (error) {
        report.failures.push({ date: dateStr, error: error.message });
        logger.error(`[MetricsUpdater] Failed to reconcile metrics for ${dateStr}`, error, {
          service: 'metrics-updater',
          date: dateStr
        });
      }

      current.setDate(current.getDate() + 1);
    }

    logger.info('[MetricsUpdater] Missing-day reconciliation complete', {
      service: 'metrics-updater',
      examined: report.examinedDates.length,
      recalculated: report.recalculatedDates.length,
      skipped: report.skippedDates.length,
      failures: report.failures.length
    });

    return report;
  }

  /**
   * Get improvement statistics for API
   */
  async getImprovementStats(days = 30) {
    const cacheKey = `improvementStats:${days}`;
    const cached = this.cache.get(cacheKey);
    if (cached) {
      return cached;
    }

    try {
      const endDate = new Date();
      const startDate = new Date();
      startDate.setDate(startDate.getDate() - days);

      // Get latest metrics
      const latestMetrics = await ImprovementMetrics.getLatestMetrics();
      
      // Get metrics for date range
      const rangeMetrics = await ImprovementMetrics.getMetricsForRange(startDate, endDate);

      // Calculate trends
      const trends = this.calculateTrends(rangeMetrics);

      const stats = {
        current: latestMetrics ? {
          total: latestMetrics.cumulative.total,
          merged: latestMetrics.cumulative.merged,
          rejected: latestMetrics.cumulative.rejected,
          failed: latestMetrics.cumulative.failed,
          successRate: latestMetrics.cumulative.successRate,
          todayCount: latestMetrics.daily.total,
          byType: Object.fromEntries(latestMetrics.cumulative.byType || new Map()),
          topFiles: latestMetrics.cumulative.topFiles,
          topTypes: latestMetrics.cumulative.topTypes,
          averageTimeToMerge: latestMetrics.cumulative.averageTimeToMerge,
          newCapabilities: latestMetrics.capabilities.newCapabilitiesAdded
        } : null,
        trends: trends,
        periodSummary: {
          totalInPeriod: rangeMetrics.reduce((sum, m) => sum + m.daily.total, 0),
          averagePerDay: rangeMetrics.length > 0 ? 
            rangeMetrics.reduce((sum, m) => sum + m.daily.total, 0) / rangeMetrics.length : 0,
          mostProductiveDay: this.findMostProductiveDay(rangeMetrics),
          byPriority: this.aggregateByPriority(rangeMetrics),
          byImpact: this.aggregateByImpact(rangeMetrics)
        }
      };

      // Cache the result
      this.cache.set(cacheKey, stats);
      return stats;
    } catch (error) {
      logger.error('[MetricsUpdater] Error getting improvement stats:', error);
      return null;
    }
  }

  /**
   * Calculate trends from metrics
   */
  calculateTrends(metrics) {
    if (metrics.length < 2) return null;

    const recent = metrics.slice(0, 7);
    const previous = metrics.slice(7, 14);

    const recentAvg = recent.reduce((sum, m) => sum + m.daily.total, 0) / recent.length;
    const previousAvg = previous.length > 0 ? 
      previous.reduce((sum, m) => sum + m.daily.total, 0) / previous.length : 0;

    const change = previousAvg > 0 ? ((recentAvg - previousAvg) / previousAvg) * 100 : 0;

    return {
      direction: change > 0 ? 'up' : change < 0 ? 'down' : 'stable',
      changePercent: Math.abs(change),
      recentAverage: recentAvg,
      previousAverage: previousAvg
    };
  }

  /**
   * Find most productive day
   */
  findMostProductiveDay(metrics) {
    if (metrics.length === 0) return null;

    let maxDay = metrics[0];
    for (const metric of metrics) {
      if (metric.daily.total > maxDay.daily.total) {
        maxDay = metric;
      }
    }

    return {
      date: maxDay.date,
      count: maxDay.daily.total
    };
  }

  /**
   * Aggregate by priority
   */
  aggregateByPriority(metrics) {
    return metrics.reduce((acc, m) => {
      acc.high += m.daily.byPriority.high || 0;
      acc.medium += m.daily.byPriority.medium || 0;
      acc.low += m.daily.byPriority.low || 0;
      return acc;
    }, { high: 0, medium: 0, low: 0 });
  }

  /**
   * Aggregate by impact
   */
  aggregateByImpact(metrics) {
    return metrics.reduce((acc, m) => {
      acc.major += m.daily.byImpact.major || 0;
      acc.moderate += m.daily.byImpact.moderate || 0;
      acc.minor += m.daily.byImpact.minor || 0;
      return acc;
    }, { major: 0, moderate: 0, minor: 0 });
  }
}

// Create singleton instance
export const metricsUpdater = new MetricsUpdaterService();
