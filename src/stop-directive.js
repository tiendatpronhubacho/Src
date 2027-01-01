import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export const USER_STOP_DIRECTIVE = [
	"<user_stop_directive>",
	"[系统通知：用户已主动点击「停止任务」/ 发送 /stop，明确终止并作废此前未完成的任务]",
	"1. 立即彻底放弃此前所有未完成的步骤、待办清单与后台目标（若存在进行中的目标，禁止继续或自动恢复）。",
	"2. 严禁继续执行、补做或主动续跑已被停止的旧任务，除非用户在下方新消息中明确重新要求。",
	"3. 现在请只专注处理用户下方的最新消息：",
	"</user_stop_directive>",
].join("\n");

const DEFAULT_TTL_MS = 24 * 60 * 60 * 1000;

export function prependStopDirective(input) {
	if (typeof input === "string") {
		return USER_STOP_DIRECTIVE + "\n\n" + input;
	}
	if (Array.isArray(input)) {
		if (input.length && input[0]?.type === "text" && typeof input[0].text === "string") {
			return [{ ...input[0], text: USER_STOP_DIRECTIVE + "\n\n" + input[0].text }, ...input.slice(1)];
		}
		return [{ type: "text", text: USER_STOP_DIRECTIVE }, ...input];
	}
	return input;
}

export function createPendingStopStore({ file, ttlMs = DEFAULT_TTL_MS, now = Date.now } = {}) {
	const entries = new Map();

	function load() {
		if (!file) return;
		try {
			const parsed = JSON.parse(readFileSync(file, "utf8"));
			const cut = now() - ttlMs;
			if (parsed && typeof parsed === "object" && parsed.users && typeof parsed.users === "object") {
				for (const [k, ts] of Object.entries(parsed.users)) {
					if (typeof ts === "number" && Number.isFinite(ts) && ts >= cut) entries.set(String(k), ts);
				}
			}
		} catch {}
	}

	function persist() {
		if (!file) return;
		try {
			mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
			const cut = now() - ttlMs;
			const users = {};
			for (const [k, ts] of entries) {
				if (ts >= cut) users[k] = ts;
				else entries.delete(k);
			}
			const tmp = `${file}.${process.pid}.${Math.random().toString(16).slice(2, 8)}.tmp`;
			writeFileSync(tmp, JSON.stringify({ version: 1, users }) + "\n", { encoding: "utf8", mode: 0o600 });
			renameSync(tmp, file);
		} catch {}
	}

	load();

	return {
		mark(userId) {
			const key = String(userId);
			const ts = now();
			entries.set(key, ts);
			persist();
			return ts;
		},
		peek(userId) {
			const key = String(userId);
			const ts = entries.get(key);
			if (ts === undefined) return null;
			if (now() - ts > ttlMs) {
				entries.delete(key);
				persist();
				return null;
			}
			return ts;
		},
		clear(userId, expectedToken = undefined) {
			const key = String(userId);
			const current = entries.get(key);
			if (current === undefined) return false;
			// If user clicked Stop AGAIN after this turn started, do NOT wipe the newer stop mark!
			if (expectedToken !== undefined && current !== expectedToken) return false;
			entries.delete(key);
			persist();
			return true;
		},
	};
}
