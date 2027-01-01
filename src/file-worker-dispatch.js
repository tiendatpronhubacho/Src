import { Worker } from "node:worker_threads";
import { randomBytes } from "node:crypto";
import { createFileMemoryBudget } from "./file-memory-budget.js";

function failure(code = "FILE_WORKER_UNAVAILABLE", status = 503) { return Object.assign(new Error("File worker unavailable"), { code, status }); }
/** Large JSON/base64/hash operations and HTTPS run off the bot event loop. */
export function createThreadFileWorker({ configPath, workerFactory = (url, options) => new Worker(url, options), now = Date.now, memoryBudget = createFileMemoryBudget({ limitBytes: 2560 * 1024 * 1024 }) }) {
	const pending = new Map(), starts = [], drainWaiters = new Set();
	let worker, closed = false, failed = false, restartAfter = 0, closeTask;
	function drained() { if (!pending.size) { for (const resolve of drainWaiters) resolve(); drainWaiters.clear(); } }
	function failAll() { for (const item of pending.values()) { item.memory.release(); item.signal?.removeEventListener("abort", item.abort); item.reject(failure()); } pending.clear(); drained(); }
	function failedWorker(source) {
		if (source !== worker || failed) return;
		failed = true; restartAfter = now() + 1000; failAll();
		// No job replay. Remote admission remains held until cancellation or
		// the node's deadline even if this thread vanished.
		void Promise.resolve(source.terminate()).catch(() => {});
	}
	function start() {
		const time = now(); while (starts.length && starts[0] <= time - 60000) starts.shift();
		if (closed || time < restartAfter || starts.length >= 3) throw failure();
		starts.push(time);
		let next;
		try { next = workerFactory(new URL("./file-worker-thread.js", import.meta.url), { workerData: { configPath }, resourceLimits: { maxOldGenerationSizeMb: 3072, maxYoungGenerationSizeMb: 64 } }); }
		catch { failed = true; restartAfter = time + 1000; throw failure(); }
		worker = next; failed = false; next.unref();
		next.on("error", () => failedWorker(next)); next.on("exit", () => failedWorker(next));
		next.on("message", (message) => {
			if (next !== worker || failed) return;
			const item = pending.get(message?.id); if (!item) return;
			pending.delete(message.id); item.memory.release(); item.signal?.removeEventListener("abort", item.abort); drained();
			if (message.ok === true && message.output instanceof ArrayBuffer) item.resolve({ serialized: Buffer.from(message.output) });
			else item.reject(failure(/^[A-Z_]{1,64}$/.test(message.code) ? message.code : "FILE_WORKER_UNAVAILABLE", [400, 408, 409, 413, 422, 429, 499, 503, 504].includes(message.status) ? message.status : 502));
		});
	}
	// Optional file processing must not prevent the bot from starting.
	try { start(); } catch {}
	return {
		executeRaw({ user, body, signal, operationFamily = "file" }) {
			if (!["file", "ghidra"].includes(operationFamily)) return Promise.reject(failure("INVALID_FILE_TASK", 400));
			if (closed) return Promise.reject(failure());
			if (failed) { try { start(); } catch { return Promise.reject(failure()); } }
			if (signal?.aborted) return Promise.reject(failure("REQUEST_CANCELLED", 499));
			let memory;
			try { memory = memoryBudget.claim(body.byteLength * 3 + 64 * 1024); } catch { return Promise.reject(failure("MEMORY_PRESSURE", 503)); }
			const id = randomBytes(16).toString("hex"), current = worker;
			const input = body.byteOffset === 0 && body.byteLength === body.buffer.byteLength ? body.buffer : body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength);
			return new Promise((resolve, reject) => {
				const abort = () => { try { current.postMessage({ action: "cancel", id }); } catch { failedWorker(current); } };
				pending.set(id, { resolve, reject, signal, abort, memory }); signal?.addEventListener("abort", abort, { once: true });
				try { current.postMessage({ action: "execute", id, user, input, operationFamily }, [input]); if (signal?.aborted) abort(); }
				catch { failedWorker(current); }
			});
		},
		close() {
			if (closeTask) return closeTask;
			closed = true;
			closeTask = (async () => {
				for (const [id] of pending) { try { worker.postMessage({ action: "cancel", id }); } catch { failedWorker(worker); } }
				if (pending.size) { let timer; await new Promise(resolve => { const done = () => { clearTimeout(timer); drainWaiters.delete(done); resolve(); }; drainWaiters.add(done); timer = setTimeout(done, 10000); }); }
				if (worker) await worker.terminate(); failAll();
			})();
			return closeTask;
		},
	};
}
