/** Cooperative step admission; an already admitted model/tool step is never interrupted. */
export function createTaskPriority() {
	const tasks = new Map();
	const remembered = new Map();
	const waiters = new Set();
	let sequence = 0;
	let latest;
	let closed = false;
	const ahead = (left, right) => !right || left.priority > right.priority || (left.priority === right.priority && left.sequence > right.sequence);
	const selected = () => {
		let winner;
		for (const task of tasks.values()) if (ahead(task, winner)) winner = task;
		return winner?.sessionId;
	};
	const abortError = () => new DOMException("Task priority scheduler closed", "AbortError");
	const wake = () => { for (const waiter of [...waiters]) waiter(); };
	return {
		get latestSessionId() { return latest?.sessionId; },
		get selectedSessionId() { return selected(); },
		select(sessionId, priority) {
			if (closed) throw abortError();
			if (tasks.has(sessionId)) return;
			const task = remembered.get(sessionId) ?? { sessionId, priority, sequence: ++sequence };
			tasks.set(sessionId, task);
			remembered.set(sessionId, task);
			if (ahead(task, latest)) latest = task;
			wake();
		},
		finish(sessionId) { tasks.delete(sessionId); wake(); },
		forget(sessionId) {
			tasks.delete(sessionId);
			remembered.delete(sessionId);
			latest = undefined;
			for (const task of remembered.values()) if (ahead(task, latest)) latest = task;
			wake();
		},
		async wait(sessionId, signal) {
			for (;;) {
				signal?.throwIfAborted();
				if (closed) throw abortError();
				if (!tasks.has(sessionId) || selected() === sessionId) return;
				await new Promise((resolve, reject) => {
					const cleanup = () => { waiters.delete(onChange); signal?.removeEventListener("abort", onAbort); };
					const onChange = () => { cleanup(); resolve(); };
					const onAbort = () => { cleanup(); reject(signal.reason); };
					waiters.add(onChange);
					signal?.addEventListener("abort", onAbort, { once: true });
					if (signal?.aborted) onAbort();
				});
			}
		},
		close() { closed = true; tasks.clear(); remembered.clear(); latest = undefined; wake(); },
	};
}
