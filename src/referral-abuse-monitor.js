import { canonicalTelegramUserId, runSyncAdminCallback, synchronousAdminRole } from './admin-auth.js';
import { REFERRAL_ABUSE_MINIMUM_INVITES, REFERRAL_ABUSE_UNUSED_DENOMINATOR, REFERRAL_ABUSE_UNUSED_NUMERATOR } from './referral-abuse-policy.js';

const USER_ID = /^[1-9]\d*$/;
const HASH = /^[a-f0-9]{64}$/;
const FRESH_MS = 120_000;
const SUPPORT_HANDLE = String(process.env.TELEGRAM_SUPPORT_HANDLE || '@your_support').trim();
const SUPPORT_URL = String(process.env.TELEGRAM_SUPPORT_URL || 'https://t.me/your_support').trim();
const NOTICE = `检测到邀请行为异常，你的账号已暂停使用。请联系管理员 ${SUPPORT_HANDLE} 核实后恢复：\n${SUPPORT_URL}`;
const isId = id => typeof id === 'string' && USER_ID.test(id) && Number.isSafeInteger(Number(id));
const count = n => Number.isSafeInteger(n) && n >= 0;
const clone = value => JSON.parse(JSON.stringify(value));
const error = code => Object.assign(new Error(code), { code });

/** Small enforcement controller; scan() is an injected incremental worker query. */
export function createReferralAbuseMonitor({ registry, ledger, isAdmin, actorId, telegram,
  invalidateUser, scan, loadState, saveState, policyStartedAtMs, now = Date.now,
  intervalMs = 60_000, onEvent, evidenceVersion = () => 0 } = {}) {
  if (!registry || !['getUser', 'setBanned'].every(k => typeof registry[k] === 'function')
    || typeof ledger?.flush !== 'function' || typeof isAdmin !== 'function' || !isId(String(actorId))
    || typeof telegram?.sendMessage !== 'function' || typeof invalidateUser !== 'function'
    || ![scan, loadState, saveState, now, evidenceVersion].every(fn => typeof fn === 'function')
    || !count(policyStartedAtMs) || !Number.isSafeInteger(intervalMs) || intervalMs < 1_000) {
    throw new TypeError('Invalid referral abuse monitor configuration');
  }
  actorId = String(actorId);
  const originalSetBanned = registry.setBanned;
  const generations = new Map();
  const manualInFlight = new Map();
  let state, ready, timer, flight, stopped = false, started = false, fault = null;
  let writes = Promise.resolve();
  let cursor = 0;
  const counters = { scans: 0, scannedCandidates: 0, newBans: 0, skipped: 0, errors: 0, notifications: 0 };

  function emit(reason) {
    try { onEvent?.({ event: 'referralAbuseMonitor', reason }); } catch {}
  }
  function validEvidence(row, { eligible = false } = {}) {
    const t = now();
    return row && isId(row.inviterId) && row.policyStartedAtMs === policyStartedAtMs
      && count(row.totalInvites) && count(row.unusedInvites) && row.unusedInvites <= row.totalInvites
      && row.unknownCount === 0 && row.invalidRows === 0
      && typeof row.invitationSetHash === 'string' && HASH.test(row.invitationSetHash)
      && count(row.observedAtMs) && row.observedAtMs <= t && t - row.observedAtMs <= FRESH_MS
      && (!eligible || row.eligible === true && row.totalInvites >= REFERRAL_ABUSE_MINIMUM_INVITES
        && BigInt(row.unusedInvites) * BigInt(REFERRAL_ABUSE_UNUSED_DENOMINATOR) >= BigInt(row.totalInvites) * BigInt(REFERRAL_ABUSE_UNUSED_NUMERATOR));
  }
  function rowFor(result, id) {
    if (!result || !Array.isArray(result.checked)) return null;
    const rows = result.checked.filter(row => row?.inviterId === id);
    return rows.length === 1 && validEvidence(rows[0]) ? rows[0] : null;
  }
  function record(id) { return state.users[id] ||= {}; }
  async function persist() {
    const snapshot = clone(state);
    const next = writes.then(() => saveState(snapshot));
    writes = next.catch(() => {});
    try { await next; }
    catch { fault = 'state-persistence-failed'; counters.errors++; emit(fault); throw error('REFERRAL_GUARD_STATE_FAILED'); }
  }
  function approved(id, evidence) {
    const saved = state.users[id];
    return saved?.approvalPending || count(saved?.approvedTotal) && evidence.totalInvites <= saved.approvedTotal;
  }
  async function approvalBaseline(id) {
    const saved = record(id);
    saved.approvalPending = true;
    saved.approvedAt = now();
    try {
      await ledger.flush();
      const evidence = rowFor(await scan({ userId: id }), id);
      if (evidence) {
        saved.approvedTotal = Math.max(saved.approvedTotal || 0, evidence.totalInvites);
        saved.approvedSetHash = evidence.invitationSetHash;
        saved.approvalPending = false;
      }
    } catch { emit('approval-baseline-pending'); }
    await persist();
  }
  async function wrappedSetBanned(value, banned, settings = {}) {
    const id = canonicalTelegramUserId(value);
    const adminId = canonicalTelegramUserId(settings?.actorId);
    if (!id || !adminId) throw error('INVALID_TELEGRAM_USER');
    if (typeof banned !== 'boolean') throw error('INVALID_USER_BAN_FLAG');
    const assertion = settings?.assertAuthorized;
    if (typeof assertion !== 'function') throw error('INVALID_USER_REGISTRY_OPTIONS');
    const assertAuthorized = () => {
      if (synchronousAdminRole(isAdmin, adminId) !== true) throw error('ADMIN_ACCESS_DENIED');
      if (synchronousAdminRole(isAdmin, id) !== false) throw error('ADMIN_PROTECTED_USER');
      runSyncAdminCallback(assertion, true);
    };
    assertAuthorized();
    generations.set(id, (generations.get(id) || 0) + 1);
    manualInFlight.set(id, (manualInFlight.get(id) || 0) + 1);
    try {
      const result = await originalSetBanned.call(registry, id, banned, { ...settings, actorId: adminId, assertAuthorized });
      // Only a confirmed registry change can grant a manual exemption. The worker
      // holds off while this call runs and reconciles interrupted automatic bans.
      if (!banned && result?.id === id && result.banned === false) await approvalBaseline(id);
      return result;
    } finally {
      const remaining = manualInFlight.get(id) - 1;
      if (remaining) manualInFlight.set(id, remaining); else manualInFlight.delete(id);
    }
  }
  async function enforce(candidate) {
    const id = candidate?.inviterId;
    if (!validEvidence(candidate, { eligible: true }) || synchronousAdminRole(isAdmin, id) !== false || id === actorId || manualInFlight.has(id)) return false;
    const generation = generations.get(id) || 0;
    // Most cached candidates may already be banned or reviewed: do not flush or
    // query their ledger evidence on every empty periodic check.
    const profile = await registry.getUser(id);
    if (stopped || fault || !profile || profile.id !== id || typeof profile.banned !== 'boolean'
      || manualInFlight.has(id) || generation !== (generations.get(id) || 0)) return false;
    const existing = state.users[id];
    if (profile.banned) {
      if (existing?.lastEnforcement?.phase === 'pending' && profile.bannedBy === actorId) {
        existing.lastEnforcement.phase = 'banned';
        await persist();
      }
      return false;
    }
    if (!existing?.approvalPending && count(existing?.approvedTotal) && candidate.totalInvites <= existing.approvedTotal) return false;
    await ledger.flush();
    const version = evidenceVersion();
    const evidence = rowFor(await scan({ userId: id }), id);
    if (stopped || fault || !validEvidence(evidence, { eligible: true }) || manualInFlight.has(id)
      || generation !== (generations.get(id) || 0) || synchronousAdminRole(isAdmin, id) !== false || evidenceVersion() !== version) return false;
    const saved = record(id);
    // Only a confirmed ban followed by a persisted unban establishes offline
    // approval. A pending request can also mean the registry write failed.
    if (saved.lastEnforcement?.phase === 'banned'
      && !saved.approvalPending && (!count(saved.approvedTotal)
        || saved.approvedTotal < saved.lastEnforcement.totalInvites)) {
      await approvalBaseline(id);
      return false;
    }
    if (saved.approvalPending) {
      saved.approvedTotal = Math.max(saved.approvedTotal || 0, evidence.totalInvites);
      saved.approvedSetHash = evidence.invitationSetHash;
      saved.approvalPending = false;
      await persist();
      return false;
    }
    if (approved(id, evidence)) return false;
    const check = () => {
      if (stopped || fault || manualInFlight.has(id) || synchronousAdminRole(isAdmin, actorId) !== true || synchronousAdminRole(isAdmin, id) !== false
        || generation !== (generations.get(id) || 0) || approved(id, evidence)
        || evidenceVersion() !== version || !validEvidence(evidence, { eligible: true })) throw error('REFERRAL_GUARD_STALE_DECISION');
    };
    check();
    saved.lastEnforcement = { totalInvites: evidence.totalInvites, unusedInvites: evidence.unusedInvites,
      invitationSetHash: evidence.invitationSetHash, at: now(), phase: 'pending' };
    delete saved.notificationAttemptedAt;
    await persist();
    let committed = false;
    try {
      const result = await originalSetBanned.call(registry, id, true, { actorId,
        assertAuthorized: check, onCommit: () => { check(); committed = true; } });
      if (result?.banned !== true) throw error('REFERRAL_GUARD_BAN_UNCONFIRMED');
    } catch (cause) {
      if (!committed) { saved.lastEnforcement.phase = 'cancelled'; await persist(); }
      throw cause;
    }
    saved.lastEnforcement.phase = 'banned';
    counters.newBans++;
    try { await invalidateUser(id); } catch { emit('runtime-invalidation-failed'); }
    saved.notificationAttemptedAt = now();
    await persist();
    // At most one attempt per enforcement; a transport timeout must not spam.
    let timeout;
    try {
      await Promise.race([telegram.sendMessage(id, NOTICE, { link_preview_options: { is_disabled: true } }),
        new Promise((_, reject) => { timeout = setTimeout(() => reject(error('NOTICE_TIMEOUT')), 10_000); timeout.unref?.(); })]);
      counters.notifications++;
    } catch { emit('notification-failed'); }
    finally { clearTimeout(timeout); }
    return true;
  }
  async function performRun() {
    if (!started || stopped || fault) return status();
    counters.scans++;
    let result;
    try { result = await scan({}); }
    catch { counters.errors++; emit('candidate-query-failed'); return status(); }
    if (!Array.isArray(result?.candidates) || result.candidates.length > 100_000) {
      counters.errors++; emit('candidate-query-invalid'); return status();
    }
    const candidates = result.candidates;
    let bans = 0, inspected = 0;
    // Fair cursor bounds work even if many candidates are already banned.
    const maximum = Math.min(candidates.length, 12);
    const offset = candidates.length ? cursor % candidates.length : 0;
    while (!stopped && !fault && bans < 3 && inspected < maximum) {
      const candidate = candidates[(offset + inspected) % candidates.length];
      inspected++; counters.scannedCandidates++;
      try { if (await enforce(candidate)) bans++; else counters.skipped++; }
      catch { counters.errors++; emit('enforcement-failed'); }
    }
    cursor = candidates.length ? (offset + inspected) % candidates.length : 0;
    return status();
  }
  function run() {
    if (flight) return flight;
    flight = Promise.resolve().then(performRun).finally(() => { flight = undefined; });
    return flight;
  }
  function status() { return { started, stopped, fault, policyStartedAtMs, ...counters }; }
  function start() {
    if (ready) return ready;
    ready = (async () => {
      const loaded = await loadState();
      if (loaded === null || loaded === undefined) {
        state = { version: 1, policyStartedAtMs, users: {} };
        await persist();
      } else {
        if (loaded.version !== 1 || loaded.policyStartedAtMs !== policyStartedAtMs
          || !loaded.users || typeof loaded.users !== 'object' || Array.isArray(loaded.users)
          || Object.entries(loaded.users).some(([id, row]) => !isId(id) || !row || typeof row !== 'object'
            || row.approvedTotal !== undefined && !count(row.approvedTotal)
            || row.approvedSetHash !== undefined && !HASH.test(row.approvedSetHash))) {
          fault = 'state-invalid'; throw error('REFERRAL_GUARD_STATE_INVALID');
        }
        state = clone(loaded);
      }
      if (stopped) return status();
      if (registry.setBanned !== originalSetBanned) throw error('REFERRAL_GUARD_CONCURRENT_INSTALL');
      registry.setBanned = wrappedSetBanned;
      started = true;
      timer = setInterval(() => { void run(); }, intervalMs);
      timer.unref?.();
      return status();
    })();
    return ready;
  }
  async function close() {
    stopped = true;
    clearInterval(timer);
    if (registry.setBanned === wrappedSetBanned) registry.setBanned = originalSetBanned;
    await flight;
    await writes;
    return status();
  }
  return { start, close, status, run };
}
