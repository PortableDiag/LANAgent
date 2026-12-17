/**
 * Filter, sort and (optionally) paginate revenue/expense records for GET /api/revenue/records.
 *
 * Pagination is opt-in: the dashboard's three revenue views call /records with no query and
 * render every row (then filter by type client-side), so an unasked-for default page size would
 * silently drop older records from them. Supplying `page` or `limit` turns paging on.
 *
 * Throws { status: 400 } on an unparseable date or USD bound rather than filtering everything away.
 *
 * `minUsdValue` / `maxUsdValue` bound `usdValue`, both inclusive; an empty string is no bound.
 *
 * Multi-value filtering: accepts optional `types`, `categories`, `networks` parameters
 * (string or array). Comma-separated strings are split into arrays. If a plural form is
 * provided it takes precedence; otherwise the singular `type`, `category`, `network` is
 * treated as a single-element array (with the existing validation for `type`).
 */
import { logger } from './logger.js';

export const SORTABLE_FIELDS = ['timestamp', 'usdValue', 'type', 'category', 'network'];

export function queryRevenueRecords(records, query = {}) {
  const {
    page, limit,
    sortBy = 'timestamp', sortOrder = 'desc',
    type, category, network,
    types, categories, networks,
    startDate, endDate,
    minUsdValue, maxUsdValue
  } = query;

  // Normalize a plural/singular pair into an array of filter values (or null for no filter).
  // `validValues` is an optional whitelist for the singular form (backward compat for `type`).
  const normalize = (plural, singular, validValues) => {
    if (plural !== undefined && plural !== null) {
      const arr = Array.isArray(plural)
        ? plural.map(s => String(s).trim()).filter(Boolean)
        : String(plural).split(',').map(s => s.trim()).filter(Boolean);
      return arr.length > 0 ? arr : null;
    }
    if (singular !== undefined && singular !== null && singular !== '') {
      if (validValues && !validValues.includes(singular)) {
        return null; // invalid singular value → no filter (preserves original behaviour)
      }
      return [singular];
    }
    return null;
  };

  const typeList = normalize(types, type, ['revenue', 'expense']);
  const categoryList = normalize(categories, category);
  const networkList = normalize(networks, network);

  const parseDate = (v, name) => {
    const t = new Date(v).getTime();
    if (Number.isNaN(t)) {
      logger.warn(`Invalid date parameter ${name}: ${v}`);
      const err = new Error(`Invalid ${name}: ${v}`);
      err.status = 400;
      throw err;
    }
    return t;
  };
  const start = startDate ? parseDate(startDate, 'startDate') : null;
  const end = endDate ? parseDate(endDate, 'endDate') : null;

  // A USD bound: absent or an empty string (a blank form field) is no bound; anything else must be a number
  // Number(), not parseFloat(): "12abc" is a 400, not 12.
  const parseUsd = (v, name) => {
    if (v === undefined || v === null || String(v).trim() === '') return null;
    const n = Number(v);
    if (!Number.isFinite(n)) {
      logger.warn(`Invalid ${name}: ${v}`);
      const err = new Error(`Invalid ${name}: ${v}`);
      err.status = 400;
      throw err;
    }
    return n;
  };
  const minUsd = parseUsd(minUsdValue, 'minUsdValue');
  const maxUsd = parseUsd(maxUsdValue, 'maxUsdValue');

  let rows = (records || []).filter(r =>
    (typeList === null || typeList.includes(r.type)) &&
    (categoryList === null || categoryList.includes(r.category)) &&
    (networkList === null || networkList.includes(r.network)) &&
    (start === null || r.timestamp >= start) &&
    (end === null || r.timestamp <= end) &&
    (minUsd === null || Number(r.usdValue) >= minUsd) &&
    (maxUsd === null || Number(r.usdValue) <= maxUsd));

  const field = SORTABLE_FIELDS.includes(sortBy) ? sortBy : 'timestamp';
  const dir = sortOrder === 'asc' ? 1 : -1;
  const key = (r) => {
    if (field === 'timestamp') return new Date(r.timestamp).getTime() || 0;
    if (field === 'usdValue') return Number(r.usdValue) || 0;
    return String(r[field] ?? '');
  };
  rows = rows.slice().sort((a, b) => {
    const x = key(a), y = key(b);
    return x < y ? -dir : x > y ? dir : 0;
  });

  const total = rows.length;
  if (page === undefined && limit === undefined) {
    return { data: rows, pagination: null };
  }
  const pageNum = Math.max(1, parseInt(page, 10) || 1);
  const limitNum = Math.min(1000, Math.max(1, parseInt(limit, 10) || 50));
  const totalPages = Math.ceil(total / limitNum);
  return {
    data: rows.slice((pageNum - 1) * limitNum, pageNum * limitNum),
    pagination: { page: pageNum, limit: limitNum, total, totalPages, hasNextPage: pageNum < totalPages, hasPrevPage: pageNum > 1 }
  };
}
