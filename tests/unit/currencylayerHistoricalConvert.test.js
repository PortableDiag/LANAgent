import assert from 'node:assert/strict';
import test from 'node:test';
import axios from 'axios';
import CurrencylayerPlugin from '../../src/api/plugins/currencylayer.js';

function plugin() {
  const p = new CurrencylayerPlugin({});
  p.config = { ...(p.config || {}), baseUrl: 'https://api.example', apiKey: 'k' };
  return p;
}

async function withQuotes(quotes, fn) {
  const orig = axios.get;
  const calls = [];
  axios.get = async (url, opts) => { calls.push({ url, params: opts.params }); return { data: { success: true, quotes } }; };
  try { return { r: await fn(), calls }; } finally { axios.get = orig; }
}

test('cross rate through USD for a non-USD pair', async () => {
  const { r, calls } = await withQuotes({ USDGBP: 0.8, USDEUR: 0.9 }, () =>
    plugin().convertHistoricalCurrency({ from: 'gbp', to: 'EUR', amount: '100', date: '2023-01-01' }));
  assert.equal(r.success, true);
  assert.ok(Math.abs(r.data - 112.5) < 1e-9);
  assert.equal(calls[0].params.source, 'USD');
  assert.equal(calls[0].params.currencies, 'GBP,EUR');
  assert.equal(calls[0].params.date, '2023-01-01');
});

test('USD on either side counts as 1', async () => {
  const { r } = await withQuotes({ USDJPY: 130 }, () =>
    plugin().convertHistoricalCurrency({ from: 'USD', to: 'JPY', amount: 2, date: '2023-06-15' }));
  assert.equal(r.data, 260);
  const back = await withQuotes({ USDJPY: 130 }, () =>
    plugin().convertHistoricalCurrency({ from: 'JPY', to: 'USD', amount: 260, date: '2023-06-15' }));
  assert.ok(Math.abs(back.r.data - 2) < 1e-9);
});

test('a zero amount is a valid request, a missing rate is an error', async () => {
  const { r } = await withQuotes({ USDEUR: 0.9 }, () =>
    plugin().convertHistoricalCurrency({ from: 'USD', to: 'EUR', amount: 0, date: '2023-01-01' }));
  assert.equal(r.success, true);
  assert.equal(r.data, 0);
  const missing = await withQuotes({}, () =>
    plugin().convertHistoricalCurrency({ from: 'USD', to: 'XYZ', amount: 1, date: '2023-01-01' }));
  assert.equal(missing.r.success, false);
});

test('rejects a bad date or amount before calling the API', async () => {
  const { r, calls } = await withQuotes({}, () =>
    plugin().convertHistoricalCurrency({ from: 'USD', to: 'EUR', amount: 1, date: 'last tuesday' }));
  assert.equal(r.success, false);
  assert.equal(calls.length, 0);
  const bad = await plugin().convertHistoricalCurrency({ from: 'USD', to: 'EUR', amount: 'ten', date: '2023-01-01' });
  assert.equal(bad.success, false);
});
