import { Worker } from 'node:worker_threads';

function unavailable(code = 'OUTPUT_GUARD_UNAVAILABLE') {
  return Object.assign(new Error('Output guard worker unavailable'), { code, status: 503 });
}

function hashShard(recipientId, count) {
  const key = String(recipientId);
  let h = 2166136261;
  for (let i = 0; i < key.length; i++) {
    h = Math.imul(h ^ key.charCodeAt(i), 16777619) >>> 0;
  }
  return h % count;
}

/**
 * Sharded multi-threaded pool for confidential-output + skill-disclosure scanning.
 * Consistent recipientId sharding preserves per-recipient FIFO order and exact
 * cross-message fragment history without blocking the main event loop.
 */
export function createOutputGuardPool({
  workers = 4,
  confidentialConfig,
  corpusPath,
  scannerPath,
  workerFactory,
  now = () => performance.now(),
} = {}) {
  if (!Number.isSafeInteger(workers) || workers < 1 || workers > 16
    || !confidentialConfig || typeof confidentialConfig !== 'object'
    || typeof corpusPath !== 'string' || !corpusPath
    || typeof scannerPath !== 'string' || !scannerPath) {
    throw new RangeError('Invalid output guard pool configuration');
  }
  const spawnWorker = workerFactory ?? (() => new Worker(new URL('./output-guard-worker.js', import.meta.url), {
    workerData: { confidentialConfig, corpusPath, scannerPath },
  }));

  let closed;
  let nextId = 0;
  let rrCursor = 0;
  // Bounded LRU cache of exact short strings already proven 100% unmodified by the real worker.
  // Eliminates redundant worker IPC on static UI panels & repeated group links without weakening scanning.
  const cleanTextCache = new Set();
  const MAX_CLEAN_CACHE = 16384;
  const MAX_CLEAN_TEXT_LEN = 2048;
  const shards = Array.from({ length: workers }, () => ({
    worker: undefined,
    ready: false,
    readyPromise: undefined,
    pending: new Map(),
    generation: 0,
    retryAfter: 0,
  }));

  function failShard(shard, error = unavailable()) {
    shard.generation++;
    shard.ready = false;
    shard.readyPromise = undefined;
    shard.retryAfter = now() + 1000;
    const oldWorker = shard.worker;
    shard.worker = undefined;
    for (const job of shard.pending.values()) job.reject(error);
    shard.pending.clear();
    if (oldWorker) {
      try { void oldWorker.terminate(); } catch {}
    }
  }

  function ensureShard(shard) {
    if (closed) return Promise.reject(closed);
    if (shard.worker && shard.ready) return Promise.resolve(shard);
    if (shard.readyPromise) return shard.readyPromise;
    if (now() < shard.retryAfter) return Promise.reject(unavailable());
    const gen = ++shard.generation;
    let worker;
    try { worker = spawnWorker(); }
    catch { failShard(shard); return Promise.reject(unavailable()); }
    shard.worker = worker;
    worker.unref();
    let resolveReady, rejectReady;
    const readyPromise = new Promise((res, rej) => { resolveReady = res; rejectReady = rej; });
    shard.readyPromise = readyPromise;
    const isCurrent = () => !closed && shard.generation === gen && shard.worker === worker;

    worker.on('error', () => {
      if (!isCurrent()) return;
      const err = unavailable();
      rejectReady(err);
      failShard(shard, err);
    });
    worker.on('exit', () => {
      if (!isCurrent()) return;
      const err = unavailable();
      rejectReady(err);
      failShard(shard, err);
    });
    worker.on('message', (message) => {
      if (!isCurrent()) return;
      if (message?.type === 'ready') {
        shard.ready = true;
        resolveReady(shard);
        return;
      }
      if (message?.type === 'init-failed') {
        const err = unavailable('OUTPUT_GUARD_INIT_FAILED');
        rejectReady(err);
        failShard(shard, err);
        return;
      }
      const job = shard.pending.get(message?.id);
      if (!job) return;
      shard.pending.delete(message.id);
      if (!shard.pending.size) worker.unref();
      if (message.ok === true && typeof message.result === 'string') {
        if (job.cacheKey !== undefined && message.result === job.cacheKey) {
          if (cleanTextCache.size >= MAX_CLEAN_CACHE) cleanTextCache.delete(cleanTextCache.values().next().value);
          cleanTextCache.add(job.cacheKey);
        }
        job.resolve(message.result);
      }
      else job.reject(unavailable());
    });
    return readyPromise;
  }

  async function ready() {
    await Promise.all(shards.map((shard) => ensureShard(shard)));
  }

  function sanitize(text, options = {}, scopeSecret) {
    if (typeof text !== 'string') return Promise.reject(new TypeError('Output guard input must be text'));
    if (closed) return Promise.reject(closed);
    if (text.length === 0) return '';
    const cacheable = options.transport === true && options.final === true && !options.reasoning
      && text.length <= MAX_CLEAN_TEXT_LEN
      && (!scopeSecret || !text.includes(scopeSecret));
    if (cacheable && cleanTextCache.has(text)) {
      cleanTextCache.delete(text);
      cleanTextCache.add(text);
      return text;
    }
    const shardIndex = options.recipientId !== undefined && options.recipientId !== null
      ? hashShard(options.recipientId, workers)
      : (rrCursor = (rrCursor + 1) % workers);
    const shard = shards[shardIndex];
    const cleanOptions = {
      final: options.final,
      reasoning: options.reasoning,
      transport: options.transport,
      method: options.method,
      recipientId: options.recipientId !== undefined && options.recipientId !== null ? String(options.recipientId) : undefined,
    };
    const dispatch = (activeShard) => new Promise((resolve, reject) => {
      if (closed || !activeShard.worker || !activeShard.ready) { reject(closed ?? unavailable()); return; }
      const id = ++nextId;
      activeShard.pending.set(id, { resolve, reject, cacheKey: cacheable && !scopeSecret ? text : undefined });
      activeShard.worker.ref();
      try {
        activeShard.worker.postMessage({ id, text, options: cleanOptions, scopeSecret });
      } catch {
        activeShard.pending.delete(id);
        if (!activeShard.pending.size) activeShard.worker.unref();
        reject(unavailable());
      }
    });
    if (shard.worker && shard.ready) return dispatch(shard);
    return ensureShard(shard).then(dispatch);
  }

  async function close() {
    if (closed) return;
    closed = unavailable('OUTPUT_GUARD_CLOSED');
    await Promise.allSettled(shards.map((shard) => {
      const worker = shard.worker;
      shard.generation++;
      shard.ready = false;
      shard.readyPromise = undefined;
      shard.worker = undefined;
      for (const job of shard.pending.values()) job.reject(closed);
      shard.pending.clear();
      if (!worker) return undefined;
      try { return worker.terminate(); } catch { return undefined; }
    }));
  }

  return Object.freeze({ ready, sanitize, close, workers });
}
