// AvatarX 0.4.245: the stay-by-side setting, where the owner stands in VR, and clipless props the hand can take.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { stayBySideOnAvatarX, ownerAtOnAvatarX, ownerAtWords } from '../../src/services/avatar/avatarx.js';
import { packExtra } from '../../src/api/plugins/botsandborgs.js';

function page(state) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'avx-side-'));
  const keyFile = path.join(dir, 'key'); fs.writeFileSync(keyFile, 'k');
  const calls = [];
  const fetchFn = async (url, { method, body }) => {
    calls.push({ method, route: new URL(url).pathname, body: body ? JSON.parse(body) : undefined });
    if (method === 'PATCH' && 'stay_by_side' in state) Object.assign(state, JSON.parse(body));
    return { ok: true, status: 200, json: async () => state, text: async () => JSON.stringify(state) };
  };
  return { opts: { url: 'https://avatarx.test', keyFile, fetchFn }, calls };
}

test('stay by side is set on the page and read back', async () => {
  const state = { stay_by_side: false };
  const { opts, calls } = page(state);
  assert.equal(await stayBySideOnAvatarX(true, opts), true);
  assert.deepEqual(calls[0], { method: 'PATCH', route: '/agent/v1/state', body: { stay_by_side: true } });
  assert.equal(await stayBySideOnAvatarX(false, opts), false);
});

test('an AvatarX without the setting is said to be too old, and no AvatarX is null', async () => {
  const { opts } = page({});
  assert.equal(await stayBySideOnAvatarX(true, opts), 'unsupported');
  assert.equal(await stayBySideOnAvatarX(true, { url: '', keyFile: '' }), null);
});

test('where he stands: said only while he is in VR and the reading is fresh', async () => {
  const { opts } = page({ owner_at: { in_vr: true, set: 'Crestview', near: 'the fire pit', near_m: 4.26, from_you_m: 12.4, age_s: 2 } });
  assert.equal(ownerAtWords(await ownerAtOnAvatarX(opts)), "You're 4.3 metres from the fire pit, 12 metres from me.");
  assert.equal(ownerAtWords({ in_vr: true, near: 'the sofa', near_m: 0.4, seated: true, from_you_m: 1, age_s: 0 }), "You're sitting at the sofa, 1 metre from me.");
  assert.equal(ownerAtWords({ in_vr: true, set: 'Crestview', age_s: 1 }), "You're in Crestview.");
  assert.equal(ownerAtWords({ in_vr: false }), null);
  assert.equal(ownerAtWords({ in_vr: true, near: 'x', near_m: 1, age_s: 300 }), null);
  assert.equal(ownerAtWords(null), null);
});

test('a prop the hand can take keeps its optics, grabbable and grab on the way to the page', () => {
  const p = { prop: 'rangefinder', clips: [], grabbable: true, grab: { bone: 'rightHand' }, optics: { zoom: [4, 8, 16] }, license: 'x' };
  assert.deepEqual(packExtra(p), { optics: { zoom: [4, 8, 16] }, grabbable: true, grab: { bone: 'rightHand' } });
});
