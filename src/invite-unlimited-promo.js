import { randomBytes } from "node:crypto";
import { chmodSync, closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

export const DEFAULT_INVITE_PROMO_ID = "invite-30-unlimited-20261206";
export const DEFAULT_INVITE_PROMO_THRESHOLD = 30;
// 2026-12-07 24:00:00 BJT == 2026-12-08 00:00:00 BJT == 2026-12-07T16:00:00.000Z
export const DEFAULT_INVITE_PROMO_END_AT = "2026-12-07T16:00:00.000Z";
export const DEFAULT_INVITE_PROMO_END_LABEL = "12月7日 24:00";

const bjtClockFormatter = new Intl.DateTimeFormat("zh-CN", {
	timeZone: "Asia/Shanghai",
	month: "numeric",
	day: "numeric",
	hour: "2-digit",
	minute: "2-digit",
	hourCycle: "h23",
});

export function formatBeijingShort(isoOrMs) {
	const ms = typeof isoOrMs === "number" ? isoOrMs : Date.parse(String(isoOrMs || ""));
	if (!Number.isFinite(ms)) return "";
	const parts = Object.fromEntries(bjtClockFormatter.formatToParts(new Date(ms)).map((p) => [p.type, p.value]));
	return `${parts.month}月${parts.day}日 ${parts.hour}:${parts.minute}`;
}

function validUserId(userId) {
	const value = String(userId ?? "").trim();
	return /^[1-9]\d{0,20}$/.test(value) ? value : "";
}

function atomicWriteJsonSync(file, data) {
	const target = resolve(file);
	mkdirSync(dirname(target), { recursive: true });
	const tmp = `${target}.tmp.${process.pid}.${Date.now()}.${randomBytes(4).toString("hex")}`;
	const fd = openSync(tmp, "wx", 0o600);
	try {
		writeFileSync(fd, JSON.stringify(data, null, 2) + "\n", "utf8");
		fsyncSync(fd);
	} finally { closeSync(fd); }
	try { chmodSync(tmp, 0o600); } catch {}
	try { renameSync(tmp, target); }
	catch (err) { try { unlinkSync(tmp); } catch {} throw err; }
}

/**
 * Time-bounded referral unlimited-token promo store.
 * - Counts ONLY new valid referrals whose binding started at/after `startAt`
 *   and verified strictly before `endAt`.
 * - Once an inviter reaches `threshold` (30), unlocks unlimited token usage
 *   immediately until `endAt` (2026-12-07 24:00 BJT).
 * - Automatically expires at `endAt` with zero cron or manual intervention.
 * - Strictly grants token billing exemption ONLY (never admin privileges).
 */
export function createInviteUnlimitedPromo({
	file,
	id = DEFAULT_INVITE_PROMO_ID,
	startAt,
	endAt = DEFAULT_INVITE_PROMO_END_AT,
	endLabel = DEFAULT_INVITE_PROMO_END_LABEL,
	threshold = DEFAULT_INVITE_PROMO_THRESHOLD,
	now = Date.now,
} = {}) {
	if (!file || typeof file !== "string") throw new Error("Invite promo requires a state file path");
	if (!Number.isSafeInteger(threshold) || threshold < 1 || threshold > 10000) throw new RangeError("Invalid promo threshold");
	const endMs = typeof endAt === "number" ? endAt : Date.parse(String(endAt));
	if (!Number.isFinite(endMs)) throw new RangeError("Invalid promo endAt");

	let state;
	let loadedFromDisk = false;
	try {
		const raw = JSON.parse(readFileSync(resolve(file), "utf8"));
		if (raw && typeof raw === "object" && raw.id === id && typeof raw.startAt === "string" && Number.isFinite(Date.parse(raw.startAt))) {
			state = {
				version: 1,
				id,
				startAt: raw.startAt,
				endAt: new Date(endMs).toISOString(),
				endLabel: String(endLabel || DEFAULT_INVITE_PROMO_END_LABEL),
				threshold,
				qualifiedInvitees: raw.qualifiedInvitees && typeof raw.qualifiedInvitees === "object" && !Array.isArray(raw.qualifiedInvitees)
					? { ...raw.qualifiedInvitees } : {},
				inviters: raw.inviters && typeof raw.inviters === "object" && !Array.isArray(raw.inviters)
					? Object.fromEntries(Object.entries(raw.inviters).map(([k, v]) => [k, {
						count: Number.isSafeInteger(v?.count) && v.count >= 0 ? v.count : 0,
						unlockedAt: typeof v?.unlockedAt === "string" ? v.unlockedAt : null,
					}]))
					: {},
			};
			loadedFromDisk = true;
		}
	} catch {}

	if (!state) {
		const initialStartMs = startAt !== undefined
			? (typeof startAt === "number" ? startAt : Date.parse(String(startAt)))
			: now();
		if (!Number.isFinite(initialStartMs)) throw new RangeError("Invalid promo startAt");
		state = {
			version: 1,
			id,
			startAt: new Date(initialStartMs).toISOString(),
			endAt: new Date(endMs).toISOString(),
			endLabel: String(endLabel || DEFAULT_INVITE_PROMO_END_LABEL),
			threshold,
			qualifiedInvitees: {},
			inviters: {},
		};
	}

	const startMs = Date.parse(state.startAt);
	const startLabel = formatBeijingShort(startMs);
	if (!loadedFromDisk) {
		atomicWriteJsonSync(file, state);
	}

	let writeChain = Promise.resolve();
	function persist() {
		const snapshot = structuredClone(state);
		writeChain = writeChain.then(() => {
			atomicWriteJsonSync(file, snapshot);
		});
		return writeChain;
	}

	function isActive(timestamp = now()) {
		return timestamp >= startMs && timestamp < endMs;
	}

	function isUnlocked(userId, timestamp = now()) {
		if (!isActive(timestamp)) return false;
		const uid = validUserId(userId);
		if (!uid) return false;
		const entry = state.inviters[uid];
		return Boolean(entry && entry.count >= state.threshold && entry.unlockedAt);
	}

	function getStatus(userId, timestamp = now()) {
		if (!isActive(timestamp)) return null;
		const uid = validUserId(userId);
		const entry = uid ? state.inviters[uid] : undefined;
		const count = entry?.count || 0;
		const unlocked = Boolean(entry && count >= state.threshold && entry.unlockedAt);
		return {
			active: true,
			id: state.id,
			startAt: state.startAt,
			endAt: state.endAt,
			startLabel,
			endLabel: state.endLabel,
			threshold: state.threshold,
			count,
			remaining: Math.max(0, state.threshold - count),
			unlocked,
			unlockedAt: entry?.unlockedAt || null,
		};
	}

	async function recordQualifiedInvite({ inviterId, inviteeId, boundAt, verifiedAt = now() } = {}) {
		if (!isActive(verifiedAt)) return { counted: false, reason: "outside_window" };
		const inviter = validUserId(inviterId);
		const invitee = validUserId(inviteeId);
		if (!inviter || !invitee || inviter === invitee) return { counted: false, reason: "invalid_user" };
		if (boundAt !== undefined && boundAt !== null) {
			const boundMs = typeof boundAt === "number" ? boundAt : Date.parse(String(boundAt));
			if (!Number.isFinite(boundMs) || boundMs < startMs) {
				return { counted: false, reason: "bound_before_promo" };
			}
		}
		if (Object.hasOwn(state.qualifiedInvitees, invitee)) {
			const entry = state.inviters[inviter];
			const count = entry?.count || 0;
			return {
				counted: false,
				reason: "duplicate_invitee",
				count,
				threshold: state.threshold,
				remaining: Math.max(0, state.threshold - count),
				unlocked: Boolean(entry?.unlockedAt),
				justUnlocked: false,
				endLabel: state.endLabel,
			};
		}
		state.qualifiedInvitees[invitee] = inviter;
		const prev = state.inviters[inviter] || { count: 0, unlockedAt: null };
		const nextCount = prev.count + 1;
		const wasUnlocked = Boolean(prev.unlockedAt);
		const unlockedAt = prev.unlockedAt || (nextCount >= state.threshold ? new Date(verifiedAt).toISOString() : null);
		state.inviters[inviter] = { count: nextCount, unlockedAt };
		await persist();
		return {
			counted: true,
			count: nextCount,
			threshold: state.threshold,
			remaining: Math.max(0, state.threshold - nextCount),
			unlocked: Boolean(unlockedAt),
			justUnlocked: !wasUnlocked && Boolean(unlockedAt),
			startLabel,
			endLabel: state.endLabel,
			endAt: state.endAt,
		};
	}

	function describe() {
		const unlockedUsers = Object.values(state.inviters).filter((e) => e.unlockedAt).length;
		return {
			id: state.id,
			active: isActive(),
			startAt: state.startAt,
			endAt: state.endAt,
			startLabel,
			endLabel: state.endLabel,
			threshold: state.threshold,
			qualifiedInvitees: Object.keys(state.qualifiedInvitees).length,
			unlockedUsers,
		};
	}

	return Object.freeze({
		isActive,
		isUnlocked,
		getStatus,
		recordQualifiedInvite,
		describe,
		flush: () => writeChain,
	});
}
