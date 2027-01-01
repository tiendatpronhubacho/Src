import { setTimeout as delay } from "node:timers/promises";

const MAX_RETRY_DELAY_MS = 30_000;
const DEFAULT_RETRY_DELAY_MS = 10_000;

function unavailable() {
	return Object.assign(new Error("Authorization could not be verified"), {
		code: "AUTHORIZATION_UNAVAILABLE", status: 503,
	});
}

function cancelled() {
	return Object.assign(new Error("Authorization was cancelled"), { name: "AbortError", code: "ABORT_ERR" });
}

function assertOpen(signal) {
	if (signal?.aborted) throw cancelled();
}

/** Count a reserved read through settlement. Ordinary callers may abandon their wait. */
async function observe(action, signal, waitForSettlement) {
	assertOpen(signal);
	let onAbort;
	const stopped = signal && !waitForSettlement && new Promise((_, reject) => {
		onAbort = () => reject(cancelled());
		signal.addEventListener("abort", onAbort, { once: true });
	});
	try {
		const work = Promise.resolve().then(() => { assertOpen(signal); return action(); });
		const result = await (stopped ? Promise.race([work, stopped]) : work);
		assertOpen(signal);
		return result;
	} catch {
		assertOpen(signal);
		// Telegram diagnostics and callback failures must not escape this boundary.
		throw unavailable();
	} finally {
		if (onAbort) signal.removeEventListener("abort", onAbort);
	}
}

function notify(callback, record) {
	try {
		const result = callback?.(record);
		if (result?.then) void Promise.resolve(result).catch(() => {});
	} catch {}
}

/** Retry only fresh membership reads; never repeat a model request or a tool. */
export function createRelayAuthorization({
	isAllowed, checkMembership, allowedUsers = new Set(), onRetry, onRecovered,
	allowCachedMembership = false,
	wait = (milliseconds, { signal }) => delay(milliseconds, undefined, { signal }), maxAttempts = 3,
}) {
	if (typeof isAllowed !== "function" || checkMembership != null && typeof checkMembership !== "function"
		|| !allowedUsers || typeof allowedUsers.has !== "function" || typeof wait !== "function"
		|| onRetry !== undefined && typeof onRetry !== "function"
		|| onRecovered !== undefined && typeof onRecovered !== "function"
		|| !Number.isSafeInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 3) {
		throw new TypeError("Invalid relay authorization configuration");
	}
	return async function authorize(userId, { signal, retryTransient = false, waitForSettlement = false } = {}) {
		const key = String(userId);
		async function allowedNow() {
			const allowed = await observe(() => isAllowed(key, { signal }), signal, waitForSettlement);
			if (typeof allowed !== "boolean") throw unavailable();
			return allowed;
		}
		for (let attempt = 1; attempt <= maxAttempts; attempt++) {
			if (!await allowedNow()) return false;
			if (!checkMembership) return allowedUsers.has(key) === true;
			const result = await observe(() => checkMembership(key, { allowCached: allowCachedMembership === true, signal }), signal, waitForSettlement);
			if (result?.unavailable === false && typeof result.member === "boolean") {
				if (!result.member) return false;
				// A ban may have arrived while Telegram was checking membership.
				if (!await allowedNow()) return false;
				if (attempt > 1) notify(onRecovered, { attempt, reason: "membership_confirmed" });
				assertOpen(signal);
				return true;
			}
			if (result?.unavailable !== true || result.reason !== "temporarily_unavailable"
				|| retryTransient !== true || attempt >= maxAttempts) throw unavailable();
			const retryAfterMs = result.retryAfterMs ?? DEFAULT_RETRY_DELAY_MS;
			// Never retry before Telegram's requested delay, or wait unboundedly.
			if (!Number.isSafeInteger(retryAfterMs) || retryAfterMs < 0 || retryAfterMs > MAX_RETRY_DELAY_MS) throw unavailable();
			const milliseconds = Math.max(1_000, retryAfterMs);
			notify(onRetry, { attempt, reason: "temporarily_unavailable" });
			await observe(() => wait(milliseconds, { signal }), signal, waitForSettlement);
		}
		throw unavailable();
	};
}
