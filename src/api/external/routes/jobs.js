import { Router } from 'express';
import path from 'path';
import { logger } from '../../../utils/logger.js';
import agenticCommerceService from '../../../services/crypto/agenticCommerceService.js';
import AgenticCommerceJob from '../../../models/AgenticCommerceJob.js';
import { adminKeyAuth } from '../middleware/adminKeyAuth.js';
import rateLimit from 'express-rate-limit';

/**
 * Paid on-chain jobs (agenticCommerceService). The client creates and funds the job on-chain
 * from its own wallet; this agent never spends gas on a request. Every route that leads to
 * work re-verifies the job on-chain, so nothing a caller claims is taken on trust.
 */
const router = Router();

// The job handlers run the agent's plugins; give the service the agent on every request.
router.use((req, res, next) => {
    agenticCommerceService.setAgent(req.app.locals.agent);
    next();
});

router.use(rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 60,
    message: { success: false, error: 'Too many requests, please try again later.' }
}));

// Requests through api.lanagent.net all arrive from the gateway's address, so this is an
// agent-wide ceiling; the gateway limits each client.
const quoteLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 120,
    message: { success: false, error: 'Too many quotes, please try again later.' }
});

const MAX_BATCH_SIZE = 50;

const jobIdOf = (req) => {
    const id = Number(req.params.jobId);
    return Number.isInteger(id) && id > 0 ? id : null;
};

/**
 * POST /api/external/jobs/batch/status
 * Body: { jobIds: [1, 2, 3] }
 * Returns public status data for up to 50 distinct jobs without exposing deliverables.
 */
const batchStatus = async (req, res) => {
    const { jobIds } = req.body || {};

    if (!Array.isArray(jobIds) || jobIds.length === 0) {
        return res.status(400).json({
            success: false,
            error: 'jobIds must be a non-empty array of positive integer IDs',
            errorCode: 'invalid_job_ids'
        });
    }

    if (jobIds.length > MAX_BATCH_SIZE) {
        return res.status(400).json({
            success: false,
            error: `A maximum of ${MAX_BATCH_SIZE} job IDs is allowed per request`,
            errorCode: 'batch_too_large'
        });
    }

    if (jobIds.some((jobId) => !Number.isInteger(jobId) || jobId <= 0)) {
        return res.status(400).json({
            success: false,
            error: 'jobIds must contain only positive integer IDs',
            errorCode: 'invalid_job_ids'
        });
    }

    const uniqueJobIds = [...new Set(jobIds)];

    // One database read for the whole batch, never a chain call per id (see getJobStatuses).
    let found;
    try {
        found = await agenticCommerceService.getJobStatuses(uniqueJobIds);
    } catch (err) {
        logger.warn(`POST /jobs/batch/status lookup failed: ${err.message}`);
        return res.status(500).json({ success: false, error: 'Status lookup failed', errorCode: 'status_lookup_failed' });
    }

    const results = uniqueJobIds.map((jobId) => found.has(jobId)
        ? { jobId, status: 'found', job: found.get(jobId) }
        : {
            jobId,
            status: 'not_found',
            error: 'job_not_found',
            errorCode: 'job_not_found',
            hint: `Not a job this agent has accepted. GET /api/external/jobs/${jobId} also checks the chain.`
        });

    return res.json({ success: true, results });
};

// Fund notices taken in a batch are checked in the background, a few at a time: each check reads the chain, and the
// single-job route answers at once too. A job already waiting is not queued twice; a full queue answers 429.
const BATCH_FUND_CONCURRENCY = 5;
const MAX_FUND_QUEUE = 200;
const fundQueue = [];
const fundQueued = new Set();
let fundRunning = 0;

function drainFundQueue() {
    while (fundRunning < BATCH_FUND_CONCURRENCY && fundQueue.length) {
        const jobId = fundQueue.shift();
        fundRunning++;
        Promise.resolve()
            .then(() => agenticCommerceService.processFundedJob(jobId, { source: 'api' }))
            .then(r => logger.info(`Job #${jobId} fund notice: ${r.status}${r.reason ? ` (${r.reason})` : ''}`))
            .catch(err => logger.warn(`Job #${jobId} fund notice failed: ${err.message}`))
            .finally(() => { fundRunning--; fundQueued.delete(jobId); drainFundQueue(); });
    }
}

/** For tests: resolves when every queued fund notice has been processed. */
export async function fundQueueIdle() {
    while (fundRunning > 0 || fundQueue.length) await new Promise(r => setTimeout(r, 5));
}

/**
 * POST /api/external/jobs/batch/fund
 * Body: { jobIds: [1, 2, 3] }
 * "I funded these": starts the on-chain check for each now instead of at the next poll. Answers 202 at once, like the
 * single-job route; each job is verified on-chain before any work or gas. Poll each job (or /batch/status) for the result.
 */
const batchFund = async (req, res) => {
    const { jobIds } = req.body || {};

    if (!Array.isArray(jobIds) || jobIds.length === 0) {
        return res.status(400).json({
            success: false,
            error: 'jobIds must be a non-empty array of positive integer IDs',
            errorCode: 'invalid_job_ids'
        });
    }

    if (jobIds.length > MAX_BATCH_SIZE) {
        return res.status(400).json({
            success: false,
            error: `A maximum of ${MAX_BATCH_SIZE} job IDs is allowed per request`,
            errorCode: 'batch_too_large'
        });
    }

    if (jobIds.some((jobId) => !Number.isInteger(jobId) || jobId <= 0)) {
        return res.status(400).json({
            success: false,
            error: 'jobIds must contain only positive integer IDs',
            errorCode: 'invalid_job_ids'
        });
    }

    if (!agenticCommerceService._initialized) {
        return res.status(503).json({ success: false, error: 'Paid jobs are not enabled on this agent' });
    }

    const uniqueJobIds = [...new Set(jobIds)];
    const fresh = uniqueJobIds.filter(id => !fundQueued.has(id));
    if (fundQueue.length + fresh.length > MAX_FUND_QUEUE) {
        return res.status(429).json({ success: false, error: 'Too many fund notices are waiting; try again shortly', errorCode: 'fund_queue_full' });
    }
    for (const id of fresh) { fundQueued.add(id); fundQueue.push(id); }
    drainFundQueue();

    res.status(202).json({
        success: true,
        results: uniqueJobIds.map(jobId => ({ jobId, status: 'checking', poll: `/api/external/jobs/${jobId}` }))
    });
};

// Keep the batch routes before the parameterized job routes.
router.post('/batch/status', batchStatus);
router.post('/batch/fund', batchFund);

// --- Public ---

router.get('/health', (req, res) => {
    res.json({ success: true, status: 'ok', enabled: agenticCommerceService._initialized, timestamp: new Date().toISOString() });
});

/** GET /api/external/jobs/services — services and prices (BNB) */
router.get('/services', (req, res) => {
    res.json({
        success: true,
        enabled: agenticCommerceService._initialized,
        contract: agenticCommerceService.contractAddress,
        provider: agenticCommerceService.providerAddress,
        services: agenticCommerceService.getAvailableServices()
    });
});

/**
 * POST /api/external/jobs/create  (alias: /quote)
 * Body: { service, params, clientAddress? }
 * Returns the createJob/fundJob calls to make on-chain. Stores the params, spends nothing.
 */
const quote = async (req, res) => {
    try {
        const { service, params, clientAddress } = req.body || {};
        if (!service) return res.status(400).json({ success: false, error: 'Missing required field: service' });
        const result = await agenticCommerceService.quoteJob(service, params || {}, clientAddress);
        res.json({ success: true, ...result });
    } catch (err) {
        const disabled = /not enabled/.test(err.message);
        res.status(disabled ? 503 : 400).json({ success: false, error: err.message });
    }
};
router.post('/create', quoteLimiter, quote);
router.post('/quote', quoteLimiter, quote);

/** GET /api/external/jobs/:jobId — public status (never the deliverable) */
router.get('/:jobId', async (req, res) => {
    try {
        const jobId = jobIdOf(req);
        if (!jobId) return res.status(400).json({ success: false, error: 'Invalid job ID' });
        const job = await agenticCommerceService.getJobStatus(jobId);
        if (!job) return res.status(404).json({ success: false, error: 'Job not found' });
        res.json({ success: true, job });
    } catch (err) {
        logger.error(`GET /jobs/${req.params.jobId} error: ${err.message}`);
        res.status(500).json({ success: false, error: 'Status lookup failed' });
    }
});

/**
 * POST /api/external/jobs/:jobId/fund
 * "I funded it": starts the on-chain check now instead of at the next poll. Answers at once;
 * the job is verified on-chain before any work or gas.
 */
router.post('/:jobId/fund', async (req, res) => {
    const jobId = jobIdOf(req);
    if (!jobId) return res.status(400).json({ success: false, error: 'Invalid job ID' });
    if (!agenticCommerceService._initialized) return res.status(503).json({ success: false, error: 'Paid jobs are not enabled on this agent' });
    agenticCommerceService.processFundedJob(jobId, { source: 'api' })
        .then(r => logger.info(`Job #${jobId} fund notice: ${r.status}${r.reason ? ` (${r.reason})` : ''}`))
        .catch(err => logger.warn(`Job #${jobId} fund notice failed: ${err.message}`));
    res.status(202).json({ success: true, jobId, status: 'checking', poll: `/api/external/jobs/${jobId}` });
});

async function requireClient(req, res) {
    const jobId = jobIdOf(req);
    if (!jobId) { res.status(400).json({ success: false, error: 'Invalid job ID' }); return null; }
    const signature = req.query.signature || req.headers['x-job-signature'];
    if (!(await agenticCommerceService.verifyClientSignature(jobId, signature))) {
        res.status(403).json({ success: false, error: `Sign "LANAgent job ${jobId} deliverable" with the wallet that created the job and pass it as ?signature=` });
        return null;
    }
    return jobId;
}

/** GET /api/external/jobs/:jobId/deliverable?signature=… — the result, for the job's client only */
router.get('/:jobId/deliverable', async (req, res) => {
    try {
        const jobId = await requireClient(req, res);
        if (!jobId) return;
        const d = await agenticCommerceService.getDeliverable(jobId);
        if (!d) return res.status(400).json({ success: false, error: 'Job is not completed' });
        res.json({ success: true, ...d });
    } catch (err) {
        logger.error(`GET /jobs/${req.params.jobId}/deliverable error: ${err.message}`);
        res.status(500).json({ success: false, error: 'Deliverable lookup failed' });
    }
});

/** GET /api/external/jobs/:jobId/file/:index?signature=… — a file deliverable, for the job's client only */
router.get('/:jobId/file/:index', async (req, res) => {
    try {
        const jobId = await requireClient(req, res);
        if (!jobId) return;
        const file = await agenticCommerceService.getDeliverableFile(jobId, req.params.index);
        if (!file) return res.status(404).json({ success: false, error: 'No such file (or the job is not completed)' });
        res.download(path.resolve(file.path), file.name, (err) => {
            if (err && !res.headersSent) res.status(410).json({ success: false, error: 'The file is no longer available' });
        });
    } catch (err) {
        logger.error(`GET /jobs/${req.params.jobId}/file error: ${err.message}`);
        res.status(500).json({ success: false, error: 'File lookup failed' });
    }
});

// --- Operator (X-Admin-Key) ---

/**
 * GET /admin/all — operator view of all jobs with optional filters and pagination.
 * Query params:
 *   status   - filter by job status (e.g. completed, failed, pending)
 *   service  - filter by service type (e.g. youtube, scrape)
 *   from     - ISO date string, jobs created on or after this date
 *   to       - ISO date string, jobs created on or before this date
 *   limit    - number of history records per page (default 20, max 100)
 *   offset   - number of records to skip (default 0)
 *   sort     - sort field and direction: createdAt, -createdAt, status, -status (default -createdAt)
 */
router.get('/admin/all', adminKeyAuth, async (req, res) => {
    try {
        // --- Parse query parameters ---
        // The schema stores the ERC-8183 casing ('Completed'); accept any casing, refuse
        // an unknown value rather than return an empty list that reads as "no jobs".
        let statusFilter;
        if (req.query.status) {
            const allowed = AgenticCommerceJob.schema.path('status').enumValues;
            statusFilter = allowed.find(v => v.toLowerCase() === String(req.query.status).trim().toLowerCase());
            if (!statusFilter) {
                return res.status(400).json({ success: false, error: `Invalid status. Allowed: ${allowed.join(', ')}` });
            }
        }
        const serviceFilter = req.query.service || undefined;

        let fromDate, toDate;
        if (req.query.from) {
            fromDate = new Date(req.query.from);
            if (isNaN(fromDate.getTime())) {
                return res.status(400).json({ success: false, error: 'Invalid from date' });
            }
        }
        if (req.query.to) {
            toDate = new Date(req.query.to);
            if (isNaN(toDate.getTime())) {
                return res.status(400).json({ success: false, error: 'Invalid to date' });
            }
        }

        let limit = parseInt(req.query.limit, 10);
        if (isNaN(limit) || limit < 1) limit = 20;
        if (limit > 100) limit = 100;

        let offset = parseInt(req.query.offset, 10);
        if (isNaN(offset) || offset < 0) offset = 0;

        // Sort parsing: field and direction, e.g. 'createdAt', '-createdAt', 'status', '-status'
        let sortField = 'createdAt';
        let sortDir = -1; // default descending
        if (req.query.sort) {
            const raw = req.query.sort.trim();
            if (raw.startsWith('-')) {
                sortDir = -1;
                sortField = raw.substring(1);
            } else {
                sortDir = 1;
                sortField = raw;
            }
            // Only allow known sort fields
            if (!['createdAt', 'status'].includes(sortField)) {
                return res.status(400).json({ success: false, error: 'Invalid sort field. Allowed: createdAt, status' });
            }
        }

        // --- Build MongoDB filter ---
        const filters = {};
        if (statusFilter) filters.status = statusFilter;
        if (serviceFilter) filters.serviceType = serviceFilter;
        if (fromDate || toDate) {
            filters.createdAt = {};
            if (fromDate) filters.createdAt.$gte = fromDate;
            if (toDate) filters.createdAt.$lte = toDate;
        }

        // --- Fetch active jobs (unchanged) ---
        const active = await agenticCommerceService.getActiveJobs();

        // --- Fetch filtered history with pagination ---
        const total = await AgenticCommerceJob.countDocuments(filters);
        const history = await AgenticCommerceJob.find(filters)
            .sort({ [sortField]: sortDir })
            .skip(offset)
            .limit(limit)
            .lean();

        res.json({
            success: true,
            active,
            history,
            pagination: {
                total,
                limit,
                offset
            }
        });
    } catch (err) {
        logger.error(`GET /admin/all error: ${err.message}`);
        res.status(500).json({ success: false, error: err.message });
    }
});

router.get('/admin/stats', adminKeyAuth, async (req, res) => {
    try {
        const days = parseInt(req.query.days) || 30;
        res.json({ success: true, stats: await agenticCommerceService.getRevenueStats(days), period: `${days} days` });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

router.get('/admin/performance', adminKeyAuth, async (req, res) => {
    try {
        res.json({ success: true, stats: await agenticCommerceService.getExecutionPerformanceStats() });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

router.get('/admin/trends', adminKeyAuth, async (req, res) => {
    try {
        const days = parseInt(req.query.days) || 30;
        res.json({ success: true, trends: await agenticCommerceService.getCompletionTrends(days), period: `${days} days` });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

export default router;
