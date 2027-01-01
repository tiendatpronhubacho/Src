import { Worker } from "node:worker_threads";

const CLIENT_ERROR_CODES = new Set(["INVALID_REQUEST", "INVALID_CUSTOM_PROMPT_SLOT", "REQUEST_TOO_LARGE"]);

function unavailable(code = "RELAY_SERIALIZATION_FAILED") {
	return Object.assign(new Error("Model relay serialization unavailable"), { code, status: 503 });
}

function clientFailure(code, status) {
	return Object.assign(new Error("Model relay request failed (" + code + ")"), { code, status });
}

function abortError(signal) {
	return signal?.reason instanceof Error ? signal.reason : new DOMException("Operation aborted", "AbortError");
}

function ownedArrayBuffer(buffer) {
	if (buffer instanceof ArrayBuffer) return buffer;
	if (!ArrayBuffer.isView(buffer)) throw new TypeError("Expected Buffer or ArrayBuffer");
	return buffer.byteOffset === 0 && buffer.byteLength === buffer.buffer.byteLength
		? buffer.buffer : buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength);
}

/** The relay's admission counters bound outstanding requests; workers run decode,
 * validation, prompt expansion and serialization off the event loop via zero-copy
 * ArrayBuffer transfers. Queued payloads remain references in the host process.
 */
export function createRelayJsonSerializer({ workers = 8, thresholdBytes = 64 * 1024, workerData,
	workerFactory = () => new Worker(new URL("./relay-json-worker.js", import.meta.url), workerData !== undefined ? { workerData } : undefined),
	now = () => performance.now() } = {}) {
	if (!Number.isSafeInteger(workers) || workers < 1 || workers > 16
		|| !Number.isSafeInteger(thresholdBytes) || thresholdBytes < 0) throw new RangeError("Invalid serialization configuration");
	const slots = [];
	const queue = [];
	let nextId = 0;
	let closed;
	let retiring;
	let generation = 0;
	let retryAfter = 0;

	function settle(job, error, value) {
		if (job.settled) return;
		job.settled = true;
		job.signal?.removeEventListener("abort", job.onAbort);
		job.payload = undefined;
		job.raw = undefined;
		job.params = undefined;
		if (error) job.reject(error);
		else job.resolve(value);
	}

	function retire(error) {
		generation++;
		for (const job of queue.splice(0)) settle(job, error);
		const previous = slots.splice(0);
		for (const slot of previous) if (slot.job) settle(slot.job, error);
		const termination = Promise.allSettled([...(retiring ? [retiring] : []), ...previous.map((slot) => {
			try { return slot.worker.terminate(); } catch { return undefined; }
		})]);
		retiring = termination;
		void termination.then(() => { if (retiring === termination) retiring = undefined; });
		return termination;
	}
	function fail() {
		// Do not replay the failed generation. A later request may lazily create
		// fresh workers only after teardown and a cooldown, avoiding crash loops.
		retryAfter = now() + 1000;
		void retire(unavailable());
	}
	function current(slot) { return !closed && slot.generation === generation; }

	function addWorker() {
		const worker = workerFactory();
		const slot = { worker, job: undefined, generation };
		slots.push(slot);
		worker.on("error", () => { if (current(slot)) fail(); });
		worker.on("exit", () => { if (current(slot)) fail(); });
		worker.on("message", (result) => {
			if (!current(slot)) return;
			const job = slot.job;
			const validClientError = job?.op === "prepareRaw" && CLIENT_ERROR_CODES.has(result?.errorCode)
				&& Number.isSafeInteger(result?.errorStatus) && result.errorStatus >= 400 && result.errorStatus < 500;
			const validBody = result?.body instanceof ArrayBuffer
				&& (job?.op !== "prepareRaw" || result.meta && typeof result.meta === "object");
			if (!job || result?.id !== job.id || result.failed !== true && !validClientError && !validBody) {
				fail();
				return;
			}
			slot.job = undefined;
			if (result.failed) settle(job, unavailable());
			else if (validClientError) settle(job, clientFailure(result.errorCode, result.errorStatus));
			else if (job.op === "prepareRaw") settle(job, undefined, { source: Buffer.from(result.body), meta: result.meta });
			else settle(job, undefined, Buffer.from(result.body));
			worker.unref();
			pump();
		});
		worker.unref();
		return slot;
	}

	function pump() {
		if (closed || retiring || now() < retryAfter) return;
		while (queue.length) {
			let slot = slots.find((entry) => !entry.job);
			if (!slot && slots.length >= workers) return;
			try { slot ??= addWorker(); }
			catch { fail(); return; }
			const job = queue.shift();
			if (job.settled) continue;
			slot.job = job;
			slot.worker.ref();
			try {
				if (job.op === "prepareRaw") {
					const transfer = ownedArrayBuffer(job.raw);
					const params = job.params;
					job.raw = undefined;
					job.params = undefined;
					slot.worker.postMessage({ id: job.id, op: "prepareRaw", raw: transfer, params }, [transfer]);
				} else {
					slot.worker.postMessage({ id: job.id, payload: job.payload });
					job.payload = undefined;
				}
			} catch {
				// No synchronous fallback: that would recreate the original long
				// main-thread stall precisely when the worker is unavailable.
				slot.job = undefined;
				settle(job, unavailable());
				slot.worker.unref();
			}
		}
	}

	function enqueue(job, signal) {
		return new Promise((resolve, reject) => {
			job.id = ++nextId;
			job.signal = signal;
			job.resolve = resolve;
			job.reject = reject;
			job.settled = false;
			job.onAbort = () => {
				const index = queue.indexOf(job);
				if (index >= 0) queue.splice(index, 1);
				settle(job, abortError(signal));
				// An active serialization finishes in its worker; its bytes are
				// discarded. It must never resurrect or send an aborted request.
			};
			signal?.addEventListener("abort", job.onAbort, { once: true });
			queue.push(job);
			pump();
		});
	}

	function serialize(payload, { signal, sizeHint = 0 } = {}) {
		if (closed) return Promise.reject(closed);
		if (signal?.aborted) return Promise.reject(abortError(signal));
		if (retiring || now() < retryAfter) return Promise.reject(unavailable());
		if (sizeHint < thresholdBytes) {
			try { return Promise.resolve(Buffer.from(JSON.stringify(payload))); }
			catch { return Promise.reject(unavailable()); }
		}
		return enqueue({ op: "serialize", payload }, signal);
	}

	function prepareRaw(raw, params, { signal } = {}) {
		if (closed) return Promise.reject(closed);
		if (signal?.aborted) return Promise.reject(abortError(signal));
		if (retiring || now() < retryAfter) return Promise.reject(unavailable());
		return enqueue({ op: "prepareRaw", raw, params }, signal);
	}

	function close() {
		if (closed) return retiring ?? Promise.resolve();
		closed = unavailable("RELAY_SERIALIZER_CLOSED");
		return retire(closed);
	}
	return { serialize, prepareRaw, thresholdBytes, close };
}
