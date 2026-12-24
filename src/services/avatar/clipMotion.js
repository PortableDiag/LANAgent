/**
 * How smoothly a .vrma moves the arms. The store fits a clip to a body by solving the arms again in each frame, and some
 * came back with the elbow jumping between two answers: the talk loop on one body twitched at 739 degrees a second where
 * the clip as made never passes 105 (2026-12-23). Such a fit is not played; the clip as made is.
 */
import fs from 'fs/promises';

const ARMS = new Set(['leftUpperArm', 'leftLowerArm', 'leftHand', 'rightUpperArm', 'rightLowerArm', 'rightHand']);
const SNAP_DEG_S = 360, SNAP_RATIO = 3;

/** { bone → its fastest turn, degrees a second } for the arms of a .vrma (a binary glTF). */
export function armSpeeds(buf) {
  const jsonLength = buf.readUInt32LE(12);
  const j = JSON.parse(buf.toString('utf8', 20, 20 + jsonLength));
  const bin = 20 + jsonLength + 8;
  const read = (i, width) => {
    const a = j.accessors[i], v = j.bufferViews[a.bufferView];
    if (a.componentType !== 5126) throw new Error('not float keys');
    const at = bin + (v.byteOffset || 0) + (a.byteOffset || 0), step = v.byteStride || width * 4;
    return Array.from({ length: a.count }, (_, n) => Array.from({ length: width }, (_, k) => buf.readFloatLE(at + n * step + k * 4)));
  };
  const bones = new Map(Object.entries(j.extensions?.VRMC_vrm_animation?.humanoid?.humanBones || {}).map(([name, b]) => [b.node, name]));
  const out = {};
  for (const c of j.animations?.[0]?.channels || []) {
    const bone = bones.get(c.target.node);
    if (c.target.path !== 'rotation' || !ARMS.has(bone)) continue;
    const s = j.animations[0].samplers[c.sampler];
    if (s.interpolation === 'CUBICSPLINE') continue;
    const t = read(s.input, 1), q = read(s.output, 4);
    let top = 0;
    for (let i = 1; i < q.length; i++) {
      const dot = Math.min(1, Math.abs(q[i].reduce((sum, x, k) => sum + x * q[i - 1][k], 0)));
      top = Math.max(top, 2 * Math.acos(dot) * 180 / Math.PI / Math.max(1e-3, t[i][0] - t[i - 1][0]));
    }
    out[bone] = top;
  }
  return out;
}

/** The bone a fitted clip snaps ({ bone, fitted, made } in degrees a second), or null when it moves like the clip as made. */
export function snapIn(fitted, made) {
  let worst = null;
  for (const [bone, speed] of Object.entries(fitted)) {
    if (!(bone in made) || speed <= SNAP_DEG_S || speed <= SNAP_RATIO * made[bone]) continue;
    if (!worst || speed > worst.fitted) worst = { bone, fitted: Math.round(speed), made: Math.round(made[bone]) };
  }
  return worst;
}

const seen = new Map();
/** The same for two files, remembered until either changes. Unreadable files never condemn a fit. */
export async function fittedClipSnaps(fittedPath, madePath) {
  try {
    const [a, b] = await Promise.all([fs.stat(fittedPath), fs.stat(madePath)]);
    const key = `${fittedPath}|${a.mtimeMs}|${b.mtimeMs}`;
    if (!seen.has(key)) seen.set(key, snapIn(armSpeeds(await fs.readFile(fittedPath)), armSpeeds(await fs.readFile(madePath))));
    return seen.get(key);
  } catch { return null; }
}
