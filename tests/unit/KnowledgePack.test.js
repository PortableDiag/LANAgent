import { describe, it, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import { KnowledgePack } from '../../src/models/KnowledgePack.js';
import KnowledgePackSharing from '../../src/services/p2p/knowledgePackSharing.js';

afterEach(() => mock.restoreAll());

function captureUpdate(returnDoc) {
  const calls = [];
  mock.method(KnowledgePack, 'findOneAndUpdate', async (filter, update, opts) => {
    calls.push({ filter, update, opts });
    return typeof returnDoc === 'function' ? returnDoc(filter, update) : returnDoc;
  });
  return calls;
}

describe('KnowledgePack.transitionStatus', () => {
  it('puts the expected status in the filter and returns the new doc', async () => {
    const calls = captureUpdate({ _id: 'd1', status: 'importing' });
    const r = await KnowledgePack.transitionStatus('d1', 'approved', 'importing');
    assert.equal(r.status, 'importing');
    assert.deepEqual(calls[0].filter, { _id: 'd1', status: 'approved' });
    assert.equal(calls[0].update.$set.status, 'importing');
    assert.equal(calls[0].opts.new, true);
  });

  it('accepts several expected statuses as $in', async () => {
    const calls = captureUpdate({ _id: 'd1' });
    await KnowledgePack.transitionStatus('d1', ['awaiting_approval', 'evaluating'], 'approved');
    assert.deepEqual(calls[0].filter.status, { $in: ['awaiting_approval', 'evaluating'] });
  });

  it('returns null when another worker moved the pack first', async () => {
    captureUpdate(null);
    assert.equal(await KnowledgePack.transitionStatus('d1', 'approved', 'importing'), null);
  });

  it('refuses moves outside the lifecycle without writing', async () => {
    const calls = captureUpdate({});
    await assert.rejects(KnowledgePack.transitionStatus('d1', 'draft', 'imported'), /Invalid knowledge pack status transition/);
    await assert.rejects(KnowledgePack.transitionStatus('d1', 'imported', 'failed'), /Invalid/);
    await assert.rejects(KnowledgePack.transitionStatus('d1', 'bogus', 'failed'), /Invalid/);
    assert.equal(calls.length, 0);
  });

  it('allows failed from any non-terminal state and stamps completedAt on terminal states', async () => {
    const calls = captureUpdate({});
    await KnowledgePack.transitionStatus('d1', 'transferring', 'failed');
    assert.ok(calls[0].update.$set.completedAt instanceof Date);
    await KnowledgePack.transitionStatus('d1', 'approved', 'importing', { note: 'x' });
    assert.equal(calls[1].update.$set.completedAt, undefined);
    assert.equal(calls[1].update.$set.note, 'x');
  });

  it('a status in updates cannot override the guarded next status', async () => {
    const calls = captureUpdate({});
    await KnowledgePack.transitionStatus('d1', 'approved', 'importing', { status: 'imported' });
    assert.equal(calls[0].update.$set.status, 'importing');
  });
});

describe('knowledge pack sharing uses the guarded moves', () => {
  it('a second import of the same pack does nothing', async () => {
    let status = 'approved';
    mock.method(KnowledgePack, 'findOneAndUpdate', async (filter, update) => {
      if (filter.status !== status) return null;
      status = update.$set.status;
      return { _id: 'd1', status, memories: [], skills: [], title: 'T', packId: 'p', save: async () => {} };
    });
    const kps = new KnowledgePackSharing(null);
    // first winner moves it to importing; the racer sees null and returns false
    const first = await KnowledgePack.transitionStatus('d1', 'approved', 'importing');
    assert.ok(first);
    assert.equal(await kps.importPack('d1', { operatorApproved: true }), false);
  });

  it('approve after reject is refused', async () => {
    let status = 'awaiting_approval';
    mock.method(KnowledgePack, 'findOneAndUpdate', async (filter, update) => {
      const allowed = filter.status.$in || [filter.status];
      if (!allowed.includes(status)) return null;
      status = update.$set.status;
      return { _id: 'd1', status, title: 'T' };
    });
    const kps = new KnowledgePackSharing(null);
    assert.equal(await kps.rejectPack('d1'), true);
    assert.equal(await kps.approvePack('d1'), false);
    assert.equal(status, 'rejected');
  });
});
