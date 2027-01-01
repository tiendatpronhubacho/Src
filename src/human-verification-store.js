import { createHash, randomInt as cryptoRandomInt, randomUUID } from 'node:crypto';
import { mkdir, open, readFile, rename, stat, unlink } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';

const VERSION = 1;
const MAX_ATTEMPTS = 3;
const LOCK_MS = 5 * 60 * 1000;
const MAX_CACHED_VERIFIED = 65536;
const OPS = ['+', '-', '*'];

function failure(code) {
  return Object.assign(new Error('Human verification operation failed (' + code + ')'), { code });
}
function canonicalId(value) {
  const id = String(value);
  if (!/^[1-9]\d*$/.test(id) || !Number.isSafeInteger(Number(id))) throw failure('INVALID_HUMAN_VERIFICATION_USER');
  return id;
}
function validTime(value) { return Number.isSafeInteger(value) && value >= 0 && Number.isFinite(new Date(value).getTime()); }
function validISO(value) { return typeof value === 'string' && validTime(Date.parse(value)) && new Date(value).toISOString() === value; }
function validUpdate(value) { return value === null || Number.isSafeInteger(value) && value >= 0; }
function isSameDigitWidth(left, right) {
  return (left >= 1 && left <= 9 && right >= 1 && right <= 9)
    || (left >= 10 && left <= 99 && right >= 10 && right <= 99);
}
function isValidQuestion(q) {
  if (!q || typeof q !== 'object') return false;
  const op = q.op === undefined ? '+' : q.op;
  if (!OPS.includes(op) || !Number.isInteger(q.left) || !Number.isInteger(q.right)) return false;
  if (op === '+') return q.left >= 1 && q.left <= 99 && q.right >= 1 && q.right <= 99 && q.left + q.right <= 30;
  if (op === '-') return q.left >= 1 && q.left <= 99 && q.right >= 1 && q.right <= 99 && q.left >= q.right && q.left - q.right <= 30;
  return q.left >= 1 && q.left <= 9 && q.right >= 1 && q.right <= 9;
}
function expectedAnswer(q) {
  const op = q.op === undefined ? '+' : q.op;
  if (op === '-') return q.left - q.right;
  if (op === '*') return q.left * q.right;
  return q.left + q.right;
}
function validate(state, id) {
  if (!state || state.version !== VERSION || state.userId !== id || !validTime(state.createdAt)
      || !validUpdate(state.lastUpdateId)) throw failure('INVALID_HUMAN_VERIFICATION_STATE');
  if (state.verifiedAt !== null) {
    if (!validISO(state.verifiedAt) || Date.parse(state.verifiedAt) < state.createdAt
        || state.question !== null || state.failedAttempts !== 0 || state.lockedUntil !== 0) throw failure('INVALID_HUMAN_VERIFICATION_STATE');
  } else {
    const q = state.question;
    if (!isValidQuestion(q)
        || !validTime(q.issuedAt) || q.issuedAt < state.createdAt
        || !Number.isInteger(state.failedAttempts) || state.failedAttempts < 0 || state.failedAttempts > MAX_ATTEMPTS
        || !validTime(state.lockedUntil)
        || state.failedAttempts === MAX_ATTEMPTS && state.lockedUntil <= q.issuedAt
        || state.failedAttempts < MAX_ATTEMPTS && state.lockedUntil !== 0) throw failure('INVALID_HUMAN_VERIFICATION_STATE');
  }
  return state;
}
async function atomicWrite(file, state) {
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  const temporary = file + '.' + randomUUID() + '.tmp';
  let handle;
  try {
    handle = await open(temporary, 'wx', 0o600);
    await handle.writeFile(JSON.stringify(state) + '\n');
    await handle.sync();
    await handle.close(); handle = undefined;
    await rename(temporary, file);
    // Persist the rename on Linux; Windows does not provide directory fsync.
    if (process.platform !== 'win32') {
      const directory = await open(dirname(file), 'r');
      try { await directory.sync(); } finally { await directory.close(); }
    }
  } finally {
    await handle?.close().catch(() => {});
    await unlink(temporary).catch(() => {});
  }
}

/**
 * Per-user durable first-use verification. Each public user operation is serialized.
 * legacyFile, when configured, must be an immutable {version:1,createdAt,userIds:[]} snapshot.
 * inspect never creates a challenge; missing users return status=unverified.
 * challenge metadata is optional; callback interactions may omit messageDate.
 * answer requires Telegram updateId and messageDate (seconds). New/expired challenges
 * consume that incoming message without attempting to answer the newly generated question.
 * Results expose operands, never a computed answer. lastUpdateId includes the final
 * successful answer so callers can discard replayed updates before forwarding to AI.
 */
export function createHumanVerificationStore(options = {}) {
  if (typeof options.directory !== 'string' || !options.directory.trim()
      || options.legacyFile !== undefined && (typeof options.legacyFile !== 'string' || !options.legacyFile.trim())
      || ['now', 'randomInt', 'writeState'].some(k => options[k] !== undefined && typeof options[k] !== 'function')) {
    throw failure('INVALID_HUMAN_VERIFICATION_OPTIONS');
  }
  const directory = resolve(options.directory);
  const legacyFile = options.legacyFile === undefined ? undefined : resolve(options.legacyFile);
  const now = options.now || Date.now;
  const randomInt = options.randomInt || cryptoRandomInt;
  const writeState = options.writeState || atomicWrite;
  const verifiedTrustTtlMs = Number.isSafeInteger(options.verifiedTrustTtlMs) && options.verifiedTrustTtlMs > 0 ? options.verifiedTrustTtlMs : 0;
  const verifiedCacheFile = typeof options.verifiedCacheFile === 'string' && options.verifiedCacheFile.trim() ? resolve(options.verifiedCacheFile) : undefined;
  const tails = new Map();
  const verifiedRecords = new Map();
  let verifiedCacheDirty = false;
  let verifiedCacheTimer;
  let verifiedCacheWrite = Promise.resolve();
  let legacyPromise;
  let legacyResolved;
  function scheduleVerifiedCacheFlush() {
    if (!verifiedCacheFile) return;
    verifiedCacheDirty = true;
    if (verifiedCacheTimer !== undefined) return;
    verifiedCacheTimer = setTimeout(() => {
      verifiedCacheTimer = undefined;
      void flushVerifiedCache().catch(() => {});
    }, 300000);
    verifiedCacheTimer?.unref?.();
  }
  async function flushVerifiedCache() {
    if (!verifiedCacheFile) return 0;
    if (verifiedCacheTimer !== undefined) { clearTimeout(verifiedCacheTimer); verifiedCacheTimer = undefined; }
    verifiedCacheWrite = verifiedCacheWrite.catch(() => {}).then(async () => {
      if (!verifiedCacheDirty) return 0;
      verifiedCacheDirty = false;
      const entries = [];
      for (const [id, rec] of verifiedRecords) {
        const st = rec?.state;
        if (st && st.verifiedAt !== null) entries.push([id, st.createdAt, st.verifiedAt, st.lastUpdateId, rec.signature || '']);
      }
      const payload = JSON.stringify({ version: VERSION, savedAt: now(), entries }) + '\n';
      await mkdir(dirname(verifiedCacheFile), { recursive: true, mode: 0o700 });
      const tmp = verifiedCacheFile + '.' + randomUUID() + '.tmp';
      let handle;
      try {
        handle = await open(tmp, 'wx', 0o600);
        await handle.writeFile(payload, 'utf8');
        await handle.sync();
        await handle.close(); handle = undefined;
        await rename(tmp, verifiedCacheFile);
      } finally {
        await handle?.close().catch(() => {});
        await unlink(tmp).catch(() => {});
      }
      return entries.length;
    });
    return verifiedCacheWrite;
  }
  async function loadVerifiedCache() {
    if (!verifiedCacheFile || !verifiedTrustTtlMs) return 0;
    try {
      const parsed = JSON.parse(await readFile(verifiedCacheFile, 'utf8'));
      if (parsed?.version !== VERSION || !Array.isArray(parsed.entries)) return 0;
      const checkedAt = now();
      let loaded = 0;
      for (const item of parsed.entries) {
        if (!Array.isArray(item) || item.length < 4) continue;
        const [rawId, createdAt, verifiedAt, lastUpdateId, sig = ''] = item;
        try {
          const id = canonicalId(rawId);
          if (verifiedRecords.has(id)) continue;
          const st = validate({ version: VERSION, userId: id, createdAt, verifiedAt, question: null, failedAttempts: 0, lockedUntil: 0, lastUpdateId }, id);
          verifiedRecords.set(id, { signature: typeof sig === 'string' ? sig : '', checkedAt, state: Object.freeze(st) });
          if (verifiedRecords.size > MAX_CACHED_VERIFIED) verifiedRecords.delete(verifiedRecords.keys().next().value);
          loaded++;
        } catch {}
      }
      return loaded;
    } catch { return 0; }
  }

  function timestamp() {
    const value = now();
    if (!validTime(value)) throw failure('INVALID_HUMAN_VERIFICATION_TIME');
    return value;
  }
  function legacy() {
    return legacyPromise ||= (async () => {
      if (!legacyFile) return legacyResolved = { ids: new Set(), createdAt: null };
      try {
        const value = JSON.parse(await readFile(legacyFile, 'utf8'));
        if (!value || value.version !== VERSION || !validISO(value.createdAt) || !Array.isArray(value.userIds)) throw failure('INVALID_HUMAN_VERIFICATION_LEGACY');
        const ids = new Set(value.userIds.map(id => {
          if (typeof id !== 'string' || canonicalId(id) !== id) throw failure('INVALID_HUMAN_VERIFICATION_LEGACY');
          return id;
        }));
        if (ids.size !== value.userIds.length) throw failure('INVALID_HUMAN_VERIFICATION_LEGACY');
        return legacyResolved = { ids, createdAt: value.createdAt };
      } catch { throw failure('HUMAN_VERIFICATION_LEGACY_READ_FAILED'); }
    })();
  }
  function pathFor(id) { return resolve(directory, createHash('sha256').update(id).digest('hex') + '.json'); }
  function signature(info) {
    // Nanosecond metadata also detects atomic replacement and same-size edits.
    return [info.dev, info.ino, info.mode, info.nlink, info.uid, info.gid,
      info.size, info.mtimeNs, info.ctimeNs].join(':');
  }
  async function load(id) {
    try {
      const file = pathFor(id);
      // Check the path on every operation: deletion, replacement, and permission
      // changes must invalidate a previously verified record immediately.
      const before = signature(await stat(file, { bigint: true }));
      const cached = verifiedRecords.get(id);
      if (cached?.signature === before) {
        cached.checkedAt = now();
        verifiedRecords.delete(id);
        verifiedRecords.set(id, cached);
        return cached.state;
      }
      verifiedRecords.delete(id);
      const state = validate(JSON.parse(await readFile(file, 'utf8')), id);
      if (state.verifiedAt !== null) {
        // Never associate bytes read during an external edit with newer metadata.
        const after = signature(await stat(file, { bigint: true }));
        if (before !== after) throw failure('HUMAN_VERIFICATION_READ_FAILED');
        verifiedRecords.set(id, { signature: after, checkedAt: now(), state: Object.freeze(state) });
        if (verifiedRecords.size > MAX_CACHED_VERIFIED) verifiedRecords.delete(verifiedRecords.keys().next().value);
        scheduleVerifiedCacheFlush();
      }
      return state;
    }
    catch (error) {
      verifiedRecords.delete(id);
      if (error.code === 'ENOENT') return null;
      throw failure('HUMAN_VERIFICATION_READ_FAILED');
    }
  }
  async function persist(id, state) {
    // Publish no cached verification before the durable writer succeeds. A
    // failed or uncertain write must also discard any prior cached record.
    verifiedRecords.delete(id);
    validate(state, id);
    try { await writeState(pathFor(id), state); }
    catch { throw failure('HUMAN_VERIFICATION_WRITE_FAILED'); }
  }
  function serialized(id, action) {
    const prior = tails.get(id) || Promise.resolve();
    const operation = prior.then(action);
    const tail = operation.catch(() => {});
    tails.set(id, tail);
    void tail.then(() => { if (tails.get(id) === tail) tails.delete(id); });
    return operation;
  }
  function metadata(input, required = false) {
    if (input === undefined && !required) return { updateId: null, messageDate: null };
    if (!input || typeof input !== 'object' || !Number.isSafeInteger(input.updateId) || input.updateId < 0
        || (required || input.messageDate !== undefined) && (!Number.isSafeInteger(input.messageDate) || input.messageDate < 0
        || !validTime(input.messageDate * 1000))) throw failure('INVALID_HUMAN_VERIFICATION_MESSAGE');
    return { updateId: input.updateId, messageDate: input.messageDate ?? null };
  }
  function view(state, time, extra = {}) {
    if (!state) return { status: 'unverified', lastUpdateId: null, ...extra };
    if (state.verifiedAt !== null) return { status: 'verified', verifiedAt: state.verifiedAt, lastUpdateId: state.lastUpdateId, ...extra };
    const locked = state.lockedUntil > time;
    return {
      status: locked ? 'locked' : 'challenge',
      question: { ...state.question, op: state.question.op ?? '+' },
      attemptsRemaining: MAX_ATTEMPTS - state.failedAttempts,
      lockedUntil: state.lockedUntil || null,
      expired: state.failedAttempts === MAX_ATTEMPTS && !locked,
      lastUpdateId: state.lastUpdateId,
      ...extra,
    };
  }
  async function exempt(id) {
    const snapshot = await legacy();
    return snapshot.ids.has(id) ? { status: 'verified', exempt: true, verifiedAt: snapshot.createdAt, lastUpdateId: null } : null;
  }
  function newState(id, old, time, incoming) {
    const opIndex = randomInt(0, OPS.length);
    if (!Number.isInteger(opIndex) || opIndex < 0 || opIndex >= OPS.length) throw failure('INVALID_HUMAN_VERIFICATION_RANDOM');
    const op = OPS[opIndex];
    let left, right;
    if (op === '+') {
      const mode = randomInt(0, 2);
      if (mode !== 0 && mode !== 1) throw failure('INVALID_HUMAN_VERIFICATION_RANDOM');
      if (mode === 0) {
        left = randomInt(1, 10);
        right = randomInt(1, 10);
      } else {
        const sum = randomInt(20, 31);
        if (!Number.isInteger(sum) || sum < 20 || sum > 30) throw failure('INVALID_HUMAN_VERIFICATION_RANDOM');
        left = randomInt(10, sum - 9);
        right = sum - left;
      }
    } else if (op === '-') {
      const mode = randomInt(0, 2);
      if (mode !== 0 && mode !== 1) throw failure('INVALID_HUMAN_VERIFICATION_RANDOM');
      if (mode === 0) {
        left = randomInt(2, 10);
        if (!Number.isInteger(left) || left < 2 || left > 9) throw failure('INVALID_HUMAN_VERIFICATION_RANDOM');
        right = randomInt(1, left);
      } else {
        const diff = randomInt(1, 31);
        if (!Number.isInteger(diff) || diff < 1 || diff > 30) throw failure('INVALID_HUMAN_VERIFICATION_RANDOM');
        right = randomInt(10, 100 - diff);
        left = right + diff;
      }
    } else {
      left = randomInt(1, 10);
      right = randomInt(1, 10);
    }
    const question = { left, right, op, issuedAt: time };
    if (!isValidQuestion(question) || (op !== '*' && !isSameDigitWidth(left, right))) throw failure('INVALID_HUMAN_VERIFICATION_RANDOM');
    return {
      version: VERSION, userId: id, createdAt: old?.createdAt ?? time, verifiedAt: null,
      question, failedAttempts: 0, lockedUntil: 0,
      lastUpdateId: incoming.updateId ?? old?.lastUpdateId ?? null,
    };
  }
  function duplicate(state, incoming) {
    return state?.lastUpdateId !== null && state?.lastUpdateId !== undefined
      && incoming.updateId !== null && incoming.updateId <= state.lastUpdateId;
  }
  async function inspect(value) {
    const id = canonicalId(value);
    if (verifiedTrustTtlMs > 0 && !tails.has(id)) {
      if (legacyResolved?.ids.has(id)) {
        return { status: "verified", exempt: true, verifiedAt: legacyResolved.createdAt, lastUpdateId: null };
      }
      const cached = verifiedRecords.get(id);
      if (cached) {
        const time = timestamp();
        if (time >= cached.checkedAt && time - cached.checkedAt < verifiedTrustTtlMs) {
          return view(cached.state, time);
        }
      }
    }
    return serialized(id, async () => await exempt(id) || view(await load(id), timestamp()));
  }
  async function isVerified(value) { return (await inspect(value)).status === 'verified'; }
  async function challenge(value, input) {
    const id = canonicalId(value), incoming = metadata(input);
    return serialized(id, async () => {
      const exemption = await exempt(id); if (exemption) return exemption;
      const state = await load(id), time = timestamp();
      if (duplicate(state, incoming)) return view(state, time, { duplicate: true });
      if (state?.verifiedAt) return view(state, time);
      if (!state || state.failedAttempts === MAX_ATTEMPTS && time >= state.lockedUntil) {
        const next = newState(id, state, time, incoming); await persist(id, next);
        return view(next, time, { created: true });
      }
      if (incoming.updateId !== null && incoming.updateId !== state.lastUpdateId) {
        const next = { ...state, lastUpdateId: incoming.updateId }; await persist(id, next);
        return view(next, time);
      }
      return view(state, time);
    });
  }
  async function answer(value, text, input) {
    const id = canonicalId(value), incoming = metadata(input, true);
    return serialized(id, async () => {
      const exemption = await exempt(id); if (exemption) return exemption;
      const state = await load(id), time = timestamp();
      if (duplicate(state, incoming)) return view(state, time, { duplicate: true });
      if (state?.verifiedAt) return view(state, time);
      if (!state || state.failedAttempts === MAX_ATTEMPTS && time >= state.lockedUntil) {
        const next = newState(id, state, time, incoming); await persist(id, next);
        return view(next, time, { created: true });
      }
      const next = { ...state, lastUpdateId: incoming.updateId };
      if (state.lockedUntil > time) {
        await persist(id, next); return view(next, time);
      }
      if (incoming.messageDate < Math.floor(state.question.issuedAt / 1000)) {
        await persist(id, next); return view(next, time, { stale: true });
      }
      const normalized = typeof text === 'string' && text.length <= 32 ? text.normalize('NFKC').trim() : '';
      const correct = /^(?:0|[1-9]\d{0,2})$/.test(normalized)
        && Number(normalized) === expectedAnswer(state.question);
      if (correct) {
        next.verifiedAt = new Date(time).toISOString(); next.question = null;
        next.failedAttempts = 0; next.lockedUntil = 0;
      } else {
        next.failedAttempts++;
        if (next.failedAttempts === MAX_ATTEMPTS) next.lockedUntil = time + LOCK_MS;
      }
      await persist(id, next);
      if (correct) {
        const sig = await stat(pathFor(id), { bigint: true }).then(signature, () => '');
        verifiedRecords.delete(id);
        verifiedRecords.set(id, { signature: sig, checkedAt: time, state: Object.freeze({ ...next }) });
        if (verifiedRecords.size > MAX_CACHED_VERIFIED) verifiedRecords.delete(verifiedRecords.keys().next().value);
        scheduleVerifiedCacheFlush();
      }
      return view(next, time, correct ? { newlyVerified: true }
        : { incorrect: true, ...(next.lockedUntil > time ? {} : { status: 'incorrect' }) });
    });
  }
  return {
    ready: async () => { await Promise.all([legacy(), loadVerifiedCache()]); }, inspect, isVerified, challenge, answer,
    flush: async () => { while (tails.size) await Promise.all([...tails.values()]); await flushVerifiedCache().catch(() => {}); },
  };
}
