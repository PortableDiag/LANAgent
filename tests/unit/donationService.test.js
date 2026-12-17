import { describe, it, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import donationService from '../../src/services/crypto/donationService.js';
import QRCode from 'qrcode';

describe('donationService QR code generation', () => {
  let origToDataURL, origToString, origToBuffer;

  before(() => {
    origToDataURL = QRCode.toDataURL;
    origToString = QRCode.toString;
    origToBuffer = QRCode.toBuffer;
  });

  after(() => {
    QRCode.toDataURL = origToDataURL;
    QRCode.toString = origToString;
    QRCode.toBuffer = origToBuffer;
  });

  beforeEach(() => {
    donationService.qrCache.flushAll();
  });

  it('generates BIP21 URI for Bitcoin with amount', async () => {
    let captured;
    QRCode.toDataURL = async (data) => { captured = data; return 'fake'; };
    await donationService.generateQRCode('1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa', {
      network: 'bitcoin', amount: 0.01, format: 'png'
    });
    assert.ok(captured.startsWith('bitcoin:'));
    assert.ok(captured.includes('amount=0.01'));
  });

  it('generates BIP21 URI for btc network alias', async () => {
    let captured;
    QRCode.toDataURL = async (data) => { captured = data; return 'fake'; };
    await donationService.generateQRCode('1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa', {
      network: 'btc', amount: 0.01, format: 'png'
    });
    assert.ok(captured.startsWith('bitcoin:'));
  });

  it('includes message in BIP21 URI with proper encoding', async () => {
    let captured;
    QRCode.toDataURL = async (data) => { captured = data; return 'fake'; };
    await donationService.generateQRCode('1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa', {
      network: 'bitcoin', amount: 0.01, message: 'Thank you!', format: 'png'
    });
    assert.ok(captured.includes('message=Thank%20you!'));
  });

  it('uses plain address for Bitcoin without amount', async () => {
    let captured;
    QRCode.toDataURL = async (data) => { captured = data; return 'fake'; };
    await donationService.generateQRCode('1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa', {
      network: 'bitcoin', format: 'png'
    });
    assert.equal(captured, '1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa');
  });

  it('generates EIP-681 URI for Ethereum with amount', async () => {
    let captured;
    QRCode.toDataURL = async (data) => { captured = data; return 'fake'; };
    await donationService.generateQRCode('0x742d35Cc6634C0532925a3b844Bc9e7595f0bEb1', {
      network: 'ethereum', amount: 1.5, format: 'png'
    });
    assert.ok(captured.startsWith('ethereum:'));
    assert.ok(captured.includes('value=1.5'));
  });

  it('caches QR codes and returns cached result', async () => {
    let calls = 0;
    QRCode.toDataURL = async () => { calls++; return 'fake'; };
    const opts = { network: 'bitcoin', amount: 0.01, format: 'png' };
    const addr = '1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa';
    await donationService.generateQRCode(addr, opts);
    await donationService.generateQRCode(addr, opts);
    assert.equal(calls, 1);
  });
});
