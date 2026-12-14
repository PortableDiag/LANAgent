// Card 5319: a metered Next.js page shows one paragraph; the article is in __NEXT_DATA__.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { embeddedArticleText, withEmbeddedText } from '../../src/api/plugins/scraper.js';
import { isUnusableResult, cleanWaitSelector } from '../../src/api/external/routes/scraping.js';

const html = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'metered-next-page.html'), 'utf8');

test('the article comes from the page data, paragraphs kept, related teasers left out', () => {
  const t = embeddedArticleText(html);
  assert.match(t, /^First line shown to every reader\.\n\nParagraph 0 of the article, with a bold part, kept/);
  assert.match(t, /\n\nA subheading$/);
  assert.doesNotMatch(t, /related teaser/);
});

test('a thin metered page is no longer a JS shell once its embedded article is read', () => {
  const thin = { success: true, _rawHtml: html, content: { text: 'T First line shown to every reader. About Contact Privacy' } };
  assert.equal(isUnusableResult(thin), true, 'as before: the markup alone reads as a shell');
  const read = withEmbeddedText(thin);
  assert.equal(read.content.textSource, 'embedded-article');
  assert.equal(isUnusableResult(read), false);
});

test('a page whose own text is already full keeps it; JSON-LD articleBody counts too', () => {
  const full = { success: true, _rawHtml: html, content: { text: 'x'.repeat(5000) } };
  assert.equal(withEmbeddedText(full), full);
  const ld = '<script type="application/ld+json">{"@type":"NewsArticle","articleBody":"' + 'Body words. '.repeat(80) + '"}</script>';
  assert.equal(embeddedArticleText(ld).startsWith('Body words.'), true);
  assert.equal(embeddedArticleText('<html>no data</html>'), '');
  assert.equal(embeddedArticleText('<script id="__NEXT_DATA__">{broken</script>'), '');
});

test('Contentful and Sanity rich text read the same way', () => {
  const cf = { nodeType: 'document', content: Array.from({ length: 10 }, (_, i) => ({ nodeType: 'paragraph', content: [{ nodeType: 'text', value: `Contentful paragraph ${i} with enough words to count as prose here.` }] })) };
  const sanity = Array.from({ length: 10 }, (_, i) => ({ _type: 'block', children: [{ _type: 'span', text: `Sanity paragraph ${i} with enough words to count as prose here.` }] }));
  const wrap = (d) => `<script id="__NEXT_DATA__" type="application/json">${JSON.stringify({ props: { pageProps: d } })}</script>`;
  assert.match(embeddedArticleText(wrap({ a: cf })), /^Contentful paragraph 0 .*\n\nContentful paragraph 1/);
  assert.match(embeddedArticleText(wrap({ a: sanity })), /^Sanity paragraph 0 .*\n\nSanity paragraph 1/);
});

test('waitSelector: a CSS string up to 200 characters, else ignored', () => {
  assert.equal(cleanWaitSelector(' article .body '), 'article .body');
  assert.equal(cleanWaitSelector(''), null);
  assert.equal(cleanWaitSelector('x'.repeat(201)), null);
  assert.equal(cleanWaitSelector({ a: 1 }), null);
  assert.equal(cleanWaitSelector('a\nb'), null);
});
