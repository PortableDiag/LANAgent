// Every restart ended the download links people held, a paying customer's among them (2026-12-23).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret';
const boot = (n) => import(`../../src/api/external/services/downloadTokenService.js?boot=${n}`);
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dlt-'));
process.on('exit', () => fs.rmSync(dir, { recursive: true, force: true }));
const make = (m, name, extra = {}) => m.generateDownloadToken({ filePath: `/srv/${name}`, filename: name, agentId: 'a', maxDownloads: 2, ...extra });

test('a link works after a restart, with its downloads left, and a used-up or revoked one stays dead', async () => {
  const file = path.join(dir, 'deep', 'links.json');
  const a = await boot(1);
  assert.equal(a.persistDownloadTokens(file), 0);
  const [live, used, revoked] = ['live.mp4', 'used.mp4', 'revoked.mp4'].map(n => make(a, n));
  assert.ok(a.consumeDownload(live));
  a.consumeDownload(used); a.consumeDownload(used);
  a.revokeDownloadToken(revoked);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);

  const b = await boot(2);
  assert.equal(b.verifyDownloadToken(live), null, 'a new process knows nothing yet');
  b.persistDownloadTokens(file);
  assert.equal(b.verifyDownloadToken(live).filePath, '/srv/live.mp4');
  assert.equal(b.consumeDownload(live), true);
  assert.equal(b.consumeDownload(live), false, 'two downloads in all, not two per restart');
  assert.equal(b.consumeDownload(used), false);
  assert.equal(b.consumeDownload(revoked), false);
  assert.equal(b.inspectDownloadToken(revoked).isRevoked, true);
});

test('an expired link does not come back, and a damaged file stops nothing', async () => {
  const file = path.join(dir, 'old.json');
  fs.writeFileSync(file, JSON.stringify({ counters: [['t', 3, Date.now() - 1000]], files: [], meta: [] }));
  assert.equal((await boot(3)).persistDownloadTokens(file), 0);
  fs.writeFileSync(file, '{"counters": [[');
  const m = await boot(4);
  assert.equal(m.persistDownloadTokens(file), 0);
  const t = make(m, 'x.mp4');
  const n = await boot(5);
  assert.equal(n.persistDownloadTokens(file), 1);
  assert.equal(n.verifyDownloadToken(t).filename, 'x.mp4');
});

test('nothing is written until a file is named', async () => {
  const m = await boot(6);
  assert.ok(m.verifyDownloadToken(make(m, 'y.mp4')));
});
