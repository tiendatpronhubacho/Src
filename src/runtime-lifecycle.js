import { readFile } from "node:fs/promises";
import createIdleRuntimePressure from "./idle-runtime-pressure.cjs";

function deferred() {
	let resolve;
	let reject;
	const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
	promise.catch(() => {});
	return { promise, resolve, reject };
}

function cancelled() {
	return Object.assign(new Error("Runtime was cancelled"), { name: "AbortError", code: "ABORT_ERR" });
}

export function createRuntimeLifecycle({
	createRuntime, maxActive = 0, idleTimeoutMs = 300_000, maxIdle = 16,
	now = Date.now, setTimer = setTimeout, clearTimer = clearTimeout,
	onIdleReclaimed, onError, pidPressureMonitor = false,
}) {
	if (typeof createRuntime !== "function" || typeof now !== "function"
		|| typeof setTimer !== "function" || typeof clearTimer !== "function"
		|| !Number.isSafeInteger(maxActive) || maxActive < 0
		|| !Number.isSafeInteger(maxIdle) || maxIdle < 0
		|| !Number.isSafeInteger(idleTimeoutMs) || idleTimeoutMs < 0 || idleTimeoutMs > 2_147_483_647
		|| (onIdleReclaimed !== undefined && typeof onIdleReclaimed !== "function")
		|| (onError !== undefined && typeof onError !== "function")) throw new TypeError("Invalid runtime lifecycle configuration");
	const holders = new Map();
	const owners = new WeakMap();
	let stopped = false;
	let pressure;
	const idleRetryMs = 30_000;

	function notify(callback, metadata) {
		// Diagnostics may not fail lifecycle cleanup or create an unhandled rejection.
		try { Promise.resolve(callback?.(metadata)).catch(() => {}); } catch {}
	}

	function idle(holder) {
		return holder.started && !holder.retiring && !holder.pendingReservations
			&& !holder.activeLeases && !holder.runtime.busy && holders.get(holder.key) === holder;
	}

	function counts() {
		return { remaining: holders.size, idle: [...holders.values()].filter(idle).length };
	}

	function clearIdleTimer(holder) {
		holder.timerVersion = (holder.timerVersion || 0) + 1;
		if (holder.idleTimer !== undefined) clearTimer(holder.idleTimer);
		holder.idleTimer = undefined;
	}

	function scheduleIdle(holder) {
		clearIdleTimer(holder);
		if (stopped || !idleTimeoutMs || !idle(holder)) return;
		const version = holder.timerVersion;
		holder.idleTimer = setTimer(() => {
			if (version !== holder.timerVersion) return;
			holder.idleTimer = undefined;
			void sweep();
		}, Math.max(0, holder.runtime.lastUsed + idleTimeoutMs - now()));
		holder.idleTimer?.unref?.();
	}

	function scheduleRetry(holder) {
		clearIdleTimer(holder);
		if (stopped || !holder.idleRetirement || holders.get(holder.key) !== holder) return;
		holder.retryAt = now() + idleRetryMs;
		const version = holder.timerVersion;
		holder.idleTimer = setTimer(() => {
			if (version !== holder.timerVersion) return;
			holder.idleTimer = undefined;
			void sweep();
		}, idleRetryMs);
		holder.idleTimer?.unref?.();
	}

	function sweep() {
		if (stopped) return Promise.resolve([]);
		const timestamp = now();
		const candidates = [...holders.values()].filter(idle).sort((a, b) => a.runtime.lastUsed - b.runtime.lastUsed);
		const overflow = Math.max(0, candidates.length - maxIdle);
		const closing = [];
		for (let index = 0; index < candidates.length; index++) {
			const holder = candidates[index];
			const expired = idleTimeoutMs > 0 && timestamp - holder.runtime.lastUsed >= idleTimeoutMs;
			// No await between checking leases and marking the holder retiring.
			if ((expired || index < overflow) && idle(holder)) {
				holder.idleRetirement = expired ? "idle-timeout" : "idle-capacity";
				closing.push(closeHolder(holder));
			} else if (idle(holder) && holder.idleTimer === undefined) scheduleIdle(holder);
		}
		for (const holder of holders.values()) {
			if (holder.idleRetirement && holder.retiring && !holder.closing && holder.closeError
				&& holder.retryAt <= timestamp && !holder.pendingReservations && !holder.activeLeases && !holder.runtime.busy) {
				closing.push(closeHolder(holder));
			}
		}
		return Promise.allSettled(closing);
	}

	function updateBusy(holder) {
		if (!holder.runtime) return;
		holder.runtime.activeTasks = holder.activeLeases;
		holder.runtime.busy = !holder.started || holder.pendingReservations > 0 || holder.activeLeases > 0;
	}

	function reserve(holder) {
		clearIdleTimer(holder);
		holder.pendingReservations++;
		updateBusy(holder);
		return holder.ready.promise.then((runtime) => {
			holder.pendingReservations--;
			if (holder.retiring || stopped || holders.get(holder.key) !== holder) {
				updateBusy(holder);
				throw cancelled();
			}
			holder.activeLeases++;
			updateBusy(holder);
			let released = false;
			return { runtime, release() {
				if (released) return;
				released = true;
				holder.activeLeases--;
				updateBusy(holder);
				runtime.lastUsed = now();
				scheduleIdle(holder);
				void sweep();
			} };
		}, (error) => {
			holder.pendingReservations--;
			updateBusy(holder);
			throw error;
		});
	}

	function cancelWaiters(holder) {
		for (const waiter of holder.waiters) {
			waiter.cancelled = true;
			waiter.reject(cancelled());
		}
		holder.waiters.clear();
	}

	function closeHolder(holder) {
		if (holder.closing) return holder.closing;
		clearIdleTimer(holder);
		holder.retiring = true;
		holder.ready.reject(cancelled());
		const attempt = deferred();
		holder.closing = attempt.promise;
		holder.closeError = undefined;
		let cleanup;
		try { cleanup = holder.runtime?.close(); }
		catch (error) { cleanup = Promise.reject(error); }
		// Close starts immediately, but a replacement must also await a late startup.
		void Promise.allSettled([Promise.resolve(cleanup), holder.startTask]).then(([closed]) => {
			if (closed.status === "rejected") {
				holder.closing = undefined;
				holder.closeError = closed.reason;
				attempt.reject(closed.reason);
				if (holder.idleRetirement) {
					notify(onError, { reason: "idle-close-failed", ...counts() });
					scheduleRetry(holder);
				}
				return;
			}
			if (holders.get(holder.key) === holder) holders.delete(holder.key);
			attempt.resolve();
			if (holder.idleRetirement) notify(onIdleReclaimed, { reason: holder.idleRetirement, ...counts() });
		});
		return attempt.promise;
	}

	async function startHolder(holder, eviction) {
		try {
			if (eviction) await closeHolder(eviction);
			if (holder.retiring || stopped || holders.get(holder.key) !== holder) return;
			const runtime = createRuntime(holder.key);
			if (!runtime || typeof runtime.start !== "function" || typeof runtime.close !== "function") {
				throw new TypeError("Runtime factory must synchronously return a startable, closable runtime");
			}
			holder.runtime = runtime;
			owners.set(runtime, holder);
			updateBusy(holder);
			runtime.lastUsed = now();
			const startup = deferred();
			holder.startTask = startup.promise;
			try { startup.resolve(runtime.start()); }
			catch (error) { startup.reject(error); }
			await holder.startTask;
			if (holder.retiring || stopped || holders.get(holder.key) !== holder) return;
			holder.started = true;
			holder.ready.resolve(runtime);
		} catch (error) {
			holder.ready.reject(error);
			if (holder.runtime) {
				if (!holder.retiring) void closeHolder(holder).catch(() => {});
			} else if (holders.get(holder.key) === holder) holders.delete(holder.key);
		}
	}

	function request(userId, leased) {
		const key = String(userId);
		if (stopped) return Promise.reject(cancelled());
		const existing = holders.get(key);
		if (existing?.retiring) {
			// Retry a failed cleanup on a new request, but only replace after confirmed close.
			// Concurrent requests share this attempt and a failure still rejects this request.
			const barrier = existing.closing || closeHolder(existing);
			const waiter = deferred();
			existing.waiters.add(waiter);
			void barrier.then(() => {
				existing.waiters.delete(waiter);
				if (!waiter.cancelled) waiter.resolve(request(key, leased));
			}, (error) => {
				existing.waiters.delete(waiter);
				waiter.reject(error);
			});
			return waiter.promise;
		}
		if (existing) {
			if (leased) return reserve(existing);
			clearIdleTimer(existing);
			if (existing.runtime) {
				existing.runtime.busy = true;
				existing.runtime.lastUsed = now();
			}
			return existing.ready.promise;
		}
		let eviction;
		if (maxActive > 0 && holders.size >= maxActive) {
			eviction = [...holders.values()]
				.filter(idle)
				.sort((left, right) => left.runtime.lastUsed - right.runtime.lastUsed)[0];
			if (!eviction) return Promise.reject(Object.assign(new Error("Runtime capacity reached"), { code: "BOT_BUSY" }));
		}
		const holder = { key, ready: deferred(), waiters: new Set(), runtime: undefined, startTask: undefined, started: false, retiring: false, closing: undefined, closeError: undefined, pendingReservations: 0, activeLeases: 0 };
		holders.set(key, holder);
		const result = leased ? reserve(holder) : holder.ready.promise;
		void startHolder(holder, eviction);
		return result;
	}

	function get(userId) { return request(userId, false); }
	function acquire(userId) { return request(userId, true); }

	function close(userId, runtime) {
		const holder = runtime && owners.get(runtime);
		if (!holder || holder.key !== String(userId)) return Promise.resolve();
		return closeHolder(holder);
	}

	function cancel(userId) {
		const holder = holders.get(String(userId));
		if (!holder) return Promise.resolve();
		cancelWaiters(holder);
		return closeHolder(holder);
	}

	function drain() {
		stopped = true;
		void pressure?.stop();
		return Promise.allSettled([...holders.values()].map((holder) => {
			clearIdleTimer(holder);
			cancelWaiters(holder);
			return closeHolder(holder);
		}));
	}

	function has(userId) {
		const holder = holders.get(String(userId));
		return Boolean(holder && (holder.runtime || holder.startTask || holder.closing || holder.retiring));
	}

	const lifecycle = {
		get, acquire, close, cancel, drain, sweep, has,
		get entries() { return [...holders.values()].filter((holder) => holder.runtime).map((holder) => [holder.key, holder.runtime]); },
	};
	if (pidPressureMonitor) {
		pressure = createIdleRuntimePressure({
			holders, lifecycle,
			readSnapshot: async () => JSON.parse(await readFile("/run/deepseeknb-pid-health/snapshot.json", "utf8")),
			onEvent: metadata => notify(onIdleReclaimed, metadata),
		});
		void pressure.scan();
	}
	return lifecycle;
}
