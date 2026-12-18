import path from 'path';
import { logger } from '../../utils/logger.js';
import { getServerHost } from '../../utils/paths.js';

/** Telegram bots can send files up to this size; anything larger goes out as links. */
export const TELEGRAM_SEND_LIMIT_MB = 50;

/**
 * Links to a file on this server: a gateway link (works from anywhere, expires) and a LAN link when the file is
 * under downloads/. Used when a file is too large to send through Telegram.
 */
export async function buildDownloadLinks(agent, filePath, filename) {
  const lines = [];
  try {
    const { generateDownloadToken } = await import('../../api/external/services/downloadTokenService.js');
    let agentId = agent?.gatewayClient?.agentId;
    if (!agentId) {
      const { Agent } = await import('../../models/Agent.js');
      const doc = await Agent.findOne({ name: process.env.AGENT_NAME || 'LANAgent' }).select('erc8004').lean();
      agentId = doc?.erc8004?.agentId;
    }
    if (agentId) {
      const token = generateDownloadToken({ filePath, filename, agentId, maxDownloads: 5, expiresInMinutes: 120 });
      const base = (process.env.GATEWAY_URL || 'https://api.lanagent.net').replace(/\/+$/, '');
      lines.push(`🌐 ${base}/download/${agentId}/${token}`);
    }
  } catch (linkErr) {
    logger.warn(`Could not build gateway download link: ${linkErr.message}`);
  }
  try {
    const downloadsDir = path.join(process.cwd(), 'downloads');
    if (filePath.startsWith(downloadsDir)) {
      const rel = filePath.slice(downloadsDir.length).replace(/^\//, '');
      lines.push(`🏠 http://${getServerHost()}:${process.env.AGENT_PORT || 3000}/downloads/${encodeURI(rel)}`);
    }
  } catch { /* the LAN link is optional */ }
  return lines;
}

/** The message that carries the links for a file too large to send. */
export async function downloadLinksText(agent, filePath, filename, sizeMB) {
  const links = await buildDownloadLinks(agent, filePath, filename);
  const safeFilename = (filename || path.basename(filePath)).replace(/_/g, ' ');
  const sizeStr = sizeMB ? ` (${sizeMB >= 1024 ? `${(sizeMB / 1024).toFixed(1)}GB` : `${sizeMB.toFixed(1)}MB`})` : '';
  const body = links.length ? links.join('\n') : `📂 Saved on the server at:\n${filePath}`;
  return `✅ Downloaded "${safeFilename}"${sizeStr}.\nToo large to send inline via Telegram — download it here (the 🌐 link expires in 2h; the 🏠 link works on your home network until the file is cleaned up):\n\n${body}`;
}
