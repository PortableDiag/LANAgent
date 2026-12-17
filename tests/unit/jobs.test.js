import test from 'node:test';
import assert from 'node:assert/strict';
import jobsRouter, { fundQueueIdle } from '../../src/api/external/routes/jobs.js';
import agenticCommerceService from '../../src/services/crypto/agenticCommerceService.js';
import AgenticCommerceJob from '../../src/models/AgenticCommerceJob.js';

const batchLayer = jobsRouter.stack.find(
    (layer) => layer.route?.path === '/batch/status' && layer.route.methods.post
);
assert.ok(batchLayer, 'batch status route should be registered');
const batchStatus = batchLayer.route.stack[0].handle;

function response() {
    return {
        statusCode: 200,
        body: undefined,
        status(code) {
            this.statusCode = code;
            return this;
        },
        json(value) {
            this.body = value;
            return this;
        }
    };
}

async function request(body) {
    const res = response();
    await batchStatus({ body }, res);
    return res;
}

test('batch status rejects a missing or empty jobIds array', async () => {
    for (const body of [{}, { jobIds: [] }, { jobIds: null }]) {
        const res = await request(body);
        assert.equal(res.statusCode, 400);
        assert.equal(res.body.success, false);
        assert.equal(res.body.errorCode, 'invalid_job_ids');
    }
});

test('batch status enforces the maximum of 50 job IDs', async () => {
    const res = await request({
        jobIds: Array.from({ length: 51 }, (_, index) => index + 1)
    });

    assert.equal(res.statusCode, 400);
    assert.deepEqual(res.body, {
        success: false,
        error: 'A maximum of 50 job IDs is allowed per request',
        errorCode: 'batch_too_large'
    });
});

test('batch status rejects non-positive and non-integer IDs', async () => {
    for (const jobIds of [[0], [-1], [1.5], ['1'], [1, null]]) {
        const res = await request({ jobIds });
        assert.equal(res.statusCode, 400);
        assert.equal(res.body.success, false);
        assert.equal(res.body.errorCode, 'invalid_job_ids');
    }
});

test('batch status route is registered before the parameterized job route', () => {
    const batchIndex = jobsRouter.stack.findIndex(
        (layer) => layer.route?.path === '/batch/status' && layer.route.methods.post
    );
    const parameterizedIndex = jobsRouter.stack.findIndex(
        (layer) => layer.route?.path === '/:jobId' && layer.route.methods.get
    );

    assert.ok(batchIndex >= 0);
    assert.ok(parameterizedIndex >= 0);
    assert.ok(batchIndex < parameterizedIndex);
});

test('batch status answers from one database read and never calls the chain', async () => {
    const original = { many: agenticCommerceService.getJobStatuses, one: agenticCommerceService.getJobStatus };
    const seen = [];
    agenticCommerceService.getJobStatuses = async (ids) => { seen.push(ids); return new Map([[2, { jobId: 2, status: 'Completed' }]]); };
    agenticCommerceService.getJobStatus = async () => { throw new Error('the batch must not use the per-job path (it falls back to the chain)'); };
    try {
        const res = await request({ jobIds: [2, 7, 2] });
        assert.equal(res.statusCode, 200);
        assert.deepEqual(seen, [[2, 7]], 'one call, ids de-duplicated');
        assert.deepEqual(res.body.results.map(r => [r.jobId, r.status]), [[2, 'found'], [7, 'not_found']]);
        assert.equal(res.body.results[0].job.status, 'Completed');
        assert.match(res.body.results[1].hint, /GET \/api\/external\/jobs\/7/);
    } finally {
        agenticCommerceService.getJobStatuses = original.many;
        agenticCommerceService.getJobStatus = original.one;
    }
});

// --- Tests for POST /batch/fund ---

const batchFundLayer = jobsRouter.stack.find(
    (layer) => layer.route?.path === '/batch/fund' && layer.route.methods.post
);
assert.ok(batchFundLayer, 'batch fund route should be registered');
const batchFundHandler = batchFundLayer.route.stack[0].handle;

async function fundRequest(body) {
    const res = response();
    await batchFundHandler({ body }, res);
    return res;
}

test('batch fund rejects a missing or empty jobIds array', async () => {
    for (const body of [{}, { jobIds: [] }, { jobIds: null }]) {
        const res = await fundRequest(body);
        assert.equal(res.statusCode, 400);
        assert.equal(res.body.success, false);
        assert.equal(res.body.errorCode, 'invalid_job_ids');
    }
});

test('batch fund enforces the maximum of 50 job IDs', async () => {
    const res = await fundRequest({
        jobIds: Array.from({ length: 51 }, (_, index) => index + 1)
    });
    assert.equal(res.statusCode, 400);
    assert.deepEqual(res.body, {
        success: false,
        error: 'A maximum of 50 job IDs is allowed per request',
        errorCode: 'batch_too_large'
    });
});

test('batch fund rejects non-positive and non-integer IDs', async () => {
    for (const jobIds of [[0], [-1], [1.5], ['1'], [1, null]]) {
        const res = await fundRequest({ jobIds });
        assert.equal(res.statusCode, 400);
        assert.equal(res.body.success, false);
        assert.equal(res.body.errorCode, 'invalid_job_ids');
    }
});

test('batch fund returns 503 when paid jobs are not enabled', async () => {
    const origInitialized = agenticCommerceService._initialized;
    agenticCommerceService._initialized = false;
    try {
        const res = await fundRequest({ jobIds: [1] });
        assert.equal(res.statusCode, 503);
        assert.equal(res.body.success, false);
        assert.match(res.body.error, /not enabled/);
    } finally {
        agenticCommerceService._initialized = origInitialized;
    }
});

test('batch fund answers 202 at once and checks the jobs in the background, at most 5 at a time', async () => {
    const origInitialized = agenticCommerceService._initialized;
    const origProcess = agenticCommerceService.processFundedJob;
    agenticCommerceService._initialized = true;

    let concurrent = 0, maxConcurrent = 0, finished = 0;
    const jobIds = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12];
    agenticCommerceService.processFundedJob = async () => {
        concurrent++;
        if (concurrent > maxConcurrent) maxConcurrent = concurrent;
        await new Promise(resolve => setTimeout(resolve, 15));
        concurrent--; finished++;
        return { status: 'accepted' };
    };

    try {
        const res = await fundRequest({ jobIds });
        assert.equal(res.statusCode, 202);
        assert.equal(res.body.success, true);
        assert.ok(finished < jobIds.length, 'the answer does not wait for the checks');
        assert.deepEqual(res.body.results[0], { jobId: 1, status: 'checking', poll: '/api/external/jobs/1' });
        assert.equal(res.body.results.length, jobIds.length);
        await fundQueueIdle();
        assert.equal(finished, jobIds.length);
        assert.ok(maxConcurrent <= 5, `max concurrency was ${maxConcurrent}, expected <= 5`);
    } finally {
        await fundQueueIdle();
        agenticCommerceService._initialized = origInitialized;
        agenticCommerceService.processFundedJob = origProcess;
    }
});

test('batch fund checks each job once: repeats in a request and jobs already waiting are not queued again', async () => {
    const origInitialized = agenticCommerceService._initialized;
    const origProcess = agenticCommerceService.processFundedJob;
    agenticCommerceService._initialized = true;

    const processedIds = [];
    agenticCommerceService.processFundedJob = async (jobId) => {
        processedIds.push(jobId);
        await new Promise(resolve => setTimeout(resolve, 15));
        return { status: 'accepted' };
    };

    try {
        const res = await fundRequest({ jobIds: [1, 2, 2, 3, 1] });
        const again = await fundRequest({ jobIds: [2, 3, 4] });
        assert.equal(res.statusCode, 202);
        assert.equal(res.body.results.length, 3);
        assert.equal(again.body.results.length, 3, 'a job already waiting is still answered');
        await fundQueueIdle();
        assert.deepEqual(processedIds.sort(), [1, 2, 3, 4]);
    } finally {
        await fundQueueIdle();
        agenticCommerceService._initialized = origInitialized;
        agenticCommerceService.processFundedJob = origProcess;
    }
});

test('batch fund: one failing check does not stop the others', async () => {
    const origInitialized = agenticCommerceService._initialized;
    const origProcess = agenticCommerceService.processFundedJob;
    agenticCommerceService._initialized = true;

    const done = [];
    agenticCommerceService.processFundedJob = async (jobId) => {
        if (jobId === 2) throw new Error('test error');
        done.push(jobId);
        return { status: 'accepted' };
    };

    try {
        const res = await fundRequest({ jobIds: [1, 2, 3] });
        assert.equal(res.statusCode, 202);
        await fundQueueIdle();
        assert.deepEqual(done.sort(), [1, 3]);
        // The failed job can be notified again afterwards.
        agenticCommerceService.processFundedJob = async (jobId) => { done.push(jobId); return { status: 'accepted' }; };
        await fundRequest({ jobIds: [2] });
        await fundQueueIdle();
        assert.deepEqual(done.sort(), [1, 2, 3]);
    } finally {
        await fundQueueIdle();
        agenticCommerceService._initialized = origInitialized;
        agenticCommerceService.processFundedJob = origProcess;
    }
});

test('batch fund route is registered before the parameterized job route', () => {
    const batchFundIndex = jobsRouter.stack.findIndex(
        (layer) => layer.route?.path === '/batch/fund' && layer.route.methods.post
    );
    const parameterizedIndex = jobsRouter.stack.findIndex(
        (layer) => layer.route?.path === '/:jobId' && layer.route.methods.get
    );
    assert.ok(batchFundIndex >= 0);
    assert.ok(parameterizedIndex >= 0);
    assert.ok(batchFundIndex < parameterizedIndex);
});

// --- Tests for GET /admin/all ---

const adminAllLayer = jobsRouter.stack.find(
    (layer) => layer.route?.path === '/admin/all' && layer.route.methods.get
);
assert.ok(adminAllLayer, 'admin/all route should be registered');
// The route has middleware (adminKeyAuth) then the handler; grab the last handler.
const adminAllHandler = adminAllLayer.route.stack[adminAllLayer.route.stack.length - 1].handle;

function adminRequest(query = {}) {
    const req = { query };
    const res = response();
    return { req, res };
}

// Helper to create a chainable mock for AgenticCommerceJob.find
function mockFindChain(expectedFilters, expectedSort, expectedSkip, expectedLimit, returnDocs) {
    const chain = {
        sortCalled: false,
        skipCalled: false,
        limitCalled: false,
        sort(sortObj) {
            assert.deepStrictEqual(sortObj, expectedSort);
            this.sortCalled = true;
            return this;
        },
        skip(n) {
            assert.strictEqual(n, expectedSkip);
            this.skipCalled = true;
            return this;
        },
        limit(n) {
            assert.strictEqual(n, expectedLimit);
            this.limitCalled = true;
            return this;
        },
        async lean() {
            return returnDocs;
        }
    };
    return chain;
}

test('admin/all returns active jobs and history with default pagination and sorting', async () => {
    const origActive = agenticCommerceService.getActiveJobs;
    const origCount = AgenticCommerceJob.countDocuments;
    const origFind = AgenticCommerceJob.find;

    agenticCommerceService.getActiveJobs = async () => [{ jobId: 1, status: 'Funded' }];
    AgenticCommerceJob.countDocuments = async (filters) => {
        assert.deepStrictEqual(filters, {});
        return 50;
    };
    AgenticCommerceJob.find = (filters) => {
        assert.deepStrictEqual(filters, {});
        return mockFindChain({}, { createdAt: -1 }, 0, 20, [{ jobId: 2, status: 'Completed' }]);
    };

    try {
        const { req, res } = adminRequest();
        await adminAllHandler(req, res);
        assert.strictEqual(res.statusCode, 200);
        assert.deepStrictEqual(res.body, {
            success: true,
            active: [{ jobId: 1, status: 'Funded' }],
            history: [{ jobId: 2, status: 'Completed' }],
            pagination: { total: 50, limit: 20, offset: 0 }
        });
    } finally {
        agenticCommerceService.getActiveJobs = origActive;
        AgenticCommerceJob.countDocuments = origCount;
        AgenticCommerceJob.find = origFind;
    }
});

test('admin/all filters by status', async () => {
    const origActive = agenticCommerceService.getActiveJobs;
    const origCount = AgenticCommerceJob.countDocuments;
    const origFind = AgenticCommerceJob.find;

    agenticCommerceService.getActiveJobs = async () => [];
    AgenticCommerceJob.countDocuments = async (filters) => {
        assert.deepStrictEqual(filters, { status: 'Rejected' });
        return 3;
    };
    AgenticCommerceJob.find = (filters) => {
        assert.deepStrictEqual(filters, { status: 'Rejected' });
        return mockFindChain({ status: 'Rejected' }, { createdAt: -1 }, 0, 20, [{ jobId: 5, status: 'Rejected' }]);
    };

    try {
        const { req, res } = adminRequest({ status: 'Rejected' });
        await adminAllHandler(req, res);
        assert.strictEqual(res.statusCode, 200);
        assert.deepStrictEqual(res.body.history, [{ jobId: 5, status: 'Rejected' }]);
        assert.strictEqual(res.body.pagination.total, 3);
    } finally {
        agenticCommerceService.getActiveJobs = origActive;
        AgenticCommerceJob.countDocuments = origCount;
        AgenticCommerceJob.find = origFind;
    }
});

test('admin/all filters by service type', async () => {
    const origActive = agenticCommerceService.getActiveJobs;
    const origCount = AgenticCommerceJob.countDocuments;
    const origFind = AgenticCommerceJob.find;

    agenticCommerceService.getActiveJobs = async () => [];
    AgenticCommerceJob.countDocuments = async (filters) => {
        assert.deepStrictEqual(filters, { serviceType: 'youtube' });
        return 1;
    };
    AgenticCommerceJob.find = (filters) => {
        assert.deepStrictEqual(filters, { serviceType: 'youtube' });
        return mockFindChain({ serviceType: 'youtube' }, { createdAt: -1 }, 0, 20, [{ jobId: 10, serviceType: 'youtube' }]);
    };

    try {
        const { req, res } = adminRequest({ service: 'youtube' });
        await adminAllHandler(req, res);
        assert.strictEqual(res.statusCode, 200);
        assert.deepStrictEqual(res.body.history, [{ jobId: 10, serviceType: 'youtube' }]);
    } finally {
        agenticCommerceService.getActiveJobs = origActive;
        AgenticCommerceJob.countDocuments = origCount;
        AgenticCommerceJob.find = origFind;
    }
});

test('admin/all applies date range filters', async () => {
    const origActive = agenticCommerceService.getActiveJobs;
    const origCount = AgenticCommerceJob.countDocuments;
    const origFind = AgenticCommerceJob.find;

    const from = new Date('2025-01-01');
    const to = new Date('2025-01-31');

    agenticCommerceService.getActiveJobs = async () => [];
    AgenticCommerceJob.countDocuments = async (filters) => {
        assert.deepStrictEqual(filters, { createdAt: { $gte: from, $lte: to } });
        return 2;
    };
    AgenticCommerceJob.find = (filters) => {
        assert.deepStrictEqual(filters, { createdAt: { $gte: from, $lte: to } });
        return mockFindChain({ createdAt: { $gte: from, $lte: to } }, { createdAt: -1 }, 0, 20, []);
    };

    try {
        const { req, res } = adminRequest({ from: '2025-01-01', to: '2025-01-31' });
        await adminAllHandler(req, res);
        assert.strictEqual(res.statusCode, 200);
    } finally {
        agenticCommerceService.getActiveJobs = origActive;
        AgenticCommerceJob.countDocuments = origCount;
        AgenticCommerceJob.find = origFind;
    }
});

test('admin/all applies limit and offset', async () => {
    const origActive = agenticCommerceService.getActiveJobs;
    const origCount = AgenticCommerceJob.countDocuments;
    const origFind = AgenticCommerceJob.find;

    agenticCommerceService.getActiveJobs = async () => [];
    AgenticCommerceJob.countDocuments = async () => 100;
    AgenticCommerceJob.find = (filters) => {
        return mockFindChain({}, { createdAt: -1 }, 10, 5, [{ jobId: 99 }]);
    };

    try {
        const { req, res } = adminRequest({ limit: '5', offset: '10' });
        await adminAllHandler(req, res);
        assert.strictEqual(res.statusCode, 200);
        assert.deepStrictEqual(res.body.pagination, { total: 100, limit: 5, offset: 10 });
    } finally {
        agenticCommerceService.getActiveJobs = origActive;
        AgenticCommerceJob.countDocuments = origCount;
        AgenticCommerceJob.find = origFind;
    }
});

test('admin/all caps limit at 100', async () => {
    const origActive = agenticCommerceService.getActiveJobs;
    const origCount = AgenticCommerceJob.countDocuments;
    const origFind = AgenticCommerceJob.find;

    agenticCommerceService.getActiveJobs = async () => [];
    AgenticCommerceJob.countDocuments = async () => 200;
    AgenticCommerceJob.find = (filters) => {
        return mockFindChain({}, { createdAt: -1 }, 0, 100, []);
    };

    try {
        const { req, res } = adminRequest({ limit: '200' });
        await adminAllHandler(req, res);
        assert.strictEqual(res.statusCode, 200);
        assert.strictEqual(res.body.pagination.limit, 100);
    } finally {
        agenticCommerceService.getActiveJobs = origActive;
        AgenticCommerceJob.countDocuments = origCount;
        AgenticCommerceJob.find = origFind;
    }
});

test('admin/all defaults limit to 20 when less than 1', async () => {
    const origActive = agenticCommerceService.getActiveJobs;
    const origCount = AgenticCommerceJob.countDocuments;
    const origFind = AgenticCommerceJob.find;

    agenticCommerceService.getActiveJobs = async () => [];
    AgenticCommerceJob.countDocuments = async () => 10;
    AgenticCommerceJob.find = (filters) => {
        return mockFindChain({}, { createdAt: -1 }, 0, 20, []);
    };

    try {
        const { req, res } = adminRequest({ limit: '0' });
        await adminAllHandler(req, res);
        assert.strictEqual(res.statusCode, 200);
        assert.strictEqual(res.body.pagination.limit, 20);
    } finally {
        agenticCommerceService.getActiveJobs = origActive;
        AgenticCommerceJob.countDocuments = origCount;
        AgenticCommerceJob.find = origFind;
    }
});

test('admin/all defaults offset to 0 when negative', async () => {
    const origActive = agenticCommerceService.getActiveJobs;
    const origCount = AgenticCommerceJob.countDocuments;
    const origFind = AgenticCommerceJob.find;

    agenticCommerceService.getActiveJobs = async () => [];
    AgenticCommerceJob.countDocuments = async () => 5;
    AgenticCommerceJob.find = (filters) => {
        return mockFindChain({}, { createdAt: -1 }, 0, 20, []);
    };

    try {
        const { req, res } = adminRequest({ offset: '-5' });
        await adminAllHandler(req, res);
        assert.strictEqual(res.statusCode, 200);
        assert.strictEqual(res.body.pagination.offset, 0);
    } finally {
        agenticCommerceService.getActiveJobs = origActive;
        AgenticCommerceJob.countDocuments = origCount;
        AgenticCommerceJob.find = origFind;
    }
});

test('admin/all sorts ascending by createdAt', async () => {
    const origActive = agenticCommerceService.getActiveJobs;
    const origCount = AgenticCommerceJob.countDocuments;
    const origFind = AgenticCommerceJob.find;

    agenticCommerceService.getActiveJobs = async () => [];
    AgenticCommerceJob.countDocuments = async () => 1;
    AgenticCommerceJob.find = (filters) => {
        return mockFindChain({}, { createdAt: 1 }, 0, 20, []);
    };

    try {
        const { req, res } = adminRequest({ sort: 'createdAt' });
        await adminAllHandler(req, res);
        assert.strictEqual(res.statusCode, 200);
    } finally {
        agenticCommerceService.getActiveJobs = origActive;
        AgenticCommerceJob.countDocuments = origCount;
        AgenticCommerceJob.find = origFind;
    }
});

test('admin/all sorts descending by status', async () => {
    const origActive = agenticCommerceService.getActiveJobs;
    const origCount = AgenticCommerceJob.countDocuments;
    const origFind = AgenticCommerceJob.find;

    agenticCommerceService.getActiveJobs = async () => [];
    AgenticCommerceJob.countDocuments = async () => 1;
    AgenticCommerceJob.find = (filters) => {
        return mockFindChain({}, { status: -1 }, 0, 20, []);
    };

    try {
        const { req, res } = adminRequest({ sort: '-status' });
        await adminAllHandler(req, res);
        assert.strictEqual(res.statusCode, 200);
    } finally {
        agenticCommerceService.getActiveJobs = origActive;
        AgenticCommerceJob.countDocuments = origCount;
        AgenticCommerceJob.find = origFind;
    }
});

test('admin/all rejects invalid sort field', async () => {
    const { req, res } = adminRequest({ sort: 'invalidField' });
    await adminAllHandler(req, res);
    assert.strictEqual(res.statusCode, 400);
    assert.strictEqual(res.body.success, false);
    assert.match(res.body.error, /Invalid sort field/);
});

test('admin/all rejects invalid from date', async () => {
    const { req, res } = adminRequest({ from: 'not-a-date' });
    await adminAllHandler(req, res);
    assert.strictEqual(res.statusCode, 400);
    assert.strictEqual(res.body.success, false);
    assert.match(res.body.error, /Invalid from date/);
});

test('admin/all rejects invalid to date', async () => {
    const { req, res } = adminRequest({ to: 'garbage' });
    await adminAllHandler(req, res);
    assert.strictEqual(res.statusCode, 400);
    assert.strictEqual(res.body.success, false);
    assert.match(res.body.error, /Invalid to date/);
});

test('admin/all returns 500 on service error', async () => {
    const origActive = agenticCommerceService.getActiveJobs;
    agenticCommerceService.getActiveJobs = async () => { throw new Error('boom'); };
    try {
        const { req, res } = adminRequest();
        await adminAllHandler(req, res);
        assert.strictEqual(res.statusCode, 500);
        assert.strictEqual(res.body.success, false);
        assert.strictEqual(res.body.error, 'boom');
    } finally {
        agenticCommerceService.getActiveJobs = origActive;
    }
});

test('admin/all refuses an unknown status instead of returning an empty list', async () => {
    const origActive = agenticCommerceService.getActiveJobs;
    const origFind = AgenticCommerceJob.find;
    agenticCommerceService.getActiveJobs = async () => [];
    AgenticCommerceJob.find = () => { throw new Error('must not query'); };
    try {
        const { req, res } = adminRequest({ status: 'failed' });
        await adminAllHandler(req, res);
        assert.strictEqual(res.statusCode, 400);
        assert.match(res.body.error, /Allowed: Open, Funded, Submitted, Completed, Rejected, Expired/);
    } finally {
        agenticCommerceService.getActiveJobs = origActive;
        AgenticCommerceJob.find = origFind;
    }
});
