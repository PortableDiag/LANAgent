import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { syncFaceToAvatarX } from '../../src/services/avatar/avatarx.js';

async function setup() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'axface-'));
  const keyFile = path.join(dir, 'key');
  await fs.writeFile(keyFile, 'k1');
  const file = path.join(dir, 'avatar.png');
  await fs.writeFile(file, Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]));
  const calls = [];
  const fetchFn = async (url, o) => { calls.push({ url, ...o }); return { ok: true, json: async () => ({ ok: true }) }; };
  return { dir, file, calls, opts: { url: 'https://ax.test', keyFile, fetchFn, file } };
}

test('syncFaceToAvatarX sends the picture once, again only when it changes', async () => {
  const { file, calls, opts } = await setup();
  assert.equal(await syncFaceToAvatarX(opts), 'sent');
  assert.equal(calls[0].method, 'POST');
  assert.match(calls[0].url, /\/agent\/v1\/face$/);
  assert.equal(calls[0].headers['Content-Type'], 'image/png');
  assert.equal(calls[0].headers.Authorization, 'Bearer k1');
  assert.equal(await syncFaceToAvatarX(opts), 'same');
  assert.equal(calls.length, 1);
  await fs.writeFile(file, Buffer.from([0xff, 0xd8, 9, 9]));
  assert.equal(await syncFaceToAvatarX(opts), 'sent');
  assert.equal(calls[1].headers['Content-Type'], 'image/jpeg');
});

test('syncFaceToAvatarX: no picture, an older AvatarX, AvatarX not set up', async () => {
  const { dir, opts } = await setup();
  assert.equal(await syncFaceToAvatarX({ ...opts, file: path.join(dir, 'none.png') }), 'no picture');
  const old = async () => ({ ok: false, status: 404, text: async () => 'not found' });
  assert.equal(await syncFaceToAvatarX({ ...opts, fetchFn: old }), 'unsupported');
  // Nothing was marked as sent, so the next start tries again.
  assert.equal(await syncFaceToAvatarX({ ...opts, fetchFn: old }), 'unsupported');
  assert.equal(await syncFaceToAvatarX({ url: '', keyFile: '' }), null);
});
