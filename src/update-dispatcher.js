export function createUpdateDispatcher({ onError = () => {}, maxPending = 0 } = {}) {
	if (typeof onError !== "function") throw new TypeError("Update error handler must be a function");
	if (!Number.isSafeInteger(maxPending) || maxPending < 0) throw new TypeError("Invalid update capacity");
	const pending = new Set();
	const pollWaiters = new Set();
	let accepting = true;

	function wakePollers() {
		for (const wake of pollWaiters) wake();
	}

	function waitForCapacity(signal) {
		return new Promise((resolve) => {
			const wake = () => {
				pollWaiters.delete(wake);
				signal?.removeEventListener("abort", wake);
				resolve();
			};
			pollWaiters.add(wake);
			signal?.addEventListener("abort", wake, { once: true });
		});
	}

	// Zero (the production default) has no processing-slot limit. Keep the
	// explicit bounded mode for callers that deliberately request backpressure.
	function limitPolling(telegram) {
		const original = telegram.callApi;
		telegram.callApi = async function (method, payload, ...rest) {
			// Telegraf's final offset acknowledgement is a separate, nonblocking poll.
			if (method !== "getUpdates" || !(payload?.timeout > 0)) return original.call(this, method, payload, ...rest);
			const signal = rest[0]?.signal;
			while (maxPending > 0 && accepting && !signal?.aborted && pending.size >= maxPending) await waitForCapacity(signal);
			if (!accepting || signal?.aborted) throw new DOMException("Polling stopped", "AbortError");
			if (maxPending === 0) return original.call(this, method, payload, ...rest);
			const limit = Math.min(payload.limit ?? 100, maxPending - pending.size);
			return original.call(this, method, { ...payload, limit }, ...rest);
		};
	}

	function middleware(ctx, next) {
		if (!accepting) return;
		const operation = Promise.resolve().then(next).catch(async (error) => {
			try { await onError(error, ctx); } catch {}
		}).finally(() => { pending.delete(operation); wakePollers(); });
		pending.add(operation);
	}

	function stopAccepting() { accepting = false; wakePollers(); }

	async function drain(timeoutMs = 30000) {
		if (!Number.isFinite(timeoutMs) || timeoutMs < 0) throw new TypeError("Update drain timeout must be nonnegative");
		stopAccepting();
		let timer;
		try {
			return await Promise.race([
				Promise.all([...pending]).then(() => true),
				new Promise((resolve) => { timer = setTimeout(() => resolve(false), timeoutMs); }),
			]);
		} finally { clearTimeout(timer); }
	}

	return { middleware, limitPolling, stopAccepting, drain, get size() { return pending.size; } };
}
