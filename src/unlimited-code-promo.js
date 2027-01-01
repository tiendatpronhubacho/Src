import { createHash, randomBytes } from "node:crypto";
import { chmodSync, closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { UNLIMITED_CODE_SOURCE } from "./rmb-code-format.js";

export const DEFAULT_UNLIMITED_CODE_PROMO_ID = "unlimited-code-20261209";
// 2026-12-15 24:00:00 BJT == 2026-12-16 00:00:00 BJT == 2026-12-15T16:00:00.000Z
export const DEFAULT_UNLIMITED_CODE_END_AT = "2026-12-15T16:00:00.000Z";
export const DEFAULT_UNLIMITED_CODE_END_LABEL = "12月15日 24:00";

const EXACT_UNLIMITED_CODE = new RegExp("^" + UNLIMITED_CODE_SOURCE + "$");

function validUserId(userId) {
	const value = String(userId ?? "").trim();
	return /^[1-9]\d{0,20}$/.test(value) ? value : "";
}

export function normalizeUnlimitedCode(rawCode) {
	if (typeof rawCode !== "string") return "";
	const normalized = rawCode.trim().toUpperCase();
	return EXACT_UNLIMITED_CODE.test(normalized) ? normalized : "";
}

export function unlimitedCodeDigest(normalizedCode) {
	return createHash("sha256").update(normalizedCode).digest("hex");
}

export function generateUnlimitedCode() {
	const hex = randomBytes(8).toString("hex").toUpperCase();
	return `UNL-${hex.slice(0, 4)}-${hex.slice(4, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}`;
}

function atomicWriteJsonSync(file, data) {
	const target = resolve(file);
	mkdirSync(dirname(target), { recursive: true });
	const tmp = `${target}.tmp.${process.pid}.${Date.now()}.${randomBytes(4).toString("hex")}`;
	const fd = openSync(tmp, "wx", 0o600);
	try {
		writeFileSync(fd, JSON.stringify(data, null, 2) + "\n", "utf8");
		fsyncSync(fd);
	} finally {
		closeSync(fd);
	}
	try { chmodSync(tmp, 0o600); } catch {}
	renameSync(tmp, target);
}

/**
 * Time-bounded unlimited-token redemption code store.
 * - Stores ONLY SHA-256 digests of codes on disk (never plaintext codes).
 * - Each code is strictly single-use and unlocks unlimited token usage until `endAt`.
 * - If a user already has unlimited unlocked in this promo, redemption returns
 *   `already_unlocked` WITHOUT consuming the submitted code.
 * - Automatically expires at `endAt` (2026-12-15 24:00 BJT) with zero cron/manual work,
 *   restoring normal display and normal billing while keeping user's original balance intact.
 * - Strictly grants token billing exemption ONLY (never admin privileges).
 */
export function createUnlimitedCodePromo({
	file,
	id = DEFAULT_UNLIMITED_CODE_PROMO_ID,
	startAt,
	endAt = DEFAULT_UNLIMITED_CODE_END_AT,
	endLabel = DEFAULT_UNLIMITED_CODE_END_LABEL,
	now = Date.now,
} = {}) {
	if (!file || typeof file !== "string") throw new Error("Unlimited code promo requires a state file path");
	const endMs = typeof endAt === "number" ? endAt : Date.parse(String(endAt));
	if (!Number.isFinite(endMs)) throw new RangeError("Invalid promo endAt");

	let state;
	let loadedFromDisk = false;
	try {
		const raw = JSON.parse(readFileSync(resolve(file), "utf8"));
		if (raw && typeof raw === "object" && raw.id === id && typeof raw.startAt === "string" && Number.isFinite(Date.parse(raw.startAt))) {
			const cleanCodes = {};
			if (raw.codes && typeof raw.codes === "object" && !Array.isArray(raw.codes)) {
				for (const [digest, entry] of Object.entries(raw.codes)) {
					if (!/^[a-f0-9]{64}$/.test(digest) || !entry || typeof entry !== "object") continue;
					cleanCodes[digest] = {
						issuedAt: typeof entry.issuedAt === "string" ? entry.issuedAt : raw.startAt,
						redeemedBy: typeof entry.redeemedBy === "string" ? entry.redeemedBy : null,
						redeemedAt: typeof entry.redeemedAt === "string" ? entry.redeemedAt : null,
					};
				}
			}
			const cleanUsers = {};
			if (raw.users && typeof raw.users === "object" && !Array.isArray(raw.users)) {
				for (const [uid, entry] of Object.entries(raw.users)) {
					if (!validUserId(uid) || !entry || typeof entry !== "object") continue;
					if (typeof entry.unlockedAt !== "string") continue;
					cleanUsers[uid] = {
						codeDigest: typeof entry.codeDigest === "string" ? entry.codeDigest : "",
						unlockedAt: entry.unlockedAt,
						...(typeof entry.orderId === "string" ? { orderId: entry.orderId } : {}),
					};
				}
			}
			const cleanDirectOrders = {};
			if (raw.directOrders && typeof raw.directOrders === "object" && !Array.isArray(raw.directOrders)) {
				for (const [oid, entry] of Object.entries(raw.directOrders)) {
					if (typeof oid !== "string" || !oid || !entry || typeof entry !== "object") continue;
					const uid = validUserId(entry.userId);
					if (!uid || typeof entry.grantedAt !== "string") continue;
					cleanDirectOrders[oid] = { userId: uid, grantedAt: entry.grantedAt };
				}
			}
			state = {
				version: 1,
				id,
				startAt: raw.startAt,
				endAt: new Date(endMs).toISOString(),
				endLabel: String(endLabel || DEFAULT_UNLIMITED_CODE_END_LABEL),
				codes: cleanCodes,
				users: cleanUsers,
				directOrders: cleanDirectOrders,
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
			endLabel: String(endLabel || DEFAULT_UNLIMITED_CODE_END_LABEL),
			codes: {},
			users: {},
			directOrders: {},
		};
	}

	const startMs = Date.parse(state.startAt);
	if (!loadedFromDisk) {
		atomicWriteJsonSync(file, state);
	}

	let queue = Promise.resolve();
	function serialized(task) {
		const run = queue.then(task, task);
		queue = run.then(() => {}, () => {});
		return run;
	}

	function persistSync() {
		atomicWriteJsonSync(file, state);
	}

	function isActive(timestamp = now()) {
		return timestamp >= startMs && timestamp < endMs;
	}

	function isUnlocked(userId, timestamp = now()) {
		if (!isActive(timestamp)) return false;
		const uid = validUserId(userId);
		if (!uid) return false;
		return Boolean(state.users[uid]?.unlockedAt);
	}

	function getStatus(userId, timestamp = now()) {
		if (!isActive(timestamp)) return null;
		const uid = validUserId(userId);
		if (!uid) return null;
		const entry = state.users[uid];
		if (!entry?.unlockedAt) return null;
		return {
			active: true,
			source: "code",
			id: state.id,
			startAt: state.startAt,
			endAt: state.endAt,
			endLabel: state.endLabel,
			unlocked: true,
			unlockedAt: entry.unlockedAt,
		};
	}

	function issueCodes(count, timestamp = now()) {
		if (!Number.isSafeInteger(count) || count < 1 || count > 10000) {
			throw new RangeError("Invalid unlimited code batch count");
		}
		return serialized(async () => {
			const issued = [];
			const issuedAt = new Date(timestamp).toISOString();
			while (issued.length < count) {
				const code = generateUnlimitedCode();
				const digest = unlimitedCodeDigest(code);
				if (Object.hasOwn(state.codes, digest)) continue;
				state.codes[digest] = {
					issuedAt,
					redeemedBy: null,
					redeemedAt: null,
				};
				issued.push(code);
			}
			persistSync();
			return issued;
		});
	}

	function redeem(userId, rawCode, timestamp = now(), options = {}) {
		return serialized(async () => {
			const uid = validUserId(userId);
			if (!uid) return { ok: false, reason: "invalid_user" };
			const normalized = normalizeUnlimitedCode(rawCode);
			if (!normalized) return { ok: false, reason: "invalid_or_used" };
			if (timestamp >= endMs) {
				return { ok: false, reason: "expired", endLabel: state.endLabel };
			}
			if (timestamp < startMs) {
				return { ok: false, reason: "not_started", endLabel: state.endLabel };
			}
			const digest = unlimitedCodeDigest(normalized);
			const entry = state.codes[digest];
			if (!entry || entry.redeemedAt) {
				return { ok: false, reason: "invalid_or_used" };
			}
			if (state.users[uid]?.unlockedAt || options?.alreadyUnlockedExternal === true) {
				// Never consume a valid unused code if the user already has this unlimited promo active.
				return {
					ok: false,
					reason: "already_unlocked",
					endLabel: state.endLabel,
					endAt: state.endAt,
				};
			}
			const redeemedAt = new Date(timestamp).toISOString();
			entry.redeemedBy = uid;
			entry.redeemedAt = redeemedAt;
			state.users[uid] = {
				codeDigest: digest,
				unlockedAt: redeemedAt,
			};
			persistSync();
			return {
				ok: true,
				endAt: state.endAt,
				endLabel: state.endLabel,
				unlockedAt: redeemedAt,
				status: getStatus(uid, timestamp),
			};
		});
	}

	function grantDirectOrder(orderId, userId, timestamp = now()) {
		const oid = String(orderId ?? "").trim();
		const uid = validUserId(userId);
		if (!oid || !uid) throw new RangeError("Invalid direct order grant");
		return serialized(async () => {
			state.directOrders ||= {};
			if (Object.hasOwn(state.directOrders, oid)) {
				return {
					ok: true,
					reused: true,
					orderId: oid,
					userId: uid,
					endAt: state.endAt,
					endLabel: state.endLabel,
					status: getStatus(uid, timestamp),
				};
			}
			const grantedAt = new Date(timestamp).toISOString();
			state.directOrders[oid] = { userId: uid, grantedAt };
			if (!state.users[uid]?.unlockedAt) {
				state.users[uid] = {
					codeDigest: "order:" + oid,
					orderId: oid,
					unlockedAt: grantedAt,
				};
			}
			persistSync();
			return {
				ok: true,
				reused: false,
				orderId: oid,
				userId: uid,
				endAt: state.endAt,
				endLabel: state.endLabel,
				status: getStatus(uid, timestamp),
			};
		});
	}

	function describe(timestamp = now()) {
		const entries = Object.values(state.codes);
		const redeemedCount = entries.filter((e) => Boolean(e.redeemedAt)).length;
		return {
			id: state.id,
			active: isActive(timestamp),
			startAt: state.startAt,
			endAt: state.endAt,
			endLabel: state.endLabel,
			totalCodes: entries.length,
			redeemedCodes: redeemedCount,
			unusedCodes: entries.length - redeemedCount,
			unlockedUsers: Object.keys(state.users).length,
		};
	}

	return Object.freeze({
		isActive,
		isUnlocked,
		getStatus,
		issueCodes,
		grantDirectOrder,
		redeem,
		describe,
		flush: () => queue,
	});
}
