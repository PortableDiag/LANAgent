import test from 'node:test';
import assert from 'node:assert/strict';
import { armSpeeds, snapIn } from '../../src/services/avatar/clipMotion.js';

/** A .vrma whose left elbow turns to each angle (degrees), one key every 1/30 s. */
function vrma(angles) {
  const t = Buffer.alloc(angles.length * 4), q = Buffer.alloc(angles.length * 16);
  angles.forEach((a, i) => { t.writeFloatLE(i / 30, i * 4); const h = a * Math.PI / 360; q.writeFloatLE(Math.sin(h), i * 16); q.writeFloatLE(Math.cos(h), i * 16 + 12); });
  const json = { accessors: [{ bufferView: 0, componentType: 5126, count: angles.length, type: 'SCALAR' }, { bufferView: 1, componentType: 5126, count: angles.length, type: 'VEC4' }],
    bufferViews: [{ byteOffset: 0, byteLength: t.length }, { byteOffset: t.length, byteLength: q.length }],
    animations: [{ samplers: [{ input: 0, output: 1 }], channels: [{ sampler: 0, target: { node: 3, path: 'rotation' } }] }],
    extensions: { VRMC_vrm_animation: { humanoid: { humanBones: { leftLowerArm: { node: 3 } } } } } };
  let j = Buffer.from(JSON.stringify(json)); j = Buffer.concat([j, Buffer.alloc((4 - j.length % 4) % 4, 32)]);
  const head = Buffer.alloc(20); head.writeUInt32LE(j.length, 12);
  return Buffer.concat([head, j, Buffer.alloc(8), t, q]);
}

test('a fit whose elbow jumps back and forth is caught, a smooth one is not', () => {
  const made = armSpeeds(vrma([0, 3, 6, 9, 12]));
  assert.ok(Math.abs(made.leftLowerArm - 90) < 1, `${made.leftLowerArm}`);
  const snap = snapIn(armSpeeds(vrma([0, 20, 2, 22, 4])), made);
  assert.equal(snap.bone, 'leftLowerArm');
  assert.ok(snap.fitted > 500);
  assert.equal(snapIn(armSpeeds(vrma([0, 5, 10, 15, 20])), made), null);
});

test('a move that is fast as made stays', () => {
  const fast = armSpeeds(vrma([0, 25, 50, 75]));
  assert.equal(snapIn(fast, armSpeeds(vrma([0, 20, 40, 60]))), null);
});
