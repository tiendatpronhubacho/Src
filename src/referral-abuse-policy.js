import { createHash } from 'node:crypto';

export const REFERRAL_ABUSE_POLICY_VERSION = 'referral-unused-v1';
export const REFERRAL_ABUSE_MINIMUM_INVITES = 25;
export const REFERRAL_ABUSE_GRACE_MS = 90 * 60 * 1000;
export const REFERRAL_ABUSE_STARTED_AT_MS = Date.parse('2026-11-11T14:54:11.000Z');
export const REFERRAL_ABUSE_UNUSED_NUMERATOR = 9;
export const REFERRAL_ABUSE_UNUSED_DENOMINATOR = 10;
const KEY = /^[a-f0-9]{24}$/;
const USER_ID = /^[1-9]\d*$/;
const hash = value => createHash('sha256').update(value).digest('hex');
const userKey = id => hash(id).slice(0, 24);

function canonicalUserId(value) {
  const id = String(value);
  if (!USER_ID.test(id) || !Number.isSafeInteger(Number(id))) throw new TypeError('Invalid referral inviter ID');
  return id;
}

/**
 * Pure decision over one complete, consistent inviter snapshot.
 *
 * referrals: [{ inviteeKey, inviterKey, inviterId, rewardedInviterKey,
 *               startedAt: ISO timestamp, messages: lifetime.messages | null }]
 *
 * Only a matching binding AND recorded reward qualify. The denominator includes
 * all qualifying referrals; the unused numerator includes only known zero usage
 * after graceMs. Missing accounts/usage/timestamps never count as unused.
 *
 * Administrative approval and enforcement belong to the caller. The returned
 * invitationSetHash fingerprints the full qualified referral set independently
 * of usage/time changes, so the caller can retain its reviewed baseline.
 */
export function evaluateReferralAbuse({ inviterId, referrals, nowMs = Date.now(),
  graceMs = REFERRAL_ABUSE_GRACE_MS, policyStartedAtMs = REFERRAL_ABUSE_STARTED_AT_MS } = {}) {
  const id = canonicalUserId(inviterId);
  if (!Array.isArray(referrals)) throw new TypeError('Complete referral snapshot required');
  if (!Number.isSafeInteger(nowMs) || nowMs < 0 || !Number.isSafeInteger(graceMs) || graceMs < 0
    || !Number.isSafeInteger(policyStartedAtMs) || policyStartedAtMs < 0) {
    throw new TypeError('Invalid referral observation time');
  }
  const expectedKey = userKey(id);
  const entries = new Map();
  let invalidRows = 0;
  for (const row of referrals) {
    if (!row || typeof row !== 'object' || Array.isArray(row)) { invalidRows++; continue; }
    if (row.rewardedInviterKey !== expectedKey) continue;
    const parsed = typeof row.startedAt === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(row.startedAt)
      ? Date.parse(row.startedAt) : NaN;
    const validTimestamp = Number.isFinite(parsed) && parsed >= 0 && new Date(parsed).toISOString() === row.startedAt;
    if (validTimestamp && parsed < policyStartedAtMs) continue;
    if (row.inviterId !== id || row.inviterKey !== expectedKey
      || typeof row.inviteeKey !== 'string' || !KEY.test(row.inviteeKey) || row.inviteeKey === expectedKey) {
      invalidRows++; continue;
    }
    const messages = Number.isSafeInteger(row.messages) && row.messages >= 0 ? row.messages : null;
    const startedAtMs = validTimestamp && parsed <= nowMs ? parsed : null;
    const evidence = { messages, startedAtMs };
    const existing = entries.get(row.inviteeKey);
    if (existing && (existing.messages !== messages || existing.startedAtMs !== startedAtMs)) {
      invalidRows++;
      continue;
    }
    entries.set(row.inviteeKey, evidence);
  }

  let usedCount = 0, unusedCount = 0, awaitingObservationCount = 0, unknownCount = 0;
  for (const row of entries.values()) {
    if (row.messages === null) unknownCount++;
    else if (row.messages > 0) usedCount++;
    else if (row.startedAtMs === null) unknownCount++;
    else if (nowMs - row.startedAtMs < graceMs) awaitingObservationCount++;
    else unusedCount++;
  }
  const qualifiedInviteeKeys = [...entries.keys()].sort();
  const totalInvites = qualifiedInviteeKeys.length;
  // The signature intentionally ignores changing usage and time: approval must
  // not be invalidated just because old referrals mature or metadata changes.
  const invitationSetHash = hash(JSON.stringify([REFERRAL_ABUSE_POLICY_VERSION, policyStartedAtMs, id, qualifiedInviteeKeys]));
  const ratioMet = BigInt(unusedCount) * BigInt(REFERRAL_ABUSE_UNUSED_DENOMINATOR) >= BigInt(totalInvites) * BigInt(REFERRAL_ABUSE_UNUSED_NUMERATOR);
  const reason = invalidRows ? 'inconsistent_evidence'
    : totalInvites < REFERRAL_ABUSE_MINIMUM_INVITES ? 'below_minimum'
      : !ratioMet ? 'below_unused_ratio' : 'threshold_met';
  return {
    policyVersion: REFERRAL_ABUSE_POLICY_VERSION,
    inviterId: id,
    eligible: reason === 'threshold_met',
    reason,
    totalInvites,
    unusedInvites: unusedCount,
    usedCount,
    awaitingObservationCount,
    unknownCount,
    invalidRows,
    minimumInvites: REFERRAL_ABUSE_MINIMUM_INVITES,
    unusedThresholdNumerator: REFERRAL_ABUSE_UNUSED_NUMERATOR,
    unusedThresholdDenominator: REFERRAL_ABUSE_UNUSED_DENOMINATOR,
    graceMs,
    policyStartedAtMs,
    observedAtMs: nowMs,
    invitationSetHash,
  };
}
