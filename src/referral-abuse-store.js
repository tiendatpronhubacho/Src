import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';

const branch = '["referralBindings"]';
const uidPattern = /^[1-9]\d*$/;
const keyPattern = /^[a-f0-9]{24}$/;
export const referralUserKey = id => createHash('sha256').update(String(id)).digest('hex').slice(0, 24);
const validId = id => typeof id === 'string' && uidPattern.test(id) && Number.isSafeInteger(Number(id));
const yieldTurn = () => new Promise(resolve => setImmediate(resolve));

/** Read only the invitation metadata and usage counters required by the policy. */
export function createReferralAbuseStore({ ledgerFile, policyStartedAtMs } = {}) {
  if (typeof ledgerFile !== 'string' || !ledgerFile || !Number.isSafeInteger(policyStartedAtMs) || policyStartedAtMs < 0) {
    throw new TypeError('Invalid invitation database configuration');
  }
  const cutoff = new Date(policyStartedAtMs).toISOString();
  const db = new DatabaseSync(ledgerFile, { readOnly: true });
  db.exec('PRAGMA query_only=ON; PRAGMA busy_timeout=1000; PRAGMA cache_size=-2048;');
  const stats = { startupScans: 0, fullScans: 0, targetedReads: 0, metadataRowsRead: 0 };
  const selected = `SELECT name AS inviteeKey,
    json_extract(value,'$.inviterId') AS inviterId,
    json_extract(value,'$.inviterKey') AS inviterKey,
    json_extract(value,'$.startedAt') AS startedAt
    FROM nodes WHERE parent=? AND kind='value' AND json_extract(value,'$.startedAt')>=?`;
  const recent = db.prepare(selected);
  const forInviter = db.prepare(selected + ` AND json_extract(value,'$.inviterId')=?`);
  const binding = db.prepare(`SELECT name AS inviteeKey,
    json_extract(value,'$.inviterId') AS inviterId,
    json_extract(value,'$.inviterKey') AS inviterKey,
    json_extract(value,'$.startedAt') AS startedAt FROM nodes WHERE path=? AND kind='value'`);
  const reward = db.prepare(`SELECT json_extract(value,'$') AS rewardedInviterKey FROM nodes WHERE path=? AND kind='value'`);
  const account = db.prepare(`SELECT CASE WHEN json_type(value,'$.lifetime.messages')='integer'
    THEN json_extract(value,'$.lifetime.messages') ELSE NULL END AS messages FROM nodes WHERE path=? AND kind='value'`);
  const revision = db.prepare('SELECT revision FROM metadata WHERE id=1');
  let closed = false;
  function enrich(value) {
    stats.metadataRowsRead++;
    const row = { ...value };
    const stamp = typeof row.startedAt === 'string' ? Date.parse(row.startedAt) : NaN;
    if (Number.isFinite(stamp) && stamp < policyStartedAtMs) return null;
    row.rewardedInviterKey = reward.get(JSON.stringify(['inviteRewards', row.inviteeKey]))?.rewardedInviterKey ?? null;
    // A binding alone is not a successful invitation and must not affect bans.
    if (row.rewardedInviterKey === null) return null;
    const accountRow = account.get(JSON.stringify(['accounts', row.inviteeKey]));
    row.messages = accountRow === undefined ? 0 : (accountRow.messages ?? null);
    const validTimestamp = Number.isFinite(stamp) && stamp >= policyStartedAtMs && new Date(stamp).toISOString() === row.startedAt;
    const inconsistent = !validId(row.inviterId) || !keyPattern.test(row.inviteeKey)
      || row.inviterKey !== referralUserKey(row.inviterId)
      || row.rewardedInviterKey !== row.inviterKey || !validTimestamp;
    return { row, inconsistent };
  }
  async function snapshot(statement, args, { batchSize = 128 } = {}) {
    if (closed) throw new Error('Invitation store closed');
    const rows = []; const invalidInviters = new Set(); let count = 0;
    db.exec('BEGIN');
    try {
      const ledgerRevision = revision.get().revision;
      for (const raw of statement.iterate(...args)) {
        const entry = enrich(raw);
        if (entry) {
          if (entry.inconsistent && validId(entry.row.inviterId)) invalidInviters.add(entry.row.inviterId);
          if (validId(entry.row.inviterId)) rows.push(entry.row);
        }
        if (++count % batchSize === 0) await yieldTurn();
      }
      db.exec('ROLLBACK');
      return { rows, invalidInviters: [...invalidInviters], ledgerRevision };
    } catch (error) { try { db.exec('ROLLBACK'); } catch {} throw error; }
  }
  return {
    async loadRecent() {
      stats.startupScans++; stats.fullScans++;
      return snapshot(recent, [branch, cutoff]);
    },
    async readInviter(inviterId) {
      if (!validId(inviterId)) throw new TypeError('Invalid inviter ID');
      stats.targetedReads++;
      return snapshot(forInviter, [branch, cutoff, inviterId]);
    },
    readInvitee(inviteeId) {
      if (!validId(inviteeId) || closed) throw new TypeError('Invalid invitee ID');
      stats.targetedReads++;
      db.exec('BEGIN');
      try {
        const ledgerRevision = revision.get().revision;
        const raw = binding.get(JSON.stringify(['referralBindings', referralUserKey(inviteeId)]));
        const result = raw ? enrich(raw) : null;
        db.exec('ROLLBACK');
        return { ...result, ledgerRevision };
      } catch (error) { try { db.exec('ROLLBACK'); } catch {} throw error; }
    },
    statistics: () => ({ ...stats, sqliteCacheKiB: 2048, policyStartedAtMs }),
    close() { if (!closed) { closed = true; db.close(); } },
  };
}
