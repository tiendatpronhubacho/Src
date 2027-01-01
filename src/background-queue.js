export function createBackgroundQueue(options = {}) {
	const maxPerUser = options.maxPerUser ?? 3;
	const maxTotal = options.maxTotal ?? 48;
	const prioritizeLatest = options.prioritizeLatest === true;
	const replaceLatest = options.replaceLatest === true;
	const onReplace = options.onReplace || (() => {});
	const now = options.now || Date.now;
	const onError = options.onError || (() => {});
	if (![maxPerUser, maxTotal].every((value) => Number.isSafeInteger(value) && value >= 0)) {
		throw new Error("Background queue limits must be nonnegative integers");
	}
	const tails = new Map();
	const counts = new Map();
	const outstanding = new Set();
	const userTasks = new Map();
	const foreground = new Map();
	const idleSnapshots = new Map();
	const latestAccepted = new Map();
	let accepting = true;
	let priority = 0;

	function abortError() { return new DOMException("Background task was cancelled", "AbortError"); }

	function releaseTurn(entry) {
		for (const waiter of entry.waiters) waiter.resolve();
		entry.waiters.clear();
	}

	function updateForeground(key) {
		const eligible = [...(userTasks.get(key) || [])].filter((entry) => entry.eligible && !entry.controller.signal.aborted);
		const next = prioritizeLatest
			? eligible.reduce((latest, entry) => !latest || entry.priority >= latest.priority ? entry : latest, undefined)
			: eligible[0];
		if (foreground.get(key) === next) return;
		if (next) { foreground.set(key, next); releaseTurn(next); }
		else foreground.delete(key);
	}

	function abortable(promise, signal) {
		if (signal.aborted) return Promise.reject(signal.reason);
		return new Promise((resolve, reject) => {
			const onAbort = () => reject(signal.reason);
			signal.addEventListener("abort", onAbort, { once: true });
			Promise.resolve(promise).then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
		});
	}

	// Admission is synchronous so a Telegram handler can finish before inference.
	function submit(userId, task, { ready = Promise.resolve(), priority: requestedPriority, onError: onTaskError } = {}) {
		if (requestedPriority !== undefined && (!Number.isSafeInteger(requestedPriority) || requestedPriority <= 0)) {
			throw new TypeError("Background task priority must be a positive safe integer");
		}
		const key = String(userId);
		const count = counts.get(key) || 0;
		if (replaceLatest && requestedPriority !== undefined && requestedPriority <= (latestAccepted.get(key) || 0)) return accepting;
		const replacedCount = replaceLatest ? count : 0;
		if (!accepting || maxPerUser > 0 && count - replacedCount >= maxPerUser || maxTotal > 0 && outstanding.size - replacedCount >= maxTotal
			|| requestedPriority === undefined && priority === Number.MAX_SAFE_INTEGER) return false;
		const taskPriority = requestedPriority ?? priority + 1;
		priority = Math.max(priority, taskPriority);
		if (replaceLatest) latestAccepted.set(key, taskPriority);
		const admittedAt = now();
		const controller = new AbortController();
		// Start cancellation synchronously and always await old task cleanup. A task
		// with confirmed released execution may keep its runtime while delivery stops.
		let replacement = Promise.resolve();
		if (replaceLatest && count > 0) {
			const needsCleanup = [...(userTasks.get(key) || [])].some((entry) => !entry.executionReleased);
			const stopped = cancel(key);
			let cleanup;
			try { cleanup = Promise.resolve(needsCleanup ? onReplace(key) : undefined); }
			catch (error) { cleanup = Promise.reject(error); }
			replacement = Promise.all([stopped, cleanup]);
		}
		const readiness = Promise.all([ready, replacement]).then(() => ({ ok: true }), (error) => ({ ok: false, error }));
		let complete;
		const done = new Promise((resolve) => { complete = resolve; });
		const entry = { controller, done, priority: taskPriority, waiters: new Set(), finished: false, eligible: false, executionReleased: false };
		const context = {
			priority: taskPriority,
			signal: controller.signal,
			// Call only after the session and all model/tool work have been released.
			// Late callbacks from an aborted task cannot make it safe to reuse.
			releaseExecution() {
				if (controller.signal.aborted || entry.finished) return false;
				entry.executionReleased = true;
				return true;
			},
			isForeground: () => !entry.finished && !controller.signal.aborted && foreground.get(key) === entry,
			waitForTurn() {
				if (controller.signal.aborted || entry.finished) return Promise.reject(controller.signal.reason || abortError());
				if (context.isForeground()) return Promise.resolve();
				return new Promise((resolve, reject) => { entry.waiters.add({ resolve, reject }); });
			},
		};
		const onAbort = () => {
			for (const waiter of entry.waiters) waiter.reject(controller.signal.reason);
			entry.waiters.clear();
		};
		controller.signal.addEventListener("abort", onAbort, { once: true });
		const entries = userTasks.get(key) || new Set();
		entries.add(entry);
		userTasks.set(key, entries);
		idleSnapshots.delete(key);
		counts.set(key, count + 1);
		const previous = tails.get(key) || Promise.resolve();
		tails.set(key, done);
		outstanding.add(done);

		async function run() {
			try {
				if (!prioritizeLatest || replaceLatest) await abortable(previous, controller.signal);
				const readinessResult = await abortable(readiness, controller.signal);
				controller.signal.throwIfAborted();
				if (!readinessResult.ok) throw readinessResult.error;
				entry.eligible = true;
				updateForeground(key);
				await task({ ...context, queueMs: Math.max(0, now() - admittedAt) });
			} catch (error) {
				try { await (onTaskError ?? onError)(error, key); } catch { /* Error reporting must not strand later turns. */ }
			} finally {
				entry.finished = true;
				controller.signal.removeEventListener("abort", onAbort);
				for (const waiter of entry.waiters) waiter.reject(abortError());
				entry.waiters.clear();
				entries.delete(entry);
				if (!entries.size) userTasks.delete(key);
				idleSnapshots.delete(key);
				outstanding.delete(done);
				const remaining = counts.get(key) - 1;
				if (remaining) counts.set(key, remaining);
				else counts.delete(key);
				if (tails.get(key) === done) tails.delete(key);
				updateForeground(key);
				complete();
			}
		}
		void run();
		return true;
	}

	function stopAccepting() { accepting = false; }
	function whenIdle(userId) {
		const key = String(userId);
		const entries = userTasks.get(key);
		if (!entries?.size) return Promise.resolve();
		let snapshot = idleSnapshots.get(key);
		if (!snapshot) {
			snapshot = Promise.all([...entries].map((entry) => entry.done)).then(() => undefined);
			idleSnapshots.set(key, snapshot);
		}
		return snapshot;
	}

	function cancel(userId) {
		const key = String(userId);
		const entries = [...(userTasks.get(key) || [])];
		const snapshot = whenIdle(key);
		if (entries.includes(foreground.get(key))) foreground.delete(key);
		for (const entry of entries) entry.controller.abort(abortError());
		return snapshot;
	}

	async function drain(timeoutMs = 30000) {
		stopAccepting();
		let timer;
		try {
			return await Promise.race([
				Promise.all([...outstanding]).then(() => true),
				new Promise((resolve) => { timer = setTimeout(() => resolve(false), timeoutMs); }),
			]);
		} finally {
			clearTimeout(timer);
		}
	}

	return { submit, stopAccepting, whenIdle, cancel, drain, get size() { return outstanding.size; } };
}
