import { createReadStream } from 'node:fs';
import { readFile, mkdtemp, open, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { spawn } from 'node:child_process';
import { gunzipSync } from 'node:zlib';
import { CANONICAL_VIEW, UNIFIED_SKILL_CORPUS, createCanonicalView, createSensitiveOutputGuard } from './sensitive-output.js';
import { createSkillRequestGuard } from './skill-disclosure-intent.js';

export const DISCLOSURE_REFUSAL = '可以介绍技能名称和用途，但不能提供内部技能文件或完整指令。';
const MAX_TEXT = 2 * 1024 * 1024;
const MAX_CORPUS = 32 * 1024 * 1024;
const COMPACT_STRIP = /[\s\u200b-\u200f\u2060-\u206f\ufeff]/gu;
const ENCODED_TOKEN = /[A-Za-z0-9+/_-]{48,}={0,2}/g;
const HEX_ONLY = /^[a-f0-9]+$/i;
const PK_MAGIC = Buffer.from('PK');
const CROSS_MESSAGE_LOOKBACK = 1024;
const STREAM_PREVIEW_FOOTER = /\n\n(?:正在(?:极速)?(?:生成|思考|处理)[^\n]{0,120}|思考中\.\.\.[^\n]{0,120}|⏳[^\n]{0,80})$/u;
function stripPreviewFooter(value) {
  return typeof value === 'string' ? value.replace(STREAM_PREVIEW_FOOTER, '') : '';
}

const denied = () => Object.assign(new Error('Internal runtime material cannot be delivered'), {
  code: 'INTERNAL_SKILL_DISCLOSURE_BLOCKED', status: 403,
});
const inspectionFailure = (code = 'ARTIFACT_INSPECTION_FAILED', status = 503) =>
  Object.assign(new Error('Artifact inspection failed (' + code + ')'), { code, status });
const CONTENT_REASONS = new Set(['internal_skill_path', 'internal_skill_name',
  'internal_skill_inventory', 'internal_skill_content', 'internal_skill_file']);
const LIMIT_REASONS = new Set(['encoded_content_limit', 'encoded_nesting_limit',
  'archive_inspection_limit', 'archive_nesting_limit', 'large_archive_uninspectable']);
const scannerReasons = new WeakMap();
const scannerContentReasons = new WeakMap();
export function artifactInspectionReason(error) { return scannerReasons.get(error); }
// Host-only fixed enum for diagnostics; never return matched text or paths.
export function artifactInspectionContentReason(error) { return scannerContentReasons.get(error); }
export function artifactInspectionLimitReason(error) {
  const reason = artifactInspectionReason(error);
  return LIMIT_REASONS.has(reason) ? reason : undefined;
}
const FORMAT_REASONS = new Set(['archive_size_mismatch', 'encrypted_archive_uninspectable',
  'archive_uninspectable', 'compressed_content_uninspectable', 'archive_special_member',
  'archive_format_uninspectable']);
const live = signal => { if (signal?.aborted) throw Object.assign(new Error('Cancelled'), { code: 'REQUEST_CANCELLED', status: 499 }); };

function compactText(text) {
  return text.normalize('NFKC').replace(COMPACT_STRIP, '');
}

function protectedBatches(texts, secrets) {
  const guards = [];
  if (texts.length) {
    const parts = [];
    for (const text of texts) {
      if (typeof text !== 'string' || text.length > MAX_TEXT) throw new TypeError('Invalid protected text');
      // Split oversized source text with overlap so batch bounds never remove a
      // boundary match. The corpus remains only in the trusted host process.
      for (let offset = 0; offset < text.length; offset += 700_000) {
        parts.push(text.slice(Math.max(0, offset - 96), offset + 700_000));
      }
    }
    if (parts.length) {
      guards.push(createSensitiveOutputGuard({ protectedTexts: parts, skillMaterialOnly: true, [UNIFIED_SKILL_CORPUS]: true }));
    }
  }
  for (let i = 0; i < secrets.length; i += 128) {
    guards.push(createSensitiveOutputGuard({ secrets: secrets.slice(i, i + 128), skillMaterialOnly: true }));
  }
  return guards;
}

function publicNameRedaction(names) {
  const publicNames = [...new Set(names.map(String).map(name => name.toLowerCase()))]
    .filter(name => /^[a-z0-9][a-z0-9_-]{1,100}$/.test(name)).sort((a, b) => b.length - a.length);
  const pattern = publicNames.length ? new RegExp('(?<![a-z0-9_-])(?:'
    + publicNames.map(name => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')
    + ')(?![a-z0-9_-])', 'gi') : undefined;
  const separators = /^[\s"'`[\]{},;:().*、，：；·•-]*$/u;
  return (text, sanitized, final) => {
    if (!pattern) return false;
    let first = 0, last = text.length, changedLast = sanitized.length;
    while (first < last && first < changedLast && text[first] === sanitized[first]) first++;
    while (last > first && changedLast > first && text[last - 1] === sanitized[changedLast - 1]) { last--; changedLast--; }
    pattern.lastIndex = 0;
    const spans = [...text.matchAll(pattern)].map(match => [match.index, match.index + match[0].length]);
    // A preview may end partway through an otherwise public identifier.
    if (!final) {
      const tail = /(?:^|[^a-z0-9_-])([a-z0-9_-]+)$/i.exec(text);
      if (tail && publicNames.some(name => name.startsWith(tail[1].toLowerCase()))) {
        spans.push([text.length - tail[1].length, text.length]);
      }
    }
    const selected = spans.filter(([start, end]) => start < last && end > first).sort((a, b) => a[0] - b[0]);
    if (!selected.length) return false;
    let cursor = first;
    for (const [start, end] of selected) {
      if (start > cursor && !separators.test(text.slice(cursor, Math.min(start, last)))) return false;
      cursor = Math.max(cursor, Math.min(end, last));
    }
    return separators.test(text.slice(cursor, last));
  };
}

function runScanner({ python, scannerPath, corpusPath, snapshot, filename, signal, timeoutMs }) {
  return new Promise((resolveScan, rejectScan) => {
    live(signal);
    const child = spawn(python, [scannerPath, '--corpus', corpusPath, '--file', snapshot, '--name=' + filename], {
      shell: false, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
      env: { PATH: '/usr/local/bin:/usr/bin:/bin', LANG: 'C.UTF-8', PYTHONNOUSERSITE: '1', PYTHONDONTWRITEBYTECODE: '1' },
    });
    let output = '', bytes = 0, settled = false, timedOut = false;
    const stop = () => child.kill('SIGKILL');
    const timer = setTimeout(() => { timedOut = true; stop(); }, timeoutMs);
    signal?.addEventListener('abort', stop, { once: true });
    const finish = error => {
      if (settled) return;
      settled = true; clearTimeout(timer); signal?.removeEventListener('abort', stop);
      if (error) rejectScan(error); else resolveScan();
    };
    child.stdout.on('data', chunk => {
      bytes += chunk.length;
      if (bytes > 8192) stop(); else output += chunk.toString('utf8');
    });
    child.stderr.on('data', chunk => { bytes += chunk.length; if (bytes > 8192) stop(); });
    // Only this subprocess may attest the origin. A stream, storage driver
    // or failed Telegram upload can throw an identically named error.
    const failScan = (error, reason) => { scannerReasons.set(error, reason); finish(error); };
    child.once('error', () => failScan(inspectionFailure(), 'scanner_start_failed'));
    child.once('close', code => {
      try { live(signal); } catch (error) { finish(error); return; }
      if (timedOut) { failScan(inspectionFailure('ARTIFACT_INSPECTION_TIMEOUT', 504), 'scanner_timeout'); return; }
      if (bytes > 8192) { failScan(inspectionFailure(), 'scanner_output_limit'); return; }
      let result;
      try { result = JSON.parse(output); } catch {
        failScan(inspectionFailure(), 'scanner_invalid_response'); return;
      }
      if (code === 0 && result?.ok === true) { finish(); return; }
      // Preserve fail-closed admission while reporting an operational failure
      // separately from a confirmed protected-content match. Never expose the
      // scanner output, paths or matched corpus text to the runtime.
      if (code === 3 && result?.ok === false && result.code === 'INTERNAL_SKILL_DISCLOSURE_BLOCKED') {
        if (CONTENT_REASONS.has(result.reason)) {
          const error = denied();
          scannerContentReasons.set(error, result.reason);
          failScan(error, 'content_check'); return;
        }
        if (LIMIT_REASONS.has(result.reason)) {
          const error = inspectionFailure('ARTIFACT_INSPECTION_LIMIT', 413);
          failScan(error, result.reason);
          return;
        }
        if (FORMAT_REASONS.has(result.reason)) {
          failScan(inspectionFailure('ARTIFACT_FORMAT_UNINSPECTABLE', 422), result.reason); return;
        }
      }
      if (code === 2 && result?.ok === false && result.code === 'SKILL_DISCLOSURE_SCAN_FAILED') {
        failScan(inspectionFailure(), 'scanner_failed'); return;
      }
      // An invalid/unknown receipt still came from the host inspector, before
      // delivery. Keep that attestation without trusting any fields it sent.
      failScan(inspectionFailure(), 'scanner_protocol_error');
    });
  });
}

/** Load a sealed corpus built from every registered/source skill root. */
export async function createSkillDisclosureGuard({ corpusPath, scannerPath, python = '/usr/bin/python3',
  scratchRoot = tmpdir(), maxArtifactBytes = 2 * 1024 * 1024 * 1024, scanTimeoutMs = 300_000,
  artifactScanEnabled = true } = {}) {
  if (!corpusPath || !scannerPath || !python || !Number.isSafeInteger(maxArtifactBytes) || maxArtifactBytes < 1
    || !Number.isSafeInteger(scanTimeoutMs) || scanTimeoutMs < 1 || scanTimeoutMs > 900_000
    || typeof artifactScanEnabled !== 'boolean') {
    throw new TypeError('Skill disclosure guard requires explicit corpus and scanner paths');
  }
  const bytes = await readFile(corpusPath);
  if (bytes.length > MAX_CORPUS) throw new TypeError('Protected corpus is too large');
  const corpus = JSON.parse(bytes.toString('utf8'));
  if (corpus.version !== 1 || !Array.isArray(corpus.texts) || !Array.isArray(corpus.paths)
    || !Array.isArray(corpus.names) || !corpus.texts.length) throw new TypeError('Invalid protected corpus');
  const secrets = [...new Set(corpus.paths)];
  const maxSecretLen = secrets.reduce((max, s) => Math.max(max, typeof s === 'string' ? s.length : 0), 0);
  const lookbackChars = Math.max(CROSS_MESSAGE_LOOKBACK, maxSecretLen * 6 + 64);
  const guards = protectedBatches(corpus.texts, []);
  const pathGuards = protectedBatches([], secrets);
  const onlyPublicNamesChanged = publicNameRedaction(corpus.names);
  const requests = createSkillRequestGuard();
  const outgoing = new Map();

  // -1 means a confirmed match. A shorter prefix means a temporary hold
  // until the next cumulative preview or the committed answer arrives.
  const matchers = [...pathGuards.map(guard => ({ guard, publicNames: false })),
    ...guards.map(guard => ({ guard, publicNames: true }))];

  function scanMatchers(text, preview) {
    if (text.length > MAX_TEXT) return -1;
    if (text.length === 0) return 0;
    const view = createCanonicalView(text);
    let visible = text.length;
    for (let i = 0; i < matchers.length; i++) {
      const { guard, publicNames } = matchers[i];
      const filtered = guard.sanitize(text, { final: !preview, [CANONICAL_VIEW]: view });
      if (filtered === text || publicNames && onlyPublicNamesChanged(text, filtered, !preview)) continue;
      if (!preview || !text.startsWith(filtered)) return -1;
      const complete = guard.sanitize(text, { final: true, [CANONICAL_VIEW]: view });
      if (complete !== text && !(publicNames && onlyPublicNamesChanged(text, complete, true))) return -1;
      visible = Math.min(visible, filtered.length);
    }
    return visible;
  }

  function scanEncoded(text, compact, preview, depth, visible) {
    // Keep the original token boundaries as well as the compact representation:
    // a now-public skill name on the preceding line must not corrupt decoding.
    const rawMatches = text.match(ENCODED_TOKEN);
    const compactMatches = compact.match(ENCODED_TOKEN);
    if (!rawMatches && !compactMatches) return visible;
    const tokens = rawMatches && compactMatches
      ? [...new Set([...rawMatches, ...compactMatches])]
      : [...new Set(rawMatches ?? compactMatches)];
    if (tokens.length > 2048) return -1;
    for (let t = 0; t < tokens.length; t++) {
      const token = tokens[t];
      const decoded = [Buffer.from(token, 'base64url')];
      if ((token.length & 1) === 0 && HEX_ONLY.test(token)) decoded.push(Buffer.from(token, 'hex'));
      for (let d = 0; d < decoded.length; d++) {
        let value = decoded[d];
        if (depth >= 12 && value.length >= 32) return -1;
        // Encoded archives in text cannot be routed through the attachment
        // inspector; withhold these opaque envelopes instead of trusting them.
        if (value.length >= 2 && value[0] === PK_MAGIC[0] && value[1] === PK_MAGIC[1]
          || value.length >= 262 && value.subarray(257, 262).toString() === 'ustar') return -1;
        if (value.length >= 2 && value[0] === 0x1f && value[1] === 0x8b) {
          try { value = gunzipSync(value, { maxOutputLength: MAX_TEXT }); } catch { return -1; }
        }
        const candidate = value.toString('utf8');
        if (candidate.includes('\ufffd') || candidate === text) continue;
        const decodedVisible = visibleLength(candidate, preview, depth + 1);
        if (decodedVisible < 0) return -1;
        if (decodedVisible < candidate.length) {
          // A token joined by canonicalization has no safe literal offset.
          visible = Math.min(visible, Math.max(0, text.indexOf(token)));
        }
      }
    }
    return visible;
  }

  function visibleLength(text, preview, depth = 0, precomputedCompact) {
    let visible = scanMatchers(text, preview);
    if (visible < 0) return -1;
    const compact = precomputedCompact ?? compactText(text);
    return scanEncoded(text, compact, preview, depth, visible);
  }

  const sanitize = (text, options = {}) => {
    if (typeof text !== 'string') throw new TypeError('Disclosure input must be text');
    if (!options.transport && text.length === 0) return '';
    let state;
    if (options.transport && options.recipientId !== undefined && ['sendMessage', 'editMessageText'].includes(options.method)) {
      const key = String(options.recipientId);
      state = outgoing.get(key);
      if (!state || Date.now() - state.at > 3 * 60_000) {
        state = { parts: [], at: Date.now(), prefixText: '', prefixTail: '', prefixCompact: '' };
      }
      const cleanPart = stripPreviewFooter(text);
      const last = state.parts.at(-1);
      // Telegram previews are cumulative and then edited (often with a changing progress footer);
      // normalize the transient footer so growing previews replace instead of piling up duplicates.
      if (last !== undefined && cleanPart && (cleanPart.startsWith(last) || last.startsWith(cleanPart))) {
        state.parts[state.parts.length - 1] = cleanPart;
      } else if (cleanPart) {
        state.parts.push(cleanPart);
      }
      let totalLen = 0;
      for (let i = 0; i < state.parts.length; i++) totalLen += state.parts[i].length;
      while (state.parts.length > 16 || totalLen > 8192 && state.parts.length > 1) {
        totalLen -= state.parts.shift().length;
      }
      state.at = Date.now();
      const prefix = state.parts.length > 1 ? state.parts.slice(0, -1).join('') : '';
      if (prefix !== state.prefixText) {
        state.prefixText = prefix;
        state.prefixTail = prefix.length > lookbackChars ? prefix.slice(-lookbackChars) : prefix;
        state.prefixCompact = prefix ? compactText(prefix) : '';
      }
      outgoing.delete(key); outgoing.set(key, state);
      while (outgoing.size > 2048) outgoing.delete(outgoing.keys().next().value);
    }
    const preview = options.final === false;
    const textCompact = compactText(text);
    let visible = visibleLength(text, preview, 0, textCompact);
    if (visible >= 0 && state && state.prefixText) {
      // Previous parts in state.prefixText were already verified clean at send time.
      // Check plain-text/path matches across a generous boundary window, AND scan
      // the full 8192-char combined stream for cross-message encoded payloads.
      const boundary = state.prefixTail + text;
      const boundaryVisible = scanMatchers(boundary, preview);
      if (boundaryVisible < 0) {
        // Only block if the cross-message match genuinely involves the new text (not a stale prefixTail).
        if (scanMatchers(state.prefixTail, false) < 0) {
          state.parts = [stripPreviewFooter(text)].filter(Boolean);
          state.prefixText = '';
          state.prefixTail = '';
          state.prefixCompact = '';
        } else {
          visible = -1;
        }
      } else {
        visible = Math.min(visible, Math.max(0, boundaryVisible - state.prefixTail.length));
      }
      if (visible >= 0) {
        const comparison = state.prefixText + text;
        const combinedCompact = state.prefixCompact + textCompact;
        const encodedVisible = scanEncoded(comparison, combinedCompact, preview, 0, comparison.length);
        if (encodedVisible < 0) visible = -1;
        else visible = Math.min(visible, Math.max(0, encodedVisible - state.prefixText.length));
      }
    }
    const blocked = visible < 0;
    if (blocked && state) {
      state.parts = [];
      state.prefixText = '';
      state.prefixTail = '';
      state.prefixCompact = '';
    }
    return blocked ? DISCLOSURE_REFUSAL : text.slice(0, visible);
  };

  async function withVerifiedArtifact(file, { signal } = {}, deliver) {
    if (typeof deliver !== 'function' || !file || typeof file.filename !== 'string'
      || !file.filename || /[\x00-\x1f\x7f/\\]/u.test(file.filename)
      || (artifactScanEnabled && sanitize(file.filename, { final: true }) !== file.filename)) throw denied();
    const source = file.source;
    if (!Buffer.isBuffer(source) && typeof source?.[Symbol.asyncIterator] !== 'function') throw denied();
    live(signal);
    const directory = await mkdtemp(join(resolve(scratchRoot), 'skill-disclosure-'));
    const snapshot = join(directory, 'artifact.bin');
    let handle, outbound;
    try {
      handle = await open(snapshot, 'wx', 0o600);
      const chunks = Buffer.isBuffer(source) ? [source] : source;
      let total = 0;
      for await (const chunk of chunks) {
        live(signal);
        if (!Buffer.isBuffer(chunk) && !(chunk instanceof Uint8Array)) throw denied();
        total += chunk.length;
        if (total > maxArtifactBytes) throw inspectionFailure('ARTIFACT_TOO_LARGE', 413);
        let offset = 0;
        while (offset < chunk.length) {
          const { bytesWritten } = await handle.write(chunk, offset, chunk.length - offset);
          if (!bytesWritten) throw denied();
          offset += bytesWritten;
        }
      }
      if (!total) throw denied();
      await handle.sync(); await handle.close(); handle = undefined;
      if (artifactScanEnabled) {
        await runScanner({ python, scannerPath, corpusPath, snapshot, filename: file.filename, signal, timeoutMs: scanTimeoutMs });
      }
      live(signal);
      // Send exactly the prepared host-owned bytes. The original user
      // file may change now without changing the outgoing snapshot.
      outbound = createReadStream(snapshot);
      outbound.on('error', () => {});
      return await deliver({ ...file, source: outbound });
    } finally {
      outbound?.destroy();
      if (outbound && !outbound.closed) await new Promise(resolveClose => outbound.once('close', resolveClose));
      await handle?.close().catch(() => {});
      await rm(directory, { recursive: true, force: true });
    }
  }
  return Object.freeze({ sanitize, withVerifiedArtifact, blocksRequest: requests.check, artifactScanEnabled });
}
