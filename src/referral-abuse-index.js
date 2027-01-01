import { evaluateReferralAbuse, REFERRAL_ABUSE_GRACE_MS, REFERRAL_ABUSE_STARTED_AT_MS } from './referral-abuse-policy.js';

const KEY = /^[a-f0-9]{24}$/;
const idFor = value => {
  const id = String(value);
  if (!/^[1-9]\d*$/.test(id) || !Number.isSafeInteger(Number(id))) throw new TypeError('Invalid inviter ID');
  return id;
};
const timeFor = value => {
  if (!Number.isSafeInteger(value) || value < 0) throw new TypeError('Invalid observation timestamp');
  return value;
};
const timestampFor = value => {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) && parsed >= 0 && new Date(parsed).toISOString() === value ? parsed : null;
};
const normalizedRow = row => {
  if (!row || typeof row !== 'object' || Array.isArray(row) || typeof row.inviteeKey !== 'string' || !KEY.test(row.inviteeKey)) {
    throw new TypeError('Invalid referral index record');
  }
  return { inviteeKey: row.inviteeKey, inviterId: idFor(row.inviterId),
    inviterKey: typeof row.inviterKey === 'string' ? row.inviterKey : null,
    rewardedInviterKey: typeof row.rewardedInviterKey === 'string' ? row.rewardedInviterKey : null,
    startedAt: typeof row.startedAt === 'string' ? row.startedAt : null,
    messages: Number.isSafeInteger(row.messages) && row.messages >= 0 ? row.messages : null };
};
const usageKind = n => n === null ? 'unknown' : n === 0 ? 'zero' : 'used';
const sameEvidence = (a, b) => a.inviterId === b.inviterId && a.inviterKey === b.inviterKey
  && a.rewardedInviterKey === b.rewardedInviterKey && a.startedAt === b.startedAt
  && usageKind(a.messages) === usageKind(b.messages);
const batchSize = (value, cap) => {
  if (!Number.isSafeInteger(value) || value < 1) throw new TypeError('Invalid index batch size');
  return Math.min(value, cap);
};

// Indexed heap holds at most one pending deadline per invitee; updates remove
// their earlier entry instead of accumulating stale maturity events.
class DeadlineHeap {
  items = [];
  positions = new Map();
  before(a, b) { return a.at < b.at || a.at === b.at && a.key < b.key; }
  swap(a, b) {
    [this.items[a], this.items[b]] = [this.items[b], this.items[a]];
    this.positions.set(this.items[a].key, a); this.positions.set(this.items[b].key, b);
  }
  up(index) {
    while (index > 0) {
      const parent = (index - 1) >> 1;
      if (!this.before(this.items[index], this.items[parent])) break;
      this.swap(index, parent); index = parent;
    }
    return index;
  }
  down(index) {
    for (;;) {
      const left = index * 2 + 1, right = left + 1;
      if (left >= this.items.length) return;
      const next = right < this.items.length && this.before(this.items[right], this.items[left]) ? right : left;
      if (!this.before(this.items[next], this.items[index])) return;
      this.swap(index, next); index = next;
    }
  }
  remove(key) {
    const index = this.positions.get(key);
    if (index === undefined) return null;
    const old = this.items[index], last = this.items.pop(); this.positions.delete(key);
    if (index < this.items.length) {
      this.items[index] = last; this.positions.set(last.key, index);
      this.down(this.up(index));
    }
    return old;
  }
  set(key, at) {
    this.remove(key);
    this.positions.set(key, this.items.length); this.items.push({ key, at }); this.up(this.items.length - 1);
  }
  peek() { return this.items[0] ?? null; }
  pop() { return this.items.length ? this.remove(this.items[0].key) : null; }
}

/** In-memory metadata only. All database I/O and yielding belong to the worker. */
export function createReferralAbuseIndex({ rows = [], nowMs = Date.now(), graceMs = REFERRAL_ABUSE_GRACE_MS,
  policyStartedAtMs = REFERRAL_ABUSE_STARTED_AT_MS } = {}) {
  timeFor(nowMs); timeFor(graceMs); timeFor(policyStartedAtMs);
  if (!Array.isArray(rows)) throw new TypeError('Referral rows required');
  const groups = new Map(), byInvitee = new Map(), dirty = new Set(), deadlines = new DeadlineHeap();

  const remove = key => {
    const old = byInvitee.get(key);
    if (!old) return false;
    const group = groups.get(old.inviterId); group.delete(key);
    if (!group.size) groups.delete(old.inviterId);
    byInvitee.delete(key); deadlines.remove(key); dirty.add(old.inviterId); return true;
  };
  const install = (row, observedAtMs) => {
    const started = timestampFor(row.startedAt);
    if (started !== null && started < policyStartedAtMs) return remove(row.inviteeKey);
    const old = byInvitee.get(row.inviteeKey);
    const changed = !old || !sameEvidence(old, row);
    if (old && old.inviterId !== row.inviterId) remove(row.inviteeKey);
    let group = groups.get(row.inviterId);
    if (!group) { group = new Map(); groups.set(row.inviterId, group); }
    group.set(row.inviteeKey, row); byInvitee.set(row.inviteeKey, row);
    if (changed) {
      dirty.add(row.inviterId); deadlines.remove(row.inviteeKey);
      const deadline = started === null ? null : started + graceMs;
      if (row.messages === 0 && Number.isSafeInteger(deadline) && deadline > observedAtMs) deadlines.set(row.inviteeKey, deadline);
    }
    return changed;
  };
  const upsert = (row, { nowMs: current = Date.now() } = {}) => install(normalizedRow(row), timeFor(current));
  const get = (inviterId, current = Date.now()) => {
    const id = idFor(inviterId);
    return evaluateReferralAbuse({ inviterId: id, referrals: [...(groups.get(id)?.values() ?? [])],
      nowMs: timeFor(current), graceMs, policyStartedAtMs });
  };
  const status = (current = Date.now()) => {
    timeFor(current);
    return { rows: byInvitee.size, inviters: groups.size, pendingInviters: dirty.size,
      pendingDeadlines: deadlines.items.length, pendingDue: deadlines.peek() !== null && deadlines.peek().at <= current,
      nextDeadlineMs: deadlines.peek()?.at ?? null };
  };
  const advance = ({ nowMs: current = Date.now(), maxEvents = 128 } = {}) => {
    timeFor(current); const limit = batchSize(maxEvents, 128); let processedEvents = 0;
    while (processedEvents < limit && deadlines.peek() && deadlines.peek().at <= current) {
      const event = deadlines.pop(), row = byInvitee.get(event.key); processedEvents++;
      if (row && row.messages === 0) dirty.add(row.inviterId);
    }
    return { processedEvents, ...status(current) };
  };
  const drain = ({ nowMs: current = Date.now(), maxInviters = 64, maxEvents = 128 } = {}) => {
    const limit = batchSize(maxInviters, 128), advanced = advance({ nowMs: current, maxEvents });
    const checked = [];
    for (let count = 0; count < limit && dirty.size; count++) {
      const id = dirty.values().next().value; const result = get(id, current);
      dirty.delete(id); checked.push(result);
    }
    return { checked, processedEvents: advanced.processedEvents, ...status(current) };
  };
  const replaceInviter = (inviterId, replacement, { nowMs: current = Date.now() } = {}) => {
    const id = idFor(inviterId); timeFor(current);
    if (!Array.isArray(replacement)) throw new TypeError('Complete inviter replacement required');
    const normalized = replacement.map(normalizedRow), seen = new Set();
    for (const row of normalized) {
      if (row.inviterId !== id || seen.has(row.inviteeKey)) throw new TypeError('Inconsistent inviter replacement');
      seen.add(row.inviteeKey);
    }
    for (const key of [...(groups.get(id)?.keys() ?? [])]) remove(key);
    for (const row of normalized) install(row, current);
    dirty.add(id);
    return get(id, current);
  };
  const lookupInvitee = inviteeKey => {
    const row = byInvitee.get(inviteeKey); return row ? { ...row } : null;
  };
  for (const row of rows) upsert(row, { nowMs });
  return { upsert, advance, drain, get, replaceInviter, lookupInvitee, status };
}
