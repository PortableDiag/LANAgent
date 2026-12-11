import { test } from 'node:test';
import assert from 'node:assert/strict';
import { weaponSequence } from '../../src/services/avatar/avatarx.js';

const moves = (base, list) => list.map(m => `${base}-${m}`);

test('a gun: draw, aim, three shots, reload, a shot; walking aim and a walking shot only when walking is asked', () => {
  const b = 'weapon-akm-rifle';
  const page = moves(b, ['standing-draw', 'standing-aim', 'standing-auto', 'standing-reload', 'walking-aim-aim', 'walking-aim-auto', 'standing-idle']);
  assert.deepEqual(weaponSequence(b, page), moves(b, ['standing-draw', 'standing-aim', 'standing-auto', 'standing-auto', 'standing-auto', 'standing-reload', 'standing-auto']));
  assert.deepEqual(weaponSequence(b, page, { walk: true }).slice(-2), moves(b, ['walking-aim-aim', 'walking-aim-auto']));
});

test('fire wins over auto; no walking clips, no walking part', () => {
  const b = 'weapon-compact-9mm-pistol';
  const page = moves(b, ['standing-draw', 'standing-aim', 'standing-fire', 'standing-auto', 'standing-reload']);
  assert.deepEqual(weaponSequence(b, page), moves(b, ['standing-draw', 'standing-aim', 'standing-fire', 'standing-fire', 'standing-fire', 'standing-reload', 'standing-fire']));
});

test('a launcher kit (raise between idle and aim, 3910 #8869): one shot per load, aim again after the reload', () => {
  const b = 'weapon-rpg-7-shoulder-launcher';
  const page = moves(b, ['standing-idle', 'standing-raise', 'standing-aim', 'standing-fire', 'standing-reload']);
  assert.deepEqual(weaponSequence(b, page), moves(b, ['standing-raise', 'standing-aim', 'standing-fire', 'standing-reload', 'standing-aim', 'standing-fire']));
});

test('no aim or no shot on the page: nothing to film', () => {
  assert.deepEqual(weaponSequence('weapon-x', ['weapon-x-standing-aim']), []);
  assert.deepEqual(weaponSequence('weapon-x', ['weapon-x-standing-fire']), []);
});
