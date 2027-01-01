import { readFileSync } from 'node:fs';
import { isIP } from 'node:net';
import { networkInterfaces } from 'node:os';

const invalid = () => Object.assign(new Error('Invalid confidential output configuration'), { code: 'INVALID_OUTPUT_GUARD_CONFIG' });
const privateV4 = (ip) => /^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/.test(ip);
// Loopback and wildcard addresses identify a local socket on every machine.
// Explicit operator-supplied protected values still take precedence.
const genericSocketAddress = (host) => /^127\./.test(host) || ['0.0.0.0', '::1', '::'].includes(host);
const SECRET_ENV = /(?:^|_)(?:TOKEN|API_KEY|SECRET|PASSWORD|API_HASH|SIGNING_KEY|PRIVATE_KEY)$/;

/** Credentials stay in the trusted bot process; none are added to model instructions. */
export function outputGuardConfiguration({ env = process.env, interfaces = networkInterfaces, read = readFileSync } = {}) {
  let stored = {};
  if (env.TELEGRAM_OUTPUT_GUARD_CONFIG) {
    try {
      const bytes = read(env.TELEGRAM_OUTPUT_GUARD_CONFIG);
      if (bytes.length > 1024 * 1024) throw invalid();
      stored = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    } catch { throw invalid(); }
    if (!stored || typeof stored !== 'object' || Array.isArray(stored)
      || Object.keys(stored).some(key => !['secrets', 'addresses', 'privateNetworks'].includes(key))) throw invalid();
  }
  for (const key of ['secrets', 'addresses', 'privateNetworks']) {
    if (stored[key] !== undefined && (!Array.isArray(stored[key]) || stored[key].length > 512
      || stored[key].some(value => typeof value !== 'string' || !value || value.length > 4096))) throw invalid();
  }
  const secrets = new Set(stored.secrets || []);
  const addresses = new Set(stored.addresses || []);
  const privateNetworks = new Set(stored.privateNetworks || []);
  for (const [key, value] of Object.entries(env)) {
    if (SECRET_ENV.test(key) && typeof value === 'string' && value.length >= 8 && value.length <= 4096) secrets.add(value);
  }
  for (const key of ['TELEGRAM_LLM_BASE_URL', 'TELEGRAM_API_ROOT']) {
    try {
      const url = new URL(env[key]), host = url.hostname.replace(/^\[|\]$/g, '');
      if (isIP(host)) {
        if (!genericSocketAddress(host)) addresses.add(host);
      }
      else if (host !== 'localhost') { secrets.add(host); secrets.add(url.origin); }
    } catch {}
  }
  for (const list of Object.values(interfaces())) for (const entry of list || []) {
    if (typeof entry.address !== 'string' || !isIP(entry.address) || entry.internal || genericSocketAddress(entry.address)) continue;
    addresses.add(entry.address);
    if (privateV4(entry.address) && typeof entry.cidr === 'string') privateNetworks.add(entry.cidr);
  }
  if ([...addresses].some(value => !isIP(value))) throw invalid();
  if ([...privateNetworks].some(value => !/^\d+\.\d+\.\d+\.\d+\/(?:[89]|[12]\d|3[0-2])$/.test(value) || !privateV4(value.split('/')[0]))) throw invalid();
  return Object.freeze({ secrets: [...secrets], addresses: [...addresses], privateNetworks: [...privateNetworks] });
}
