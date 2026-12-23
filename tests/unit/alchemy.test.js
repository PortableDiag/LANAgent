import { test, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import axios from 'axios';
import { alchemyTokenMetadata, clearTokenMetadataCache } from '../../src/utils/alchemy.js';
import WalletProfiler from '../../src/api/plugins/walletProfiler.js';

// The real method takes one address and answers { name, symbol, decimals, logo } without
// repeating the address; these stubs keep to that shape.
const originalPost = axios.post;
const originalKey = process.env.ALCHEMY_API_KEY;
const TOKENS = {
  '0xaaa': { name: 'Token A', symbol: 'TKA', decimals: 18, logo: null },
  '0xbbb': { name: 'Token B', symbol: 'TKB', decimals: 6, logo: null },
  '0xccc': { name: '', symbol: null, decimals: null, logo: null }
};
let calls;

beforeEach(() => {
  process.env.ALCHEMY_API_KEY = 'test-key';
  clearTokenMetadataCache();
  calls = [];
  axios.post = async (url, { method, params }) => {
    calls.push(params);
    if (method === 'alchemy_getTokenBalances') {
      return { data: { result: { tokenBalances: [{ contractAddress: '0xbbb', tokenBalance: '0x1e8480' }] } } };
    }
    assert.equal(params.length, 1);
    assert.equal(typeof params[0], 'string', 'one address per call');
    const result = TOKENS[params[0]];
    return { data: result ? { result } : { error: { message: 'not a token' } } };
  };
});
after(() => {
  axios.post = originalPost;
  if (originalKey === undefined) delete process.env.ALCHEMY_API_KEY; else process.env.ALCHEMY_API_KEY = originalKey;
});

test('one entry per address, in order, with null for a failed lookup and for missing fields', async () => {
  assert.deepEqual(await alchemyTokenMetadata('ethereum', ['0xBBB', '0xdead', '0xccc']), [
    { contractAddress: '0xbbb', name: 'Token B', symbol: 'TKB', decimals: 6 },
    null,
    { contractAddress: '0xccc', name: null, symbol: null, decimals: null }
  ]);
});

test('an answered token is asked once per network; a failed one is asked again', async () => {
  await alchemyTokenMetadata('ethereum', ['0xaaa', '0xAAA', '0xdead']);
  assert.equal(calls.length, 2);
  await alchemyTokenMetadata('ethereum', ['0xaaa', '0xdead']);
  assert.equal(calls.length, 3);
  await alchemyTokenMetadata('bsc', ['0xaaa']);
  assert.equal(calls.length, 4);
});

test('null without a key or on an unsupported network, and no call is made', async () => {
  assert.equal(await alchemyTokenMetadata('nochain', ['0xaaa']), null);
  process.env.ALCHEMY_API_KEY = '';
  assert.equal(await alchemyTokenMetadata('ethereum', ['0xaaa']), null);
  assert.equal(calls.length, 0);
});

test('the wallet profiler names its tokens from it', async () => {
  const profiler = new WalletProfiler({});
  const { tokens } = await profiler._getAlchemyTokens({ network: 'bsc' }, '0xowner');
  assert.deepEqual(tokens, [{ contractAddress: '0xbbb', symbol: 'TKB', name: 'Token B', decimals: 6, balance: 2 }]);
});
