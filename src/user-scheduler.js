import { randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename, unlink } from "node:fs/promises";
import { dirname, resolve } from "node:path";

const VERSION = 1;
const MAX_JOBS_PER_USER = 5;
const MAX_TOTAL_JOBS = 10_000;
const MIN_INTERVAL_MS = 30 * 60 * 1000;
const MAX_DELAY_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_TEXT_CHARS = 400;
const BEIJING_OFFSET_MS = 8 * 60 * 60 * 1000;

/**
 * Parse human-friendly Beijing time / relative duration spec for /remind and /cron.
 * Examples:
 *   "30m 开会"          -> one-shot +30m
 *   "2h 检查备份"       -> one-shot +2h
 *   "18:30 买菜"        -> one-shot today/tomorrow 18:30 UTC+8
 *   "daily 09:00 热点"  -> recurring daily 09:00 UTC+8
 *   "every 6h 巡检"     -> recurring every 6h (min 30m)
 */
export function parseScheduleSpec(rawInput, { kind = "remind", nowMs = Date.now() } = {}) {
	const input = String(rawInput || "").trim();
	if (!input) return { error: "请提供时间与内容，例如：/remind 30m 提醒我开会 或 /cron daily 09:00 汇总今日AI热点" };

	// 1. Recurring daily HH:MM
	let m = /^(?:daily|每天)\s+(\d{1,2}):(\d{2})\s+([\s\S]+)$/i.exec(input);
	if (m) {
		const hour = Number(m[1]);
		const minute = Number(m[2]);
		const text = m[3].trim().slice(0, MAX_TEXT_CHARS);
		if (hour < 0 || hour > 23 || minute < 0 || minute > 59 || !text) {
			return { error: "时间格式有误，请使用 00:00–23:59，例如：/cron daily 09:00 汇总今天AI新闻" };
		}
		const nextRunAt = nextBeijingDailyTime(nowMs, hour, minute);
		return {
			kind: kind === "ai" ? "ai" : "remind",
			scheduleType: "daily",
			scheduleLabel: `每天 ${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`,
			dailyHour: hour,
			dailyMinute: minute,
			intervalMs: null,
			nextRunAt,
			text,
		};
	}

	// 2. Recurring every <N><m|h|d>
	m = /^(?:every|每隔?)\s+(\d{1,4})\s*(m|min|mins|分钟?|h|hr|hrs|小时|d|day|days|天)\s+([\s\S]+)$/i.exec(input);
	if (m) {
		const amount = Number(m[1]);
		const unit = m[2].toLowerCase();
		const text = m[3].trim().slice(0, MAX_TEXT_CHARS);
		const mult = unit.startsWith("d") || unit === "天" ? 86_400_000
			: unit.startsWith("h") || unit.startsWith("小") ? 3_600_000 : 60_000;
		const intervalMs = amount * mult;
		if (!text || intervalMs < MIN_INTERVAL_MS || intervalMs > MAX_DELAY_MS) {
			return { error: "周期任务间隔需在 30 分钟到 30 天之间，例如：/cron every 6h 汇总行业快讯" };
		}
		return {
			kind: kind === "ai" ? "ai" : "remind",
			scheduleType: "interval",
			scheduleLabel: `每 ${amount}${mult === 86_400_000 ? "天" : mult === 3_600_000 ? "小时" : "分钟"}`,
			dailyHour: null,
			dailyMinute: null,
			intervalMs,
			nextRunAt: nowMs + intervalMs,
			text,
		};
	}

	// 3. One-shot relative <N><m|h|d>
	m = /^(\d{1,4})\s*(m|min|mins|分钟?|h|hr|hrs|小时|d|day|days|天)\s+([\s\S]+)$/i.exec(input);
	if (m) {
		const amount = Number(m[1]);
		const unit = m[2].toLowerCase();
		const text = m[3].trim().slice(0, MAX_TEXT_CHARS);
		const mult = unit.startsWith("d") || unit === "天" ? 86_400_000
			: unit.startsWith("h") || unit.startsWith("小") ? 3_600_000 : 60_000;
		const delayMs = amount * mult;
		if (!text || delayMs < 60_000 || delayMs > MAX_DELAY_MS) {
			return { error: "提醒时间需在 1 分钟到 30 天之间，例如：/remind 30m 准备开会" };
		}
		return {
			kind: kind === "ai" ? "ai" : "remind",
			scheduleType: "once",
			scheduleLabel: `${amount}${mult === 86_400_000 ? "天" : mult === 3_600_000 ? "小时" : "分钟"}后`,
			dailyHour: null,
			dailyMinute: null,
			intervalMs: null,
			nextRunAt: nowMs + delayMs,
			text,
		};
	}

	// 4. One-shot clock HH:MM (Beijing time)
	m = /^(\d{1,2}):(\d{2})\s+([\s\S]+)$/.exec(input);
	if (m) {
		const hour = Number(m[1]);
		const minute = Number(m[2]);
		const text = m[3].trim().slice(0, MAX_TEXT_CHARS);
		if (hour < 0 || hour > 23 || minute < 0 || minute > 59 || !text) {
			return { error: "时间格式有误，请使用 00:00–23:59，例如：/remind 18:30 下班打卡" };
		}
		const nextRunAt = nextBeijingDailyTime(nowMs, hour, minute);
		return {
			kind: kind === "ai" ? "ai" : "remind",
			scheduleType: "once",
			scheduleLabel: `北京时间 ${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`,
			dailyHour: null,
			dailyMinute: null,
			intervalMs: null,
			nextRunAt,
			text,
		};
	}

	return { error: "未能识别时间格式。\n示例：\n· /remind 30m 提醒我开会\n· /remind 18:30 打卡\n· /cron daily 09:00 帮我搜索汇总今日AI新闻\n· /cron every 6h 检查项目动态" };
}

export function nextBeijingDailyTime(nowMs, hour, minute) {
	const bjNow = new Date(nowMs + BEIJING_OFFSET_MS);
	const candidateBj = Date.UTC(bjNow.getUTCFullYear(), bjNow.getUTCMonth(), bjNow.getUTCDate(), hour, minute, 0, 0);
	let targetUtc = candidateBj - BEIJING_OFFSET_MS;
	if (targetUtc <= nowMs + 5000) targetUtc += 86_400_000;
	return targetUtc;
}

export function formatBeijingTime(ms) {
	return new Date(ms).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai", hour12: false, month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });
}

async function atomicWrite(file, state) {
	await mkdir(dirname(file), { recursive: true, mode: 0o700 });
	const tmp = file + "." + randomUUID() + ".tmp";
	let handle;
	try {
		handle = await open(tmp, "wx", 0o600);
		await handle.writeFile(JSON.stringify(state) + "\n", "utf8");
		await handle.sync();
		await handle.close();
		handle = undefined;
		await rename(tmp, file);
	} finally {
		await handle?.close().catch(() => {});
		await unlink(tmp).catch(() => {});
	}
}

export function createUserScheduler({
	file,
	tickIntervalMs = 15_000,
	now = Date.now,
	onRemind,
	onAiJob,
	onError = () => {},
} = {}) {
	if (typeof file !== "string" || !file.trim()) throw new TypeError("Scheduler file path is required");
	const stateFile = resolve(file);
	const jobs = new Map();
	let persistChain = Promise.resolve();
	let timer = null;
	let closed = false;
	let ticking = false;

	async function persist() {
		const snapshot = { version: VERSION, jobs: [...jobs.values()] };
		persistChain = persistChain.then(() => atomicWrite(stateFile, snapshot)).catch((err) => onError(err));
		return persistChain;
	}

	async function ready() {
		try {
			const raw = await readFile(stateFile, "utf8");
			const parsed = JSON.parse(raw);
			if (Array.isArray(parsed?.jobs)) {
				for (const item of parsed.jobs) {
					if (jobs.size >= MAX_TOTAL_JOBS) break;
					if (!item || typeof item.id !== "string" || typeof item.userId !== "string"
						|| !Number.isSafeInteger(item.nextRunAt) || typeof item.text !== "string") continue;
					jobs.set(item.id, item);
				}
			}
		} catch (err) {
			if (err?.code !== "ENOENT") onError(err);
		}
	}

	function listUserJobs(userId) {
		const uid = String(userId);
		return [...jobs.values()]
			.filter((j) => j.userId === uid)
			.sort((a, b) => a.nextRunAt - b.nextRunAt);
	}

	async function addJob(userId, spec) {
		const uid = String(userId);
		const existing = listUserJobs(uid);
		if (existing.length >= MAX_JOBS_PER_USER) {
			return { ok: false, error: `每人最多同时创建 ${MAX_JOBS_PER_USER} 个定时任务，请先删除旧任务。` };
		}
		if (jobs.size >= MAX_TOTAL_JOBS) {
			return { ok: false, error: "系统定时任务队列已满，请稍后再试。" };
		}
		const job = {
			id: randomUUID().replace(/-/g, "").slice(0, 10),
			userId: uid,
			kind: spec.kind,
			scheduleType: spec.scheduleType,
			scheduleLabel: spec.scheduleLabel,
			dailyHour: spec.dailyHour ?? null,
			dailyMinute: spec.dailyMinute ?? null,
			intervalMs: spec.intervalMs ?? null,
			nextRunAt: spec.nextRunAt,
			text: spec.text,
			createdAt: now(),
		};
		jobs.set(job.id, job);
		await persist();
		return { ok: true, job };
	}

	async function removeJob(userId, jobId) {
		const uid = String(userId);
		const job = jobs.get(String(jobId));
		if (!job || job.userId !== uid) return false;
		jobs.delete(job.id);
		await persist();
		return true;
	}

	async function tick() {
		if (closed || ticking) return;
		ticking = true;
		try {
			const currentMs = now();
			const due = [];
			let mutated = false;
			for (const job of [...jobs.values()]) {
				if (job.nextRunAt <= currentMs) {
					due.push({ ...job });
					if (job.scheduleType === "daily" && Number.isSafeInteger(job.dailyHour) && Number.isSafeInteger(job.dailyMinute)) {
						job.nextRunAt = nextBeijingDailyTime(currentMs + 60_000, job.dailyHour, job.dailyMinute);
					} else if (job.scheduleType === "interval" && Number.isSafeInteger(job.intervalMs) && job.intervalMs >= MIN_INTERVAL_MS) {
						job.nextRunAt = currentMs + job.intervalMs;
					} else {
						jobs.delete(job.id);
					}
					mutated = true;
				}
			}
			if (mutated) await persist();
			for (const job of due) {
				if (closed) break;
				try {
					if (job.kind === "ai" && typeof onAiJob === "function") await onAiJob(job);
					else if (typeof onRemind === "function") await onRemind(job);
				} catch (err) {
					onError(err, job.userId);
				}
			}
		} finally {
			ticking = false;
		}
	}

	function start() {
		if (closed || timer) return;
		timer = setInterval(() => { void tick(); }, tickIntervalMs);
		timer.unref?.();
	}

	async function close() {
		closed = true;
		if (timer) { clearInterval(timer); timer = null; }
		await persistChain.catch(() => {});
	}

	return Object.freeze({ ready, start, close, tick, listUserJobs, addJob, removeJob, MAX_JOBS_PER_USER });
}
