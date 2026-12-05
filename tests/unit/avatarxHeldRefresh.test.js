// 2026-12-05: Racer Blue grew to 1.65 m while ALICE wore a lent body; AvatarX's picker kept the old file.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pushModelToAvatarX } from '../../src/services/avatar/avatarx.js';

function rig(avatars) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ax-held-'));
  fs.writeFileSync(path.join(dir, 'key'), 'k');
  fs.writeFileSync(path.join(dir, 'rb.vrm'), Buffer.alloc(1200, 1));
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify([{ id: 'store-vrm-racer-blue', name: 'Racer Blue', file: 'rb.vrm' }]));
  const calls = [];
  const fetchFn = async (url, { method, body }) => {
    calls.push({ method, url: String(url), body: typeof body === 'string' ? body : null });
    const data = method === 'GET' ? { active: 'tsukushi', avatars } : method === 'POST' ? { avatar: { id: 'new1' } } : { ok: true };
    return { ok: true, status: 200, json: async () => data, text: async () => JSON.stringify(data) };
  };
  return { calls, opts: { url: 'https://ax.test', keyFile: path.join(dir, 'key'), vrmDir: dir, fetchFn, activate: false, onlyIfHeld: true } };
}

test('a held body with a new file: uploaded into the picker, the body showing stays', async () => {
  const { calls, opts } = rig([{ id: 'old1', name: 'Racer Blue', size: 900 }, { id: 'tsukushi', name: 'Tsukushi', size: 5 }]);
  assert.equal(await pushModelToAvatarX('store-vrm-racer-blue', opts), 'unchanged');
  assert.equal(calls.filter(c => c.method === 'POST').length, 1);
  assert.ok(!calls.some(c => c.method === 'PATCH' && /"active"/.test(c.body || '')), 'not switched to');
  assert.deepEqual(calls.filter(c => c.method === 'DELETE').map(c => c.url.split('/').pop()), ['old1'], 'the older copy comes off (AvatarX 0.4.73), never the body showing');
});

test('a copy AvatarX refuses to delete (403: the owner\'s upload, a role) is kept and not asked again', async () => {
  const { calls, opts } = rig([{ id: 'own1', name: 'Racer Blue', size: 700 }, { id: 'cur', name: 'Racer Blue', size: 1200 }]);
  const base = opts.fetchFn;
  opts.fetchFn = async (url, init) => init.method === 'DELETE' ? (calls.push({ method: 'DELETE', url }), { ok: false, status: 403, text: async () => '{"error":"owner upload"}' }) : base(url, init);
  await pushModelToAvatarX('store-vrm-racer-blue', opts);
  await pushModelToAvatarX('store-vrm-racer-blue', opts);
  assert.equal(calls.filter(c => c.method === 'DELETE').length, 1);
});

test('a held body already current: nothing sent; a body AvatarX does not hold: never added', async () => {
  let { calls, opts } = rig([{ id: 'cur', name: 'Racer Blue', size: 1200 }]);
  await pushModelToAvatarX('store-vrm-racer-blue', opts);
  assert.ok(!calls.some(c => c.method === 'POST'));
  ({ calls, opts } = rig([{ id: 'tsukushi', name: 'Tsukushi', size: 5 }]));
  assert.equal(await pushModelToAvatarX('store-vrm-racer-blue', opts), 'not held');
  assert.deepEqual(calls.map(c => c.method), ['GET']);
});
