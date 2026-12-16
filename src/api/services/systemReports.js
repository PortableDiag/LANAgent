import { Router } from 'express';
import { SystemReport } from '../../models/SystemReport.js';
import { logger } from '../../utils/logger.js';
import { authenticateToken } from '../../interfaces/web/auth.js';
import { retryOperation } from '../../utils/retryUtils.js';
import NodeCache from 'node-cache';
import rateLimit from 'express-rate-limit';
import fs from 'fs/promises';
import path from 'path';
import os from 'os';
import compression from 'compression';

const router = Router();
const REPORT_TYPES = ['daily', 'weekly', 'monthly', 'custom'];
const reportCache = new NodeCache({ stdTTL: 300, checkperiod: 60 }); // 5 minute cache

// Rate limiter for API routes
const limiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 100 // limit each IP to 100 requests per windowMs
});

router.use(limiter);
router.use(compression());

/**
 * Export system reports in specified format
 * GET /api/system/reports/export
 * 
 * Query params:
 * - format: Export format (json, csv)
 * - type: Report type filter (daily, weekly, monthly, custom)
 * - startDate: Filter reports after this date
 * - endDate: Filter reports before this date
 */
router.get('/reports/export', authenticateToken, async (req, res) => {
  try {
    const { format, type, startDate, endDate } = req.query;

    if (!format || !['json', 'csv'].includes(format)) {
      return res.status(400).json({
        success: false,
        error: 'Invalid or missing format parameter. Use: json, csv'
      });
    }

    const query = {};
    if (type) query.reportType = type;
    if (startDate || endDate) {
      query['dateRange.start'] = {};
      if (startDate) query['dateRange.start'].$gte = new Date(startDate);
      if (endDate) query['dateRange.start'].$lte = new Date(endDate);
    }

    const cacheKey = `export_${format}_${type || 'all'}_${startDate || 'any'}_${endDate || 'any'}`;
    const cached = reportCache.get(cacheKey);
    if (cached) {
      // Restore the original headers + body. Without this, a cached CSV
      // export was being JSON-encoded by res.json() and missing
      // Content-Type/Disposition headers entirely.
      res.setHeader('Content-Type', cached.contentType);
      res.setHeader('Content-Disposition', cached.contentDisposition);
      return res.send(cached.body);
    }

    const reports = await retryOperation(
      () => SystemReport.find(query).sort({ createdAt: -1 }).lean(),
      { retries: 3, context: 'SystemReport.find' }
    );

    let body, contentType, contentDisposition;
    if (format === 'json') {
      body = JSON.stringify({ success: true, reports });
      contentType = 'application/json';
      contentDisposition = 'attachment; filename="system-reports.json"';
    } else if (format === 'csv') {
      const csvHeaders = ['ID', 'Type', 'Title', 'Start Date', 'End Date', 'Created At', 'Performance - Avg Response Time', 'Performance - Job Success Rate', 'Issues - Errors Logged', 'Issues - Critical'];
      const csvRows = [csvHeaders.join(',')];

      reports.forEach(report => {
        const row = [
          report._id,
          report.reportType || '',
          `"${(report.title || '').replace(/"/g, '""')}"`,
          report.dateRange?.start || '',
          report.dateRange?.end || '',
          report.createdAt || '',
          report.content?.performance?.avgResponseTime || '0',
          report.content?.performance?.jobSuccessRate || '0',
          report.content?.issues?.errorsLogged || '0',
          report.content?.issues?.criticalIssues || '0'
        ];
        csvRows.push(row.join(','));
      });

      body = csvRows.join('\n');
      contentType = 'text/csv';
      contentDisposition = 'attachment; filename="system-reports.csv"';
    }

    reportCache.set(cacheKey, { body, contentType, contentDisposition });
    res.setHeader('Content-Type', contentType);
    res.setHeader('Content-Disposition', contentDisposition);
    res.send(body);
  } catch (error) {
    logger.error('Failed to export reports:', error);
    res.status(500).json({
      success: false,
      error: 'Failed to export reports'
    });
  }
});

/**
 * Get system report history
 * GET /api/system/reports
 * 
 * Query params:
 * - type: Report type filter (daily, weekly, monthly, custom)
 * - limit: Number of reports to return (default 10)
 * - offset: Skip number of reports for pagination
 * - startDate: Filter reports after this date
 * - endDate: Filter reports before this date
 * - summary: Return only summary data (boolean)
 */
router.get('/reports', authenticateToken, async (req, res) => {
  try {
    const {
      type,
      limit = 10,
      offset = 0,
      startDate,
      endDate,
      summary = false
    } = req.query;

    const query = {};
    
    if (type) {
      query.reportType = type;
    }
    
    if (startDate || endDate) {
      query['dateRange.start'] = {};
      if (startDate) query['dateRange.start'].$gte = new Date(startDate);
      if (endDate) query['dateRange.start'].$lte = new Date(endDate);
    }

    const totalCount = await SystemReport.countDocuments(query);
    
    let reportsQuery = SystemReport.find(query)
      .sort({ createdAt: -1 })
      .skip(parseInt(offset))
      .limit(parseInt(limit));

    if (summary === 'true') {
      reportsQuery = reportsQuery.select(
        'reportType title frequency dateRange createdAt content.performance content.issues'
      );
    }

    const reports = await reportsQuery.lean();

    res.json({
      success: true,
      total: totalCount,
      count: reports.length,
      offset: parseInt(offset),
      limit: parseInt(limit),
      reports: summary === 'true' 
        ? reports.map(r => ({
            id: r._id,
            type: r.reportType,
            title: r.title,
            dateRange: r.dateRange,
            created: r.createdAt,
            performance: {
              avgResponseTime: r.content?.performance?.avgResponseTime,
              jobSuccessRate: r.content?.performance?.jobSuccessRate
            },
            issues: {
              total: (r.content?.issues?.errorsLogged || 0) + (r.content?.issues?.criticalIssues || 0),
              critical: r.content?.issues?.criticalIssues
            }
          }))
        : reports
    });
  } catch (error) {
    logger.error('Failed to get system reports:', error);
    res.status(500).json({
      success: false,
      error: 'Failed to retrieve system reports'
    });
  }
});

const OBJECT_ID = /^[0-9a-f]{24}$/i;

/**
 * Numeric change for every metric two reports both carry in content.performance and
 * content.issues. A metric only one report has is left out rather than compared to an
 * invented 0; percentageChange is null when the first value is 0 (no meaningful base).
 */
export function diffReports(report1, report2, sections = ['performance', 'issues']) {
  const diff = {};
  for (const section of sections) {
    const s1 = report1.content?.[section] || {};
    const s2 = report2.content?.[section] || {};
    const out = {};
    for (const key of new Set([...Object.keys(s1), ...Object.keys(s2)])) {
      const v1 = s1[key];
      const v2 = s2[key];
      if (typeof v1 !== 'number' || typeof v2 !== 'number' || !Number.isFinite(v1) || !Number.isFinite(v2)) continue;
      out[key] = {
        report1: v1,
        report2: v2,
        absoluteChange: v2 - v1,
        percentageChange: v1 !== 0 ? ((v2 - v1) / v1) * 100 : null
      };
    }
    if (Object.keys(out).length) diff[section] = out;
  }
  return diff;
}

/**
 * Compare two specific reports by ID and show the change in each numeric metric
 * GET /api/system/reports/diff?id1=<older>&id2=<newer>
 */
router.get('/reports/diff', authenticateToken, async (req, res) => {
  try {
    const { id1, id2 } = req.query;
    if (!id1 || !id2) {
      return res.status(400).json({ success: false, error: 'Both id1 and id2 query parameters are required' });
    }
    if (!OBJECT_ID.test(String(id1)) || !OBJECT_ID.test(String(id2))) {
      return res.status(400).json({ success: false, error: 'id1 and id2 must be report ids (24 hex characters)' });
    }

    const [report1, report2] = await Promise.all([
      SystemReport.findById(id1).lean(),
      SystemReport.findById(id2).lean()
    ]);
    if (!report1) return res.status(404).json({ success: false, error: `Report with id1=${id1} not found` });
    if (!report2) return res.status(404).json({ success: false, error: `Report with id2=${id2} not found` });

    res.json({
      success: true,
      report1: { id: report1._id, title: report1.title, reportType: report1.reportType, createdAt: report1.createdAt },
      report2: { id: report2._id, title: report2.title, reportType: report2.reportType, createdAt: report2.createdAt },
      diff: diffReports(report1, report2)
    });
  } catch (error) {
    logger.error('Failed to compute report diff:', error);
    res.status(500).json({ success: false, error: 'Failed to compute report diff' });
  }
});

/**
 * Compare the two most recent reports of a given type
 * GET /api/system/reports/compare-latest
 * 
 * Query params:
 * - type: Report type filter (daily, weekly, monthly, custom). If omitted, compares across all types.
 */
router.get('/reports/compare-latest', authenticateToken, async (req, res) => {
  try {
    const { type } = req.query;
    const query = {};
    if (type !== undefined) {
      // A string from the enum only: ?type[$ne]=x would otherwise reach Mongo as an operator.
      if (typeof type !== 'string' || !REPORT_TYPES.includes(type)) {
        return res.status(400).json({ success: false, error: `type must be one of: ${REPORT_TYPES.join(', ')}` });
      }
      query.reportType = type;
    }

    const reports = await SystemReport.find(query)
      .sort({ createdAt: -1 })
      .limit(2)
      .lean();

    if (reports.length < 2) {
      return res.status(404).json({
        success: false,
        error: 'Need at least 2 reports to compare. Found ' + reports.length
      });
    }

    // reports[0] is newest, reports[1] is older
    const older = reports[1];
    const newer = reports[0];

    res.json({
      success: true,
      report1: { id: older._id, title: older.title, reportType: older.reportType, createdAt: older.createdAt },
      report2: { id: newer._id, title: newer.title, reportType: newer.reportType, createdAt: newer.createdAt },
      diff: diffReports(older, newer)
    });
  } catch (error) {
    logger.error('Failed to compare latest reports:', error);
    res.status(500).json({
      success: false,
      error: 'Failed to compare latest reports'
    });
  }
});

/**
 * Get specific system report by ID
 * GET /api/system/reports/:id
 */
router.get('/reports/:id', authenticateToken, async (req, res, next) => {
  // Only a report id belongs here. The named routes below (/reports/trends,
  // /reports/comparison) are registered after this one, so without this pass-through
  // Express matched them as :id and they answered 500 (CastError) instead of running.
  if (!OBJECT_ID.test(req.params.id)) return next();
  try {
    const report = await SystemReport.findById(req.params.id).lean();
    
    if (!report) {
      return res.status(404).json({
        success: false,
        error: 'Report not found'
      });
    }

    res.json({
      success: true,
      report
    });
  } catch (error) {
    logger.error('Failed to get system report:', error);
    res.status(500).json({
      success: false,
      error: 'Failed to retrieve system report'
    });
  }
});

/**
 * Get latest report by type
 * GET /api/system/reports/latest/:type?
 */
router.get('/reports/latest/:type?', authenticateToken, async (req, res) => {
  try {
    const { type } = req.params;
    const report = await SystemReport.getLatestReport(type);
    
    if (!report) {
      return res.status(404).json({
        success: false,
        error: 'No reports found'
      });
    }

    res.json({
      success: true,
      report
    });
  } catch (error) {
    logger.error('Failed to get latest report:', error);
    res.status(500).json({
      success: false,
      error: 'Failed to retrieve latest report'
    });
  }
});

/**
 * Get performance trends over time
 * GET /api/system/reports/trends
 * 
 * Query params:
 * - days: Number of days to look back (default 30)
 */
router.get('/reports/trends', authenticateToken, async (req, res) => {
  try {
    const { days = 30 } = req.query;
    const cacheKey = `trends_${days}`;

    // Check cache first
    const cached = reportCache.get(cacheKey);
    if (cached) {
      return res.json({
        success: true,
        days: parseInt(days),
        trends: cached,
        fromCache: true
      });
    }

    const trends = await retryOperation(
      () => SystemReport.getPerformanceTrends(parseInt(days)),
      { retries: 3, context: 'SystemReport.getPerformanceTrends' }
    );

    // Cache the result
    reportCache.set(cacheKey, trends);

    res.json({
      success: true,
      days: parseInt(days),
      trends
    });
  } catch (error) {
    logger.error('Failed to get performance trends:', error);
    res.status(500).json({
      success: false,
      error: 'Failed to retrieve performance trends'
    });
  }
});

/**
 * Compare averaged performance metrics between two date ranges.
 * Query: period1Start, period1End, period2Start, period2End (ISO dates),
 *        metrics (optional CSV allowlist of metric keys)
 */
router.get('/reports/comparison', authenticateToken, async (req, res) => {
  try {
    const { period1Start, period1End, period2Start, period2End, metrics } = req.query;
    if (!period1Start || !period1End || !period2Start || !period2End) {
      return res.status(400).json({
        success: false,
        error: 'period1Start, period1End, period2Start and period2End are required (ISO dates)'
      });
    }

    const dates = [period1Start, period1End, period2Start, period2End].map(d => new Date(d));
    if (dates.some(d => isNaN(d))) {
      return res.status(400).json({ success: false, error: 'All period dates must be valid ISO dates' });
    }
    const metricList = metrics ? String(metrics).split(',').map(m => m.trim()).filter(Boolean) : [];

    const comparison = await retryOperation(
      () => SystemReport.getPerformanceComparison(dates[0], dates[1], dates[2], dates[3], metricList),
      { retries: 3, context: 'SystemReport.getPerformanceComparison' }
    );

    res.json({ success: true, comparison });
  } catch (error) {
    logger.error('Failed to get performance comparison:', error);
    res.status(500).json({
      success: false,
      error: error.message || 'Failed to retrieve performance comparison'
    });
  }
});

/**
 * Delete old reports
 * DELETE /api/system/reports/cleanup
 * 
 * Body params:
 * - olderThan: Number of days (delete reports older than X days)
 * - keepLatest: Number of reports to keep regardless of age
 */
router.delete('/reports/cleanup', authenticateToken, async (req, res) => {
  try {
    const { olderThan = 90, keepLatest = 10 } = req.body;
    
    const cutoffDate = new Date();
    cutoffDate.setDate(cutoffDate.getDate() - parseInt(olderThan));

    // Get IDs of latest reports to keep
    const latestReports = await SystemReport.find()
      .sort({ createdAt: -1 })
      .limit(parseInt(keepLatest))
      .select('_id');
    
    const keepIds = latestReports.map(r => r._id);

    // Delete old reports except the ones we want to keep
    const result = await SystemReport.deleteMany({
      createdAt: { $lt: cutoffDate },
      _id: { $nin: keepIds }
    });

    res.json({
      success: true,
      deleted: result.deletedCount,
      message: `Deleted ${result.deletedCount} reports older than ${olderThan} days`
    });
  } catch (error) {
    logger.error('Failed to cleanup reports:', error);
    res.status(500).json({
      success: false,
      error: 'Failed to cleanup old reports'
    });
  }
});

export default router;
