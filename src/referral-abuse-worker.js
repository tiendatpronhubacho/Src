import { parentPort, workerData, threadId } from 'node:worker_threads';
import { createReferralAbuseStore } from './referral-abuse-store.js';
import { createReferralAbuseIndex } from './referral-abuse-index.js';

const now = () => Date.now();
const store = createReferralAbuseStore(workerData);
const index = createReferralAbuseIndex({ policyStartedAtMs: workerData.policyStartedAtMs, ...(workerData.graceMs !== undefined ? { graceMs: workerData.graceMs } : {}), nowMs: now() });
const candidates = new Map();
const invalidInviters = new Set();
const pendingChanges = new Map();
const startedAtMs = now();
const initialCpu = typeof process.threadCpuUsage === 'function' ? process.threadCpuUsage() : null;
let initialized = false, errorState = null, tail = Promise.resolve(), timer, stopping = false;
let eventCount = 0, processedEventCount = 0, scanCalls = 0, maturityBatches = 0, ledgerRevision = null;
const canonical = value => typeof value === 'string' && /^[1-9]\d*$/.test(value) && Number.isSafeInteger(Number(value));
const yieldTurn = () => new Promise(resolve => setImmediate(resolve));

function statistics() {
  const cpu = initialCpu && process.threadCpuUsage(initialCpu);
  return { ...store.statistics(), initialized, healthy: !errorState, eventCount, processedEventCount,
    pendingEvents: pendingChanges.size, scanCalls, maturityBatches, candidateCount: candidates.size,
    heapUsedBytes: process.memoryUsage().heapUsed, threadId, uptimeMs: now() - startedAtMs,
    ...(cpu ? { workerThreadCpuMs: (cpu.user + cpu.system) / 1000 } : {}) };
}
function protect(evidence) {
  const invalid = invalidInviters.has(evidence.inviterId);
  return { ...evidence, ledgerRevision,
    ...(invalid ? { eligible: false, invalidRows: evidence.invalidRows + 1, reason: 'inconsistent_database_evidence' } : {}),
    ...(evidence.unknownCount ? { eligible: false, reason: 'incomplete_database_evidence' } : {}) };
}
function cache(evidence) {
  const safe = protect(evidence);
  if (safe.eligible) candidates.set(safe.inviterId, safe);
  else candidates.delete(safe.inviterId);
  return safe;
}
async function drainIndex() {
  let result;
  do {
    result = index.drain({ nowMs: now(), maxInviters: 64, maxEvents: 128 });
    maturityBatches++;
    for (const evidence of result.checked) cache(evidence);
    if (result.pendingInviters || result.pendingDue) await yieldTurn();
  } while (result.pendingInviters || result.pendingDue);
  return result.nextDeadlineMs;
}
function schedule(deadline) {
  clearTimeout(timer);
  if (stopping || errorState) return;
  if (!pendingChanges.size && deadline === null) return;
  const delay = pendingChanges.size ? 25 : Math.max(25, Math.min(2_147_000_000, deadline - now()));
  timer = setTimeout(() => enqueue(async () => {
    await processChanges();
    schedule(await drainIndex());
  }), delay);
  timer.unref();
}
async function processChanges() {
  let count = 0;
  while (pendingChanges.size) {
    const [id] = pendingChanges.keys(); pendingChanges.delete(id);
    const value = store.readInvitee(id); ledgerRevision = value.ledgerRevision;
    if (value.row) {
      if (value.inconsistent) invalidInviters.add(value.row.inviterId);
      index.upsert(value.row, { nowMs: now() });
    }
    processedEventCount++;
    if (++count % 128 === 0) await yieldTurn();
  }
}
function enqueue(action) {
  const task = tail.then(action);
  tail = task.catch(() => {
    errorState = 'REFERRAL_SCAN_UNAVAILABLE'; clearTimeout(timer);
    // A failed observation must never remain a permanently stale live cache.
    // The client restarts this isolated worker with backoff and a fresh snapshot.
    setImmediate(() => { try { store.close(); } catch {} process.exit(1); });
  });
  return task;
}

void enqueue(async () => {
  const loaded = await store.loadRecent(); ledgerRevision = loaded.ledgerRevision;
  for (const id of loaded.invalidInviters) invalidInviters.add(id);
  for (let position = 0; position < loaded.rows.length; position++) {
    index.upsert(loaded.rows[position], { nowMs: now() });
    if ((position + 1) % 128 === 0) await yieldTurn();
  }
  await processChanges();
  schedule(await drainIndex());
  initialized = true;
}).catch(() => {});

parentPort.on('message', message => {
  if (!message || typeof message !== 'object' || stopping) return;
  if (message.type === 'changed') {
    if (!canonical(message.inviteeId)) return;
    eventCount++;
    pendingChanges.set(message.inviteeId, true);
    if (initialized && !errorState) schedule(null);
    return;
  }
  const { id, type, userId } = message;
  if (!Number.isSafeInteger(id) || !['scan', 'status', 'close'].includes(type)) return;
  enqueue(async () => {
    if (type === 'status') return statistics();
    if (type === 'close') { stopping = true; clearTimeout(timer); store.close(); return { closed: true }; }
    if (errorState) throw new Error(errorState);
    scanCalls++;
    await processChanges();
    schedule(await drainIndex());
    let checked;
    if (userId !== undefined) {
      if (!canonical(userId)) throw new TypeError('Invalid inviter ID');
      const fresh = await store.readInviter(userId); ledgerRevision = fresh.ledgerRevision;
      invalidInviters.delete(userId);
      for (const invalid of fresh.invalidInviters) invalidInviters.add(invalid);
      index.replaceInviter(userId, fresh.rows, { nowMs: now() });
      checked = [cache(index.get(userId, now()))];
      schedule(await drainIndex());
    } else checked = [...candidates.values()].map(row => ({ ...row, observedAtMs: now() }));
    return { checked, candidates: checked.filter(row => row.eligible), statistics: statistics() };
  }).then(value => parentPort.postMessage({ id, ok: true, value }), () => {
    parentPort.postMessage({ id, ok: false, code: 'REFERRAL_SCAN_UNAVAILABLE' });
  });
});
