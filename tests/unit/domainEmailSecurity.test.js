import { test, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import axios from 'axios';
import DomainIntelPlugin from '../../src/api/plugins/domainIntel.js';
import { emailSecurity as audit, dkimKey, parseTags } from '../../src/services/webtools/domainIntel.js';

const rsa = bits => crypto.generateKeyPairSync('rsa', { modulusLength: bits }).publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
const K2048 = rsa(2048); const K1024 = rsa(1024);
const CODES = { MX: 15, TXT: 16 };
const originalGet = axios.get;
let zone, policy, down;
const fetchPolicy = async (url) => {
  assert.equal(url, 'https://mta-sts.example.com/.well-known/mta-sts.txt');
  if (policy instanceof Error) throw policy;
  return policy;
};
const emailSecurity = (domain, options = {}) => audit(domain, { fetchPolicy, ...options });

beforeEach(() => {
  down = new Set();
  policy = { status: 200, data: 'version: STSv1\nmode: enforce\nmx: mx.example.com\nmax_age: 86400\n' };
  zone = {
    'MX example.com': ['10 mx.example.com.'],
    'TXT example.com': ['"v=spf1 include:_spf.example.net -all"'],
    'TXT _dmarc.example.com': ['"v=DMARC1; p=reject; rua=mailto:d@example.com"'],
    'TXT _mta-sts.example.com': ['"v=STSv1; id=1"'],
    'TXT _smtp._tls.example.com': ['"v=TLSRPTv1; rua=mailto:t@example.com"'],
    // a 2048-bit key does not fit one TXT string, and the v= tag is optional
    'TXT google._domainkey.example.com': [`"k=rsa; p=${K2048.slice(0, 200)}" "${K2048.slice(200)}"`]
  };
  axios.get = async (url, opts = {}) => {
    if (/dns/.test(url)) {
      const { name, type } = opts.params;
      if (down.has(name)) throw new Error('timeout');
      const got = zone[`${type} ${name}`];
      return { status: 200, data: got ? { Status: 0, Answer: got.map(data => ({ type: CODES[type], data })) } : { Status: 3 } };
    }
    throw new Error(`unexpected request to ${url}`);
  };
});
after(() => { axios.get = originalGet; });
const ids = r => r.findings.map(f => f.id);

test('a well-kept domain has no findings: the MTA-STS mode is read from the policy file', async () => {
  const r = await emailSecurity('example.com');
  assert.deepEqual(r.details.dkim, [{ selector: 'google', type: 'rsa', bits: 2048, revoked: false }]);
  assert.deepEqual(ids(r), []);
  assert.equal(r.score, 100);
  assert.deepEqual(r.details.mtaSts, { id: '1', mode: 'enforce', mx: ['mx.example.com'] });
  assert.deepEqual(r.unchecked, []);
});

test('key sizes come from the key: 2048 is fine, 1024 is short, ed25519 is not weak, an empty p= is withdrawn', () => {
  assert.equal(dkimKey(`v=DKIM1; p=${K2048}`).bits, 2048);
  assert.equal(dkimKey(`v=DKIM1; k=rsa; p=${K1024}`).bits, 1024);
  assert.deepEqual(dkimKey('v=DKIM1; k=ed25519; p=11qYAYKxCrfVS/7TyWQHOg7hcvPapiMlrwIaaPcHURo='), { type: 'ed25519', bits: 256, revoked: false });
  assert.equal(dkimKey('v=DKIM1; p=').revoked, true);
  assert.ok(dkimKey('v=DKIM1; p=bm90IGEga2V5').error);
  assert.deepEqual(parseTags('V=DMARC1 ; P = none;'), { v: 'DMARC1', p: 'none' });
});

test('an MTA-STS policy that is testing, off, absent or unreachable is told apart', async () => {
  for (const [p, id] of [
    [{ status: 200, data: 'version: STSv1\r\nmode: testing\r\n' }, 'mta-sts-testing'],
    [{ status: 200, data: 'mode: none' }, 'mta-sts-off'],
    [{ status: 404, data: '<html>' }, 'mta-sts-policy-unusable'],
    [new Error('too many redirects'), 'mta-sts-policy-unreachable']
  ]) {
    policy = p;
    assert.deepEqual(ids(await emailSecurity('example.com')), [id]);
  }
});

test('weak settings are each named', async () => {
  zone['TXT example.com'] = ['"v=spf1 +all"'];
  zone['TXT _dmarc.example.com'] = ['"v=DMARC1; p=none; pct=50"'];
  zone['TXT s1._domainkey.example.com'] = [`"v=DKIM1; p=${K1024}"`];
  delete zone['TXT _mta-sts.example.com']; delete zone['TXT _smtp._tls.example.com'];
  const r = await emailSecurity('example.com');
  assert.deepEqual(ids(r), ['spf-allows-all', 'dmarc-monitoring-only', 'dmarc-partial', 'dmarc-no-reports', 'dkim-short-s1', 'mta-sts-missing', 'tls-rpt-missing']);
  assert.equal(r.score, 100 - 20 - 15 - 3 - 5 - 3 - 5 - 3);
});

test('a failed lookup is "not checked", never "missing", and leaves no score', async () => {
  down.add('_dmarc.example.com'); down.add('google._domainkey.example.com');
  const r = await emailSecurity('example.com');
  assert.ok(!ids(r).some(i => /dmarc|dkim/.test(i)));
  assert.deepEqual(r.unchecked, ['DMARC', 'DKIM (1 of 14 names)']);
  assert.equal(r.score, null);
});

test('a named selector that is absent is a finding; none at the usual names is only information', async () => {
  delete zone['TXT google._domainkey.example.com'];
  assert.ok(ids(await emailSecurity('example.com', { selectors: 'acme, bad name!' })).includes('dkim-missing-acme'));
  const f = (await emailSecurity('example.com')).findings.find(x => x.id === 'dkim-not-found');
  assert.equal(f.severity, 'info');
});

test('a domain that takes no mail is not asked for MTA-STS', async () => {
  zone['MX example.com'] = ['0 .'];
  delete zone['TXT _mta-sts.example.com']; delete zone['TXT _smtp._tls.example.com'];
  const r = await emailSecurity('example.com');
  assert.equal(r.receivesMail, false);
  assert.ok(!ids(r).some(i => /sts|rpt/.test(i)));
});

test('the plugin renders it', async () => {
  const r = await new DomainIntelPlugin({}).execute({ action: 'emailSecurity', domain: 'https://example.com/x' });
  assert.equal(r.success, true);
  assert.match(r.result, /example\.com: email security score \d+\/100/);
  assert.match(r.result, /DKIM keys: google \(rsa 2048 bits\)/);
});
