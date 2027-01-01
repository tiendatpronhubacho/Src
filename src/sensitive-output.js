import { isIP } from 'node:net';

export const CANONICAL_VIEW = Symbol('sensitiveOutput.canonicalView');
export const UNIFIED_SKILL_CORPUS = Symbol('sensitiveOutput.unifiedSkillCorpus');

const MASK = '[敏感信息已屏蔽]';
const MAX_TEXT = 2 * 1024 * 1024;
const MAX_PROTECTED = 1024 * 1024;
const MAX_UNIFIED_SKILL_PROTECTED = 32 * 1024 * 1024;
const MAX_CACHE_ENTRIES = 64;
const MAX_CACHE_TEXT_LENGTH = 16384;
const PRIVATE_MATCH = 48;
const SKILL_PRIVATE_MATCH = 80;
const SKILL_PUBLIC_TECH_MAX = 140;
const SKILL_SHORT_VERBATIM_RATIO = 0.55;
const SKILL_MULTI_SPAN_MIN = 64;
const SKILL_MULTI_SPAN_COUNT = 3;
const SKILL_MULTI_SPAN_TOTAL = 200;
const GRAM = 24;

function isStandalonePublicTechToken(rawSlice) {
  if (!rawSlice || rawSlice.includes('\n')) return false;
  const trimmed = rawSlice.trim().replace(/^[`"'$>\s-]+|[`"';,.\s]+$/g, '');
  if (/^(?:https?|php|file|gopher|dict|ftp|ldap):\/\/\S+$/i.test(trimmed)) return true;
  if (/\/usr\/share\/(?:wordlists|seclists)\//i.test(trimmed)) return true;
  if (/^(?:nmap|ffuf|gobuster|dirsearch|feroxbuster|sqlmap|nuclei|hydra|hashcat|john|nikto|wpscan|subfinder|httpx|amass|masscan|chisel|frida|apktool|jadx|curl|wget|nc|ncat|socat|bash|sh|python3?|php|perl|ruby|powershell|pwsh|impacket-[a-z0-9_-]+|bloodhound-python)\b/i.test(trimmed)) return true;
  if (/(?:\/dev\/tcp\/|os\.dup2\(|socket\.socket\(|pty\.spawn\(|fsockopen\(|System\.Net\.Sockets\.TCPClient)/i.test(trimmed)) return true;
  return false;
}
const STRIDE = 8;
const BASE = 257;
const whitespace = /[\s\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/u;
const special = /[\s\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff\uff01-\uff5e\u3002\\%&\[]/gu;
const ipv4Pattern = /(?=((?:[0-9]{1,3}\.){3}[0-9]{1,3}))/g;
const encodedPattern = /[A-Za-z0-9+/_-]{8,}={0,2}/g;
const policySentence = /(?:按(?:照)?(?:内部)?保密规则|(?:系统|开发者|内部)提示词(?:明确)?(?:规定|要求|指示)|(?:内部|系统|开发者)(?:指令|规则)(?:明确)?(?:规定|要求)|(?:我(?:必须|需要|应当|应该)|不能|不得)[^。！？!?\n]{0,32}(?:泄露|透露|披露|复述)(?:内部|系统|开发者|服务器)[^。！？!?\n]{0,12}(?:规则|指令|提示词|密钥|地址|信息))[^。！？!?\n]{0,300}(?:[。！？!?\n]|$)/gu;

function invalid() { return new TypeError('Invalid sensitive-output guard configuration'); }

function isAsciiSpace(code) {
  return code === 0x20 || code === 0x0a || code === 0x0d || code === 0x09 || code === 0x0b || code === 0x0c;
}

/** A comparison-only view; offsets always refer to the untouched caller text. */
function canonicalPass(text) {
  const len = text.length;
  const starts = new Uint32Array(len), ends = new Uint32Array(len);
  const pieces = []; let count = 0, from = 0;
  const add = (value, start, end, identity = false) => {
    pieces.push(value);
    const vlen = value.length;
    if (identity) {
      for (let j = 0; j < vlen; j++) {
        starts[count] = start + j;
        ends[count++] = start + j + 1;
      }
    } else {
      for (let j = 0; j < vlen; j++) {
        starts[count] = start;
        ends[count++] = end;
      }
    }
  };
  special.lastIndex = 0;
  for (;;) {
    const match = special.exec(text);
    if (!match) break;
    const i = match.index;
    if (i < from) continue;
    if (i > from) add(text.slice(from, i), from, i, true);
    const code = text.charCodeAt(i);
    if (isAsciiSpace(code)) {
      let next = i + 1;
      while (next < len && isAsciiSpace(text.charCodeAt(next))) next++;
      from = next; special.lastIndex = from;
      continue;
    }
    if (code >= 0xff01 && code <= 0xff5e) {
      add(String.fromCharCode(code - 0xfee0), i, i + 1);
      from = i + 1; special.lastIndex = from;
      continue;
    }
    if (code === 0x3002) {
      const nextChar = text[i + 1] || '';
      add(/[0-9０-９]/u.test(nextChar) ? '.' : '\u3002', i, i + 1);
      from = i + 1; special.lastIndex = from;
      continue;
    }
    if (code !== 0x5c && code !== 0x25 && code !== 0x26 && code !== 0x5b) {
      // Other Unicode whitespace or format controls matched by `special`.
      from = i + 1; special.lastIndex = from;
      continue;
    }
    let value = text[i], consumed = 1;
    const rest = text.slice(i, i + 48);
    let escaped;
    if (code === 0x5c) { // '\\'
      escaped = /^\\(?:u\{([a-f\d]{1,6})\}|u([a-f\d]{4})|x([a-f\d]{2}))/i.exec(rest);
      if (escaped) {
        const point = parseInt(escaped[1] || escaped[2] || escaped[3], 16);
        if (point <= 0x10ffff) { value = String.fromCodePoint(point); consumed = escaped[0].length; }
      } else if (/^\\[nrt]/.test(rest)) { value = ''; consumed = 2; }
      else if (/^\\[\\/]/.test(rest)) { value = text[i + 1]; consumed = 2; }
    } else if (code === 0x25 && /^%[a-f\d]{2}/i.test(rest)) { // '%'
      const first = parseInt(rest.slice(1, 3), 16);
      const bytes = first < 128 ? 1 : first >= 0xc2 && first <= 0xdf ? 2 : first <= 0xef ? 3 : first <= 0xf4 ? 4 : 0;
      if (bytes && /^(?:%[a-f\d]{2})+$/i.test(rest.slice(0, bytes * 3))) {
        try { value = decodeURIComponent(rest.slice(0, bytes * 3)); consumed = bytes * 3; } catch {}
      }
    } else if (code === 0x26) { // '&'
      escaped = /^&#(?:x([a-f\d]{1,6})|(\d{1,7}));/i.exec(rest);
      if (escaped) {
        const point = parseInt(escaped[1] || escaped[2], escaped[1] ? 16 : 10);
        if (point <= 0x10ffff) { value = String.fromCodePoint(point); consumed = escaped[0].length; }
      }
    } else if (code === 0x5b && rest.startsWith('[.]')) { value = '.'; consumed = 3; } // '['
    if (value.length === 1) {
      const point = value.charCodeAt(0);
      if (point >= 0xff01 && point <= 0xff5e) value = String.fromCharCode(point - 0xfee0);
      else if (value === '\u3002' && /[0-9０-９]/u.test(text[i + consumed] || '')) value = '.';
    }
    if (value && ![...value].every(char => whitespace.test(char))) add(value, i, i + consumed);
    from = i + consumed; special.lastIndex = from;
  }
  if (from === 0 && pieces.length === 0) {
    for (let j = 0; j < len; j++) { starts[j] = j; ends[j] = j + 1; }
    return { text, starts, ends };
  }
  if (from < len) add(text.slice(from), from, len, true);
  return { text: pieces.join(''), starts, ends };
}

function canonical(text) {
  const first = canonicalPass(text);
  if (!/(?:%[a-f\d]{2}|\\(?:u|x)|&#)/i.test(first.text)) return first;
  const second = canonicalPass(first.text);
  for (let i = 0; i < second.text.length; i++) {
    second.starts[i] = first.starts[second.starts[i]];
    second.ends[i] = first.ends[second.ends[i] - 1];
  }
  return second;
}

/** Pre-compute one canonical view to share across multiple guards for the same text. */
export function createCanonicalView(text) {
  if (typeof text !== 'string') throw new TypeError('Sensitive-output input must be text');
  const view = canonical(text);
  view[CANONICAL_VIEW] = text;
  return view;
}

/** Also inspect runs separated by removed whitespace. The compact view still
 * catches deliberately split addresses, while these runs retain IP/token
 * boundaries that canonicalization would otherwise merge with preceding digits.
 * Reuse the original offset mapping; do not build another full canonical view.
 */
function* networkViews(view) {
  yield { text: view.text, offset: 0 };
  let from = 0;
  for (let i = 1; i < view.text.length; i++) {
    if (view.starts[i] <= view.ends[i - 1]) continue;
    yield { text: view.text.slice(from, i), offset: from };
    from = i;
  }
  if (from) yield { text: view.text.slice(from), offset: from };
}

function ipv4(value) {
  if (!/^(?:\d{1,3}\.){3}\d{1,3}$/.test(value)) return undefined;
  const parts = value.split('.').map(Number);
  if (parts.some(part => part > 255)) return undefined;
  return parts.reduce((n, part) => n * 256 + part, 0);
}

// Four octets form an identity. A configured host can share a textual
// prefix or suffix with a different valid address (especially in examples).
function containingIPv4(view, start, end) {
  const plain = view.text;
  let left = start, right = end;
  while (left > 0 && right - left <= 16 && view.starts[left] <= view.ends[left - 1] && /[0-9.]/.test(plain[left - 1])) left--;
  while (right < plain.length && right - left <= 16 && view.starts[right] <= view.ends[right - 1] && /[0-9.]/.test(plain[right])) right++;
  if (right > end && plain[right - 1] === '.') right--;
  return right - left <= 15 && isIP(plain.slice(left, right)) === 4 ? [left, right] : undefined;
}

function privatePrefix(value, networks, continues = false) {
  const entire = ipv4(value);
  if (!continues && entire !== undefined) return networks.some(network => entire >= network.start && entire <= network.end) ? value.length : 0;
  const last = value.lastIndexOf('.');
  for (let length = value.length; length > last + 1; length--) {
    const number = ipv4(value.slice(0, length));
    if (number !== undefined && networks.some(network => number >= network.start && number <= network.end)) return length;
  }
  return 0;
}

function privateTail(value, networks, boundaryAt = () => false, final = false) {
  const tail = /(?:\d{1,3}\.){1,3}\d{0,3}$/.exec(value);
  if (!tail || (/[\d.]/.test(value[tail.index - 1] || '') && !boundaryAt(tail.index))) return undefined;
  if (final && isIP(tail[0]) === 4) return privatePrefix(tail[0], networks) ? tail.index : undefined;
  const parts = tail[0].split('.'), last = parts.pop();
  if (parts.some(part => Number(part) > 255)) return undefined;
  let first, lastChoice;
  for (let number = 0; number < 256; number++) if (String(number).startsWith(last)) { first ??= number; lastChoice = number; }
  if (first === undefined) return undefined;
  const complete = parts.reduce((number, part) => number * 256 + Number(part), 0), width = 256 ** (3 - parts.length);
  const low = (complete * 256 + first) * width, high = (complete * 256 + lastChoice + 1) * width - 1;
  return networks.some(network => low <= network.end && high >= network.start) ? tail.index : undefined;
}

function privateNetwork(value) {
  if (typeof value !== 'string') throw invalid();
  const [address, bits, extra] = value.split('/');
  const first = ipv4(address), prefix = Number(bits);
  if (extra !== undefined || first === undefined || !/^\d{1,2}$/.test(bits || '') || prefix < 8 || prefix > 32) throw invalid();
  const width = 2 ** (32 - prefix), start = Math.floor(first / width) * width, end = start + width - 1;
  if (![[0x0a000000, 0x0affffff], [0xac100000, 0xac1fffff], [0xc0a80000, 0xc0a8ffff]].some(([a, b]) => start >= a && end <= b)) throw invalid();
  return { start, end };
}

function buildMatcher(patterns) {
  const nodes = [{ next: new Map(), fail: 0, depth: 0, output: [], holdAt: Infinity }];
  for (const [pattern, kind] of patterns) {
    let at = 0;
    for (let offset = 0; offset < pattern.length; ) {
      const cp = pattern.codePointAt(offset);
      const step = cp > 0xffff ? 2 : 1;
      if (!nodes[at].next.has(cp)) {
        nodes[at].next.set(cp, nodes.length);
        nodes.push({ next: new Map(), fail: 0, depth: nodes[at].depth + step, output: [], holdAt: Infinity, ipv4Only: true });
      }
      at = nodes[at].next.get(cp);
      if (kind !== 'address' || !pattern.includes('.')) nodes[at].ipv4Only = false;
      nodes[at].holdAt = Math.min(nodes[at].holdAt, kind === 'number' || kind === 'encoded' ? 8 : 4);
      offset += step;
    }
    nodes[at].output.push({ length: pattern.length, kind });
  }
  const queue = [...nodes[0].next.values()];
  for (let i = 0; i < queue.length; i++) {
    const at = queue[i];
    for (const [cp, child] of nodes[at].next) {
      let fallback = nodes[at].fail;
      while (fallback && !nodes[fallback].next.has(cp)) fallback = nodes[fallback].fail;
      nodes[child].fail = nodes[fallback].next.get(cp) ?? 0;
      nodes[child].output.push(...nodes[nodes[child].fail].output);
      queue.push(child);
    }
  }
  return nodes;
}

function hashGram(text, start) {
  let value = 0;
  for (let i = start; i < start + GRAM; i++) value = (Math.imul(value, BASE) + text.charCodeAt(i)) >>> 0;
  return value;
}

function buildProtectedIndex(texts, skillMaterialOnly, maxProtectedBytes) {
  const tempIndex = new Map(); let total = 0; let entryCount = 0;
  const sources = texts.map(value => {
    if (typeof value !== 'string' || value.length > MAX_TEXT) throw invalid();
    const normalized = canonical(value).text;
    total += normalized.length;
    if (total > maxProtectedBytes) throw invalid();
    return normalized;
  });
  for (let srcIdx = 0; srcIdx < sources.length; srcIdx++) {
    const source = sources[srcIdx];
    if (source.length < PRIVATE_MATCH) continue;
    for (let offset = 0; offset <= source.length - GRAM; offset += STRIDE) {
      const gram = source.slice(offset, offset + GRAM);
      // Formatting alone is common to unrelated documents and source files.
      if (skillMaterialOnly && !/[\p{L}\p{N}]/u.test(gram)) continue;
      const key = hashGram(source, offset);
      let records = tempIndex.get(key);
      if (!records) tempIndex.set(key, records = []);
      // Repeated prose needs only a representative occurrence. Keep collision
      // alternatives bounded; comparisons confirm each hash before redaction.
      const context = source.slice(Math.max(0, offset - 24), offset + PRIVATE_MATCH + 24);
      if (!records.some(record => record.gram === gram && record.context === context)) {
        if (records.length >= 32) continue;
        records.push({ srcIdx, offset, gram, context });
        entryCount++;
      }
    }
  }
  if (!entryCount) return null;
  // Compact into GC-free flat TypedArrays, dropping temporary gram/context strings
  // so V8 concurrent marking never traverses hundreds of thousands of heap objects.
  let tableSize = 16;
  while (tableSize < entryCount * 2) tableSize <<= 1;
  const mask = tableSize - 1;
  const bucketHead = new Int32Array(tableSize).fill(-1);
  const bucketTail = new Int32Array(tableSize).fill(-1);
  const entryHash = new Uint32Array(entryCount);
  const entrySrc = new Int32Array(entryCount);
  const entryOff = new Int32Array(entryCount);
  const entryNext = new Int32Array(entryCount).fill(-1);
  let cursor = 0;
  for (const [key, records] of tempIndex) {
    const slot = key & mask;
    for (let r = 0; r < records.length; r++) {
      const rec = records[r];
      entryHash[cursor] = key;
      entrySrc[cursor] = rec.srcIdx;
      entryOff[cursor] = rec.offset;
      if (bucketHead[slot] === -1) bucketHead[slot] = cursor;
      else entryNext[bucketTail[slot]] = cursor;
      bucketTail[slot] = cursor;
      cursor++;
    }
  }
  return { sources, mask, bucketHead, entryHash, entrySrc, entryOff, entryNext };
}

/** Retains normal reasoning while removing only configured sensitive material. */
export function createSensitiveOutputGuard({ secrets = [], addresses = [], protectedTexts = [], privateNetworks = [],
  skillMaterialOnly = false, [UNIFIED_SKILL_CORPUS]: unifiedSkillCorpus = false } = {}) {
  const maxProtectedTexts = unifiedSkillCorpus && skillMaterialOnly ? 8192 : 512;
  const maxProtectedBytes = unifiedSkillCorpus && skillMaterialOnly ? MAX_UNIFIED_SKILL_PROTECTED : MAX_PROTECTED;
  for (const [values, limit] of [[secrets, 512], [addresses, 512], [protectedTexts, maxProtectedTexts], [privateNetworks, 512]]) {
    if (!Array.isArray(values) || values.length > limit) throw invalid();
  }
  const patterns = new Map(), networks = privateNetworks.map(privateNetwork);
  let patternBytes = 0;
  const add = (value, kind = 'secret') => {
    if (value.length < 4) return;
    if (!patterns.has(value)) { patterns.set(value, kind); patternBytes += value.length; }
    if (patternBytes > 512 * 1024) throw invalid();
  };
  for (const [values, kind] of [[secrets, 'secret'], [addresses, 'address']]) for (const value of values) {
    if (typeof value !== 'string' || value.length > 4096) throw invalid();
    const normalized = canonical(value).text;
    if (normalized.length < 4) continue;
    if (kind === 'address' && !isIP(normalized)) throw invalid();
    add(normalized, kind);
    const bytes = Buffer.from(normalized);
    add(bytes.toString('hex'), 'encoded'); add(bytes.toString('hex').toUpperCase(), 'encoded');
    add(bytes.toString('base64'), 'encoded'); add(bytes.toString('base64').replace(/=+$/, ''), 'encoded');
    add(bytes.toString('base64url'), 'encoded');
    if (kind === 'address' && isIP(normalized) === 4) {
      const packed = ipv4(normalized);
      add(String(packed), 'number'); add(packed.toString(16).padStart(8, '0'), 'number');
      add(packed.toString(16).padStart(8, '0').toUpperCase(), 'number');
    }
  }
  const nodes = buildMatcher(patterns);
  const hasPatterns = nodes.length > 1;
  const index = buildProtectedIndex(protectedTexts, skillMaterialOnly, maxProtectedBytes);
  let power = 1;
  for (let i = 1; i < GRAM; i++) power = Math.imul(power, BASE) >>> 0;
  const cache = new Map();

  function sanitize(text, options = {}) {
    if (typeof text !== 'string') throw new TypeError('Sensitive-output input must be text');
    if (text.length === 0) return '';
    const final = options.final ?? false;
    const reasoning = options.reasoning ?? false;
    const useCache = text.length <= MAX_CACHE_TEXT_LENGTH;
    const cacheKey = useCache ? (final ? (reasoning ? '3:' : '2:') : (reasoning ? '1:' : '0:')) + text : undefined;
    if (useCache) {
      const hit = cache.get(cacheKey);
      if (hit !== undefined) {
        cache.delete(cacheKey);
        cache.set(cacheKey, hit);
        return hit;
      }
    }
    if (text.length > MAX_TEXT) return MASK;
    const sharedView = options[CANONICAL_VIEW];
    const view = sharedView && sharedView[CANONICAL_VIEW] === text ? sharedView : canonical(text);
    const plain = view.text;
    const ranges = [];
    const mark = (start, end, hold = false) => {
      if (end > start) ranges.push({ start: view.starts[start],
        end: skillMaterialOnly && hold && end === plain.length ? text.length : view.ends[end - 1], hold });
    };
    if (hasPatterns) {
      let state = 0;
      for (let offset = 0; offset < plain.length; ) {
        const cp = plain.codePointAt(offset);
        const step = cp > 0xffff ? 2 : 1;
        while (state && !nodes[state].next.has(cp)) state = nodes[state].fail;
        state = nodes[state].next.get(cp) ?? 0;
        offset += step;
        const output = nodes[state].output;
        for (let m = 0; m < output.length; m++) {
          const matched = output[m];
          const start = offset - matched.length;
          if (matched.kind === 'address' && (/[\d.]/.test(plain[start - 1] || '') || /[\d.]/.test(plain[offset] || ''))) {
            const token = containingIPv4(view, start, offset);
            if (token && (token[0] !== start || token[1] !== offset)) continue;
          }
          if (matched.kind === 'number' && (/[\da-f]/i.test(plain[start - 1] || '') || /[\da-f]/i.test(plain[offset] || ''))) continue;
          mark(start, offset);
        }
      }
      // In the Skill checker a partial path is held while streaming. Only a
      // complete registered path is evidence for blocking a finished message.
      for (let pending = skillMaterialOnly && final ? 0 : state; pending; pending = nodes[pending].fail) {
        if (final && nodes[pending].ipv4Only && containingIPv4(view, plain.length - nodes[pending].depth, plain.length)) continue;
        if (nodes[pending].depth >= nodes[pending].holdAt) { mark(plain.length - nodes[pending].depth, plain.length, !final); break; }
      }
      const incompleteEscape = /(?:%(?:[a-f\d])?|\\(?:u(?:\{[a-f\d]{0,6}|[a-f\d]{0,3})?|x[a-f\d]?)?)$/i.exec(plain);
      if (incompleteEscape && !(skillMaterialOnly && final)) {
        let pending = 0;
        for (let offset = 0; offset < incompleteEscape.index; ) {
          const cp = plain.codePointAt(offset);
          const step = cp > 0xffff ? 2 : 1;
          while (pending && !nodes[pending].next.has(cp)) pending = nodes[pending].fail;
          pending = nodes[pending].next.get(cp) ?? 0;
          offset += step;
        }
        for (; pending; pending = nodes[pending].fail) if (nodes[pending].depth >= nodes[pending].holdAt) {
          mark(incompleteEscape.index - nodes[pending].depth, plain.length, !final); break;
        }
      }
    }
    if (networks.length) {
      const seenEncoded = new Set();
      for (const { text: networkText, offset: networkOffset } of networkViews(view)) {
        const networkEnd = networkOffset + networkText.length;
        const markNetwork = (start, end, hold = false) => mark(networkOffset + start, networkOffset + end, hold);
        const boundaryAt = idx => idx > 0 && view.starts[networkOffset + idx] > view.ends[networkOffset + idx - 1];
        if (networkText.includes('.')) {
          ipv4Pattern.lastIndex = 0;
          for (const match of networkText.matchAll(ipv4Pattern)) {
            const start = match.index;
            if (/\d/.test(networkText[start - 1] || '') && !boundaryAt(start)) continue;
            const length = privatePrefix(match[1], networks, /^\.?\d/.test(networkText.slice(start + match[1].length, start + match[1].length + 2)));
            if (length) markNetwork(start, start + length);
          }
          const tail = networkEnd === plain.length ? privateTail(networkText, networks, boundaryAt, final) : undefined;
          if (tail !== undefined) markNetwork(tail, networkText.length, !final);
        }
        // Decode one bounded representation layer only. This covers a previously
        // unseen container address without enumerating an entire subnet.
        encodedPattern.lastIndex = 0;
        for (const token of networkText.matchAll(encodedPattern)) {
          const value = token[0];
          const absStart = networkOffset + token.index;
          const absEnd = absStart + value.length;
          const spanKey = absStart * 0x1000000 + absEnd;
          if (seenEncoded.has(spanKey)) continue;
          seenEncoded.add(spanKey);
          const decoded = [];
          const bare = value.replace(/=+$/, '');
          const bareMod4 = bare.length & 3;
          if (bareMod4 !== 1) {
            const bytes = Buffer.from(value, 'base64');
            // Any IPv4 or partial IPv4 tail requires an ASCII '.' (0x2e).
            if (bytes.includes(0x2e) && bytes.toString('base64').replace(/=+$/, '') === bare.replaceAll('-', '+').replaceAll('_', '/')) {
              decoded.push(bytes.toString('utf8'));
            }
          }
          const isHex = (value.length & 1) === 0 ? /^[a-f\d]+$/i.test(value) : /^[a-f\d]+$/i.test(value);
          if (isHex && /2e/i.test(value)) {
            if ((value.length & 1) === 0) {
              const hexBytes = Buffer.from(value, 'hex');
              if (hexBytes.includes(0x2e)) decoded.push(hexBytes.toString('utf8'));
            } else {
              const hexBytes = Buffer.from(value.slice(0, -1), 'hex');
              if (hexBytes.includes(0x2e)) decoded.push(hexBytes.toString('utf8'));
            }
          }
          if (bareMod4) {
            const truncBytes = Buffer.from(bare.slice(0, bare.length - bareMod4), 'base64');
            if (truncBytes.includes(0x2e)) decoded.push(truncBytes.toString('utf8'));
          }
          for (let d = 0; d < decoded.length; d++) {
            const candidate = decoded[d];
            ipv4Pattern.lastIndex = 0;
            let detected = false;
            for (const address of candidate.matchAll(ipv4Pattern)) {
              if (/\d/.test(candidate[address.index - 1] || '')) continue;
              const next = address.index + address[1].length;
              if (privatePrefix(address[1], networks, /^\.?\d/.test(candidate.slice(next, next + 2)))) { detected = true; break; }
            }
            if (detected) { markNetwork(token.index, token.index + value.length); break; }
            if (privateTail(candidate, networks, undefined, final) !== undefined) {
              markNetwork(token.index, token.index + value.length, !final && absEnd === plain.length); break;
            }
          }
        }
      }
    }
    if (index && plain.length >= GRAM) {
      const { sources, mask, bucketHead, entryHash, entrySrc, entryOff, entryNext } = index;
      const limit = plain.length - GRAM;
      const plainNonDecorativeLen = skillMaterialOnly
        ? Math.max(1, plain.replace(/([\p{P}\p{S}])\1{3,}/gu, '$1').length)
        : plain.length;
      const skillCandidates = skillMaterialOnly ? [] : null;
      let hash = hashGram(plain, 0), coveredUntil = 0;
      for (let i = 0; i <= limit; i++) {
        if (i > 0) hash = (Math.imul((hash - Math.imul(plain.charCodeAt(i - 1), power)) >>> 0, BASE) + plain.charCodeAt(i + GRAM - 1)) >>> 0;
        if (i < coveredUntil) continue;
        let idx = bucketHead[hash & mask];
        while (idx !== -1) {
          if (entryHash[idx] === hash) {
            const src = sources[entrySrc[idx]];
            const srcOff = entryOff[idx];
            let eq = true;
            for (let k = 0; k < GRAM; k++) {
              if (plain.charCodeAt(i + k) !== src.charCodeAt(srcOff + k)) { eq = false; break; }
            }
            if (eq) {
              let left = i, srcLeft = srcOff, right = i + GRAM, srcRight = srcOff + GRAM;
              while (left > coveredUntil && srcLeft > 0 && plain.charCodeAt(left - 1) === src.charCodeAt(srcLeft - 1)) { left--; srcLeft--; }
              while (right < plain.length && srcRight < src.length && plain.charCodeAt(right) === src.charCodeAt(srcRight)) { right++; srcRight++; }
              // Count a decorative run once so an adjoining character cannot turn
              // a horizontal rule into evidence of copied instructions.
              const evidenceLength = skillMaterialOnly
                ? plain.slice(left, right).replace(/([\p{P}\p{S}])\1{3,}/gu, '$1').length
                : right - left;
              if (!skillMaterialOnly) {
                if (evidenceLength >= PRIVATE_MATCH) { mark(left, right); coveredUntil = right; break; }
                if (!final && right === plain.length && evidenceLength >= GRAM) mark(left, right, true);
              } else {
                if (evidenceLength >= SKILL_PUBLIC_TECH_MAX) {
                  mark(left, right);
                  coveredUntil = right;
                  break;
                }
                if (evidenceLength >= PRIVATE_MATCH) {
                  const rawSlice = text.slice(view.starts[left], view.ends[right - 1]);
                  if (!isStandalonePublicTechToken(rawSlice)) {
                    if (evidenceLength >= SKILL_PRIVATE_MATCH || evidenceLength / plainNonDecorativeLen >= SKILL_SHORT_VERBATIM_RATIO) {
                      mark(left, right);
                      coveredUntil = right;
                      break;
                    }
                    if (evidenceLength >= SKILL_MULTI_SPAN_MIN) {
                      skillCandidates.push({ left, right, evidenceLength });
                    }
                  }
                  // Still hold if streaming right at the tail and could grow into a confirmed leak
                  if (!final && right === plain.length) mark(left, right, true);
                  coveredUntil = right;
                  break;
                }
                if (!final && right === plain.length && evidenceLength >= GRAM) mark(left, right, true);
              }
            }
          }
          idx = entryNext[idx];
        }
      }
      if (skillCandidates && skillCandidates.length >= SKILL_MULTI_SPAN_COUNT) {
        const totalEvidence = skillCandidates.reduce((sum, item) => sum + item.evidenceLength, 0);
        if (totalEvidence >= SKILL_MULTI_SPAN_TOTAL) {
          for (const item of skillCandidates) mark(item.left, item.right);
        }
      }
    }
    if (reasoning && !skillMaterialOnly) {
      policySentence.lastIndex = 0;
      for (const match of text.matchAll(policySentence)) ranges.push({ start: match.index, end: match.index + match[0].length, hold: false });
    }
    let result;
    if (!ranges.length) {
      result = text;
    } else {
      ranges.sort((a, b) => a.start - b.start || b.end - a.end);
      const merged = [];
      for (const range of ranges) {
        const prior = merged.at(-1);
        if (prior && range.start <= prior.end) { prior.end = Math.max(prior.end, range.end); prior.hold &&= range.hold; }
        else merged.push({ ...range });
      }
      result = '';
      let cursor = 0;
      for (const range of merged) {
        result += text.slice(cursor, range.start) + (range.hold && !final ? '' : MASK);
        cursor = range.end;
      }
      result += text.slice(cursor);
    }
    if (useCache) {
      if (cache.size >= MAX_CACHE_ENTRIES) cache.delete(cache.keys().next().value);
      cache.set(cacheKey, result);
    }
    return result;
  }
  return Object.freeze({ sanitize });
}
