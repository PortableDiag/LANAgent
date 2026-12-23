import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { extractPrice } from '../../src/services/webtools/priceExtractor.js';

describe('extractPrice JSON-LD product identifiers', () => {
  it('includes gtin, mpn, sku, and image from parent Product', () => {
    const html = `<html><head>
      <script type="application/ld+json">
      {
        "@context": "https://schema.org",
        "@type": "Product",
        "name": "Widget",
        "gtin14": "00012345678905",
        "mpn": "WGT-001",
        "sku": "WGT-SKU",
        "image": "https://example.com/widget.jpg",
        "offers": {
          "@type": "Offer",
          "price": "49.99",
          "priceCurrency": "USD",
          "availability": "https://schema.org/InStock"
        }
      }
      </script>
    </head><body></body></html>`;

    const result = extractPrice(html);
    assert.deepStrictEqual(result, {
      price: 49.99,
      currency: 'USD',
      source: 'jsonld',
      confidence: 'high',
      title: 'Widget',
      availability: 'InStock',
      sku: 'WGT-SKU',
      gtin: '00012345678905',
      mpn: 'WGT-001',
      image: 'https://example.com/widget.jpg'
    });
  });

  it('allOffers returns array with identifiers on each offer', () => {
    const html = `<html><head>
      <script type="application/ld+json">
      {
        "@context": "https://schema.org",
        "@type": "Product",
        "name": "Multi",
        "gtin13": "1234567890123",
        "mpn": "MULTI-MPN",
        "image": "https://example.com/multi.jpg",
        "offers": [
          { "@type": "Offer", "price": "10.00", "priceCurrency": "EUR", "sku": "OFFER1" },
          { "@type": "Offer", "price": "20.00", "priceCurrency": "EUR" }
        ]
      }
      </script>
    </head><body></body></html>`;

    const results = extractPrice(html, { allOffers: true });
    assert.equal(results.length, 2);
    assert.deepStrictEqual(results[0], {
      price: 10,
      currency: 'EUR',
      source: 'jsonld',
      confidence: 'high',
      title: 'Multi',
      availability: null,
      sku: 'OFFER1',
      gtin: '1234567890123',
      mpn: 'MULTI-MPN',
      image: 'https://example.com/multi.jpg'
    });
    // second offer inherits product identifiers but has no sku (product.sku missing)
    assert.deepStrictEqual(results[1], {
      price: 20,
      currency: 'EUR',
      source: 'jsonld',
      confidence: 'high',
      title: 'Multi',
      availability: null,
      gtin: '1234567890123',
      mpn: 'MULTI-MPN',
      image: 'https://example.com/multi.jpg'
    });
  });

  it('omits identifiers when not present in JSON-LD', () => {
    const html = `<html><head>
      <script type="application/ld+json">
      {
        "@context": "https://schema.org",
        "@type": "Product",
        "name": "Plain",
        "offers": { "@type": "Offer", "price": "5.00", "priceCurrency": "USD" }
      }
      </script>
    </head><body></body></html>`;

    const result = extractPrice(html);
    assert.equal(result.price, 5);
    assert.equal(result.source, 'jsonld');
    assert.equal('gtin' in result, false);
    assert.equal('mpn' in result, false);
    assert.equal('sku' in result, false);
    assert.equal('image' in result, false);
  });

  it('prefers offer sku over product sku', () => {
    const html = `<html><head>
      <script type="application/ld+json">
      {
        "@context": "https://schema.org",
        "@type": "Product",
        "sku": "PROD-SKU",
        "offers": { "@type": "Offer", "price": "7.50", "priceCurrency": "GBP", "sku": "OFFER-SKU" }
      }
      </script>
    </head><body></body></html>`;

    const result = extractPrice(html);
    assert.equal(result.sku, 'OFFER-SKU');
  });

  const page = (o) => `<script type="application/ld+json">${JSON.stringify(o)}</script>`;

  it("a variant without its own sku does not borrow the product's", () => {
    const offers = extractPrice(page({ '@type': 'Product', name: 'Shirt', sku: 'SHIRT', offers: [
      { '@type': 'Offer', sku: 'S1', price: 10 }, { '@type': 'Offer', price: 12 }
    ] }), { allOffers: true });
    assert.deepEqual(offers.map(o => o.sku), ['S1', undefined]);
  });

  it('an offer that names its product is described by that one', () => {
    const r = extractPrice(page({ '@type': 'Product', name: 'Bundle page', gtin: '1', offers: {
      '@type': 'Offer', price: 5, itemOffered: { '@type': 'Product', name: 'Mouse', gtin: '2', image: [{ '@type': 'ImageObject', url: 'https://shop.example/m.jpg' }] }
    } }));
    assert.equal(r.gtin, '2');
    assert.equal(r.image, 'https://shop.example/m.jpg');
  });
});
