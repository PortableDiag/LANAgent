// A client that left mid-download kept the file open on the server for good (2026-12-23).
import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import router from '../../src/api/external/routes/download.js';
import { generateDownloadToken } from '../../src/api/external/services/downloadTokenService.js';

const get = (port, token, headers = {}) => new Promise((resolve, reject) => {
  http.get({ port, path: `/d/${token}`, headers }, resolve).on('error', reject);
});

test('an abandoned download closes its file; a finished one arrives whole', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dl-'));
  const big = path.join(dir, 'big.bin');
  fs.writeFileSync(big, Buffer.alloc(64 * 1024 * 1024, 7));
  const opened = [];
  const real = fs.createReadStream;
  mock.method(fs, 'createReadStream', (...a) => { const s = real(...a); opened.push(s); return s; });
  const server = http.createServer(express().use('/d', router));
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  const t = generateDownloadToken({ filePath: big, filename: 'big.bin', agentId: 'x', maxDownloads: 5 });
  const token = t?.token || t;
  try {
    for (const headers of [{}, { Range: 'bytes=0-60000000' }]) {
      const res = await get(port, token, headers);
      await new Promise(r => res.once('data', r));
      const file = opened.at(-1);
      assert.equal(file.closed, false);
      res.on('error', () => {});
      res.destroy();
      for (let i = 0; i < 100 && !file.closed; i++) await new Promise(r => setTimeout(r, 20));
      assert.equal(file.closed, true, 'the file is closed once the client is gone');
    }
    const res = await get(port, token);
    let n = 0;
    for await (const c of res) n += c.length;
    assert.equal(n, 64 * 1024 * 1024);
  } finally {
    server.closeAllConnections(); server.close(); mock.restoreAll();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
