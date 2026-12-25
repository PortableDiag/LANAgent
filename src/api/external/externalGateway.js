import { Router } from 'express';
import helmet from 'helmet';
import rateLimit from 'express-rate-limit';

// Inline IPv6-safe bucket key: trim IPv6 addresses to their /64 prefix so
// a single user can't rotate suffix bits to dodge the limit. This express-
// rate-limit build doesn't ship a named `ipKeyGenerator` export.
const ipBucket = (ip) => {
  if (!ip) return 'unknown';
  if (ip.startsWith('::ffff:')) ip = ip.slice(7);  // IPv4-mapped
  if (ip.includes(':')) return ip.split(':').slice(0, 4).join(':') + '::/64';
  return ip;
};
import { killSwitchMiddleware } from './middleware/killSwitch.js';
import { auditLogMiddleware } from './middleware/auditLog.js';
import { responseSanitizer, handleStatsRequest } from './middleware/responseSanitizer.js';
import { setKillSwitch, isKillSwitchActive, getKillSwitchStatus, getKillSwitchTimeline, setKillSwitchNotificationHooks, getKillSwitchNotificationHooks } from './middleware/killSwitch.js';
import ExternalServiceConfig from '../../models/ExternalServiceConfig.js';
import { logger } from '../../utils/logger.js';
import { authenticateToken } from '../../interfaces/web/auth.js';

import catalogRoutes from './routes/catalog.js';
import downloadRoutes from './routes/download.js';
import youtubeRoutes from './routes/youtube.js';
import socialRoutes from './routes/social.js';
import transcodeRoutes from './routes/transcode.js';
import transcribeRoutes from './routes/transcribe.js';
import ttsRoutes from './routes/tts.js';
import chatRoutes from './routes/chat.js';
import imageGenRoutes from './routes/imageGen.js';
import scrapingRoutes from './routes/scraping.js';
import documentsRoutes from './routes/documents.js';
import sandboxRoutes from './routes/sandbox.js';
import pdfRoutes from './routes/pdf.js';
import jobsRoutes from './routes/jobs.js';
import trustRoutes from './routes/trust.js';
import oracleRoutes from './routes/oracle.js';
import authRoutes from './routes/auth.js';
import creditRoutes from './routes/credits.js';
import pluginRoutes from './routes/plugins.js';
import imageTranscodeRoutes from './routes/imageTranscode.js';
import adminRoutes from './routes/admin.js';
import { trackExternalRequest } from '../../services/productionQuiet.js';

const router = Router();

// Global middleware
router.use(helmet({ contentSecurityPolicy: false }));

// Per-API-key bucket so paid customers don't share the rate-limit budget
// with each other (and aren't all bottlenecked through the gateway VPN's
// single IP). Unauthenticated traffic still gets the lower IP-based cap as
// an anti-abuse floor.
//
// Sizing rationale: a single Puppeteer/FlareSolverr browser-tier scrape
// takes 2-15s. With pipelined work an honest client peaks at ~5 req/s
// sustained. 5000/15min = 5.56 req/s allows that comfortably while still
// catching truly runaway clients before they exhaust the agent.
const externalLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: (req) => req.headers['x-api-key'] ? 5000 : 100,
  keyGenerator: (req) => {
    const apiKey = req.headers['x-api-key'];
    if (apiKey) return `key:${apiKey}`;
    return `ip:${ipBucket(req.ip)}`;
  },
  standardHeaders: true,    // X-RateLimit-Remaining / -Reset so clients self-throttle
  legacyHeaders: false,
  message: { success: false, error: 'Too many requests — slow down or contact support to raise your per-key limit' }
});
router.use(externalLimiter);
// Counts requests in flight, so the self-update never restarts under a paid call (productionQuiet.js).
router.use(trackExternalRequest);

router.use(responseSanitizer);
router.use(killSwitchMiddleware);
router.use(auditLogMiddleware);

// Public routes (no auth/payment)
router.use('/catalog', catalogRoutes);
router.use('/download', downloadRoutes);
router.use('/auth', authRoutes);
router.use('/credits', creditRoutes);
router.use('/admin', adminRoutes);

// Authenticated + paid routes
router.use('/youtube', youtubeRoutes);
router.use('/social', socialRoutes);
router.use('/transcode', transcodeRoutes);
router.use('/transcribe', transcribeRoutes);
router.use('/tts', ttsRoutes);
router.use('/chat', chatRoutes);
router.use('/image', imageGenRoutes);
router.use('/scrape', scrapingRoutes);
router.use('/documents', documentsRoutes);
router.use('/sandbox', sandboxRoutes);
router.use('/pdf', pdfRoutes);
router.use('/jobs', jobsRoutes);
router.use('/trust', trustRoutes);
router.use('/oracle', oracleRoutes);
router.use('/service/imageTools/transcode', imageTranscodeRoutes); // dedicated multipart route — must precede the generic proxy
router.use('/service', pluginRoutes); // Generic plugin service proxy

// Admin routes (standard JWT auth)
// Redaction stats from the response sanitizer (pattern hit counts + recent
// events — names/timestamps only, never redacted content). Admin-only.
router.get('/admin/sanitization-stats', authenticateToken, handleStatsRequest);

router.get('/admin/dashboard', authenticateToken, async (req, res) => {
  try {
    const ExternalPayment = (await import('../../models/ExternalPayment.js')).default;
    const ExternalAuditLog = (await import('../../models/ExternalAuditLog.js')).default;

    const [services, totalPayments, recentRequests, paymentSum, requestCounts] = await Promise.all([
      ExternalServiceConfig.find().lean(),
      ExternalPayment.countDocuments(),
      ExternalAuditLog.find().sort({ timestamp: -1 }).limit(20),
      ExternalPayment.aggregate([
        { $group: { _id: null, total: { $sum: { $toDouble: '$amount' } } } }
      ]),
      // Aggregate actual request counts per service path from audit log
      ExternalAuditLog.aggregate([
        { $match: { method: 'POST', path: { $regex: '^/api/external/' } } },
        { $group: {
          _id: '$path',
          count: { $sum: 1 },
          lastUsed: { $max: '$timestamp' }
        }}
      ])
    ]);

    // Build a map of path → count for merging into service configs
    const pathCounts = {};
    for (const rc of requestCounts) {
      // Map audit paths to service IDs
      const path = rc._id;
      let serviceId = null;
      if (path.includes('/scrape')) serviceId = 'web-scraping';
      else if (path.includes('/youtube/download')) serviceId = 'youtube-download';
      else if (path.includes('/youtube/audio')) serviceId = 'youtube-audio';
      else if (path.includes('/transcode/probe')) serviceId = 'media-probe';
      else if (path.includes('/transcode')) serviceId = 'media-transcode';
      else if (path.includes('/transcribe')) serviceId = 'audio-transcription';
      else if (path.includes('/tts')) serviceId = 'text-to-speech';
      else if (path.includes('/chat')) serviceId = 'text-chat';
      else if (path.includes('/image/')) serviceId = 'image-generation';
      else if (path.includes('/documents/')) serviceId = 'document-processing';
      else if (path.includes('/sandbox/')) serviceId = 'code-sandbox';
      else if (path.includes('/pdf/')) serviceId = 'pdf-toolkit';
      else if (path.includes('/service/')) {
        // Generic plugin: /api/external/service/chainlink/price → chainlink
        const parts = path.split('/service/')[1]?.split('/');
        if (parts?.[0]) serviceId = 'plugin-' + parts[0];
      }
      if (serviceId) {
        if (!pathCounts[serviceId]) pathCounts[serviceId] = { count: 0, lastUsed: null };
        pathCounts[serviceId].count += rc.count;
        if (!pathCounts[serviceId].lastUsed || rc.lastUsed > pathCounts[serviceId].lastUsed) {
          pathCounts[serviceId].lastUsed = rc.lastUsed;
        }
      }
    }

    // Merge counts into service configs
    const enrichedServices = services.map(s => {
      const counts = pathCounts[s.serviceId] || { count: 0, lastUsed: null };
      const lastUsed = counts.lastUsed || s.lastUsed;
      return {
        ...s,
        totalRequests: counts.count || s.totalRequests || 0,
        lastUsed: lastUsed ? new Date(lastUsed).toISOString() : null
      };
    });

    res.json({
      success: true,
      killSwitchActive: isKillSwitchActive(),
      services: enrichedServices,
      stats: {
        totalPayments,
        totalRevenue: paymentSum[0]?.total || 0,
        recentRequests
      }
    });
  } catch (error) {
    logger.error('Dashboard error:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

router.get('/admin/services', authenticateToken, async (req, res) => {
  try {
    const services = await ExternalServiceConfig.find();
    res.json({ success: true, services });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

router.put('/admin/services/:serviceId', authenticateToken, async (req, res) => {
  try {
    const { serviceId } = req.params;
    const updates = {};

    if (req.body.price !== undefined) updates.price = String(req.body.price);
    if (req.body.enabled !== undefined) updates.enabled = !!req.body.enabled;
    if (req.body.rateLimit !== undefined) updates.rateLimit = req.body.rateLimit;

    const service = await ExternalServiceConfig.findOneAndUpdate(
      { serviceId },
      { $set: updates },
      { new: true }
    );

    if (!service) {
      return res.status(404).json({ success: false, error: 'Service not found' });
    }

    res.json({ success: true, service });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

router.post('/admin/kill-switch', authenticateToken, async (req, res) => {
  const { active } = req.body;
  try {
    await setKillSwitch(!!active);
    logger.warn(`External gateway kill switch ${active ? 'ACTIVATED' : 'deactivated'} by admin`);
    res.json({ success: true, killSwitchActive: !!active });
  } catch (error) {
    logger.error(`Kill switch could not be saved: ${error.message}`);
    res.status(500).json({ success: false, error: `The kill switch could not be saved, so it may not hold: ${error.message}` });
  }
});

// Webhook URLs notified when the kill switch flips (manual or scheduled).
router.get('/admin/kill-switch/hooks', authenticateToken, async (req, res) => {
  try {
    const hooks = await getKillSwitchNotificationHooks();
    res.json({ success: true, hooks });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

router.post('/admin/kill-switch/hooks', authenticateToken, async (req, res) => {
  try {
    const { hooks } = req.body;
    await setKillSwitchNotificationHooks(hooks);
    res.json({ success: true, hooks });
  } catch (error) {
    res.status(400).json({ success: false, error: error.message });
  }
});

// Detailed kill-switch status (active state, schedule, next check). Under
// /admin so it bypasses the kill switch itself and stays reachable while active.
router.get('/admin/kill-switch/status', authenticateToken, async (req, res) => {
  try {
    const status = await getKillSwitchStatus();
    res.json({ success: true, ...status });
  } catch (error) {
    logger.error('Kill switch status error:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

// Kill-switch state-change history (process-local, resets on restart). Also
// under /admin so it stays readable while the kill switch is blocking traffic.
router.get('/admin/kill-switch/timeline', authenticateToken, (req, res) => {
  try {
    const timeline = getKillSwitchTimeline({ limit: req.query.limit, since: req.query.since });
    res.json({ success: true, timeline, count: timeline.length });
  } catch (error) {
    logger.error('Kill switch timeline error:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

router.get('/admin/payments', authenticateToken, async (req, res) => {
  try {
    const ExternalPayment = (await import('../../models/ExternalPayment.js')).default;
    const page = parseInt(req.query.page) || 1;
    const limit = Math.min(parseInt(req.query.limit) || 20, 100);

    const [rawPayments, total] = await Promise.all([
      ExternalPayment.find().sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).lean(),
      ExternalPayment.countDocuments()
    ]);

    // Normalize dates and detect currency
    const payments = rawPayments.map(p => ({
      ...p,
      createdAt: p.createdAt ? new Date(p.createdAt).toISOString() : (p.verifiedAt ? new Date(p.verifiedAt).toISOString() : null),
      verifiedAt: p.verifiedAt ? new Date(p.verifiedAt).toISOString() : null,
      currency: p.currency || (parseFloat(p.amount) > 1 ? 'SKYNET' : 'BNB')
    }));

    res.json({ success: true, payments, total, page, pages: Math.ceil(total / limit) });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

router.get('/admin/audit', authenticateToken, async (req, res) => {
  try {
    const ExternalAuditLog = (await import('../../models/ExternalAuditLog.js')).default;
    const page = parseInt(req.query.page) || 1;
    const limit = Math.min(parseInt(req.query.limit) || 50, 200);

    const [logs, total] = await Promise.all([
      ExternalAuditLog.find().sort({ timestamp: -1 }).skip((page - 1) * limit).limit(limit).lean(),
      ExternalAuditLog.countDocuments()
    ]);

    res.json({ success: true, logs, total, page, pages: Math.ceil(total / limit) });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// Top client IPs by request volume over a lookback window. Admin-only.
router.get('/admin/audit/top-ips', authenticateToken, async (req, res) => {
  try {
    const ExternalAuditLog = (await import('../../models/ExternalAuditLog.js')).default;
    const days = Math.min(Math.max(parseInt(req.query.days) || 30, 1), 90);
    const limit = Math.min(Math.max(parseInt(req.query.limit) || 10, 1), 100);

    const topIPs = await ExternalAuditLog.getTopIPAddresses({ days, limit });
    res.json({ success: true, days, topIPs });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// Per-endpoint volume, latency and failure counts over a lookback window. Admin-only.
router.get('/admin/audit/paths', authenticateToken, async (req, res) => {
  try {
    const ExternalAuditLog = (await import('../../models/ExternalAuditLog.js')).default;
    const days = Math.min(Math.max(parseInt(req.query.days) || 30, 1), 90);
    const limit = Math.min(Math.max(parseInt(req.query.limit) || 50, 1), 500);
    const method = req.query.method ? String(req.query.method).toUpperCase() : undefined;
    const minRequests = req.query.minRequests !== undefined ? Math.max(parseInt(req.query.minRequests, 10) || 0, 0) : undefined;

    const paths = await ExternalAuditLog.getPathStatistics({ days, limit, method, minRequests });
    res.json({ success: true, days, paths });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// Seed default service configs
async function seedServiceConfigs() {
  const defaults = [
    {
      serviceId: 'youtube-download',
      name: 'YouTube Download (MP4)',
      description: 'Download YouTube videos in MP4 format',
      price: '0.001',
      rateLimit: { maxPerAgent: 10, windowMinutes: 15 },
      estimatedTime: '1-5 minutes',
      inputFormat: 'json',
      outputFormat: 'file'
    },
    {
      serviceId: 'youtube-audio',
      name: 'YouTube Audio (MP3)',
      description: 'Extract audio from YouTube videos in MP3 format',
      price: '0.0008',
      rateLimit: { maxPerAgent: 10, windowMinutes: 15 },
      estimatedTime: '1-3 minutes',
      inputFormat: 'json',
      outputFormat: 'file'
    },
    {
      // Credits only, billed per started minute (see routes/transcribe.js). `price` is the
      // legacy per-call BNB field the schema requires; the transcription route does not
      // accept legacy payment, so it is nominal.
      serviceId: 'audio-transcription',
      name: 'Audio Transcription',
      description: 'Speech to text from an uploaded audio/video file or a media URL. 2 credits per started minute (min 2), +5 for URLs, max 60 minutes',
      price: '0.00003',
      enabled: true,
      rateLimit: { maxPerAgent: 10, windowMinutes: 15 },
      maxFileSize: 524288000,
      estimatedTime: '10 seconds - 3 minutes',
      inputFormat: 'multipart',
      outputFormat: 'json'
    },
    {
      // Credits only, per started 1,000 characters by voice tier (see routes/tts.js). `price`
      // is the nominal legacy field the schema requires; the route refuses legacy payment.
      serviceId: 'text-to-speech',
      name: 'Text to Speech',
      description: 'Speech (MP3) from text. Standard voices 1 credit, premium 3 credits per started 1,000 characters, max 5,000 characters',
      price: '0.00002',
      enabled: true,
      rateLimit: { maxPerAgent: 20, windowMinutes: 15 },
      estimatedTime: '2-30 seconds',
      inputFormat: 'json',
      outputFormat: 'json'
    },
    {
      // Credits only, per started 4,000 tokens (see routes/chat.js). `price` is the nominal
      // legacy field the schema requires; the route refuses legacy payment.
      serviceId: 'text-chat',
      name: 'Chat (open models)',
      description: 'Chat completions from open instruct models (Llama 3.3 70B by default), JSON mode. 1 credit per started 4,000 tokens',
      price: '0.00002',
      enabled: true,
      rateLimit: { maxPerAgent: 120, windowMinutes: 15 },
      estimatedTime: '0.3-3 seconds',
      inputFormat: 'json',
      outputFormat: 'json'
    },
    {
      serviceId: 'media-transcode',
      name: 'Media Transcoding',
      description: 'Convert media files between formats using FFmpeg',
      price: '0.002',
      enabled: false,
      rateLimit: { maxPerAgent: 5, windowMinutes: 15 },
      maxFileSize: 524288000,
      estimatedTime: '2-10 minutes',
      inputFormat: 'multipart',
      outputFormat: 'file'
    },
    {
      serviceId: 'image-generation',
      name: 'AI Image Generation',
      description: 'Generate images from text prompts using AI',
      price: '0.003',
      enabled: false,
      rateLimit: { maxPerAgent: 10, windowMinutes: 15 },
      estimatedTime: '10-30 seconds',
      inputFormat: 'json',
      outputFormat: 'file'
    },
    {
      serviceId: 'web-scraping',
      name: 'Web Scraping',
      description: 'Extract structured data from web pages',
      price: '0.0005',
      enabled: true,
      rateLimit: { maxPerAgent: 20, windowMinutes: 15 },
      estimatedTime: '5-15 seconds',
      inputFormat: 'json',
      outputFormat: 'json'
    },
    {
      serviceId: 'document-processing',
      name: 'Document Processing',
      description: 'OCR and text extraction from documents',
      price: '0.001',
      enabled: false,
      rateLimit: { maxPerAgent: 10, windowMinutes: 15 },
      maxFileSize: 52428800,
      estimatedTime: '10-60 seconds',
      inputFormat: 'multipart',
      outputFormat: 'json'
    },
    {
      serviceId: 'code-sandbox',
      name: 'Code Execution Sandbox',
      description: 'Execute code in isolated Docker containers (Python, Node, Bash, Ruby, Go)',
      price: '0.002',
      rateLimit: { maxPerAgent: 10, windowMinutes: 15 },
      estimatedTime: '1-30 seconds',
      inputFormat: 'json',
      outputFormat: 'json'
    },
    {
      serviceId: 'pdf-toolkit',
      name: 'PDF Toolkit',
      description: 'Merge, split, compress, watermark, and extract text from PDFs',
      price: '0.0005',
      rateLimit: { maxPerAgent: 20, windowMinutes: 15 },
      maxFileSize: 104857600,
      estimatedTime: '5-30 seconds',
      inputFormat: 'multipart',
      outputFormat: 'file'
    }
  ];

  for (const config of defaults) {
    const existing = await ExternalServiceConfig.findOne({ serviceId: config.serviceId });
    if (!existing) {
      await ExternalServiceConfig.create(config);
      logger.info(`Seeded external service config: ${config.serviceId}`);
    }
  }
}

// Catch-all: prevent unmatched routes from falling through to SPA
router.use('*', (req, res) => {
  res.status(404).json({ success: false, error: 'Not found' });
});

// Seed on load
seedServiceConfigs().catch(err => {
  logger.error('Failed to seed external service configs:', err);
});

export default router;
