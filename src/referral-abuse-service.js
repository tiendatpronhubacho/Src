import { Worker } from 'node:worker_threads';
import fs from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { createReferralAbuseMonitor } from './referral-abuse-monitor.js';
import { REFERRAL_ABUSE_GRACE_MS, REFERRAL_ABUSE_MINIMUM_INVITES, REFERRAL_ABUSE_UNUSED_DENOMINATOR, REFERRAL_ABUSE_UNUSED_NUMERATOR } from './referral-abuse-policy.js';

const unavailable = () => Object.assign(new Error('Referral detection unavailable'), { code: 'REFERRAL_GUARD_UNAVAILABLE' });
const POLICY_START = Date.parse('2026-11-11T14:54:11.000Z');
const SLOT = Symbol.for('deepseeknb.referral-abuse.20261111');

export function createReferralAbuseWorkerClient({ ledgerFile, policyStartedAtMs, graceMs = REFERRAL_ABUSE_GRACE_MS,
  WorkerType = Worker, now = Date.now, timeoutMs = 30000 } = {}) {
  let worker, closed = false, nextId = 0, lastFailure = -Infinity;
  const pending = new Map();
  function fail(current) {
    if (worker !== current) return;
    worker = undefined;
    lastFailure = now();
    for (const p of pending.values()) { clearTimeout(p.timer); p.reject(unavailable()); }
    pending.clear();
    void current.terminate().catch(() => {});
  }
  function ensure() {
    if (closed || !worker && now() - lastFailure < 60000) throw unavailable();
    if (worker) return worker;
    const current = new WorkerType(new URL('./referral-abuse-worker.js', import.meta.url), {
      workerData: { ledgerFile, policyStartedAtMs, graceMs },
      resourceLimits: { maxOldGenerationSizeMb: 64, maxYoungGenerationSizeMb: 8, stackSizeMb: 2 },
    });
    worker = current;
    current.on('error', () => fail(current));
    current.on('exit', () => fail(current));
    current.on('message', message => {
      if (worker !== current || !message || !Number.isSafeInteger(message.id)) return;
      const p = pending.get(message.id);
      if (!p) return;
      pending.delete(message.id); clearTimeout(p.timer);
      if (!pending.size) current.unref();
      if (message.ok === true) p.resolve(message.value);
      else { p.reject(unavailable()); fail(current); }
    });
    current.unref();
    return current;
  }
  function request(type, fields = {}) {
    if (pending.size >= 8) return Promise.reject(unavailable());
    let current;
    try { current = ensure(); } catch (error) { return Promise.reject(error); }
    const id = ++nextId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => fail(current), timeoutMs); timer.unref?.();
      pending.set(id, { resolve, reject, timer });
      current.ref();
      try { current.postMessage({ type, id, ...fields }); } catch { fail(current); }
    });
  }
  return {
    scan: options => request('scan', options),
    status: () => request('status'),
    changed(event) {
      if (closed) return;
      try { ensure().postMessage({ type: 'changed', ...event }); } catch {}
    },
    async close() {
      if (closed) return;
      closed = true;
      const current = worker;
      worker = undefined;
      for (const p of pending.values()) { clearTimeout(p.timer); p.reject(unavailable()); }
      pending.clear();
      if (current) await current.terminate();
    },
  };
}

export function installReferralLedgerHooks(ledger, changed) {
  const originals = new Map();
  const wrappers = new Map();
  for (const method of ['verifyReferralMember', 'recordUsage']) {
    const original = ledger[method];
    if (typeof original !== 'function') throw new TypeError('Expected ledger methods');
    const wrapper = function (...args) {
      const result = original.apply(this, args);
      // Observe the already-completed durable ledger operation without adding
      // detection or an extra awaited operation to the user's request path.
      void Promise.resolve(result).then(value => {
        if (method === 'verifyReferralMember' && value?.rewarded === true) {
          changed({ inviteeId: String(args[0]), inviterId: String(value.inviterId) });
        } else if (method === 'recordUsage' && value?.lifetime?.messages === 1) {
          changed({ inviteeId: String(args[0]) });
        }
      }).catch(() => {});
      return result;
    };
    originals.set(method, original); wrappers.set(method, wrapper); ledger[method] = wrapper;
  }
  return () => {
    for (const [method, original] of originals) if (ledger[method] === wrappers.get(method)) ledger[method] = original;
  };
}

export function createReferralStateStore(directory) {
  const filename = path.join(directory, 'state.json');
  return {
    async loadState() {
      await fs.mkdir(directory, { recursive: true, mode: 0o700 });
      const info = await fs.lstat(directory);
      if (!info.isDirectory() || info.isSymbolicLink()) throw unavailable();
      let handle;
      try {
        handle = await fs.open(filename, constants.O_RDONLY | constants.O_NOFOLLOW);
        const info = await handle.stat();
        if (!info.isFile() || info.nlink !== 1 || info.size > 4 * 1024 * 1024) throw unavailable();
        return JSON.parse(await handle.readFile('utf8'));
      } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
      finally { await handle?.close(); }
    },
    async saveState(value) {
      const temp = path.join(directory, '.state-' + randomUUID() + '.tmp');
      let handle;
      try {
        handle = await fs.open(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
        await handle.writeFile(JSON.stringify(value) + '\n'); await handle.sync(); await handle.close(); handle = undefined;
        await fs.rename(temp, filename);
        const dir = await fs.open(directory, constants.O_RDONLY | constants.O_DIRECTORY);
        try { await dir.sync(); } finally { await dir.close(); }
      } finally { await handle?.close(); await fs.unlink(temp).catch(() => {}); }
    },
  };
}

export async function installReferralAbuseService({ registry, ledger, isAdmin, actorId = String(process.env.TELEGRAM_OWNER_USER_ID || '1').trim(),
  telegram, invalidateUser, dataDir, intervalMs = 60000 } = {}) {
  if (globalThis[SLOT]) return globalThis[SLOT];
  const directory = path.join(dataDir, 'referral-abuse');
  const config = JSON.parse(await fs.readFile(path.join(directory, 'policy.json'), 'utf8'));
  const policyStartedAtMs = Date.parse(config.policyStartedAt);
  if (config.version !== 1 || policyStartedAtMs !== POLICY_START || config.graceMs !== REFERRAL_ABUSE_GRACE_MS
    || config.minimumInvites !== REFERRAL_ABUSE_MINIMUM_INVITES || config.unusedNumerator !== REFERRAL_ABUSE_UNUSED_NUMERATOR || config.unusedDenominator !== REFERRAL_ABUSE_UNUSED_DENOMINATOR) throw unavailable();
  const client = createReferralAbuseWorkerClient({ ledgerFile: path.join(dataDir, 'token-ledger.json.sqlite'), policyStartedAtMs, graceMs: config.graceMs });
  let evidenceGeneration = 0;
  const unhook = installReferralLedgerHooks(ledger, event => {
    evidenceGeneration++;
    client.changed(event);
  });
  let monitor;
  try {
    monitor = createReferralAbuseMonitor({ registry, ledger, isAdmin, actorId, telegram, invalidateUser,
      scan: options => client.scan(options), ...createReferralStateStore(directory), policyStartedAtMs, intervalMs,
      evidenceVersion: () => evidenceGeneration });
    await monitor.start();
  } catch (error) { unhook(); await client.close(); throw error; }
  let closed = false;
  const service = {
    policyStartedAtMs,
    monitor,
    async status() { return { policyStartedAtMs, monitor: monitor.status(), worker: await client.status() }; },
    async close() {
      if (closed) return;
      closed = true;
      await monitor.close(); unhook(); await client.close();
      if (globalThis[SLOT] === service) delete globalThis[SLOT];
    },
  };
  globalThis[SLOT] = service;
  return service;
}
