import { isOwnBotCallback } from "./admin-auth.js";

function identity(ctx) {
	if (!isOwnBotCallback(ctx)) return;
	const callback = ctx.callbackQuery, updateId = ctx.update?.update_id;
	if (!Number.isSafeInteger(updateId) || updateId < 0
		|| typeof callback.id !== "string" || !callback.id || callback.id.length > 256) return;
	return JSON.stringify([ctx.botInfo.id, ctx.from.id, ctx.chat.id, callback.message.message_id, updateId, callback.id]);
}

// Exact transport receipts only. This is neither authorization nor a limit on
// users or clicks: an untracked identity always proceeds, including at capacity.
export function createCallbackReceipts({ maxEntries = 8192, ttlMs = 300000, now = () => performance.now() } = {}) {
	if (!Number.isSafeInteger(maxEntries) || maxEntries < 1 || !Number.isSafeInteger(ttlMs) || ttlMs < 1
		|| typeof now !== "function") throw new TypeError("Invalid callback receipt options");
	const inFlight = new Set();
	const completed = new Map();
	let closed = false, lastTime, duplicates = 0, overflow = 0;
	function clock() {
		let time;
		try { time = now(); } catch { return; }
		if (!Number.isFinite(time)) return;
		// A clock rollback expires completed receipts, never an active handler.
		if (lastTime !== undefined && time < lastTime) completed.clear();
		lastTime = time;
		// Completion order is expiry order. Every record is removed at most once;
		// active handlers cannot block reclamation of completed records.
		for (const [key, expiresAt] of completed) {
			if (time < expiresAt) break;
			completed.delete(key);
		}
		return time;
	}
	async function run(ctx, next) {
		if (closed) return next();
		const key = identity(ctx);
		if (key === undefined) return next();
		const time = clock();
		if (inFlight.has(key) || time !== undefined && completed.has(key)) { duplicates++; return; }
		if (time === undefined) return next();
		while (inFlight.size + completed.size >= maxEntries && completed.size > 0) {
			completed.delete(completed.keys().next().value);
		}
		if (inFlight.size + completed.size >= maxEntries) { overflow++; return next(); }
		inFlight.add(key);
		try { return await next(); }
		finally {
			if (inFlight.delete(key) && !closed) {
				const finishedAt = clock();
				// An exception cannot prove that no edit or mutation was committed.
				// Keep its receipt; an actual new click has a new identity and retries.
				if (finishedAt !== undefined) completed.set(key, finishedAt + ttlMs);
			}
		}
	}
	function close() { closed = true; inFlight.clear(); completed.clear(); }
	function metrics() { return { entries: inFlight.size + completed.size, inFlight: inFlight.size, duplicates, overflow }; }
	return { run, close, metrics };
}
