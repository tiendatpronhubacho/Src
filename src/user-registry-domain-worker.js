import { parentPort, workerData } from "node:worker_threads";
import { createUserRegistry } from "./user-registry.js";
import { installSharedAvailabilityGate, snapshotWriterAvailable } from "./ledger-worker-writer.js";

installSharedAvailabilityGate(workerData.gate);
const registry = createUserRegistry({ file: workerData.file,
	lastSeenWriteIntervalMs: workerData.lastSeenWriteIntervalMs, batchWrites: workerData.batchWrites });
const methods = new Set(["recordUser", "recordUserAndCheckBanned", "getUser", "recoverKnownProfiles", "listUsers", "listAllUsers", "setBanned", "isBanned", "flush"]);
let failed = false;

function callback(id, name) {
	const signal = new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT);
	const state = new Int32Array(signal);
	parentPort.postMessage({ type: "callback", id, name, signal });
	if (Atomics.wait(state, 0, 0, 30_000) === "timed-out") {
		failed = true;
		Atomics.store(new Int32Array(workerData.gate, 0, 1), 0, 0);
		parentPort.postMessage({ type: "fatal" });
		throw Object.assign(new Error("Registry callback bridge timed out"), { code: "USER_REGISTRY_WORKER_UNAVAILABLE" });
	}
	if (Atomics.load(state, 0) !== 1) throw Object.assign(new Error("Registry callback failed"), { code: "USER_REGISTRY_CALLBACK_FAILED" });
}

parentPort.on("message", async (message) => {
	if (failed || message?.type !== "call") return;
	const { id, method, args, callbackNames } = message;
	if (!Number.isSafeInteger(id) || !methods.has(method) || !Array.isArray(args)) return;
	try {
		if (method === "setBanned") {
			const settings = { ...args[2] };
			for (const name of ["assertAuthorized", "onCommit"]) {
				if (callbackNames.includes(name)) settings[name] = () => callback(id, name);
			}
			args[2] = settings;
		}
		let value;
		if (method === "recoverKnownProfiles") {
			const [ids] = args;
			if (!Array.isArray(ids)) throw Object.assign(new Error("Expected known user IDs"), { code: "INVALID_TELEGRAM_USER" });
			// Preserve the startup read and durable creation order inside one worker call.
			for (const id of ids) {
				if (!await registry.getUser(id)) await registry.recordUser({ id: Number(id) });
			}
		} else if (method === "recordUserAndCheckBanned") {
			value = await registry.fastRecordUserAndCheckBanned(...args);
		} else value = await registry[method](...args);
		if (!snapshotWriterAvailable()) throw Object.assign(new Error("Registry persistence uncertain"), { code: "USER_REGISTRY_WORKER_UNAVAILABLE" });
		parentPort.postMessage({ type: "result", id, ok: true, value });
	} catch (error) {
		if (!snapshotWriterAvailable()) {
			failed = true;
			parentPort.postMessage({ type: "fatal" });
			return;
		}
		parentPort.postMessage({ type: "result", id, ok: false, code: error?.code });
	}
});
