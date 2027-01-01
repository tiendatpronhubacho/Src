/** Passive endpoint preference. Call failed() only for proven pre-HTTP failures
 * or explicit retryable HTTP rejection. Never replay a response already accepted.
 */
export function createUpstreamOrder(size, { cooldownMs = 30_000, now = Date.now } = {}) {
	if (!Number.isSafeInteger(size) || size < 1 || !Number.isSafeInteger(cooldownMs) || cooldownMs < 0
		|| typeof now !== "function") throw new TypeError("Invalid upstream ordering configuration");
	const states = Array.from({ length: size }, (_, index) => ({ index, retryAt: 0, success: 0 }));
	let sequence = 0;
	function state(index) {
		if (!Number.isSafeInteger(index) || index < 0 || index >= size) throw new TypeError("Invalid upstream index");
		return states[index];
	}
	return {
		order() {
			const timestamp = now();
			// A full immutable candidate snapshot per request; even if every node is
			// cooling down, an available fallback still has a chance to serve it.
			return [...states].sort((a, b) => Number(a.retryAt > timestamp) - Number(b.retryAt > timestamp)
				|| b.success - a.success || a.retryAt - b.retryAt || a.index - b.index).map(({ index }) => index);
		},
		succeeded(index) { const target = state(index); target.retryAt = 0; target.success = ++sequence; },
		failed(index) { state(index).retryAt = now() + cooldownMs; },
	};
}
