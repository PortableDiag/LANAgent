import { test, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import FeedsPlugin, { parseOpml, toOpml } from '../../src/api/plugins/feeds.js';
import WebWatch from '../../src/models/WebWatch.js';

const original = { find: WebWatch.find, findOne: WebWatch.findOne, create: WebWatch.create };
let stored;
beforeEach(() => {
  stored = [];
  WebWatch.find = () => { const r = Promise.resolve(stored); r.sort = () => r; return r; };
  WebWatch.findOne = async ({ url }) => stored.find(w => w.url === url) || null;
  WebWatch.create = async (doc) => { stored.push(doc); return doc; };
});
after(() => Object.assign(WebWatch, original));
const run = (params) => new FeedsPlugin({ providerManager: null }).execute(params);
// Literal public addresses, so checking them needs no DNS.
const A = 'https://93.184.216.34/a?x=1&y=2'; const B = 'https://93.184.216.34/b';

test('what is exported can be imported again, names and & in addresses intact', async () => {
  stored.push({ kind: 'feed', name: 'Tom & "Jo" <blog>', url: A }, { kind: 'feed', name: '', url: B });
  const r = await run({ action: 'exportOpml' });
  assert.equal(r.success, true);
  assert.equal(fs.readFileSync(r.file.path, 'utf8'), r.opml);
  assert.match(r.file.filename, /^feeds-\d{4}-\d\d-\d\d\.opml$/);
  assert.deepEqual(parseOpml(r.opml), { isOpml: true, feeds: [{ url: A, title: 'Tom & "Jo" <blog>' }, { url: B, title: B }] });
  fs.rmSync(path.dirname(r.file.path), { recursive: true });
});

test('nothing watched: no file', async () => {
  const r = await run({ action: 'exportOpml' });
  assert.equal(r.file, undefined);
  assert.match(r.result, /nothing to export/);
});

test('folders, single quotes, attribute case and duplicates are read as feed readers write them', () => {
  const { feeds } = parseOpml(`<opml version='1.0'><body><outline text='News'><outline text='One' XMLURL='${B}'/><outline title="Two" text="x" xmlUrl="https://c.example/f"></outline></outline><outline xmlUrl="${B}"/><outline text="no feed" htmlUrl="https://d.example"/></body></opml>`);
  assert.deepEqual(feeds, [{ url: B, title: 'One' }, { url: 'https://c.example/f', title: 'Two' }]);
});

test('import adds the new feeds, leaves a watched one alone (paused stays paused), and refuses LAN addresses', async () => {
  stored.push({ kind: 'feed', name: 'My name', url: B, active: false });
  const r = await run({ action: 'importOpml', opml: toOpml([{ name: 'Theirs', url: B }, { name: 'New', url: A }, { name: 'Router', url: 'http://192.168.0.1/feed' }]) });
  assert.equal(r.success, true);
  assert.deepEqual([r.imported, r.already, r.failed.length], [1, 1, 1]);
  assert.deepEqual(stored[0], { kind: 'feed', name: 'My name', url: B, active: false });
  assert.deepEqual([stored[1].name, stored[1].url], ['New', A]);
  assert.match(r.result, /watching 1 more feed; .*1 already watched; 1 could not be added/s);
});

test('pasted OPML is read from the message; a page that is not OPML, or nothing at all, is an error', async () => {
  const r = await run({ action: 'importOpml', originalInput: `import these ${toOpml([{ name: 'New', url: A }])}`, opml: '<opml><body><outline xmlUrl="cut' });
  assert.equal(r.imported, 1);
  assert.match((await run({ action: 'importOpml', opml: '<html><body>hi</body></html>' })).error, /not an OPML/);
  assert.match((await run({ action: 'importOpml' })).error, /address of an OPML/);
  assert.match((await run({ action: 'importOpml', url: 'http://127.0.0.1/x.opml' })).error, /private or local/);
});
