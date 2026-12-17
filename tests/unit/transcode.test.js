// POST /api/external/transcode/probe: a paid read of a media file's details. Every failure must be refundable
// (targetError: true), the plugin's own text and server paths never reach the customer, and the upload is deleted.
import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import router from '../../src/api/external/routes/transcode.js';

const probeLayer = router.stack.find(layer => layer.route && layer.route.path === '/probe' && layer.route.methods.post);
if (!probeLayer) throw new Error('POST /probe route not found');
const probeHandler = probeLayer.route.stack[probeLayer.route.stack.length - 1].handle;
const gone = async (f) => { for (let i = 0; i < 40 && fs.existsSync(f); i++) await new Promise(r => setTimeout(r, 5)); return !fs.existsSync(f); };

describe('POST /probe', () => {
  let ffmpeg, req, res, calls, file;

  beforeEach(() => {
    calls = [];
    file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'probe-')), 'upload.mp4');
    fs.writeFileSync(file, 'x');
    ffmpeg = { execute: async (args) => { calls.push(args); return { success: true, result: 'Format: mp4 ...', data: { format: 'mp4', duration: '0:10', video: { codec: 'h264' } } }; } };
    req = { app: { locals: { agent: { apiManager: { apis: { get: (n) => (n === 'ffmpeg' ? ffmpeg : null) } } } } }, file: { path: file } };
    res = { statusCode: 200, body: null, status(c) { this.statusCode = c; return this; }, json(d) { this.body = d; return this; } };
  });

  it('answers the plugin\'s data as metadata and deletes the upload', async () => {
    await probeHandler(req, res);
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.body, { success: true, metadata: { format: 'mp4', duration: '0:10', video: { codec: 'h264' } } });
    assert.deepEqual(calls, [{ action: 'info', file }]);
    assert.ok(await gone(file));
  });

  it('a request without a file is a refundable 400 and never reaches ffprobe', async () => {
    req.file = undefined;
    await probeHandler(req, res);
    assert.equal(res.statusCode, 400);
    assert.equal(res.body.targetError, true);
    assert.equal(calls.length, 0);
  });

  it('no ffmpeg plugin is a refundable 503', async () => {
    req.app.locals.agent.apiManager.apis.get = () => null;
    await probeHandler(req, res);
    assert.equal(res.statusCode, 503);
    assert.equal(res.body.targetError, true);
    assert.ok(await gone(file));
  });

  it('a file ffprobe cannot read is a refundable 502 that does not repeat the plugin\'s error text', async () => {
    ffmpeg.execute = async () => ({ success: false, error: 'Command failed: ffprobe "/root/uploads/abc"' });
    await probeHandler(req, res);
    assert.equal(res.statusCode, 502);
    assert.equal(res.body.targetError, true);
    assert.ok(!JSON.stringify(res.body).includes('/root/'));
    assert.ok(await gone(file));
  });

  it('a thrown error is a refundable 500', async () => {
    ffmpeg.execute = async () => { throw new Error('boom'); };
    await probeHandler(req, res);
    assert.equal(res.statusCode, 500);
    assert.deepEqual(res.body, { success: false, error: 'Probe failed', targetError: true });
  });

  it('is credits-only: two auth steps (key, debit), no on-chain payment step', () => {
    // hybridAuth 'either' adds a third, legacy-payment step; credit-only has two before the upload.
    assert.equal(probeLayer.route.stack.length, 2 + 3 + 1);
  });
});
