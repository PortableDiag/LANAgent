import * as cheerio from 'cheerio';

/**
 * Read the price of a product page. Sources in order of trust:
 *   1. JSON-LD Product/Offer (what shops publish for search engines),
 *   2. price meta tags (og:price:amount, product:price:amount, itemprop=price),
 *   3. microdata [itemprop=price],
 *   4. a caller-supplied CSS selector,
 *   5. the first currency-marked amount in the page's main text (flagged low confidence).
 * Returns null when nothing credible is found — never a guess dressed as a reading.
 */

const SYMBOLS = { '$': 'USD', '€': 'EUR', '£': 'GBP', '¥': 'JPY', '₹': 'INR', '₩': 'KRW', 'C$': 'CAD', 'A$': 'AUD' };

/** "1.299,00" / "1,299.00" / "$ 1299" → 1299 */
export function parseAmount(raw) {
  if (raw == null) return null;
  if (typeof raw === 'number') return Number.isFinite(raw) && raw > 0 ? raw : null;
  let s = String(raw).replace(/[^\d.,]/g, '');
  if (!s) return null;
  const lastDot = s.lastIndexOf('.'), lastComma = s.lastIndexOf(',');
  if (lastComma > lastDot) {
    // comma is the decimal separator only when 1-2 digits follow it
    s = /,\d{1,2}$/.test(s) ? s.replace(/\./g, '').replace(',', '.') : s.replace(/,/g, '');
  } else {
    s = s.replace(/,/g, '');
  }
  const n = parseFloat(s);
  return Number.isFinite(n) && n > 0 ? n : null;
}

/**
 * Traverse JSON-LD nodes to locate Offer/PriceSpecification nodes together with
 * the Product each one sells: the one it names in `itemOffered`, else the closest
 * enclosing Product. Returns an array of { offer, product }, product null when unknown.
 */
function offersOf(node) {
  const out = [];
  const visit = (n, product = null) => {
    if (!n || typeof n !== 'object') return;
    if (Array.isArray(n)) return n.forEach(item => visit(item, product));
    const type = [].concat(n['@type'] || []).join(',');
    // If this node is a Product, it becomes the product context for children
    const currentProduct = /Product/i.test(type) ? n : product;
    if (/Offer/i.test(type) && (n.price != null || n.lowPrice != null)) {
      const item = n.itemOffered;
      const named = item && typeof item === 'object' && !Array.isArray(item) && /Product/i.test([].concat(item['@type'] || []).join(','));
      out.push({ offer: n, product: named ? item : currentProduct });
    }
    if (n.priceSpecification) visit(n.priceSpecification, currentProduct);
    for (const k of ['offers', '@graph', 'mainEntity', 'itemOffered']) {
      if (n[k]) visit(n[k], currentProduct);
    }
    if (/PriceSpecification/i.test(type) && n.price != null) {
      out.push({ offer: n, product: currentProduct });
    }
  };
  visit(node);
  return out;
}

function productName(nodes) {
  for (const n of [].concat(nodes)) {
    const list = n?.['@graph'] ? n['@graph'] : [n];
    for (const x of list) if (/Product/i.test([].concat(x?.['@type'] || []).join(',')) && x.name) return String(x.name);
  }
  return null;
}

/** What a product is known by, wherever the page gives it: { gtin, mpn, image }, only the ones present. */
function productIds(product) {
  const gtin = product?.gtin || product?.gtin14 || product?.gtin13 || product?.gtin12 || product?.gtin8;
  const image = extractImage(product?.image);
  return {
    ...(gtin ? { gtin: String(gtin) } : {}),
    ...(product?.mpn ? { mpn: String(product.mpn) } : {}),
    ...(image ? { image } : {})
  };
}

/**
 * Extract the primary image URL from a JSON-LD image value (string, array, or
 * ImageObject).  Returns the first usable URL or null.
 */
function extractImage(image) {
  if (!image) return null;
  if (typeof image === 'string') return image;
  if (Array.isArray(image)) {
    for (const item of image) {
      const url = extractImage(item);
      if (url) return url;
    }
    return null;
  }
  if (typeof image === 'object' && image.url) return extractImage(image.url);
  return null;
}

/**
 * Every distinct offer a page publishes in its JSON-LD (product variants: sizes, colours,
 * sellers), each with its own name/sku/availability where given. Only structured data is
 * collected: a page's text holds many amounts (shipping, savings, related items) that are not
 * offers. When the page has no JSON-LD offers this is the single best reading as a one-item
 * array, or [] when there is none.
 *
 * Each offer may also carry its product's `gtin`, `mpn` and `image`. Its `sku` is only ever its own:
 * the product's sku on every variant would make them look like one item.
 */
function extractOffers(html, { selector } = {}) {
  const $ = cheerio.load(String(html || ''));
  const title = ($('meta[property="og:title"]').attr('content') || $('title').first().text() || '').trim().slice(0, 200);
  const blocks = [];
  $('script[type="application/ld+json"]').each((_, el) => {
    try { blocks.push(JSON.parse($(el).contents().text())); } catch { /* malformed block */ }
  });
  const productTitle = productName(blocks) || title;
  const out = [];
  const seen = new Set();
  for (const { offer, product } of blocks.flatMap(offersOf)) {
    const price = parseAmount(offer.price ?? offer.lowPrice);
    if (!price) continue;
    const name = offer.name || offer.itemOffered?.name || null;
    const sku = offer.sku || offer.itemOffered?.sku || null;
    const currency = offer.priceCurrency || null;
    const key = `${price}|${currency}|${name}|${sku}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      price, currency, source: 'jsonld', confidence: 'high', title: productTitle,
      availability: offer.availability ? String(offer.availability).split('/').pop() : null,
      ...(name ? { name: String(name).slice(0, 200) } : {}),
      ...(sku ? { sku: String(sku) } : {}),
      ...productIds(product)
    });
  }
  if (out.length) return out;
  const single = extractPrice(html, { selector });
  return single ? [single] : [];
}

/**
 * @param {string} html
 * @param {object} [options]
 * @param {string} [options.selector]  CSS selector for a specific price element
 * @param {boolean} [options.allOffers=false]  return every JSON-LD offer as an array (see extractOffers)
 * @returns {object|object[]|null}
 */
export function extractPrice(html, { selector, allOffers = false } = {}) {
  if (allOffers) return extractOffers(html, { selector });
  const $ = cheerio.load(String(html || ''));
  const title = ($('meta[property="og:title"]').attr('content') || $('title').first().text() || '').trim().slice(0, 200);

  // 1. JSON-LD
  const blocks = [];
  $('script[type="application/ld+json"]').each((_, el) => {
    try { blocks.push(JSON.parse($(el).contents().text())); } catch { /* malformed block */ }
  });
  for (const { offer, product } of blocks.flatMap(offersOf)) {
    const price = parseAmount(offer.price ?? offer.lowPrice);
    if (price) {
      const sku = offer.sku || offer.itemOffered?.sku || product?.sku || null;
      return {
        price, currency: offer.priceCurrency || null, source: 'jsonld', confidence: 'high',
        title: productName(blocks) || title,
        availability: offer.availability ? String(offer.availability).split('/').pop() : null,
        ...(sku ? { sku: String(sku) } : {}),
        ...productIds(product)
      };
    }
  }

  // 2/3. meta and microdata
  const metaPrice = $('meta[property="product:price:amount"], meta[property="og:price:amount"], meta[itemprop="price"]').attr('content');
  const metaCurrency = $('meta[property="product:price:currency"], meta[property="og:price:currency"], meta[itemprop="priceCurrency"]').attr('content');
  const md = $('[itemprop="price"]').first();
  const mdPrice = md.attr('content') || md.text();
  for (const [raw, source] of [[metaPrice, 'meta'], [mdPrice, 'microdata']]) {
    const price = parseAmount(raw);
    if (price) return { price, currency: metaCurrency || $('[itemprop="priceCurrency"]').attr('content') || null, source, confidence: 'high', title };
  }

  // 4. selector the operator pointed at
  if (selector) {
    const raw = $(selector).first().text();
    const price = parseAmount(raw);
    if (price) return { price, currency: currencyIn(raw), source: 'selector', confidence: 'medium', title };
  }

  // 5. text pattern, low confidence
  $('script, style, noscript, nav, footer, header').remove();
  const body = $('main').text() || $('body').text();
  const m = body.match(/(C\$|A\$|[$€£¥₹₩])\s?(\d{1,3}(?:[.,\s]\d{3})*(?:[.,]\d{1,2})?|\d+(?:[.,]\d{1,2})?)/);
  if (m) {
    const price = parseAmount(m[2]);
    if (price) return { price, currency: SYMBOLS[m[1]] || null, source: 'text', confidence: 'low', title };
  }
  return null;
}

function currencyIn(s) {
  const m = String(s).match(/C\$|A\$|[$€£¥₹₩]|\b(USD|EUR|GBP|JPY|CAD|AUD|INR)\b/);
  return m ? (SYMBOLS[m[0]] || m[1] || null) : null;
}
