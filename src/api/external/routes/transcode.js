import { Router } from 'express';
import crypto from 'crypto';
import path from 'path';
import fs from 'fs/promises';
import { externalAuthMiddleware } from '../middleware/externalAuth.js';
import { paymentMiddleware } from '../middleware/payment.js';
import { hybridAuth } from '../middleware/hybridAuth.js';
import { upload, validateMagicBytes, scanWithVirusTotal } from '../middleware/fileUpload.js';
import { generateDownloadToken } from '../services/downloadTokenService.js';
import { logger } from '../../../utils/logger.js';
import { safeJsonParse, validateJsonSchema } from '../../../utils/jsonUtils.js';
import { TRANSCODE_PRESETS, getPreset, getPresetMetadata, getPresetsByFormat, getPresetsByUseCase } from './transcodePresets.js';

const router = Router();

// Free discovery endpoint: preset ids, display info and technical config.
// ?format=mp4 and ?useCase=Instagram narrow the list; both given means both must match.
router.get('/presets', (req, res) => {
  const { format, useCase } = req.query;
  let presets = getPresetMetadata();
  if (format !== undefined) {
    const ids = new Set(getPresetsByFormat(format).map(p => p.id));
    presets = presets.filter(p => ids.has(p.id));
  }
  if (useCase !== undefined) {
    const ids = new Set(getPresetsByUseCase(useCase).map(p => p.id));
    presets = presets.filter(p => ids.has(p.id));
  }
  res.json({ success: true, presets });
});

router.get('/presets/:name', (req, res) => {
  const preset = getPreset(req.params.name);
  if (!preset) {
    return res.status(404).json({ success: false, error: `Unknown preset. Available: ${Object.keys(TRANSCODE_PRESETS).join(', ')}` });
  }
  res.json({ success: true, preset });
});

const ALLOWED_OUTPUT_FORMATS = ['mp4', 'mp3', 'wav', 'webm', 'mkv', 'avi', 'flac', 'ogg', 'aac'];

const ALLOWED_VIDEO_CODECS = ['libx264', 'libx265', 'libvpx', 'libvpx-vp9', 'copy'];
const ALLOWED_AUDIO_CODECS = ['aac', 'libmp3lame', 'libvorbis', 'libopus', 'flac', 'copy'];

const CUSTOM_PROFILE_SCHEMA = {
  required: ['videoCodec', 'audioCodec'],
  properties: {
    videoCodec: { type: 'string' },
    audioCodec: { type: 'string' },
    resolution: { type: 'string' },
    videoBitrate: { type: 'string' },
    audioBitrate: { type: 'string' }
  }
};

router.post('/convert',
  ...hybridAuth('media-transcode', 20),
  upload.single('file'),
  validateMagicBytes,
  scanWithVirusTotal,
  async (req, res) => {
    const { targetFormat, quality, customProfile, extractMetadata, preset } = req.body;

    if (!targetFormat || !ALLOWED_OUTPUT_FORMATS.includes(targetFormat)) {
      return res.status(400).json({
        success: false,
        error: `targetFormat required. Allowed: ${ALLOWED_OUTPUT_FORMATS.join(', ')}`
      });
    }

    if (preset && customProfile) {
      return res.status(400).json({
        success: false,
        error: 'preset and customProfile are mutually exclusive — send one or the other'
      });
    }

    if (preset && !TRANSCODE_PRESETS[preset]) {
      return res.status(400).json({
        success: false,
        error: `Invalid preset. Allowed: ${Object.keys(TRANSCODE_PRESETS).join(', ')}`
      });
    }

    try {
      const ffmpeg = req.app.locals.agent?.apiManager?.apis?.get('ffmpeg');
      if (!ffmpeg) {
        return res.status(503).json({ success: false, error: 'Transcode service not available' });
      }

      const outputName = `${crypto.randomBytes(16).toString('hex')}.${targetFormat}`;
      const outputPath = path.resolve('data/external-uploads', outputName);

      const options = {};

      // Extract metadata if requested (ffprobe via the ffmpeg plugin's 'info' action)
      let metadata = null;
      if (extractMetadata) {
        const metadataResult = await ffmpeg.execute({
          action: 'info',
          file: req.file.path
        });

        if (metadataResult && metadataResult.success) {
          const { success, ...info } = metadataResult;
          metadata = info;
        } else {
          logger.warn('Failed to extract metadata:', metadataResult && metadataResult.error);
        }
      }

      if (preset) {
        Object.assign(options, TRANSCODE_PRESETS[preset]);
      } else if (customProfile) {
        // Parse custom profile (may arrive as JSON string from multipart form)
        const profile = typeof customProfile === 'string' ? safeJsonParse(customProfile) : customProfile;
        if (!profile) {
          return res.status(400).json({ success: false, error: 'Invalid customProfile JSON' });
        }

        const errors = validateJsonSchema(profile, CUSTOM_PROFILE_SCHEMA);
        if (errors.length > 0) {
          return res.status(400).json({
            success: false,
            error: `Invalid custom profile: ${errors.map(e => e.message).join(', ')}`
          });
        }

        // Validate codec values against allowlists
        if (!ALLOWED_VIDEO_CODECS.includes(profile.videoCodec)) {
          return res.status(400).json({ success: false, error: `Invalid videoCodec. Allowed: ${ALLOWED_VIDEO_CODECS.join(', ')}` });
        }
        if (!ALLOWED_AUDIO_CODECS.includes(profile.audioCodec)) {
          return res.status(400).json({ success: false, error: `Invalid audioCodec. Allowed: ${ALLOWED_AUDIO_CODECS.join(', ')}` });
        }

        // Validate format patterns
        if (profile.resolution && !/^\d+x\d+$/.test(profile.resolution)) {
          return res.status(400).json({ success: false, error: 'resolution must be in format WIDTHxHEIGHT (e.g., 1920x1080)' });
        }
        if (profile.videoBitrate && !/^\d+k$/.test(profile.videoBitrate)) {
          return res.status(400).json({ success: false, error: 'videoBitrate must be in format NUMBERk (e.g., 5000k)' });
        }
        if (profile.audioBitrate && !/^\d+k$/.test(profile.audioBitrate)) {
          return res.status(400).json({ success: false, error: 'audioBitrate must be in format NUMBERk (e.g., 320k)' });
        }

        options.videoCodec = profile.videoCodec;
        options.audioCodec = profile.audioCodec;
        if (profile.resolution) options.resolution = profile.resolution;
        if (profile.videoBitrate) options.videoBitrate = profile.videoBitrate;
        if (profile.audioBitrate) options.audioBitrate = profile.audioBitrate;
      } else if (quality === 'high') {
        options.videoBitrate = '5000k';
        options.audioBitrate = '320k';
      } else if (quality === 'low') {
        options.videoBitrate = '1000k';
        options.audioBitrate = '128k';
      }

      const result = await ffmpeg.execute({
        action: 'convert',
        input: req.file.path,
        output: outputPath,
        format: targetFormat,
        options
      });

      if (!result.success) {
        return res.status(500).json({ success: false, error: result.error || 'Transcoding failed' });
      }

      const token = generateDownloadToken({
        filePath: result.output || outputPath,
        filename: `transcoded.${targetFormat}`,
        agentId: req.externalAgentId,
        maxDownloads: 3,
        expiresInMinutes: 120
      });

      const response = {
        success: true,
        downloadUrl: `/api/external/download/${token}`,
        filename: `transcoded.${targetFormat}`,
        tokenExpires: '120 minutes',
        maxDownloads: 3
      };

      // Include metadata in response if extracted
      if (metadata) {
        response.metadata = metadata;
      }

      res.json(response);
    } catch (error) {
      logger.error('Transcode failed:', error);
      res.status(500).json({ success: false, error: 'Transcoding failed' });
    }
  }
);

/**
 * POST /probe
 * A media file's details (container, duration, size, bitrate, video and audio codecs) without converting it, read
 * with ffprobe through the ffmpeg plugin's 'info' action. 5 credits, credits only: there is no on-chain service
 * entry for it. Every failure answers `targetError: true`, so the credits come back; the upload is deleted after.
 * Not published on the gateway yet: it needs a route and a catalog line there first.
 */
router.post('/probe',
  ...hybridAuth('media-probe', 5, { policy: 'credit-only' }),
  upload.single('file'),
  validateMagicBytes,
  scanWithVirusTotal,
  async (req, res) => {
    const fail = (status, error) => res.status(status).json({ success: false, error, targetError: true });
    try {
      if (!req.file?.path) return fail(400, 'A media file is required (multipart field "file")');
      const ffmpeg = req.app.locals.agent?.apiManager?.apis?.get('ffmpeg');
      if (!ffmpeg) return fail(503, 'Probe service not available');

      const result = await ffmpeg.execute({ action: 'info', file: req.file.path });
      // The plugin answers { success, result: text, data: { format, duration, size, bitrate, video?, audio? } }.
      if (!result?.success || !result.data) return fail(502, 'The file could not be read as media');

      res.json({ success: true, metadata: result.data });
    } catch (error) {
      logger.error('Probe failed:', error);
      fail(500, 'Probe failed');
    } finally {
      if (req.file?.path) fs.unlink(req.file.path).catch(() => {});
    }
  }
);

export default router;
