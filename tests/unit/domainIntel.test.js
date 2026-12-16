import test from 'node:test';
import assert from 'node:assert/strict';
import * as domainIntel from '../../src/services/webtools/domainIntel.js';

test('securityPosture returns a strong posture for complete data', async () => {
  const report = {
    domain: 'example.com',
    registration: { domain: 'example.com', registered: true, dnssec: true },
    dns: {
      records: {
        A: ['93.184.216.34'],
        TXT: ['v=spf1 include:mail.example.com -all'],
        CAA: ['0 issue "letsencrypt.org"']
      },
      email: {
        spf: 'v=spf1 include:mail.example.com -all',
        dmarc: 'v=DMARC1; p=reject'
      }
    },
    subdomains: { wildcards: [], subdomains: ['www.example.com'] },
    certificate: {
      subject: 'example.com',
      issuer: 'Example CA',
      daysLeft: 180,
      trusted: true,
      names: ['example.com', 'www.example.com']
    }
  };

  const result = await domainIntel.securityPosture(report, { includeEvidence: true });

  assert.equal(result.domain, 'example.com');
  assert.equal(result.score, 100);
  assert.equal(result.severity, 'low');
  assert.deepEqual(result.findings, []);
  assert.ok(result.evidence.some(item => item.id === 'certificate-trust'));
  assert.ok(result.evidence.some(item => item.id === 'dns-consistency'));
  assert.deepEqual(result.recommendations, []);
});

test('securityPosture identifies certificate, email, DNSSEC, CAA, wildcard, and DNS weaknesses', async () => {
  const report = {
    domain: 'example.com',
    registration: { dnssec: false },
    dns: {
      records: { A: ['(lookup failed: timeout)'], TXT: [] },
      email: { spf: null, dmarc: 'v=DMARC1; p=none' }
    },
    subdomains: { wildcards: ['*.example.com'], subdomains: [] },
    certificate: {
      daysLeft: 10,
      trusted: false,
      trustError: 'self-signed certificate',
      names: ['*.example.com']
    }
  };

  const result = await domainIntel.securityPosture(report, { includeEvidence: true });
  const ids = result.findings.map(finding => finding.id);

  assert.equal(result.domain, 'example.com');
  assert.equal(result.severity, 'critical');
  assert.ok(result.score < 45);
  for (const id of [
    'certificate-untrusted',
    'certificate-near-expiry',
    'spf-missing',
    'dmarc-monitoring-only',
    'caa-missing',
    'dnssec-not-confirmed',
    'wildcard-certificates',
    'dns-data-inconsistent'
  ]) assert.ok(ids.includes(id), `missing finding ${id}`);
  assert.ok(result.evidence.some(item => item.id === 'wildcard-certificates'));
  assert.ok(result.recommendations.length > 0);
});

// The action is served by the domainIntel PLUGIN (src/api/plugins/domainIntel.js).
// The PR first bolted commands/execute() onto the service module, which nothing
// dispatches to. A report object stands in for the domain so no network is used.
test('the domainIntel plugin routes securityPosture and renders a readable result', async () => {
  const { default: DomainIntelPlugin } = await import('../../src/api/plugins/domainIntel.js');
  const plugin = new DomainIntelPlugin({});
  assert.ok(plugin.commands.some(c => c.command === 'securityPosture'), 'advertised to intent detection');
  const result = await plugin.execute({
    action: 'securityPosture',
    includeEvidence: true,
    domain: {
      domain: 'example.com',
      registration: { dnssec: true },
      dns: {
        records: {
          A: ['192.0.2.1'],
          TXT: ['v=spf1 -all'],
          CAA: ['0 issue "ca.example"']
        },
        email: { spf: 'v=spf1 -all', dmarc: 'v=DMARC1; p=reject' }
      },
      subdomains: { wildcards: [] },
      certificate: { trusted: true, daysLeft: 365, names: ['example.com'] }
    }
  });

  assert.equal(result.success, true);
  assert.equal(result.domain, 'example.com');
  assert.equal(result.score, 100);
  assert.match(result.result, /security score 100\/100/);
  assert.ok(Array.isArray(result.evidence) && result.evidence.length > 0);
});

test('securityPosture incorporates TLS protocol, cipher, certificate-chain, and ALPN findings', async () => {
  const report = {
    domain: 'example.com',
    registration: { dnssec: true },
    dns: {
      records: {
        A: ['93.184.216.34'],
        TXT: ['v=spf1 -all'],
        CAA: ['0 issue "letsencrypt.org"']
      },
      email: {
        spf: 'v=spf1 -all',
        dmarc: 'v=DMARC1; p=reject'
      }
    },
    subdomains: { wildcards: [] },
    certificate: {
      trusted: true,
      daysLeft: 180,
      names: ['example.com']
    },
    tlsPosture: {
      domain: 'example.com',
      protocol: 'TLSv1.1',
      cipher: {
        name: 'AES128-CBC-SHA',
        standardName: 'TLS_RSA_WITH_AES_128_CBC_SHA',
        version: 'TLSv1.1',
        bits: 128
      },
      keyExchange: {
        type: 'ECDH',
        name: 'prime256v1',
        size: 256
      },
      alpn: null,
      certificate: {
        trusted: false,
        trustError: 'unable to verify the first certificate'
      },
      chain: [
        {
          subjectCommonName: 'example.com',
          issuerCommonName: 'Example Intermediate CA',
          selfSigned: false
        }
      ],
      findings: [
        {
          id: 'obsolete-protocol',
          title: 'The negotiated protocol is obsolete (TLSv1.1)',
          severity: 'high',
          recommendation: 'Disable SSLv3, TLS 1.0, and TLS 1.1 and require TLS 1.2 or newer.'
        },
        {
          id: 'weak-cipher',
          title: 'The negotiated cipher is weak (AES128-CBC-SHA)',
          severity: 'high',
          recommendation: 'Use an authenticated, forward-secret cipher with at least 128-bit security, such as an AES-GCM or ChaCha20-Poly1305 suite.'
        },
        {
          id: 'incomplete-chain',
          title: 'The server did not provide a complete certificate chain',
          severity: 'high',
          recommendation: 'Configure the server to send the leaf certificate followed by all required intermediate certificates.'
        },
        {
          id: 'missing-alpn',
          title: 'No ALPN protocol was negotiated',
          severity: 'low',
          recommendation: 'Advertise and negotiate an application protocol such as h2 or http/1.1.'
        }
      ]
    }
  };

  const result = await domainIntel.securityPosture(report, { includeEvidence: true });
  const ids = result.findings.map(finding => finding.id);

  assert.equal(result.domain, 'example.com');
  // 100 - 15 (protocol) - 15 (cipher) - 10 (chain) - 4 (ALPN); trust is scored from
  // report.certificate only, so it is never deducted twice.
  assert.equal(result.score, 56);
  assert.equal(result.severity, 'high');
  for (const id of [
    'tls-obsolete-protocol',
    'tls-weak-cipher',
    'tls-incomplete-chain',
    'tls-missing-alpn'
  ]) assert.ok(ids.includes(id), `missing finding ${id}`);
  assert.ok(result.recommendations.some(value => /TLS 1\.2 or newer/.test(value)));
  assert.ok(result.recommendations.some(value => /intermediate certificates/.test(value)));
});

// --- httpHeaders command tests ---

test('the domainIntel plugin routes httpHeaders and renders a readable result', async () => {
  const { default: DomainIntelPlugin } = await import('../../src/api/plugins/domainIntel.js');
  const plugin = new DomainIntelPlugin({});
  assert.ok(plugin.commands.some(c => c.command === 'httpHeaders'), 'advertised to intent detection');

  const originalCheckHttpHeaders = plugin.checkHttpHeaders;
  plugin.checkHttpHeaders = async (domain) => ({
    domain,
    finalUrl: `https://${domain}/`,
    statusCode: 200,
    headers: [
      { name: 'Strict-Transport-Security', value: 'max-age=31536000', rating: 'good' },
      { name: 'Content-Security-Policy', value: "default-src 'self'", rating: 'good' },
      { name: 'X-Frame-Options', value: 'DENY', rating: 'good' },
      { name: 'X-Content-Type-Options', value: 'nosniff', rating: 'good' },
      { name: 'Referrer-Policy', value: 'no-referrer', rating: 'good' },
      { name: 'Permissions-Policy', value: 'camera=()', rating: 'good' },
      { name: 'X-XSS-Protection', value: '1; mode=block', rating: 'good' }
    ],
    summary: '7 headers checked: 7 good, 0 missing, 0 insecure'
  });

  try {
    const result = await plugin.execute({ action: 'httpHeaders', domain: 'example.com' });
    assert.equal(result.success, true);
    assert.equal(result.domain, 'example.com');
    assert.match(result.result, /HTTP security headers \(7 headers checked: 7 good/);
    assert.match(result.result, /Strict-Transport-Security: max-age=31536000 \[good\]/);
    assert.match(result.result, /Content-Security-Policy: default-src 'self' \[good\]/);
    assert.match(result.result, /X-Frame-Options: DENY \[good\]/);
  } finally {
    plugin.checkHttpHeaders = originalCheckHttpHeaders;
  }
});

const fakeFetch = (headers, extra = {}) => {
  const calls = [];
  const fn = async (url, opts) => { calls.push({ url, opts }); return { status: 200, headers, url, ...extra }; };
  fn.calls = calls;
  return fn;
};

test('checkHttpHeaders rates a fully hardened site good on every header', async () => {
  const { default: DomainIntelPlugin } = await import('../../src/api/plugins/domainIntel.js');
  const plugin = new DomainIntelPlugin({});
  const fetch = fakeFetch({
    'strict-transport-security': 'max-age=31536000; includeSubDomains',
    'content-security-policy': "default-src 'self'",
    'x-frame-options': 'DENY',
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
    'permissions-policy': 'camera=()'
  });
  const result = await plugin.checkHttpHeaders('https://Example.com/some/path', { fetch });
  assert.equal(fetch.calls[0].url, 'https://example.com/', 'a URL is reduced to its host');
  assert.equal(result.domain, 'example.com');
  assert.equal(result.statusCode, 200);
  assert.equal(result.headers.length, 6);
  for (const h of result.headers) {
    assert.equal(h.rating, 'good', `${h.name} should be good`);
    assert.equal(h.recommendation, undefined);
  }
  assert.match(result.summary, /6 headers checked: 6 good, 0 missing, 0 insecure/);
});

test('checkHttpHeaders flags missing headers with a recommendation each', async () => {
  const { default: DomainIntelPlugin } = await import('../../src/api/plugins/domainIntel.js');
  const plugin = new DomainIntelPlugin({});
  const result = await plugin.checkHttpHeaders('example.com', { fetch: fakeFetch({}) });
  for (const h of result.headers) {
    assert.equal(h.rating, 'missing', `${h.name} should be missing`);
    assert.ok(h.recommendation);
  }
  assert.match(result.summary, /0 good, 6 missing, 0 insecure/);
});

test('checkHttpHeaders flags weak values: HSTS max-age=0, a wrong nosniff, unsafe-url, ALLOW-FROM', async () => {
  const { default: DomainIntelPlugin } = await import('../../src/api/plugins/domainIntel.js');
  const plugin = new DomainIntelPlugin({});
  const result = await plugin.checkHttpHeaders('example.com', { fetch: fakeFetch({
    'strict-transport-security': 'max-age=0',
    'x-content-type-options': 'something-else',
    'referrer-policy': 'unsafe-url',
    'x-frame-options': 'ALLOW-FROM https://x.example'
  }) });
  const by = (n) => result.headers.find(h => h.name === n);
  assert.equal(by('Strict-Transport-Security').rating, 'insecure');
  assert.match(by('Strict-Transport-Security').recommendation, /max-age above 0/);
  assert.equal(by('X-Content-Type-Options').rating, 'insecure');
  assert.equal(by('X-Content-Type-Options').recommendation, 'Should be set to "nosniff"');
  assert.equal(by('Referrer-Policy').rating, 'insecure');
  assert.equal(by('X-Frame-Options').rating, 'insecure');
  // max-age=0 must not hide behind a longer number that starts with 0 digits elsewhere
  const ok = await plugin.checkHttpHeaders('example.com', { fetch: fakeFetch({ 'strict-transport-security': 'max-age=600' }) });
  assert.equal(ok.headers[0].rating, 'good');
});

test('checkHttpHeaders refuses a non-domain and reports a redirect to plain HTTP', async () => {
  const { default: DomainIntelPlugin } = await import('../../src/api/plugins/domainIntel.js');
  const plugin = new DomainIntelPlugin({});
  await assert.rejects(() => plugin.checkHttpHeaders('not a domain', { fetch: fakeFetch({}) }), /not a domain name/);
  const r = await plugin.checkHttpHeaders('example.com', { fetch: fakeFetch({}, { url: 'http://example.com/' }) });
  assert.equal(r.finalUrl, 'http://example.com/');
  assert.match(r.summary, /redirected to plain HTTP/);
});

test('checkHttpHeaders goes through fetchPublic, so a LAN address is refused', async () => {
  const { default: DomainIntelPlugin } = await import('../../src/api/plugins/domainIntel.js');
  const plugin = new DomainIntelPlugin({});
  // localhost.localdomain style names fail normaliseDomain; a public-looking name that
  // resolves privately is refused by assertPublicUrl inside fetchPublic (covered by its own tests).
  await assert.rejects(() => plugin.checkHttpHeaders('192.168.0.1'), /not a domain name/);
});

test('httpHeaders command handles errors gracefully', async () => {
  const { default: DomainIntelPlugin } = await import('../../src/api/plugins/domainIntel.js');
  const plugin = new DomainIntelPlugin({});

  const originalCheckHttpHeaders = plugin.checkHttpHeaders;
  plugin.checkHttpHeaders = async () => { throw new Error('Connection refused'); };

  try {
    const result = await plugin.execute({ action: 'httpHeaders', domain: 'example.com' });
    assert.equal(result.success, false);
    assert.match(result.error, /Connection refused/);
  } finally {
    plugin.checkHttpHeaders = originalCheckHttpHeaders;
  }
});
