// Rumble refused every browser fingerprint on its video details (2026-12-23), so the daily episode failed and
// the owner was sent the raw command. The details now come through the solver, and a failure reads as a sentence.
import test from 'node:test';
import assert from 'node:assert/strict';
import YtDlpPlugin, { downloadErrorText, rumbleEmbedId, rumbleStream, splitMediaName } from '../../src/api/plugins/ytdlp.js';

const URL1 = 'https://rumble.com/v7aaaaa-show-ep.-3.html?e9s=x';
const STREAM = 'https://rumble.com/hls-vod/Xr1_d4/playlist.m3u8';
const info = (over = {}) => ({ title: 'Show "Ep" 3 $(touch x) `id` 100%', live: 0, l: '/v7aaaaa-show-ep.-3.html', ua: { hls: { auto: { url: STREAM } } }, ...over });
const page = '<script type="application/ld+json">{"embedUrl":"https://rumble.com/embed/v7bbbbb/"}</script>';
const wrap = (o) => `<html><body><pre>${JSON.stringify(o).replace(/&/g, '&amp;').replace(/</g, '&lt;')}</pre></body></html>`;
const refused = () => Object.assign(new Error('Command failed: timeout yt-dlp --cookies "/tmp/secret.txt"\nERROR: x'), {
  stderr: 'ERROR: [RumbleEmbed] v7bbbbb: Unable to download JSON metadata: HTTP Error 403: Forbidden (caused by <HTTPError 403: Forbidden>)\n', code: 1 });

test('the embed id comes from the page or an embed address', () => {
  assert.equal(rumbleEmbedId(URL1, page), 'v7bbbbb');
  assert.equal(rumbleEmbedId('https://rumble.com/embed/v7ccccc/?pub=4'), 'v7ccccc');
  assert.equal(rumbleEmbedId(URL1, '<p>nothing</p>'), null);
});

test('the stream is read, with a title safe in a shell command', () => {
  const r = rumbleStream(wrap(info()), 'v7bbbbb', URL1);
  assert.equal(r.stream, STREAM);
  assert.doesNotMatch(r.title, /["`$\\%/]/);
  assert.match(r.title, /^Show Ep 3/);
});

test('a live broadcast, another video, a foreign or unsafe address are not downloaded', () => {
  assert.deepEqual(rumbleStream(wrap(info({ live: 2 })), 'v', URL1), { live: true });
  assert.equal(rumbleStream(wrap(info({ l: '/v7zzzzz-other.html' })), 'v', URL1), null);
  for (const url of ['https://evil.example/a.m3u8', 'https://rumble.com/a";id;"', 'https://notrumble.com/a.m3u8', undefined]) {
    assert.equal(rumbleStream(wrap(info({ ua: { hls: { auto: { url } } } })), 'v', URL1), null);
  }
  assert.equal(rumbleStream('<html>Just a moment...</html>', 'v', URL1), null);
});

function rig(run) {
  const p = new YtDlpPlugin({ logger: { info() {}, warn() {}, error() {} } });
  const commands = [];
  p._ensureVpn = async () => true;
  p._getCookieContext = async () => ({ cookieFile: '/tmp/c.txt', userAgent: 'UA', cleanup: async () => {} });
  p.pruneDownloads = async () => {};
  p.sanitizeDownloadedFile = async () => new URL(import.meta.url).pathname;
  p._execRidingOutages = async (c) => { commands.push(c); return run(c); };
  return { p, commands };
}

test('a refused Rumble video is fetched from its stream, without cookies or a disguise', async () => {
  const { p, commands } = rig((c) => {
    if (c.includes('--impersonate')) throw refused();
    return { stdout: '[download] Destination: /d/Show Ep 3 [v7bbbbb].mp4\n100%', stderr: '' };
  });
  p._rumbleDirect = async () => ({ id: 'v7bbbbb', title: 'Show Ep 3', stream: STREAM });
  const r = await p.downloadMedia({ url: URL1, quality: '720p' });
  assert.equal(r.success, true);
  assert.equal(r.title, 'Show Ep 3');
  assert.equal(commands.length, 2);
  assert.ok(commands[1].includes(`"${STREAM}"`) && commands[1].includes('height<=720') && !commands[1].includes('--cookies'));
  assert.equal(splitMediaName('/d/Show Ep 3 [v7bbbbb].mp4').id, 'v7bbbbb');
});

test('with no stream it goes on through the fingerprints, and the failure reads as a sentence', async () => {
  const { p, commands } = rig(() => { throw refused(); });
  let asked = 0;
  p._rumbleDirect = async () => { asked++; return null; };
  const r = await p.downloadMedia({ url: URL1 });
  assert.equal(r.success, false);
  assert.equal(asked, 1);
  assert.equal(commands.length, 12);
  assert.equal(r.error, 'Download failed: rumble.com refused the download (403). It may work again later.');
});

test('a stream that fails goes back to the fingerprints', async () => {
  const { p } = rig((c) => {
    if (c.includes(STREAM)) throw Object.assign(new Error('Command failed: x'), { stderr: 'ERROR: fragment not found', code: 1 });
    if (!c.includes('--impersonate chrome ')) throw refused();
    return { stdout: '[download] Destination: /d/A [v7bbbbb].mp4', stderr: '' };
  });
  p._rumbleDirect = async () => ({ id: 'v7bbbbb', title: 'A', stream: STREAM });
  assert.equal((await p.downloadMedia({ url: URL1 })).success, true);
});

test('audio takes the same way round', async () => {
  const { p, commands } = rig((c) => {
    if (c.includes('--impersonate')) throw refused();
    return { stdout: '[ExtractAudio] Destination: /d/A [v7bbbbb].mp3', stderr: '' };
  });
  p._rumbleDirect = async () => ({ id: 'v7bbbbb', title: 'A', stream: STREAM });
  assert.equal((await p.downloadAudio({ url: URL1 })).success, true);
  assert.ok(commands[1].includes(STREAM) && commands[1].includes('-x --audio-format'));
});

test('the page and then its details are read once each', async () => {
  const p = new YtDlpPlugin({ logger: { info() {}, warn() {}, error() {} } });
  const seen = [];
  const r = await p._rumbleDirect(URL1, async (u) => { seen.push(u); return u.includes('embedJS') ? wrap(info()) : page; });
  assert.equal(r.id, 'v7bbbbb');
  assert.equal(seen.length, 2);
  assert.equal(await p._rumbleDirect(URL1, async () => { throw new Error('solver down'); }), null);
});

test('no error text carries the command or its cookie path', () => {
  assert.doesNotMatch(downloadErrorText(refused(), URL1), /cookies|secret|Command/);
  assert.equal(downloadErrorText({ message: 'Command failed: timeout yt-dlp --cookies "/tmp/a"' }, URL1), 'the download from rumble.com stopped before it finished');
  assert.equal(downloadErrorText({ stderr: 'ERROR: [youtube] abc: Video unavailable', message: 'Command failed: q' }, 'https://youtu.be/abc'), 'abc: Video unavailable');
});

test('a video asked for in conversation comes at 720p mp4 unless the words name a quality', async () => {
  const run = async (originalInput, extra = {}) => {
    const { p, commands } = rig(() => ({ stdout: '[download] Destination: /d/Show Ep 3 [v7bbbbb].mp4\n100%', stderr: '' }));
    await p.execute({ action: 'download', url: URL1, ...extra, ...(originalInput ? { _context: { originalInput } } : {}) });
    return commands[0];
  };
  const asked = await run(`Send me this as an mp4 ${URL1}`, { options: 'mp4', fromAI: true });
  assert.match(asked, /height<=720\]\[ext=mp4\]/);
  assert.match(asked, /--merge-output-format "mp4\/mkv"/);
  assert.match(await run(`send me ${URL1}`, { quality: 'best' }), /height<=720/);
  assert.match(await run(`send me ${URL1} in 1080p`), /height<=1080/);
  assert.doesNotMatch(await run(`send me ${URL1} in the best quality`), /height<=/);
  assert.match(await run(`send me ${URL1} as small as possible`, { quality: 'worst' }), /-f worst/);
  assert.match(await run(`send me ${URL1} as mkv`), /-f "bestvideo\[height<=720\]\+bestaudio/);
  // No conversation behind it (a paid job): what the caller asks for.
  assert.doesNotMatch(await run(null), /height<=/);
});
