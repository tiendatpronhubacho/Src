import { runConversationResetStage } from "./conversation-reset-errors.js";

async function measure(timing, phase, operation) {
	const started = performance.now();
	try { return await operation(); }
	finally { timing[phase] = Math.round(performance.now() - started); }
}

export function createConversationReset({ waitForUser, stopRuntime, resetUser, journal, onTiming }) {
	if (typeof waitForUser !== "function" || typeof resetUser !== "function"
		|| (stopRuntime !== undefined && typeof stopRuntime !== "function")
		|| (onTiming !== undefined && typeof onTiming !== "function")) {
		throw new TypeError("Conversation reset requires waitForUser and resetUser functions");
	}
	const generations = new Map();
	const clears = new Map();
	const failed = new Map();
	const recoveries = new Map();
	const ready = Promise.resolve();
	const unfinished = Promise.reject(new Error("Confirmed conversation reset requires recovery"));
	unfinished.catch(() => {});

	function barrier(key) {
		return clears.get(key) || (journal?.has(key) ? unfinished : undefined);
	}

	function mark(key) {
		return journal ? runConversationResetStage("reset-journal", () => journal.mark(key)) : ready;
	}

	async function resetAndComplete(key, current, timing) {
		const result = await measure(timing, "historyMs", () => resetUser(key, timing));
		if (journal && current()) await measure(timing, "journalCompleteMs", () =>
			runConversationResetStage("reset-journal", () => journal.complete(key)));
		return result;
	}

	function capture(userId) {
		const key = String(userId);
		// Snapshot the barrier: looking it up later can make a queued task await its own reset.
		return { userId: key, generation: generations.get(key) || 0, ready: barrier(key) || ready };
	}

	function isCurrent(snapshot) {
		return (generations.get(snapshot.userId) || 0) === snapshot.generation;
	}

	function invalidate(userId) {
		const key = String(userId);
		generations.set(key, (generations.get(key) || 0) + 1);
	}

	function clear(userId) {
		const key = String(userId);
		const started = performance.now();
		const timing = {};
		const report = (outcome) => {
			try { onTiming?.({ ...timing, outcome, elapsedMs: Math.round(performance.now() - started) }); }
			catch { /* Logging cannot change the outcome of a confirmed reset. */ }
		};
		invalidate(key);
		const previous = clears.get(key) || ready;
		const idle = measure(timing, "oldTurnDrainMs", () => waitForUser(key));
		const marked = measure(timing, "journalMarkMs", () => mark(key));
		// Runtime shutdown and the turn's remaining cleanup can run together.
		// History still waits for both, the journal and any preceding reset.
		const stopped = Promise.all([previous.catch(() => {}), marked]).then(() =>
			measure(timing, "runtimeStopMs", () => stopRuntime?.(key)));
		// A failed journal or queue must not let a later clear overlap a stop
		// that has already started or an earlier reset still holding storage.
		const next = Promise.allSettled([previous, marked, idle, stopped])
			.then((results) => {
				const failedPrerequisite = results.slice(1).find((result) => result.status === "rejected");
				if (failedPrerequisite) throw failedPrerequisite.reason;
				return resetAndComplete(key, () => clears.get(key) === next, timing);
			})
			.then((result) => {
				if (clears.get(key) === next) {
					clears.delete(key);
					failed.delete(key);
					recoveries.delete(key);
				}
				report("complete");
				return result;
			}, (error) => {
				if (clears.get(key) === next) failed.set(key, next);
				report("failed");
				throw error;
			});
		clears.set(key, next);
		failed.delete(key);
		recoveries.delete(key);
		// Keep a rejected barrier for future messages, while allowing a later clear to retry.
		next.catch(() => {});
		return next;
	}

	// Call synchronously before queue admission: whenIdle must not include the
	// task that will wait for this barrier. capture() remains a pure snapshot.
	function recover(snapshot) {
		if (!isCurrent(snapshot)) return snapshot;
		const key = String(snapshot.userId);
		const previous = barrier(key);
		const pending = recoveries.get(key);
		// A stop can invalidate a retry while it is still waiting for old work.
		// New input must capture its own idle barrier, not inherit that retry's
		// guaranteed AbortError. Already-running cleanup remains shared to completion.
		const replacePending = pending && pending.ready === previous
			&& pending.generation !== snapshot.generation && !pending.started;
		if (!previous || (previous !== unfinished && failed.get(key) !== previous && !replacePending)) {
			return { ...snapshot, ready: previous || ready };
		}
		const attempt = { generation: snapshot.generation, started: false, ready: undefined };
		let idle;
		try { idle = Promise.resolve(waitForUser(key)); }
		catch (error) { idle = Promise.reject(error); }
		idle.catch(() => {});
		const next = previous.catch(() => {})
			.then(() => idle)
			.then(async () => {
				if (!isCurrent(snapshot) || clears.get(key) !== next) {
					throw new DOMException("Conversation reset recovery was cancelled", "AbortError");
				}
				attempt.started = true;
				await mark(key);
				await stopRuntime?.(key);
				return resetAndComplete(key, () => clears.get(key) === next, {});
			})
			.then((result) => {
				if (clears.get(key) === next) {
					clears.delete(key);
					failed.delete(key);
					recoveries.delete(key);
				}
				return result;
			}, (error) => {
				if (clears.get(key) === next) {
					failed.set(key, next);
					recoveries.delete(key);
				}
				throw error;
			});
		clears.set(key, next);
		failed.delete(key);
		attempt.ready = next;
		recoveries.set(key, attempt);
		next.catch(() => {});
		return { ...snapshot, ready: next };
	}

	function drain() { return Promise.allSettled([...clears.values()]); }

	return { capture, isCurrent, invalidate, clear, recover, drain };
}
