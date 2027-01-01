import { Worker } from "node:worker_threads";

function unavailable(code = "TARGET_INPUT_UNAVAILABLE") {
	return Object.assign(new Error("Target input parsing unavailable"), { code });
}
function cancelled() { return new DOMException("Operation aborted", "AbortError"); }

// Preserve mixed-input policy semantics without cloning image bytes or metadata.
function parserInput(input) {
	if (typeof input === "string") {
		if (input.length > 131072) throw unavailable();
		return input;
	}
	if (!Array.isArray(input)) return "";
	let length = 0;
	let textBlocks = 0;
	return input.map((block) => {
		if (block?.type !== "text" || typeof block.text !== "string") return { type: "opaque" };
		length += block.text.length + (textBlocks++ ? 1 : 0);
		if (length > 131072) throw unavailable();
		return { type: "text", text: block.text };
	});
}

/** Parsing is isolated from the main event loop. Failed jobs are never replayed. */
export function createTargetInputParser({ workers = 2, maxQueued = 128, timeoutMs = 2000,
	startupTimeoutMs = 10000, queueTimeoutMs = 5000,
	workerFactory = () => new Worker(new URL("./target-input-parser-worker.js", import.meta.url)),
} = {}) {
	for (const [value, min, max] of [[workers, 1, 4], [maxQueued, 1, 4096],
		[timeoutMs, 1, 2147483647], [startupTimeoutMs, 1, 2147483647], [queueTimeoutMs, 1, 2147483647]]) {
		if (!Number.isSafeInteger(value) || value < min || value > max) throw new RangeError("Invalid parser configuration");
	}
	if (typeof workerFactory !== "function") throw new TypeError("Invalid parser worker factory");
	const slots = new Set();
	const queue = [];
	let nextId = 0;
	let closed = false;
	let closing;
	let pumping = false;

	function settle(job, error, targets) {
		if (!job || job.settled) return;
		job.settled = true;
		clearTimeout(job.timer);
		clearTimeout(job.queueTimer);
		job.signal?.removeEventListener("abort", job.onAbort);
		job.input = undefined;
		if (error) job.reject(error);
		else job.resolve(targets);
	}
	function rejectQueue(error) {
		for (const job of queue.splice(0)) settle(job, error);
	}
	function retire(slot, error = unavailable()) {
		if (slot.retiring) return slot.termination;
		slot.retiring = true;
		clearTimeout(slot.startupTimer);
		if (slot.job) { settle(slot.job, error); slot.job = undefined; }
		// Retiring workers still occupy their slot until termination completes.
		// This prevents a timeout/cancellation burst from spawning extra cores.
		let termination;
		try { termination = slot.worker.terminate(); }
		catch { termination = Promise.reject(unavailable()); }
		slot.termination = Promise.resolve(termination).then(() => {
			slots.delete(slot);
			pump();
		}, () => {
			// Do not replace a worker whose termination cannot be confirmed.
			closed = true;
			rejectQueue(unavailable());
			for (const other of slots) if (other !== slot) void retire(other);
		});
		return slot.termination;
	}
	function failed(slot) {
		if (slot.retiring) return;
		// Startup failures also consume a waiting job; never retry that input.
		if (!slot.ready && !slot.job) settle(queue.shift(), unavailable());
		void retire(slot);
	}
	function addWorker() {
		const worker = workerFactory();
		const slot = { worker, ready: false, retiring: false, job: undefined };
		slots.add(slot);
		worker.on("error", () => failed(slot));
		worker.on("exit", () => failed(slot));
		worker.on("message", (message) => {
			if (closed || slot.retiring) return;
			if (!slot.ready) {
				if (message?.ready !== true) { failed(slot); return; }
				slot.ready = true;
				clearTimeout(slot.startupTimer);
				worker.unref?.();
				pump();
				return;
			}
			const job = slot.job;
			if (!job || message?.id !== job.id || (message.failed !== true &&
				(!Array.isArray(message.targets) || message.targets.length > 32
					|| message.targets.some((target) => typeof target !== "string" || target.length > 512)))) {
				failed(slot); return;
			}
			slot.job = undefined;
			settle(job, message.failed === true
				? unavailable(message.code === "TARGET_INPUT_TOO_MANY" ? message.code : undefined)
				: undefined, message.targets);
			worker.unref?.();
			pump();
		});
		slot.startupTimer = setTimeout(() => failed(slot), startupTimeoutMs);
		// A queued parse keeps startup alive; idle, initialized workers are unref'd.
		worker.ref?.();
		return slot;
	}
	function pump() {
		if (closed || pumping) return;
		pumping = true;
		try {
			while (queue.length) {
				const slot = [...slots].find((entry) => entry.ready && !entry.retiring && !entry.job);
				if (slot) {
					const job = queue.shift();
					if (job.settled) continue;
					clearTimeout(job.queueTimer);
					slot.job = job;
					job.slot = slot;
					slot.worker.ref?.();
					job.timer = setTimeout(() => { void retire(slot); }, timeoutMs);
					try {
						slot.worker.postMessage({ id: job.id, input: job.input });
						job.input = undefined;
					} catch { failed(slot); }
					continue;
				}
				const starting = [...slots].filter((entry) => !entry.ready && !entry.retiring).length;
				if (slots.size >= workers || starting >= queue.length) break;
				try { addWorker(); }
				catch { settle(queue.shift(), unavailable()); }
			}
		} finally { pumping = false; }
	}
	function parse(input, { signal } = {}) {
		if (closed) return Promise.reject(unavailable());
		if (signal?.aborted) return Promise.reject(cancelled());
		if (queue.length >= maxQueued) return Promise.reject(unavailable());
		let sanitized;
		try { sanitized = parserInput(input); }
		catch { return Promise.reject(unavailable()); }
		return new Promise((resolve, reject) => {
			const job = { id: ++nextId, input: sanitized, signal, resolve, reject, settled: false };
			job.onAbort = () => {
				const index = queue.indexOf(job);
				if (index >= 0) queue.splice(index, 1);
				settle(job, cancelled());
				if (job.slot) void retire(job.slot);
				else pump();
			};
			queue.push(job);
			job.queueTimer = setTimeout(() => {
				const index = queue.indexOf(job);
				if (index < 0) return;
				queue.splice(index, 1);
				settle(job, unavailable());
				pump();
			}, queueTimeoutMs);
			signal?.addEventListener("abort", job.onAbort, { once: true });
			if (signal?.aborted) job.onAbort();
			else pump();
		});
	}
	function close() {
		if (closing) return closing;
		closed = true;
		rejectQueue(unavailable());
		closing = Promise.allSettled([...slots].map((slot) => retire(slot))).then(() => undefined);
		return closing;
	}
	function stats() {
		return { closed, queued: queue.length, workers: slots.size,
			active: [...slots].filter((slot) => Boolean(slot.job)).length,
			starting: [...slots].filter((slot) => !slot.ready && !slot.retiring).length,
			retiring: [...slots].filter((slot) => slot.retiring).length };
	}
	return { parse, close, stats };
}
