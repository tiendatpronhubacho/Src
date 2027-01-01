/** Cancel real work before reporting interruption; zero disables the optional deadline. */
export async function runWithTurnDeadline(task, {
	signal, timeoutMs = 0, interrupt, setTimer = setTimeout, clearTimer = clearTimeout,
}) {
	if (typeof task !== "function" || typeof interrupt !== "function" || !Number.isSafeInteger(timeoutMs) || timeoutMs < 0) {
		throw new TypeError("A turn needs a task, non-negative timeout and interrupt handler");
	}
	let interruption;
	let settled = false;
	let timer;
	let rejectInterruption;
	const stopped = new Promise((_, reject) => { rejectInterruption = reject; });
	// Observe immediately, including a signal already aborted before task admission.
	stopped.catch(() => {});
	const stop = (reason) => {
		if (settled || interruption) return;
		const failure = reason instanceof Error ? reason : new DOMException("Task was cancelled", "AbortError");
		interruption = Promise.resolve().then(() => interrupt(failure)).catch((cleanupError) => {
			failure.cleanupError = cleanupError;
		}).then(() => { rejectInterruption(failure); });
	};
	const onAbort = () => stop(signal.reason);
	signal?.addEventListener("abort", onAbort, { once: true });
	if (signal?.aborted) onAbort();
	else if (timeoutMs > 0) timer = setTimer(() => stop(Object.assign(new Error("Turn deadline exceeded"), { code: "TURN_TIMEOUT" })), timeoutMs);
	try {
		const work = Promise.resolve().then(() => {
			if (interruption) return stopped;
			return task();
		});
		try {
			const result = await Promise.race([work, stopped]);
			if (interruption) { await interruption; return await stopped; }
			return result;
		} catch (error) {
			if (interruption) { await interruption; return await stopped; }
			throw error;
		}
	} finally {
		settled = true;
		if (timer !== undefined) clearTimer(timer);
		signal?.removeEventListener("abort", onAbort);
	}
}
