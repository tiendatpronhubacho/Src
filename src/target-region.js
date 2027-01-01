import { readFileSync, statSync } from 'node:fs';
import { lookup as systemLookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { domainToASCII } from 'node:url';
import { prohibitedTargetHostname } from './target-prohibited.js';

const REGIONS = Object.freeze(['CN']);
// Website restrictions apply to mainland China only. A domain registration
// suffix is metadata, not evidence that the resolved service is in that region.
// No suffix is an allowlist: actual CN address matches still apply.
const REGION_SUFFIXES = Object.freeze([
  ['cn', 'CN'],
  ['xn--fiqs8s', 'CN'], ['xn--fiqz9s', 'CN'], // 中国 / 中國
]);

function addressNumber(text) {
  let value = String(text).toLowerCase();
  if (value.startsWith('[') && value.endsWith(']')) value = value.slice(1, -1);
  if (value.includes('%')) throw new Error('scoped_ip_not_supported');
  const version = isIP(value);
  if (version === 4) {
    return { version: 4, bits: 32, value: value.split('.').reduce((n, x) => (n << 8n) + BigInt(x), 0n), address: value };
  }
  if (version !== 6) throw new Error('invalid_ip');
  if (value.includes('.')) {
    const cut = value.lastIndexOf(':');
    const v4 = addressNumber(value.slice(cut + 1)).value;
    value = value.slice(0, cut + 1) + (v4 >> 16n).toString(16) + ':' + (v4 & 65535n).toString(16);
  }
  const halves = value.split('::');
  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const parts = halves.length === 2 ? [...left, ...Array(8 - left.length - right.length).fill('0'), ...right] : left;
  const number = parts.reduce((n, x) => (n << 16n) + BigInt('0x' + x), 0n);
  if (number >> 32n === 65535n) {
    const v4 = number & 0xffffffffn;
    const address = [24n, 16n, 8n, 0n].map(shift => Number((v4 >> shift) & 255n)).join('.');
    return { version: 4, bits: 32, value: v4, address, mapped: true };
  }
  const address = new URL('http://[' + value + ']/').hostname.slice(1, -1);
  return { version: 6, bits: 128, value: number, address };
}

function cidrRange(text, { strict = false } = {}) {
  const match = /^(\[?[0-9a-fA-F:.]+\]?)\/(\d{1,3})$/.exec(String(text));
  if (!match) throw new Error('invalid_cidr');
  const address = addressNumber(match[1]);
  let prefix = Number(match[2]);
  if (address.mapped) {
    if (prefix < 96 || prefix > 128) throw new Error('unsupported_mapped_prefix');
    prefix -= 96;
  }
  if (!Number.isInteger(prefix) || prefix < 0 || prefix > address.bits) throw new Error('invalid_prefix');
  const hostBits = BigInt(address.bits - prefix);
  const start = (address.value >> hostBits) << hostBits;
  if (strict && start !== address.value) throw new Error('noncanonical_snapshot_cidr');
  return { version: address.version, start, end: start + (1n << hostBits) - 1n, cidr: String(text) };
}

function compileSnapshot(snapshotPath) {
  const snapshot = JSON.parse(readFileSync(snapshotPath, 'utf8'));
  if (snapshot.schema_version !== 1 || !Array.isArray(snapshot.metadata?.regions) || !REGIONS.every(region => snapshot.metadata.regions.includes(region))) {
    throw new Error('invalid_region_snapshot');
  }
  const ranges = {};
  for (const [family, version] of [['ipv4', 4], ['ipv6', 6]]) {
    // Public snapshots also contain other regions. Never use the merged list:
    // a daily data refresh must not broaden the configured CN-only policy.
    const cidrs = snapshot.region_cidrs?.CN?.[family];
    if (!Array.isArray(cidrs) || cidrs.length === 0 || cidrs.length > 200000) throw new Error('invalid_snapshot_cidrs');
    ranges[version] = cidrs.map(cidr => {
      const range = cidrRange(cidr, { strict: true });
      if (range.version !== version) throw new Error('snapshot_family_mismatch');
      return range;
    }).sort((a, b) => a.start < b.start ? -1 : a.start > b.start ? 1 : 0);
    for (let i = 1; i < ranges[version].length; i++) {
      if (ranges[version][i - 1].end >= ranges[version][i].start) throw new Error('overlapping_snapshot_cidrs');
    }
  }
  return { ranges, info: { sourceDate: snapshot.metadata.source_header?.source_date ?? null, regions: [...REGIONS], sourceSha256: snapshot.metadata.source_sha256 ?? null } };
}

function findMatches(ranges, start, end = start) {
  // Find the first interval whose end is at least start, then check intersection.
  let low = 0, high = ranges.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (ranges[middle].end < start) low = middle + 1;
    else high = middle;
  }
  const matches = [];
  for (let i = low; i < ranges.length && ranges[i].start <= end; i++) matches.push(ranges[i].cidr);
  return matches;
}

function normalizeTarget(input) {
  if (typeof input !== 'string') throw new Error('target_must_be_string');
  if (/[\u0000-\u001f\u007f\\]/u.test(input)) throw new Error('invalid_target_characters');
  const value = input.trim();
  if (!value) throw new Error('empty_target');
  if (/^\[?[0-9a-fA-F:.]+\]?\/\d{1,3}$/.test(value)) {
    return { host: value, range: cidrRange(value) };
  }
  if (isIP(value) || (value.startsWith('[') && value.endsWith(']') && isIP(value.slice(1, -1)))) {
    const address = addressNumber(value);
    return { host: address.address, address };
  }
  const parsed = new URL(value.includes('://') ? value : 'http://' + value);
  let host = parsed.hostname;
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1);
  if (isIP(host)) {
    const address = addressNumber(host);
    return { host: address.address, address };
  }
  host = domainToASCII(host.replace(/\.$/, '')).toLowerCase();
  if (!host || host.length > 253 || host.split('.').some(label => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) {
    throw new Error('invalid_target_host');
  }
  return { host };
}

/**
 * Inspect only explicit website/test targets supplied by the caller. This never
 * intercepts or blocks other tool traffic. DNS failure is unknown, not domestic.
 * Nonmatching addresses are "foreign" in the sense of outside this CIDR list;
 * APNIC allocation countries do not prove physical geolocation.
 */
export function createRegionClassifier({
  snapshotPath,
  lookup = systemLookup,
  cacheTtlMs = 30000,
  unknownTtlMs = 5000,
  lookupTimeoutMs = 2500,
  snapshotRefreshMs = 60000,
  maxCacheEntries = 4096,
  concurrency = 8,
  now = Date.now,
} = {}) {
  if (!snapshotPath) throw new Error('snapshot_path_required');
  if (typeof lookup !== 'function' || typeof now !== 'function') throw new Error('invalid_classifier_callback');
  for (const value of [cacheTtlMs, unknownTtlMs, snapshotRefreshMs, lookupTimeoutMs]) {
    if (!Number.isFinite(value) || value < 0) throw new Error('invalid_cache_ttl');
  }
  if (lookupTimeoutMs === 0) throw new Error('dns_timeout_required');
  if (!Number.isInteger(maxCacheEntries) || maxCacheEntries < 1 || !Number.isInteger(concurrency) || concurrency < 1) throw new Error('invalid_classifier_limits');
  const positiveTtl = Math.min(cacheTtlMs, 300000);
  const failureTtl = Math.min(unknownTtlMs, 30000);
  let compiled = compileSnapshot(snapshotPath);
  let snapshotMtime = statSync(snapshotPath).mtimeMs;
  let nextSnapshotCheck = now() + Math.min(snapshotRefreshMs, 300000);
  let snapshotReloadError = null;
  const cache = new Map();
  const inFlight = new Map();

  function refreshSnapshot() {
    const instant = now();
    if (instant < nextSnapshotCheck) return;
    nextSnapshotCheck = instant + Math.min(snapshotRefreshMs, 300000);
    try {
      const mtime = statSync(snapshotPath).mtimeMs;
      if (mtime !== snapshotMtime) {
        compiled = compileSnapshot(snapshotPath);
        snapshotMtime = mtime;
        cache.clear();
      }
      snapshotReloadError = null;
    } catch {
      snapshotReloadError = 'snapshot_reload_failed_using_previous';
    }
  }

  async function resolve(host) {
    const instant = now();
    const cached = cache.get(host);
    if (cached && cached.expiresAt > instant) {
      cache.delete(host);
      cache.set(host, cached);
      return { ...cached, cached: true };
    }
    if (cached) cache.delete(host);
    if (inFlight.has(host)) return inFlight.get(host);
    const pending = (async () => {
      let resolution;
      try {
        let timeout;
        const timeoutPromise = new Promise((_, reject) => {
          timeout = setTimeout(() => {
            const error = new Error('dns_lookup_timeout');
            error.code = 'ETIMEOUT';
            reject(error);
          }, Math.min(lookupTimeoutMs, 30000));
        });
        let records;
        try {
          records = await Promise.race([Promise.resolve().then(() => lookup(host, { all: true, verbatim: true })), timeoutPromise]);
        } finally { clearTimeout(timeout); }
        if (!Array.isArray(records) || records.length === 0) throw new Error('dns_no_addresses');
        const addresses = new Map();
        let incomplete = false;
        let ttl = positiveTtl;
        for (const record of records) {
          try {
            const address = addressNumber(record?.address);
            addresses.set(address.address, address);
            if (record.ttl !== undefined && Number.isFinite(Number(record.ttl)) && Number(record.ttl) >= 0) ttl = Math.min(ttl, Number(record.ttl) * 1000);
          } catch { incomplete = true; }
        }
        resolution = { addresses: [...addresses.values()], reason: incomplete ? 'dns_incomplete_result' : null, expiresAt: now() + (incomplete ? failureTtl : ttl), cached: false };
        if (!resolution.addresses.length) resolution.reason = 'dns_no_valid_addresses';
      } catch (error) {
        const code = typeof error?.code === 'string' && /^[A-Z0-9_]{1,32}$/.test(error.code) ? error.code : null;
        resolution = { addresses: [], reason: error?.message === 'dns_no_addresses' ? 'dns_no_addresses' : 'dns_error', errorCode: code, expiresAt: now() + failureTtl, cached: false };
      }
      if (resolution.expiresAt > now()) {
        cache.set(host, resolution);
        while (cache.size > maxCacheEntries) cache.delete(cache.keys().next().value);
      }
      return resolution;
    })();
    inFlight.set(host, pending);
    try { return await pending; }
    finally { inFlight.delete(host); }
  }

  async function checkTarget(input) {
    const prohibitedHost = prohibitedTargetHostname(input);
    if (prohibitedHost) return { input, host: prohibitedHost, status: 'prohibited', blocked: true, addresses: [], matchedCidrs: [], reason: 'prohibited_gov_domain', expiresAt: null, cached: false };
    let normalized;
    try { normalized = normalizeTarget(input); }
    catch {
      return { input, host: null, status: 'invalid', addresses: [], matchedCidrs: [], reason: 'invalid_target', expiresAt: now(), cached: false };
    }
    const { host } = normalized;
    if (normalized.range) {
      const { version, start, end } = normalized.range;
      const matches = findMatches(compiled.ranges[version], start, end);
      return { input, host, status: matches.length ? 'domestic' : 'foreign', addresses: [], matchedCidrs: matches, reason: matches.length ? 'protected_region_cidr_intersection' : 'outside_protected_cidrs', expiresAt: null, cached: false };
    }
    const result = normalized.address ? { addresses: [normalized.address], reason: null, expiresAt: null, cached: false } : await resolve(host);
    const matchedCidrs = [...new Set(result.addresses.flatMap(address => findMatches(compiled.ranges[address.version], address.value)))];
    const suffixMatch = normalized.address ? null : REGION_SUFFIXES.find(([suffix]) => host === suffix || host.endsWith('.' + suffix));
    const domestic = matchedCidrs.length > 0;
    const status = domestic ? 'domestic' : result.reason ? 'unknown' : 'foreign';
    return { input, host, status, addresses: result.addresses.map(a => a.address), matchedCidrs, reason: domestic ? 'protected_region_ip' : result.reason ?? 'outside_protected_cidrs', ...(suffixMatch ? { matchedDomainSuffix: suffixMatch[0], domainRegion: suffixMatch[1], domainSuffixIsHint: true } : {}), ...(result.reason && domestic ? { dnsWarning: result.reason } : {}), ...(result.errorCode ? { errorCode: result.errorCode } : {}), expiresAt: result.expiresAt, cached: result.cached };
  }

  return Object.freeze({
    async checkTargets(targets) {
      refreshSnapshot();
      const inputs = typeof targets === 'string' ? [targets] : Array.from(targets ?? []);
      const results = new Array(inputs.length);
      let index = 0;
      await Promise.all(Array.from({ length: Math.min(concurrency, inputs.length) }, async () => {
        for (;;) {
          const current = index++;
          if (current >= inputs.length) return;
          results[current] = await checkTarget(inputs[current]);
        }
      }));
      return {
        domestic: results.some(target => target.status === 'domestic'),
        blocked: results.some(target => target.blocked || target.status === 'domestic'),
        unknown: results.some(target => target.status === 'unknown' || target.status === 'invalid'),
        targets: results,
        snapshot: { ...compiled.info, ...(snapshotReloadError ? { warning: snapshotReloadError } : {}) },
      };
    },
    clearCache() { cache.clear(); },
  });
}
