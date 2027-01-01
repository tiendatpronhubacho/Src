import { Worker } from "node:worker_threads";
import { runSyncAdminCallback } from "./admin-auth.js";

function unavailable() {
	return Object.assign(new Error("User registry worker unavailable"), { code: "USER_REGISTRY_WORKER_UNAVAILABLE" });
}

function invalidOptions() {
	return Object.assign(new Error("User registry operation failed (INVALID_USER_REGISTRY_OPTIONS)"), { code: "INVALID_USER_REGISTRY_OPTIONS" });
}

function remoteError(code) {
	if (typeof code !== "string" || !/^[A-Z][A-Z0-9_]*$/.test(code)) return unavailable();
	return Object.assign(new Error("User registry operation failed (" + code + ")"), { code });
}

export function createUserRegistryWorker(options) {
	if (!options || typeof options.file !== "string" || !options.file.trim()) {
		throw Object.assign(new Error("User registry operation failed (USER_REGISTRY_FILE_REQUIRED)"), { code: "USER_REGISTRY_FILE_REQUIRED" });
	}
	// Function-valued test hooks cannot cross the isolation boundary.
	if (options.now !== undefined || options.writeState !== undefined || options.onBatchTiming !== undefined
		|| options.lastSeenWriteIntervalMs !== undefined && (!Number.isSafeInteger(options.lastSeenWriteIntervalMs)
			|| options.lastSeenWriteIntervalMs < 0 || options.lastSeenWriteIntervalMs > 60_000)
		|| options.batchWrites !== undefined && typeof options.batchWrites !== "boolean"
		|| options.gate !== undefined && (!(options.gate?.buffer instanceof SharedArrayBuffer) || options.gate.buffer.byteLength < 4)) throw invalidOptions();
	const gateBuffer = options.gate?.buffer ?? new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT);
	const gate = new Int32Array(gateBuffer, 0, 1);
	if (options.gate === undefined) Atomics.store(gate, 0, 1);

	const worker = new Worker(new URL("./user-registry-domain-worker.js", import.meta.url), {
		workerData: { file: options.file, lastSeenWriteIntervalMs: options.lastSeenWriteIntervalMs, batchWrites: options.batchWrites, gate: gateBuffer },
	});
	const pending = new Map();
	let sequence = 0;
	let failed = false;
	let closing = false;
	let closePromise;
	worker.unref();

	function fail(poison = true) {
		if (failed) return;
		failed = true;
		if (poison) Atomics.store(gate, 0, 0);
		for (const operation of pending.values()) {
			operation.reject(unavailable());
			operation.settle();
		}
		pending.clear();
		worker.unref();
	}

	worker.on("error", fail);
	worker.on("exit", fail);
	worker.on("message", (message) => {
		if (failed || !message || typeof message !== "object") return;
		if (Atomics.load(gate, 0) !== 1) {
			if (message.type === "callback" && message.signal instanceof SharedArrayBuffer) {
				const signal = new Int32Array(message.signal);
				Atomics.store(signal, 0, 2);
				Atomics.notify(signal, 0);
			}
			fail();
			return;
		}
		if (message.type === "fatal") { fail(); return; }
		const operation = pending.get(message.id);
		if (!operation) return;
		if (message.type === "callback") {
			const signal = message.signal instanceof SharedArrayBuffer ? new Int32Array(message.signal) : null;
			if (!signal || signal.length !== 1) { fail(); return; }
			try {
				const callback = operation.callbacks?.[message.name];
				if (typeof callback !== "function") throw unavailable();
				runSyncAdminCallback(callback, message.name === "assertAuthorized");
				Atomics.store(signal, 0, 1);
			} catch (error) {
				operation.hasCallbackError = true;
				operation.callbackError = error;
				Atomics.store(signal, 0, 2);
			} finally { Atomics.notify(signal, 0); }
			return;
		}
		if (message.type !== "result") { fail(); return; }
		pending.delete(message.id);
		operation.settle();
		if (!pending.size) worker.unref();
		if (operation.hasCallbackError) operation.reject(operation.callbackError);
		else if (message.ok) operation.resolve(message.value);
		else operation.reject(remoteError(message.code));
	});

	function invoke(method, args, callbacks) {
		if (failed || closing || Atomics.load(gate, 0) !== 1) {
			if (Atomics.load(gate, 0) !== 1) fail();
			return Promise.reject(unavailable());
		}
		const id = ++sequence;
		return new Promise((resolve, reject) => {
			let settle;
			const settled = new Promise((done) => { settle = done; });
			pending.set(id, { resolve, reject, callbacks, hasCallbackError: false, callbackError: undefined, settled, settle });
			worker.ref();
			try { worker.postMessage({ type: "call", id, method, args, callbackNames: callbacks ? Object.keys(callbacks) : [] }); }
			catch { fail(); }
		});
	}

	function setBanned(value, banned, settings = {}) {
		const { assertAuthorized, onCommit } = settings ?? {};
		if (typeof assertAuthorized !== "function" || (onCommit !== undefined && typeof onCommit !== "function")) return Promise.reject(invalidOptions());
		const callbacks = {};
		if (assertAuthorized) callbacks.assertAuthorized = assertAuthorized;
		if (onCommit) callbacks.onCommit = onCommit;
		return invoke("setBanned", [value, banned, { ...settings, assertAuthorized: undefined, onCommit: undefined }], callbacks);
	}

	function close() {
		if (closePromise) return closePromise;
		if (failed) return worker.terminate().then(() => {});
		const accepted = [...pending.values()].map((operation) => operation.settled);
		const flushed = invoke("flush", []);
		closing = true;
		closePromise = (async () => {
			let completed = false;
			try {
				await flushed;
				await Promise.allSettled(accepted);
				completed = true;
			} finally {
				fail(!completed);
				await worker.terminate();
			}
		})();
		return closePromise;
	}

	return {
		recordUser: (...args) => invoke("recordUser", args),
		recordUserAndCheckBanned: (...args) => invoke("recordUserAndCheckBanned", args),
		getUser: (...args) => invoke("getUser", args),
		recoverKnownProfiles: (ids) => invoke("recoverKnownProfiles", [ids]),
		listUsers: (...args) => invoke("listUsers", args),
		listAllUsers: (...args) => invoke("listAllUsers", args),
		setBanned,
		isBanned: (...args) => invoke("isBanned", args),
		flush: () => invoke("flush", []),
		available: () => !failed && !closing && Atomics.load(gate, 0) === 1,
		close,
	};
}
