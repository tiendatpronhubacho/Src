import { randomBytes } from "node:crypto";
import { appendFileSync, chmodSync, closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

export const SELF_PROBE_BAN_DURATION_MS = 24 * 60 * 60 * 1000; // 24 hours
const MAX_ENTRIES = 50_000;
const STAT_CACHE_MS = 500;

const bjtFormatter = new Intl.DateTimeFormat("zh-CN", {
	timeZone: "Asia/Shanghai",
	year: "numeric",
	month: "2-digit",
	day: "2-digit",
	hour: "2-digit",
	minute: "2-digit",
	hourCycle: "h23",
});

export function formatBeijingBanUntil(expiresAtMs) {
	if (!Number.isFinite(expiresAtMs)) return "";
	return bjtFormatter.format(new Date(expiresAtMs)).replace(/\//g, "-");
}

export function formatTimedBanMessage(record, nowMs = Date.now()) {
	const expiresAt = Number(record?.expiresAt || 0);
	const remainingMs = Math.max(0, expiresAt - nowMs);
	const totalMinutes = Math.max(1, Math.ceil(remainingMs / 60_000));
	const hours = Math.floor(totalMinutes / 60);
	const mins = totalMinutes % 60;
	const remainText = hours > 0 ? (mins > 0 ? `${hours} 小时 ${mins} 分钟` : `${hours} 小时`) : `${mins} 分钟`;
	const untilText = formatBeijingBanUntil(expiresAt);
	return `🚫 安全防御拦截：检测到针对本服务器或内部运行环境的探测/攻击行为，你的账号已被自动封禁 24 小时。\n\n· 剩余时间：约 ${remainText}\n· 预计解封时间：${untilText}（北京时间，到期自动解封）\n\n如有误判请联系管理员核查。`;
}

function validUserId(value) {
	const id = String(value ?? "").trim();
	return /^[1-9]\d{0,20}$/.test(id) && Number.isSafeInteger(Number(id)) ? id : "";
}

function atomicWriteJsonSync(file, data, mode = 0o640) {
	const target = resolve(file);
	mkdirSync(dirname(target), { recursive: true });
	const tmp = `${target}.tmp.${process.pid}.${Date.now()}.${randomBytes(4).toString("hex")}`;
	const fd = openSync(tmp, "wx", mode);
	try {
		writeFileSync(fd, JSON.stringify(data, null, 2) + "\n", "utf8");
		fsyncSync(fd);
	} finally {
		closeSync(fd);
	}
	try { chmodSync(tmp, mode); } catch {}
	try {
		renameSync(tmp, target);
	} catch (err) {
		try { unlinkSync(tmp); } catch {}
		throw err;
	}
}

function parseBanEntries(parsed, currentMs) {
	const map = new Map();
	const entries = parsed?.bans && typeof parsed.bans === "object" && !Array.isArray(parsed.bans) ? parsed.bans : {};
	for (const [uid, entry] of Object.entries(entries)) {
		const id = validUserId(uid);
		if (!id || !entry || typeof entry !== "object") continue;
		const expiresAt = Number(entry.expiresAt);
		const bannedAt = Number(entry.bannedAt || 0);
		if (!Number.isFinite(expiresAt) || expiresAt <= currentMs) continue;
		map.set(id, {
			userId: id,
			bannedAt: Number.isFinite(bannedAt) && bannedAt > 0 ? bannedAt : currentMs,
			expiresAt,
			reason: typeof entry.reason === "string" ? entry.reason.slice(0, 128) : "self_target_probe",
			source: typeof entry.source === "string" ? entry.source.slice(0, 64) : "unknown",
			count: Number.isSafeInteger(entry.count) && entry.count > 0 ? entry.count : 1,
		});
	}
	return map;
}

/**
 * Durable, lock-free dual-file 24-hour timed ban store.
 * - `file`: owned and written by the bot process (contains bot/tool/gateway bans + admin `clearedAt` watermarks).
 * - `externalFile`: optionally written by the root kernel-firewall watcher (`deepseeknb-self-probe-watcher.service`).
 * - Admin manual unban writes `clearedAt[uid] = now()`, cleanly overriding both files without cross-process lock contention.
 * - A subsequent probe with `bannedAt > clearedAt[uid]` immediately re-bans for 24h.
 */
export function createTimedBanStore({
	file,
	externalFile,
	auditFile,
	runtimeKeyMapFile,
	now = Date.now,
	defaultDurationMs = SELF_PROBE_BAN_DURATION_MS,
} = {}) {
	if (typeof file !== "string" || !file.trim()) throw new TypeError("Timed ban store requires a file path");
	const stateFile = resolve(file);
	const extFile = typeof externalFile === "string" && externalFile.trim() ? resolve(externalFile) : null;
	const auditPath = typeof auditFile === "string" && auditFile.trim() ? resolve(auditFile) : null;
	const keyMapPath = typeof runtimeKeyMapFile === "string" && runtimeKeyMapFile.trim() ? resolve(runtimeKeyMapFile) : null;

	let ownBans = new Map();
	let clearedAt = new Map();
	let extBans = new Map();
	let lastStatCheckAt = 0;
	let ownMeta = { mtimeMs: -1, size: -1 };
	let extMeta = { mtimeMs: -1, size: -1 };
	let runtimeKeyMap = Object.create(null);

	function loadOwn(force = false) {
		try {
			const st = statSync(stateFile);
			if (!force && st.mtimeMs === ownMeta.mtimeMs && st.size === ownMeta.size) return;
			const parsed = JSON.parse(readFileSync(stateFile, "utf8"));
			const currentMs = now();
			ownBans = parseBanEntries(parsed, currentMs);
			const nextCleared = new Map();
			if (parsed?.clearedAt && typeof parsed.clearedAt === "object" && !Array.isArray(parsed.clearedAt)) {
				for (const [uid, ts] of Object.entries(parsed.clearedAt)) {
					const id = validUserId(uid);
					const n = Number(ts);
					// Retain clearedAt watermarks for 48 hours to override stale external entries
					if (id && Number.isFinite(n) && currentMs - n < 48 * 3600_000) nextCleared.set(id, n);
				}
			}
			clearedAt = nextCleared;
			ownMeta = { mtimeMs: st.mtimeMs, size: st.size };
		} catch (err) {
			if (err?.code === "ENOENT") {
				ownBans = new Map();
				clearedAt = new Map();
				ownMeta = { mtimeMs: -1, size: -1 };
			}
		}
	}

	function loadExternal(force = false) {
		if (!extFile) return false;
		try {
			const st = statSync(extFile);
			if (!force && st.mtimeMs === extMeta.mtimeMs && st.size === extMeta.size) return false;
			const parsed = JSON.parse(readFileSync(extFile, "utf8"));
			extBans = parseBanEntries(parsed, now());
			extMeta = { mtimeMs: st.mtimeMs, size: st.size };
			return true;
		} catch (err) {
			if (err?.code === "ENOENT") {
				const had = extBans.size > 0;
				extBans = new Map();
				extMeta = { mtimeMs: -1, size: -1 };
				return had;
			}
			return false;
		}
	}

	function refresh(force = false) {
		const currentMs = now();
		if (!force && currentMs - lastStatCheckAt < STAT_CACHE_MS) return false;
		lastStatCheckAt = currentMs;
		loadOwn(force);
		return loadExternal(force);
	}

	function effectiveBan(id, currentMs) {
		const cleared = clearedAt.get(id) || 0;
		const a = ownBans.get(id);
		const b = extBans.get(id);
		const validA = a && a.expiresAt > currentMs && a.bannedAt > cleared ? a : null;
		const validB = b && b.expiresAt > currentMs && b.bannedAt > cleared ? b : null;
		if (validA && validB) return validA.expiresAt >= validB.expiresAt ? { ...validA } : { ...validB };
		if (validA) return { ...validA };
		if (validB) return { ...validB };
		return null;
	}

	function saveOwn() {
		const currentMs = now();
		const bansObj = {};
		for (const [id, rec] of ownBans) {
			if (rec.expiresAt > currentMs) bansObj[id] = rec;
		}
		const clearedObj = {};
		for (const [id, ts] of clearedAt) {
			if (currentMs - ts < 48 * 3600_000) clearedObj[id] = ts;
		}
		atomicWriteJsonSync(stateFile, {
			version: 1,
			updatedAt: new Date(currentMs).toISOString(),
			bans: bansObj,
			clearedAt: clearedObj,
		}, 0o640);
		try {
			const st = statSync(stateFile);
			ownMeta = { mtimeMs: st.mtimeMs, size: st.size };
			lastStatCheckAt = currentMs;
		} catch {}
	}

	function appendAudit(event) {
		if (!auditPath) return;
		try {
			mkdirSync(dirname(auditPath), { recursive: true });
			appendFileSync(auditPath, JSON.stringify({ ts: new Date(now()).toISOString(), ...event }) + "\n", { encoding: "utf8", mode: 0o600 });
		} catch {}
	}

	if (keyMapPath) {
		try {
			const parsed = JSON.parse(readFileSync(keyMapPath, "utf8"));
			if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
				for (const [k, v] of Object.entries(parsed)) {
					if (/^[a-f0-9]{24}$/.test(k) && validUserId(v)) runtimeKeyMap[k] = String(v);
				}
			}
		} catch {}
	}

	refresh(true);

	function getActiveBan(userId, { forceReload = false } = {}) {
		// User-facing self-probe timed auto-ban disabled per administrator request.
		return null;

		const id = validUserId(userId);
		if (!id) return null;
		refresh(forceReload);
		return effectiveBan(id, now());
	}

	function isBanned(userId, options) {
		return getActiveBan(userId, options) !== null;
	}

	function banUser(userId, { durationMs = defaultDurationMs, reason = "self_target_probe", source = "bot", detail = "" } = {}) {
		// User-facing self-probe timed auto-ban disabled per administrator request.
		return null;

		const id = validUserId(userId);
		if (!id) return null;
		if (!Number.isSafeInteger(durationMs) || durationMs < 1000) throw new RangeError("Invalid ban duration");
		refresh(true);
		const currentMs = now();
		const prev = effectiveBan(id, currentMs);
		const nextExpires = Math.max(prev?.expiresAt || 0, currentMs + durationMs);
		const record = {
			userId: id,
			bannedAt: currentMs,
			expiresAt: nextExpires,
			reason: String(reason || "self_target_probe").slice(0, 128),
			source: String(source || "bot").slice(0, 64),
			count: (prev?.count || 0) + 1,
		};
		ownBans.set(id, record);
		if (clearedAt.has(id) && clearedAt.get(id) >= currentMs) {
			// Ensure the new ban strictly dominates any same-millisecond clear
			record.bannedAt = clearedAt.get(id) + 1;
		}
		while (ownBans.size > MAX_ENTRIES) {
			ownBans.delete(ownBans.keys().next().value);
		}
		saveOwn();
		appendAudit({
			action: "ban_24h",
			userId: id,
			source: record.source,
			reason: record.reason,
			expiresAt: new Date(record.expiresAt).toISOString(),
			count: record.count,
			...(detail ? { detail: String(detail).slice(0, 160) } : {}),
		});
		return { ...record };
	}

	function clearBan(userId, { actorId = "admin" } = {}) {
		const id = validUserId(userId);
		if (!id) return false;
		refresh(true);
		const currentMs = now();
		const hadEffective = effectiveBan(id, currentMs) !== null;
		const hadOwn = ownBans.delete(id);
		if (hadEffective || hadOwn || extBans.has(id)) {
			clearedAt.set(id, Math.max(currentMs, (extBans.get(id)?.bannedAt || 0) + 1));
			saveOwn();
			appendAudit({ action: "unban", userId: id, actorId: String(actorId) });
			return true;
		}
		return false;
	}

	function listActiveBans() {
		refresh(true);
		const currentMs = now();
		const ids = new Set([...ownBans.keys(), ...extBans.keys()]);
		const out = [];
		for (const id of ids) {
			const rec = effectiveBan(id, currentMs);
			if (rec) out.push(rec);
		}
		return out;
	}

	function listExternalBansIfChanged() {
		// User-facing self-probe timed auto-ban disabled per administrator request.
		return null;

		const changed = loadExternal(false);
		if (!changed) return null;
		loadOwn(false);
		const currentMs = now();
		const out = [];
		for (const id of extBans.keys()) {
			const rec = effectiveBan(id, currentMs);
			if (rec && rec.source === "kernel-firewall") out.push(rec);
		}
		return out;
	}

	function registerRuntimeKey(opaqueKey, userId) {
		if (!keyMapPath) return;
		const id = validUserId(userId);
		if (!id || !/^[a-f0-9]{24}$/.test(String(opaqueKey || ""))) return;
		if (runtimeKeyMap[opaqueKey] === id) return;
		runtimeKeyMap[opaqueKey] = id;
		const keys = Object.keys(runtimeKeyMap);
		if (keys.length > 50_000) {
			for (const oldKey of keys.slice(0, keys.length - 40_000)) delete runtimeKeyMap[oldKey];
		}
		try {
			atomicWriteJsonSync(keyMapPath, runtimeKeyMap, 0o640);
		} catch {}
	}

	function registerRuntimeKeys(userIds, keyFn) {
		if (!keyMapPath || !Array.isArray(userIds) || typeof keyFn !== "function") return;
		let changed = false;
		for (const uid of userIds) {
			const id = validUserId(uid);
			if (!id) continue;
			const opaqueKey = String(keyFn(id) || "");
			if (!/^[a-f0-9]{24}$/.test(opaqueKey)) continue;
			if (runtimeKeyMap[opaqueKey] !== id) {
				runtimeKeyMap[opaqueKey] = id;
				changed = true;
			}
		}
		if (!changed) return;
		try {
			atomicWriteJsonSync(keyMapPath, runtimeKeyMap, 0o640);
		} catch {}
	}

	return Object.freeze({
		getActiveBan,
		isBanned,
		banUser,
		clearBan,
		listActiveBans,
		listExternalBansIfChanged,
		registerRuntimeKey,
		registerRuntimeKeys,
		reload: () => refresh(true),
	});
}
