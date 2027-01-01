import { Agent as HttpAgent } from 'node:http';
import { posix } from 'node:path';

const CLOUD_FILE_BYTES = 20 * 1024 * 1024;
const LOCAL_FILE_BYTES = 2000 * 1024 * 1024;
const invalid = () => Object.assign(new Error('Invalid Telegram local API configuration'), { code: 'INVALID_TELEGRAM_API_CONFIG' });

/** Local Bot API credentials belong only to its service, never to user runtimes. */
export function telegramApiConfiguration(env = process.env) {
  const root = env.TELEGRAM_API_ROOT;
  const localFileRoot = env.TELEGRAM_LOCAL_FILE_ROOT;
  if (!root) {
    if (localFileRoot || env.TELEGRAM_FILE_MAX_BYTES || env.TELEGRAM_FILE_TRANSFER_TIMEOUT_MS) throw invalid();
    return Object.freeze({ local: false, telegrafOptions: {}, attachmentOptions: {}, gatewayOptions: {} });
  }
  let url;
  try { url = new URL(root); } catch { throw invalid(); }
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !url.port
      || url.username || url.password || url.search || url.hash || url.pathname !== '/') throw invalid();
  if (typeof localFileRoot !== 'string' || !posix.isAbsolute(localFileRoot) || posix.normalize(localFileRoot) !== localFileRoot
      || localFileRoot === '/' || /[\x00-\x1f\x7f\\]/u.test(localFileRoot)) throw invalid();
  const maxBytes = Number(env.TELEGRAM_FILE_MAX_BYTES || LOCAL_FILE_BYTES);
  const transferTimeoutMs = Number(env.TELEGRAM_FILE_TRANSFER_TIMEOUT_MS || 900000);
  if (!Number.isSafeInteger(maxBytes) || maxBytes < CLOUD_FILE_BYTES || maxBytes > LOCAL_FILE_BYTES
      || !Number.isSafeInteger(transferTimeoutMs) || transferTimeoutMs < 60000 || transferTimeoutMs > 1800000) throw invalid();
  return Object.freeze({
    local: true,
    telegrafOptions: { telegram: { apiRoot: url.origin, webhookReply: false, agent: new HttpAgent({ keepAlive: true, keepAliveMsecs: 60000, maxSockets: 256, maxFreeSockets: 64, scheduling: 'lifo' }) } },
    attachmentOptions: { maxBytes, localFileRoot, transferTimeoutMs },
    gatewayOptions: { maxFileBytes: maxBytes, transferTimeoutMs },
  });
}
