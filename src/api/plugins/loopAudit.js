import { BasePlugin } from '../core/basePlugin.js';
import { auditProject } from '@cobusgreyling/loop-audit/dist/auditor.js';
import NodeCache from 'node-cache';
import path from 'path';
import { PluginSettings } from '../../models/PluginSettings.js';

// Audit history lives in PluginSettings, never in the audited tree: a file written there would
// dirty a git checkout (the self-update timer needs the repo clean) and land in its next commit.
const HISTORY_KEY = 'auditHistory';
const HISTORY_PER_TARGET = 100;
const HISTORY_TARGETS = 50;

export default class LoopAuditPlugin extends BasePlugin {
  constructor(agent) {
    super(agent);
    this.name = 'loopAudit';
    this.version = '1.0.0';
    this.description = 'Audit a project for Loop Readiness (L0-L3), cost observability, governance, and harness runtime signals';
    this.commands = [
      {
        command: 'auditScore',
        description: 'Audit the current project for Loop Readiness (L0-L3), cost observability, governance, and harness runtime signals',
        usage: 'auditScore [targetDirectory] [--level=fail|warn|ok]'
      },
      {
        command: 'getAuditLevels',
        description: 'Get the finding levels the auditor emits, most severe first',
        usage: 'getAuditLevels'
      },
      {
        command: 'clearAuditCache',
        description: 'Clear cached audit results to force a fresh audit',
        usage: 'clearAuditCache [targetDirectory]'
      },
      {
        command: 'auditHistory',
        description: 'Retrieve stored audit history for a project, sorted by date',
        usage: 'auditHistory({ target: "/path/to/project", limit: 10 })'
      },
      {
        command: 'auditTrend',
        description: 'Whether a project\'s audit score is improving or declining across its recorded audits',
        usage: 'auditTrend({ target: "/path/to/project" })'
      }
    ];
    this.cache = new NodeCache({ stdTTL: 1800 });
  }

  async execute(params) {
    const { action, target, level } = params;

    try {
      switch (action) {
        case 'auditScore':
          return await this.getAuditScore(target, level);

        case 'getAuditLevels':
          return this.getAuditLevels();

        case 'clearAuditCache':
          return await this.clearAuditCache(target);

        case 'auditHistory':
          return await this.getAuditHistory(target, Number(params.limit) || null);

        case 'auditTrend':
          return await this.getAuditTrend(target);

        default:
          return {
            success: false,
            error: 'Unknown action. Supported actions: auditScore, getAuditLevels, clearAuditCache, auditHistory, auditTrend'
          };
      }
    } catch (error) {
      this.logger.error(`Error executing ${action}:`, error);
      return {
        success: false,
        error: error.message
      };
    }
  }

  /**
   * The levels `auditProject` actually emits, ordered most severe first.
   *
   * Taken from the auditor's own output rather than invented: every finding it pushes
   * carries one of exactly these three. A filter offered against any other vocabulary
   * matches nothing at all, which is indistinguishable from a clean audit.
   */
  static LEVEL_RANK = { fail: 3, warn: 2, ok: 1 };

  getAuditLevels() {
    return {
      success: true,
      levels: {
        fail: 'A required signal is missing — this is what drags the score down',
        warn: 'Present but incomplete, or a recommended signal is absent',
        ok: 'Satisfied'
      },
      order: ['fail', 'warn', 'ok']
    };
  }

  async getAuditScore(targetDir = '.', levelFilter = null) {
    const cacheKey = `audit_${targetDir}_${levelFilter || 'all'}`;
    const cached = this.cache.get(cacheKey);
    if (cached) {
      this.logger.debug('Returning cached audit result');
      return cached;
    }

    try {
      const result = await auditProject(targetDir);

      // Record audit history (fire and forget, but log errors)
      this._recordAuditHistory(targetDir, result).catch(err =>
        this.logger.error('Failed to record audit history:', err)
      );

      // Show findings at or above the requested level. An unrecognised level is refused
      // rather than silently returning everything (or nothing): a filter that quietly
      // ignores its own argument reports a clean audit for a typo.
      const findings = Array.isArray(result.findings) ? result.findings : [];
      let filteredFindings = findings;
      if (levelFilter) {
        const floor = LoopAuditPlugin.LEVEL_RANK[levelFilter];
        if (!floor) {
          return {
            success: false,
            error: `Unknown level '${levelFilter}'. Supported: ${Object.keys(LoopAuditPlugin.LEVEL_RANK).join(', ')}`
          };
        }
        filteredFindings = findings.filter(f => (LoopAuditPlugin.LEVEL_RANK[f.level] || 0) >= floor);
      }

      const lines = [
        `## Loop Readiness: ${result.score}/100 (${result.level})`,
        result.assessment,
        ''
      ];
      if (levelFilter) {
        // Say what was hidden. The score is computed over ALL findings, so a filtered
        // list beside an unfiltered score reads as a contradiction without this line.
        lines.push(`_showing ${filteredFindings.length} of ${findings.length} findings at level ${levelFilter} or above_`, '');
      }

      for (const f of filteredFindings) {
        const icon = f.level === 'ok' ? '✅' : f.level === 'warn' ? '⚠️' : '❌';
        lines.push(`- ${icon} ${f.message}`);
      }

      if (result.recommendations.length > 0) {
        lines.push('', '## Recommendations');
        for (const r of result.recommendations) lines.push(`- ${r}`);
      }

      const response = {
        success: true,
        score: result.score,
        level: result.level,
        findings: filteredFindings,
        recommendations: result.recommendations,
        details: lines.join('\n')
      };

      this.cache.set(cacheKey, response);
      return response;
    } catch (err) {
      throw new Error(`Error running loop-audit: ${err.message}`);
    }
  }

  /**
   * Clear cached audit results, optionally scoped to a specific target directory.
   * Without a targetDir, all cached audit entries are flushed.
   * @param {string} [targetDir] - Optional directory to clear cache for
   * @returns {object} Success status and count of cleared entries
   */
  async clearAuditCache(targetDir = null) {
    try {
      if (targetDir) {
        // Delete the exact keys getAuditScore writes for this directory. A prefix
        // match on `audit_${targetDir}_` would also hit a sibling directory whose
        // name merely starts with this one plus an underscore (foo vs foo_bar).
        const suffixes = ['all', ...Object.keys(LoopAuditPlugin.LEVEL_RANK)];
        const cleared = this.cache.del(suffixes.map(s => `audit_${targetDir}_${s}`));
        this.logger.info(`Cleared ${cleared} cached audit entries for directory: ${targetDir}`);
        return {
          success: true,
          cleared,
          message: `Cleared ${cleared} cached audit entries for directory: ${targetDir}`
        };
      } else {
        // Flush entire cache
        const count = this.cache.getStats().keys;
        this.cache.flushAll();
        this.logger.info(`Cleared all ${count} cached audit entries`);
        return {
          success: true,
          cleared: count,
          message: `Cleared all ${count} cached audit entries`
        };
      }
    } catch (error) {
      this.logger.error('Error clearing audit cache:', error);
      return {
        success: false,
        error: error.message
      };
    }
  }

  /** [{ target, audits: [...] }] — an array, not an object keyed by path: paths carry dots. */
  async _loadHistory() {
    const saved = await PluginSettings.getCached(this.name, HISTORY_KEY).catch(() => null);
    return Array.isArray(saved) ? saved : [];
  }

  async _auditsOf(targetDir) {
    const key = path.resolve(targetDir);
    return { key, audits: (await this._loadHistory()).find(h => h.target === key)?.audits || [] };
  }

  /** Append a fresh (uncached) audit result to the target's history, capped per target. */
  async _recordAuditHistory(targetDir, auditResult) {
    const key = path.resolve(targetDir);
    const all = await this._loadHistory();
    const audits = [...(all.find(h => h.target === key)?.audits || []), {
      timestamp: new Date().toISOString(),
      score: auditResult.score,
      level: auditResult.level,
      failing: (auditResult.findings || []).filter(f => f.level === 'fail').map(f => f.message)
    }].slice(-HISTORY_PER_TARGET);
    // Most recently audited target first; the oldest targets drop off.
    const next = [{ target: key, audits }, ...all.filter(h => h.target !== key)].slice(0, HISTORY_TARGETS);
    await PluginSettings.setCached(this.name, HISTORY_KEY, next);
  }

  /** Stored audits of a target, most recent first. */
  async getAuditHistory(targetDir = '.', limit = null) {
    const { key, audits } = await this._auditsOf(targetDir);
    let history = [...audits].reverse();
    if (limit && limit > 0) history = history.slice(0, limit);
    return history.length
      ? { success: true, target: key, history, count: history.length }
      : { success: true, target: key, history: [], count: 0, message: `No audits recorded for ${key} yet` };
  }

  /** Score direction across the stored audits of a target. */
  async getAuditTrend(targetDir = '.') {
    const { key, audits: history } = await this._auditsOf(targetDir);
    if (history.length < 2) {
      return { success: true, target: key, trend: 'insufficient data', totalAudits: history.length,
        message: 'Need at least 2 audits to determine a trend' };
    }
    const scores = history.map(h => h.score);
    const differences = scores.slice(1).map((s, i) => s - scores[i]);
    const trend = differences.every(d => d === 0) ? 'stable'
      : differences.every(d => d >= 0) ? 'improving'
      : differences.every(d => d <= 0) ? 'declining' : 'mixed';
    const averageChange = differences.reduce((sum, d) => sum + d, 0) / differences.length;
    return {
      success: true,
      target: key,
      trend,
      averageChange: Math.round(averageChange * 100) / 100,
      differences,
      firstScore: scores[0],
      lastScore: scores[scores.length - 1],
      totalAudits: history.length
    };
  }
}
