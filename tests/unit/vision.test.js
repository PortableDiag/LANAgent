import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import VisionPlugin from '../../src/api/plugins/vision.js';
import fs from 'fs/promises';

// A real 1x1 PNG: the plugin identifies the type from the bytes
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8/5+hHgAHggJ/PchI7wAAAABJRU5ErkJggg==';

describe('VisionPlugin', () => {
  let plugin, agent;
  let originalReadFile;

  beforeEach(() => {
    agent = {
      providerManager: {
        analyzeImage: async (buf, question, options) => {
          return { analysis: `Answered: ${question} (${options.mimeType})` };
        }
      }
    };
    plugin = new VisionPlugin(agent);
    originalReadFile = fs.readFile;
    fs.readFile = async (filePath) => {
      if (String(filePath).includes('test.png')) {
        return Buffer.from('fake-image-data');
      }
      throw new Error('ENOENT');
    };
    plugin.fetcher = async () => { throw new Error('fetch should not be called in this test'); };
  });

  afterEach(() => {
    fs.readFile = originalReadFile;
  });

  it('should analyze a base64 image with valid inputs', async () => {
    const params = {
      action: 'ask',
      base64: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8/5+hHgAHggJ/PchI7wAAAABJRU5ErkJggg==',
      mimeType: 'image/png',
      question: 'describe'
    };
    const result = await plugin.execute(params);
    assert.equal(result.success, true);
    assert.equal(result.answers.length, 1);
    assert.equal(result.answers[0].source, 'base64');
    assert.ok(result.answers[0].answer.includes('describe'));
    assert.ok(result.answers[0].answer.includes('image/png'));
  });

  it('infers the type from the bytes when mimeType is omitted', async () => {
    const result = await plugin.execute({ action: 'ask', base64: PNG, question: 'desc' });
    assert.equal(result.success, true);
    assert.ok(result.answers[0].answer.includes('image/png'));
  });

  it('accepts a data: URL', async () => {
    const result = await plugin.execute({ action: 'ask', base64: `data:image/png;base64,${PNG}`, question: 'desc' });
    assert.equal(result.success, true);
  });

  it('refuses a mimeType that contradicts the bytes', async () => {
    const result = await plugin.execute({ action: 'ask', base64: PNG, mimeType: 'image/jpeg', question: 'desc' });
    assert.equal(result.success, false);
    assert.match(result.error, /does not match/);
  });

  it('refuses bytes that are not an image', async () => {
    const result = await plugin.execute({ action: 'ask', base64: 'dGVzdA==', question: 'desc' });
    assert.equal(result.success, false);
    assert.match(result.error, /Not a recognised image/);
  });

  it('should error if mimeType not allowed', async () => {
    const params = { action: 'ask', base64: PNG, mimeType: 'image/bmp', question: 'desc' };
    const result = await plugin.execute(params);
    assert.equal(result.success, false);
    assert.ok(result.error.includes('Unsupported mimeType'));
  });

  it('should error if base64 string invalid', async () => {
    const params = { action: 'ask', base64: '!!!invalid', mimeType: 'image/png', question: 'desc' };
    const result = await plugin.execute(params);
    assert.equal(result.success, false);
    assert.equal(result.error, 'Invalid base64 string');
  });

  it('should error if analyzeImage returns no text', async () => {
    agent.providerManager.analyzeImage = async () => ({ analysis: '' });
    const params = { action: 'ask', base64: PNG, mimeType: 'image/png', question: 'desc' };
    const result = await plugin.execute(params);
    assert.equal(result.success, false);
    assert.ok(result.answers[0].error.includes('the vision model returned no text'));
  });

  it('should analyze a file path successfully', async () => {
    const params = { action: 'ask', path: '/tmp/test.png', question: 'what is it' };
    const result = await plugin.execute(params);
    assert.equal(result.success, true);
    assert.equal(result.answers.length, 1);
    assert.equal(result.answers[0].path, '/tmp/test.png');
    assert.ok(result.answers[0].answer.includes('what is it'));
  });

  it('should reject file outside allowed roots', async () => {
    const params = { action: 'ask', path: '/etc/passwd', question: 'a' };
    const result = await plugin.execute(params);
    assert.equal(result.success, false);
    assert.ok(result.answers.some(a => a.error.includes('outside the agent')));
  });

  it('should handle both path and base64 together', async () => {
    const params = {
      action: 'ask',
      path: '/tmp/test.png',
      base64: PNG,
      question: 'multi'
    };
    const result = await plugin.execute(params);
    assert.equal(result.success, true);
    assert.equal(result.answers.length, 2);
    assert.ok(result.answers.find(a => a.source === 'base64'));
    assert.ok(result.answers.find(a => a.path === '/tmp/test.png'));
  });

  // --- remote image URLs (fetched through fetchPublic; the fetcher is injected here) ---

  const PNG_BYTES = Buffer.from(PNG, 'base64');
  const reply = (data, status = 200) => async () => ({ status, data, headers: {} });

  it('analyzes a remote image URL, typed from the bytes', async () => {
    const calls = [];
    plugin.fetcher = async (url, opts) => { calls.push({ url, opts }); return { status: 200, data: PNG_BYTES, headers: { 'content-type': 'text/html' } }; };
    const result = await plugin.execute({ action: 'ask', url: 'https://example.com/image', question: 'what is it' });
    assert.equal(result.success, true);
    assert.equal(result.answers[0].url, 'https://example.com/image');
    assert.match(result.answers[0].answer, /what is it \(image\/png\)/);
    assert.equal(calls[0].opts.responseType, 'arraybuffer');
    assert.equal(calls[0].opts.maxBytes, 10 * 1024 * 1024);
  });

  it('rejects a body that is not an image even if the server says it is', async () => {
    plugin.fetcher = reply(Buffer.from('<html>error</html>'));
    const result = await plugin.execute({ action: 'ask', url: 'https://example.com/a.png', question: 'q' });
    assert.equal(result.success, false);
    assert.match(result.answers[0].error, /Not a recognised image/);
  });

  it('reports an HTTP error status', async () => {
    plugin.fetcher = reply(Buffer.alloc(0), 404);
    const result = await plugin.execute({ action: 'ask', url: 'https://example.com/missing.jpg', question: 'q' });
    assert.equal(result.success, false);
    assert.match(result.answers[0].error, /HTTP 404/);
  });

  it('passes on a fetchPublic refusal (private address, too large, timeout)', async () => {
    plugin.fetcher = async () => { throw new Error('Refusing to fetch a private address'); };
    const result = await plugin.execute({ action: 'ask', url: 'http://192.168.0.1/cam.jpg', question: 'q' });
    assert.equal(result.success, false);
    assert.match(result.answers[0].error, /private address/);
  });

  it('refuses non-http schemes without fetching', async () => {
    let called = false;
    plugin.fetcher = async () => { called = true; };
    const result = await plugin.execute({ action: 'ask', url: 'file:///etc/passwd', question: 'q' });
    assert.equal(result.success, false);
    assert.equal(called, false);
  });

  it('the real fetcher refuses a loopback URL', async () => {
    delete plugin.fetcher;
    const result = await plugin.execute({ action: 'ask', url: 'http://127.0.0.1/x.png', question: 'q' });
    assert.equal(result.success, false);
  });

  it('analyzes several URLs and mixes with path and base64', async () => {
    plugin.fetcher = reply(PNG_BYTES);
    const result = await plugin.execute({
      action: 'ask', path: '/tmp/test.png', base64: PNG,
      urls: ['https://example.com/1.png', 'https://example.com/2.png'], question: 'combo'
    });
    assert.equal(result.success, true);
    assert.equal(result.answers.length, 4);
    assert.equal(result.answers.filter(a => a.url).length, 2);
  });
});
