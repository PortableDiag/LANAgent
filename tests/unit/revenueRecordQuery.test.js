// GET /api/revenue/records query logic (src/utils/revenueRecordQuery.js).
import assert from 'node:assert/strict';
import test from 'node:test';
import { queryRevenueRecords } from '../../src/utils/revenueRecordQuery.js';

const t = (d) => new Date(d).getTime();
const rows = [
  { id: 'a', type: 'revenue', category: 'trade_sell', network: 'bsc', usdValue: 10, timestamp: t('2026-10-01') },
  { id: 'b', type: 'expense', category: 'trade_buy', network: 'bsc', usdValue: 30, timestamp: t('2026-10-02') },
  { id: 'c', type: 'expense', category: 'gas', network: 'ethereum', usdValue: 2, timestamp: t('2026-10-03') },
];

test('no query returns every record, newest first, with no pagination block', () => {
  const many = Array.from({ length: 120 }, (_, i) => ({ id: String(i), type: 'revenue', timestamp: i }));
  const r = queryRevenueRecords(many, {});
  assert.equal(r.data.length, 120);
  assert.equal(r.pagination, null);
  assert.equal(r.data[0].id, '119');
});

test('filters by type, category, network and date range', () => {
  assert.deepEqual(queryRevenueRecords(rows, { type: 'expense' }).data.map(r => r.id), ['c', 'b']);
  assert.deepEqual(queryRevenueRecords(rows, { category: 'gas' }).data.map(r => r.id), ['c']);
  assert.deepEqual(queryRevenueRecords(rows, { network: 'bsc' }).data.map(r => r.id), ['b', 'a']);
  assert.deepEqual(queryRevenueRecords(rows, { startDate: '2026-10-02', endDate: '2026-10-02' }).data.map(r => r.id), ['b']);
});

test('sorts by usdValue ascending; unknown sortBy falls back to timestamp', () => {
  assert.deepEqual(queryRevenueRecords(rows, { sortBy: 'usdValue', sortOrder: 'asc' }).data.map(r => r.id), ['c', 'a', 'b']);
  assert.deepEqual(queryRevenueRecords(rows, { sortBy: 'constructor' }).data.map(r => r.id), ['c', 'b', 'a']);
});

test('page/limit paginate and report totals', () => {
  const r = queryRevenueRecords(rows, { page: '2', limit: '2' });
  assert.deepEqual(r.data.map(x => x.id), ['a']);
  assert.deepEqual(r.pagination, { page: 2, limit: 2, total: 3, totalPages: 2, hasNextPage: false, hasPrevPage: true });
});

test('an unparseable date is a 400, not an empty result', () => {
  assert.throws(() => queryRevenueRecords(rows, { startDate: 'yesterday-ish' }), e => e.status === 400 && /Invalid startDate/.test(e.message));
});

test('the input array is not reordered', () => {
  const copy = rows.slice();
  queryRevenueRecords(copy, { sortBy: 'usdValue', sortOrder: 'asc' });
  assert.deepEqual(copy.map(r => r.id), ['a', 'b', 'c']);
});

// New tests for multi-value filtering
test('filters by multiple types using types array', () => {
  const r = queryRevenueRecords(rows, { types: ['revenue', 'expense'] });
  assert.deepEqual(r.data.map(r => r.id), ['c', 'b', 'a']);
});

test('filters by multiple types using comma-separated string', () => {
  const r = queryRevenueRecords(rows, { types: 'revenue,expense' });
  assert.deepEqual(r.data.map(r => r.id), ['c', 'b', 'a']);
});

test('filters by multiple categories', () => {
  const r = queryRevenueRecords(rows, { categories: ['trade_sell', 'gas'] });
  assert.deepEqual(r.data.map(r => r.id), ['c', 'a']);
});

test('filters by multiple networks', () => {
  const r = queryRevenueRecords(rows, { networks: 'bsc,ethereum' });
  assert.deepEqual(r.data.map(r => r.id), ['c', 'b', 'a']);
});

test('plural takes precedence over singular', () => {
  const r = queryRevenueRecords(rows, { types: ['revenue'], type: 'expense' });
  assert.deepEqual(r.data.map(r => r.id), ['a']);
});

test('invalid singular type is ignored (no filter)', () => {
  const r = queryRevenueRecords(rows, { type: 'invalid' });
  assert.deepEqual(r.data.map(r => r.id), ['c', 'b', 'a']);
});

test('empty types array results in no filter', () => {
  const r = queryRevenueRecords(rows, { types: [] });
  assert.deepEqual(r.data.map(r => r.id), ['c', 'b', 'a']);
});

test('empty types string results in no filter', () => {
  const r = queryRevenueRecords(rows, { types: '' });
  assert.deepEqual(r.data.map(r => r.id), ['c', 'b', 'a']);
});

test('types with whitespace and empty entries are trimmed and filtered', () => {
  const r = queryRevenueRecords(rows, { types: ' revenue , , expense ' });
  assert.deepEqual(r.data.map(r => r.id), ['c', 'b', 'a']);
});

test('filters by minUsdValue and maxUsdValue', () => {
  assert.deepEqual(queryRevenueRecords(rows, { minUsdValue: 10 }).data.map(r => r.id), ['b', 'a']);
  assert.deepEqual(queryRevenueRecords(rows, { maxUsdValue: 10 }).data.map(r => r.id), ['c', 'a']);
  assert.deepEqual(queryRevenueRecords(rows, { minUsdValue: 5, maxUsdValue: 20 }).data.map(r => r.id), ['a']);
  assert.deepEqual(queryRevenueRecords(rows, { minUsdValue: 100 }).data, []);
  assert.deepEqual(queryRevenueRecords(rows, { minUsdValue: '10', types: 'revenue' }).data.map(r => r.id), ['a']);
});

test('an empty USD bound is no bound (a blank form field)', () => {
  assert.deepEqual(queryRevenueRecords(rows, { minUsdValue: '', maxUsdValue: ' ' }).data.map(r => r.id), ['c', 'b', 'a']);
});

test('invalid minUsdValue or maxUsdValue throws 400', () => {
  assert.throws(() => queryRevenueRecords(rows, { minUsdValue: 'abc' }), e => e.status === 400 && /Invalid minUsdValue/.test(e.message));
  assert.throws(() => queryRevenueRecords(rows, { maxUsdValue: 'xyz' }), e => e.status === 400 && /Invalid maxUsdValue/.test(e.message));
  assert.throws(() => queryRevenueRecords(rows, { minUsdValue: '12abc' }), e => e.status === 400);
});
