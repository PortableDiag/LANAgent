// Preset transcoding profiles for POST /api/external/transcode/convert —
// one-word alternatives to customProfile. Values must stay within the
// route's codec allowlists and format validators, since the preset branch
// bypasses customProfile validation (pinned by tests/unit/transcodePresets.test.js).
//
// podcast sets no videoCodec on purpose: audio-only targets (mp3/wav/…) can't
// carry a video stream, and an explicit -c:v (even 'copy') makes ffmpeg fail
// instead of dropping the video track. archive copies the source audio rather
// than re-encoding it — lossless-in, lossless-out.
export const TRANSCODE_PRESETS = {
  'social-media': {
    videoCodec: 'libx264',
    audioCodec: 'aac',
    resolution: '1080x1920',
    videoBitrate: '4000k',
    audioBitrate: '192k'
  },
  'podcast': {
    audioCodec: 'libmp3lame',
    audioBitrate: '128k'
  },
  'archive': {
    videoCodec: 'libx265',
    audioCodec: 'copy',
    videoBitrate: '8000k'
  },
  'interview': {
    videoCodec: 'libx264',
    audioCodec: 'aac',
    resolution: '1280x720',
    videoBitrate: '2500k',
    audioBitrate: '128k'
  },
  'music': {
    videoCodec: 'libx264',
    audioCodec: 'aac',
    resolution: '1920x1080',
    videoBitrate: '5000k',
    audioBitrate: '320k'
  },
  'gaming': {
    videoCodec: 'libx264',
    audioCodec: 'aac',
    resolution: '1920x1080',
    videoBitrate: '6000k',
    audioBitrate: '256k'
  }
};

// Display metadata for the presets above. Kept OUT of TRANSCODE_PRESETS:
// the preset branch Object.assigns those objects straight into ffmpeg convert
// options, so they must stay purely technical. supportedFormats must be a
// subset of the convert route's ALLOWED_OUTPUT_FORMATS.
export const PRESET_INFO = {
  'social-media': {
    displayName: 'Social Media Optimized',
    description: 'Optimized for social media platforms with high quality video and audio',
    useCases: ['Instagram', 'TikTok', 'Facebook', 'Twitter'],
    supportedFormats: ['mp4', 'webm']
  },
  'podcast': {
    displayName: 'Podcast Audio',
    description: 'High quality audio optimized for podcast distribution',
    useCases: ['Apple Podcasts', 'Spotify', 'Google Podcasts'],
    supportedFormats: ['mp3', 'wav']
  },
  'archive': {
    displayName: 'Archive Quality',
    description: 'Maximum quality preservation for long-term storage',
    useCases: ['Digital preservation', 'Master copies', 'Professional archiving'],
    supportedFormats: ['mp4', 'mkv']
  },
  'interview': {
    displayName: 'Interview',
    description: 'Optimized for talking head interviews with balanced quality and file size',
    useCases: ['YouTube interviews', 'Educational content', 'Corporate training'],
    supportedFormats: ['mp4', 'mkv']
  },
  'music': {
    displayName: 'Music Performance',
    description: 'High fidelity audio with good video quality for music content',
    useCases: ['Concert recordings', 'Music videos', 'Studio sessions'],
    supportedFormats: ['mp4', 'mkv']
  },
  'gaming': {
    displayName: 'Gaming',
    description: 'High bitrate video optimized for fast-paced gaming content',
    useCases: ['Game streaming', 'Let\'s plays', 'Esports broadcasts'],
    supportedFormats: ['mp4', 'mkv']
  }
};

/**
 * One preset by name: its display info merged with its technical config.
 * @param {string} name - The preset id (e.g. 'social-media')
 * @returns {Object|null} The merged preset, or null when there is none by that name
 */
export function getPreset(name) {
  // Own keys only: the name comes from the URL, and 'constructor' is not a preset.
  if (typeof name !== 'string' || !Object.hasOwn(TRANSCODE_PRESETS, name)) return null;
  const preset = TRANSCODE_PRESETS[name];
  const info = PRESET_INFO[name] || {};
  return {
    id: name,
    displayName: info.displayName || name,
    description: info.description || '',
    useCases: info.useCases || [],
    supportedFormats: info.supportedFormats || [],
    config: {
      videoCodec: preset.videoCodec,
      audioCodec: preset.audioCodec,
      resolution: preset.resolution,
      videoBitrate: preset.videoBitrate,
      audioBitrate: preset.audioBitrate
    }
  };
}

/**
 * Get structured metadata for all available transcoding presets
 * @returns {Array} Array of preset metadata objects
 */
export function getPresetMetadata() {
  return Object.keys(TRANSCODE_PRESETS).map(getPreset);
}

const listed = (list, wanted) => {
  const target = typeof wanted === 'string' ? wanted.trim().toLowerCase() : '';
  return Boolean(target) && list.some(item => item.toLowerCase() === target);
};

/**
 * The presets that support an output format (case-insensitive).
 * @param {string} format - e.g. 'mp4'
 * @returns {Array} Merged presets, [] when none match
 */
export function getPresetsByFormat(format) {
  return getPresetMetadata().filter(p => listed(p.supportedFormats, format));
}

/**
 * The presets listed for a use case (case-insensitive, whole name).
 * @param {string} useCase - e.g. 'Instagram'
 * @returns {Array} Merged presets, [] when none match
 */
export function getPresetsByUseCase(useCase) {
  return getPresetMetadata().filter(p => listed(p.useCases, useCase));
}
