import { test } from 'node:test';
import { strict as assert } from 'node:assert';

// The route itself needs an Express app + auth chain to exercise, so these
// tests pin the preset contract instead: every preset must only emit values
// the route's own allowlists and format validators would accept, since the
// preset branch bypasses the customProfile validation path.
import {
  TRANSCODE_PRESETS,
  PRESET_INFO,
  getPresetMetadata,
  getPreset,
  getPresetsByFormat,
  getPresetsByUseCase
} from '../../src/api/external/routes/transcodePresets.js';

const ALLOWED_VIDEO_CODECS = ['libx264', 'libx265', 'libvpx', 'libvpx-vp9', 'copy'];
const ALLOWED_AUDIO_CODECS = ['aac', 'libmp3lame', 'libvorbis', 'libopus', 'flac', 'copy'];
const ALLOWED_OUTPUT_FORMATS = ['mp4', 'mp3', 'wav', 'webm', 'mkv', 'avi', 'flac', 'ogg', 'aac'];
const TECHNICAL_KEYS = ['videoCodec', 'audioCodec', 'resolution', 'videoBitrate', 'audioBitrate'];

test('all presets exist and use allowlisted codecs and valid formats', () => {
  const names = Object.keys(TRANSCODE_PRESETS);
  assert.deepEqual(names.sort(), ['archive', 'gaming', 'interview', 'music', 'podcast', 'social-media']);

  for (const [name, profile] of Object.entries(TRANSCODE_PRESETS)) {
    if (profile.videoCodec !== undefined) {
      assert.ok(ALLOWED_VIDEO_CODECS.includes(profile.videoCodec), `${name}: videoCodec ${profile.videoCodec} not allowlisted`);
    }
    assert.ok(ALLOWED_AUDIO_CODECS.includes(profile.audioCodec), `${name}: audioCodec ${profile.audioCodec} not allowlisted`);
    if (profile.resolution !== undefined) {
      assert.match(profile.resolution, /^\d+x\d+$/, `${name}: bad resolution format`);
    }
    if (profile.videoBitrate !== undefined) {
      assert.match(profile.videoBitrate, /^\d+k$/, `${name}: bad videoBitrate format`);
    }
    if (profile.audioBitrate !== undefined) {
      assert.match(profile.audioBitrate, /^\d+k$/, `${name}: bad audioBitrate format`);
    }
  }
});

test('podcast preset sets no video codec so audio-only outputs work', () => {
  // ffmpeg fails on explicit -c:v (even 'copy') when the target container
  // is audio-only (mp3/wav/flac/ogg/aac); omitting it lets ffmpeg drop the
  // video track automatically.
  assert.equal(TRANSCODE_PRESETS.podcast.videoCodec, undefined);
});

test('archive preset copies audio instead of re-encoding', () => {
  assert.equal(TRANSCODE_PRESETS.archive.audioCodec, 'copy');
});

test('TRANSCODE_PRESETS stays purely technical', () => {
  // The preset branch Object.assigns these straight into ffmpeg convert
  // options — display metadata must never leak into that object.
  for (const [name, profile] of Object.entries(TRANSCODE_PRESETS)) {
    for (const key of Object.keys(profile)) {
      assert.ok(TECHNICAL_KEYS.includes(key), `${name}: non-technical key '${key}' would leak into ffmpeg options`);
    }
  }
});

test('getPresetMetadata combines display info with technical config', () => {
  const metadata = getPresetMetadata();
  assert.equal(metadata.length, Object.keys(TRANSCODE_PRESETS).length);

  for (const meta of metadata) {
    const preset = TRANSCODE_PRESETS[meta.id];
    const info = PRESET_INFO[meta.id];

    assert.ok(info, `${meta.id} must have display info`);
    assert.equal(meta.displayName, info.displayName);
    assert.deepEqual(meta.useCases, info.useCases);
    assert.deepEqual(meta.supportedFormats, info.supportedFormats);
    assert.equal(meta.config.videoCodec, preset.videoCodec);
    assert.equal(meta.config.audioCodec, preset.audioCodec);
    assert.equal(meta.config.videoBitrate, preset.videoBitrate);

    // Advertised formats must be ones the convert route actually accepts
    for (const fmt of meta.supportedFormats) {
      assert.ok(ALLOWED_OUTPUT_FORMATS.includes(fmt), `${meta.id}: advertises format '${fmt}' the route rejects`);
    }
  }
});

test('getPreset returns merged preset for valid name', () => {
  const preset = getPreset('social-media');
  assert.ok(preset);
  assert.equal(preset.id, 'social-media');
  assert.equal(preset.displayName, 'Social Media Optimized');
  assert.deepEqual(preset.useCases, ['Instagram', 'TikTok', 'Facebook', 'Twitter']);
  assert.deepEqual(preset.supportedFormats, ['mp4', 'webm']);
  assert.equal(preset.config.videoCodec, 'libx264');
  assert.equal(preset.config.audioCodec, 'aac');
  assert.equal(preset.config.resolution, '1080x1920');
  assert.equal(preset.config.videoBitrate, '4000k');
  assert.equal(preset.config.audioBitrate, '192k');
});

test('getPreset returns null for invalid name', () => {
  assert.equal(getPreset('nonexistent'), null);
  assert.equal(getPreset(''), null);
  assert.equal(getPreset(null), null);
  assert.equal(getPreset('constructor'), null);
});

test('getPresetsByFormat returns presets supporting given format', () => {
  const mp4Presets = getPresetsByFormat('mp4');
  const ids = mp4Presets.map(p => p.id).sort();
  // social-media, archive, interview, music, gaming all support mp4
  assert.deepEqual(ids, ['archive', 'gaming', 'interview', 'music', 'social-media']);
});

test('getPresetsByFormat is case-insensitive', () => {
  const mp4Presets = getPresetsByFormat('MP4');
  assert.equal(mp4Presets.length, 5);
});

test('getPresetsByFormat returns empty for unsupported format', () => {
  assert.deepEqual(getPresetsByFormat('flv'), []);
  assert.deepEqual(getPresetsByFormat(''), []);
  assert.deepEqual(getPresetsByFormat(null), []);
});

test('getPresetsByUseCase returns presets matching use case', () => {
  const instagramPresets = getPresetsByUseCase('Instagram');
  assert.equal(instagramPresets.length, 1);
  assert.equal(instagramPresets[0].id, 'social-media');
});

test('getPresetsByUseCase is case-insensitive', () => {
  const spotifyPresets = getPresetsByUseCase('spotify');
  assert.equal(spotifyPresets.length, 1);
  assert.equal(spotifyPresets[0].id, 'podcast');
});

test('getPresetsByUseCase returns empty for no match', () => {
  assert.deepEqual(getPresetsByUseCase('VR'), []);
  assert.deepEqual(getPresetsByUseCase(''), []);
  assert.deepEqual(getPresetsByUseCase(null), []);
});

test('the presets route filters by format and use case, and serves one by name', async () => {
  const express = (await import('express')).default;
  const router = (await import('../../src/api/external/routes/transcode.js')).default;
  const server = express().use('/transcode', router).listen(0, '127.0.0.1');
  await new Promise(r => server.once('listening', r));
  const get = async (p) => { const r = await fetch(`http://127.0.0.1:${server.address().port}/transcode${p}`); return { status: r.status, body: await r.json() }; };
  try {
    assert.equal((await get('/presets')).body.presets.length, Object.keys(TRANSCODE_PRESETS).length);
    assert.deepEqual((await get('/presets?format=webm')).body.presets.map(p => p.id), getPresetsByFormat('webm').map(p => p.id));
    assert.deepEqual((await get('/presets?format=mp4&useCase=instagram')).body.presets.map(p => p.id), ['social-media']);
    assert.deepEqual((await get('/presets?format=flv')).body.presets, []);
    assert.deepEqual((await get('/presets?format[$ne]=x')).body.presets, []);
    assert.equal((await get('/presets/podcast')).body.preset.id, 'podcast');
    assert.equal((await get('/presets/constructor')).status, 404);
  } finally { server.close(); }
});
