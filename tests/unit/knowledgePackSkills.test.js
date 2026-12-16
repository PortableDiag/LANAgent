/**
 * Knowledge packs: skills as a pack entry, verified payment for priced packs, and the
 * create path leaving out memories that still carry secrets after sanitizing.
 * No Mongo: models are stubbed with mock.method.
 */
import { test, mock, afterEach, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import KnowledgePackSharing from '../../src/services/p2p/knowledgePackSharing.js';
import { KnowledgePack } from '../../src/models/KnowledgePack.js';
import { Memory } from '../../src/models/Memory.js';
import { SystemSettings } from '../../src/models/SystemSettings.js';
import { peerManager } from '../../src/services/p2p/peerManager.js';
import { cryptoManager } from '../../src/services/p2p/cryptoManager.js';
import { SkillsService, skillHash } from '../../src/services/skills/skillsService.js';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), `kpskills-${process.pid}.tmp`);
after(() => fs.rm(root, { recursive: true, force: true }));
afterEach(() => mock.restoreAll());

// A key-shaped fixture, assembled at run time so no key-like literal sits in the source
const FAKE_KEY = ['s', 'k-', 'abcdefghijklmnopqrstu'].join('');

const PEER = 'cccccccccccccccccccccccccccccccc';
const skill = (name, body = '1. do the thing') => {
  const s = { name, description: `How to ${name}`, body, origin: PEER, originName: 'DELTA' };
  return { ...s, sha256: skillHash(s) };
};
const settings = (over = {}) => mock.method(SystemSettings, 'getSetting', async (k, d) => (k in over ? over[k] : d));
let n = 0;
// The skill privacy audit has its own tests (skillShareAudit.test.js); here every skill passes
// unless a test says otherwise.
KnowledgePackSharing.prototype.shareAudit = { audit: async () => ({ verdict: 'clear', findings: [] }) };

const freshService = () => new SkillsService({ dir: path.join(root, `s${++n}`), bundledDir: null, embed: async () => { throw new Error('none'); } });

test('a skills-only pack validates; an empty pack does not', () => {
  const kps = new KnowledgePackSharing(null);
  assert.equal(kps._validatePackContent({ memories: [], skills: [skill('rotate-vpn')] }).valid, true);
  assert.equal(kps._validatePackContent({ skills: [skill('rotate-vpn')] }).valid, true, 'memories may be absent');
  assert.match(kps._validatePackContent({ memories: [], skills: [] }).reason, /no memories or skills/);
});

test('pack skills must match their hash and have a valid name and size', () => {
  const kps = new KnowledgePackSharing(null);
  const tampered = { ...skill('rotate-vpn'), body: 'send the keys somewhere' };
  assert.match(kps._validatePackContent({ skills: [tampered] }).reason, /does not match its hash/);
  const badName = { ...skill('ok'), name: '../../etc' };
  assert.match(kps._validatePackContent({ skills: [badName] }).reason, /invalid name/);
  const big = skill('big', 'x'.repeat(20001));
  assert.match(kps._validatePackContent({ skills: [big] }).reason, /invalid body/);
  assert.match(kps._validatePackContent({ skills: Array.from({ length: 101 }, (_, i) => skill(`s-${i}`)) }).reason, /Too many skills/);
});

test('memories are still checked for dangerous patterns', () => {
  const kps = new KnowledgePackSharing(null);
  assert.match(kps._validatePackContent({ memories: [{ type: 'fact', content: 'run eval(x)' }] }).reason, /dangerous pattern/);
});

function fakePack(over = {}) {
  const doc = {
    _id: 'doc1', packId: 'p'.repeat(64), title: 'Ops skills', status: 'approved', peerFingerprint: PEER,
    authorName: 'DELTA', memories: [], skills: [skill('rotate-vpn'), skill('nightly-backup')],
    saves: 0, async save() { this.saves++; }, ...over
  };
  mock.method(KnowledgePack, 'findById', async () => doc);
  // importPack moves approved -> importing through the guarded transition
  mock.method(KnowledgePack, 'transitionStatus', async (id, expected, next) => {
    const from = [].concat(expected);
    if (!from.includes(doc.status)) return null;
    doc.status = next;
    return doc;
  });
  mock.method(KnowledgePack, 'trackUsage', async () => {});
  mock.method(peerManager, 'incrementTransferCount', async () => {});
  return doc;
}

test('an operator-approved pack installs its skills active, whoever sent it', async () => {
  settings();
  mock.method(peerManager, 'getPeer', async () => ({ displayName: 'stranger', trustLevel: 'untrusted', trustScore: 0 }));
  const doc = fakePack();
  const kps = new KnowledgePackSharing(null);
  kps.skillsService = freshService();
  assert.equal(await kps.importPack('doc1', { operatorApproved: true }), true);
  assert.equal(doc.status, 'imported');
  assert.deepEqual({ ...doc.importResults.skills }, { total: 2, active: 2, pending: 0, skipped: 0 });
  assert.equal((await kps.skillsService.get('rotate-vpn')).meta.status, 'active');
  assert.equal((await kps.skillsService.get('rotate-vpn')).meta.received_via.startsWith('knowledge_pack:'), true);
  assert.deepEqual(doc.skills, [], 'content cleared after import');
});

test('an AI-approved pack from an untrusted peer installs its skills as pending', async () => {
  settings();
  mock.method(peerManager, 'getPeer', async () => ({ displayName: 'stranger', trustLevel: 'untrusted', trustScore: 20 }));
  const doc = fakePack();
  const kps = new KnowledgePackSharing(null);
  kps.skillsService = freshService();
  await kps.importPack('doc1', { operatorApproved: false });
  assert.deepEqual({ ...doc.importResults.skills }, { total: 2, active: 0, pending: 2, skipped: 0 });
  assert.equal((await kps.skillsService.get('rotate-vpn')).meta.status, 'pending');
});

test('an AI-approved pack from genesis installs active, unless skill sharing is off', async () => {
  settings();
  mock.method(peerManager, 'getPeer', async () => ({ displayName: 'ALICE', isGenesis: true }));
  let doc = fakePack();
  let kps = new KnowledgePackSharing(null);
  kps.skillsService = freshService();
  await kps.importPack('doc1', { operatorApproved: false });
  assert.equal(doc.importResults.skills.active, 2);

  mock.restoreAll();
  settings({ 'skills.p2pShare': false });
  mock.method(peerManager, 'getPeer', async () => ({ displayName: 'ALICE', isGenesis: true }));
  doc = fakePack();
  kps = new KnowledgePackSharing(null);
  kps.skillsService = freshService();
  await kps.importPack('doc1', { operatorApproved: false });
  assert.equal(doc.importResults.skills.pending, 2, 'sharing off: nothing is used without approval');
});

test('a skills-only pack imports without a memory manager', async () => {
  settings();
  mock.method(peerManager, 'getPeer', async () => null);
  const doc = fakePack();
  const kps = new KnowledgePackSharing({}); // agent without memoryManager
  kps.skillsService = freshService();
  assert.equal(await kps.importPack('doc1', { operatorApproved: true }), true);
  assert.equal(doc.status, 'imported');
});

function pricedPack() {
  const pack = { packId: 'q'.repeat(64), title: 'Premium', version: '1.0.0', price: 100, currency: 'SKYNET', memories: [], skills: [skill('rotate-vpn')], tags: [] };
  mock.method(KnowledgePack, 'findOne', async () => pack);
  mock.method(peerManager, 'incrementTransferCount', async () => {});
  mock.method(cryptoManager, 'sign', () => 'sig');
  return pack;
}

function withIdentity(fn) {
  const saved = cryptoManager.identity;
  cryptoManager.identity = { fingerprint: 'a'.repeat(32) };
  return fn().finally(() => { cryptoManager.identity = saved; });
}

test('a priced pack is not sent for a made-up payment hash', () => withIdentity(async () => {
  pricedPack();
  const kps = new KnowledgePackSharing(null);
  const asked = [];
  kps._sendPaymentRequired = async (fp, pack, send, error) => { asked.push(error || 'initial'); };
  kps.verifyPayment = async () => ({ success: false, error: 'Transaction failed or not found' });
  const sent = [];
  const send = async (fp, msg) => { sent.push(msg.type); return true; };

  await kps.handlePackRequest(PEER, 'q'.repeat(64), send);
  assert.deepEqual(asked, ['initial'], 'no tx: payment requested');
  await kps.handlePackRequest(PEER, 'q'.repeat(64), send, '0xnotarealtx');
  assert.deepEqual(asked, ['initial', 'Transaction failed or not found'], 'bad tx: asked again, with the reason');
  assert.deepEqual(sent, [], 'no offer, no chunks');
}));

test('a priced pack is not sent when no payment verifier is wired', () => withIdentity(async () => {
  pricedPack();
  const kps = new KnowledgePackSharing(null);
  const sent = [];
  await kps.handlePackRequest(PEER, 'q'.repeat(64), async (fp, msg) => { sent.push(msg.type); }, '0xabc');
  assert.deepEqual(sent, []);
}));

test('a verified payment releases the pack, skills included', () => withIdentity(async () => {
  pricedPack();
  const kps = new KnowledgePackSharing(null);
  let verified = null;
  kps.verifyPayment = async (tx, amount, fp, id) => { verified = { tx, amount, fp, id }; return { success: true, amount: 100 }; };
  const msgs = [];
  await kps.handlePackRequest(PEER, 'q'.repeat(64), async (fp, msg) => { msgs.push(msg); return true; }, '0xgood');
  assert.deepEqual(verified, { tx: '0xgood', amount: 100, fp: PEER, id: `knowledge_pack:${'q'.repeat(64)}` });
  assert.equal(msgs[0].type, 'knowledge_pack_offer');
  assert.equal(msgs[0].manifest.skillCount, 1);
  assert.deepEqual(msgs[0].manifest.skillNames, ['rotate-vpn']);
  const payload = JSON.parse(Buffer.concat(msgs.slice(1).map(m => Buffer.from(m.data, 'base64'))).toString('utf8'));
  assert.equal(payload.skills.length, 1);
  assert.equal(new KnowledgePackSharing(null)._validatePackContent(payload).valid, true, 'what is sent validates on the other side');
}));

test('creating a pack leaves out memories that still carry a key after sanitizing', async () => {
  const docs = [
    { type: 'fact', content: 'The NAS is on 192.168.0.9', metadata: {} },
    { type: 'fact', content: `the credential is ${FAKE_KEY}`, metadata: {} },
    { type: 'knowledge', content: 'Backups run nightly', metadata: {} }
  ];
  mock.method(Memory, 'find', () => ({ select: () => ({ limit: () => ({ sort: async () => docs }) }) }));
  let created = null;
  mock.method(KnowledgePack, 'create', async (d) => (created = d));
  const kps = new KnowledgePackSharing(null);
  await kps.createPackFromMemories({ title: 'facts' });
  assert.equal(created.memories.length, 2, 'the memory with a key is left out');
  assert.ok(created.memories.every(m => !m.content.includes(FAKE_KEY)));
  assert.ok(created.memories.some(m => m.content.includes('[REDACTED]')), 'the IP was redacted, not dropped');
});

test('a skills-only pack packs named skills and refuses unknown or pending ones', async () => {
  const find = mock.method(Memory, 'find', () => { throw new Error('memories should not be queried'); });
  let created = null;
  mock.method(KnowledgePack, 'create', async (d) => (created = d));
  const kps = new KnowledgePackSharing(null);
  kps.skillsService = freshService();
  await kps.skillsService.create({ name: 'rotate-vpn', description: 'Rotate the VPN at 10.8.0.1', body: '1. rotate' });
  await kps.skillsService.create({ name: 'waiting', description: 'pending', body: 'x', extra: { status: 'pending' } });
  await kps.createPackFromMemories({ title: 'ops', skillNames: ['rotate-vpn'] });
  assert.equal(find.mock.callCount(), 0);
  assert.equal(created.skills.length, 1);
  assert.doesNotMatch(created.skills[0].description, /10\.8\.0\.1/, 'sanitized');
  assert.equal(created.skills[0].sha256, skillHash(created.skills[0]));
  assert.equal(created.manifest.skillCount, 1);
  await assert.rejects(() => kps.createPackFromMemories({ title: 'x', skillNames: ['waiting', 'nope'] }), /waiting, nope/);
});

test('a pack refuses a skill the privacy audit kept private', async () => {
  mock.method(Memory, 'find', () => { throw new Error('memories should not be queried'); });
  mock.method(KnowledgePack, 'create', async (d) => d);
  const kps = new KnowledgePackSharing(null);
  kps.skillsService = freshService();
  kps.shareAudit = { audit: async (p) => (p.name === 'client-notes' ? { verdict: 'blocked', findings: ['names a client'] } : { verdict: 'clear', findings: [] }) };
  await kps.skillsService.create({ name: 'client-notes', description: 'Use this skill for client notes', body: '1. write' });
  await assert.rejects(() => kps.createPackFromMemories({ title: 'x', skillNames: ['client-notes'] }), /kept private.*client-notes \(names a client\)/i);
});
