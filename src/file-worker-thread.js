import { parentPort, workerData } from "node:worker_threads";
import { clientFromConfigFile, toolFailure } from "./file-worker-client.js";
import { validateFileTask } from "./scoped-file-tools.js";

const jobs = new Map(); let client;
try { client = clientFromConfigFile(workerData.configPath); } catch { /* Fixed failure response below; never log config contents. */ }
parentPort.on("message", async (message) => {
	if (!message || !/^[a-f0-9]{32}$/.test(message.id)) return;
	if (message.action === "cancel") { jobs.get(message.id)?.abort(); return; }
	if (message.action !== "execute") return;
	const controller = new AbortController(); jobs.set(message.id, controller);
	try {
		if (!client) throw toolFailure("INVALID_WORKER_CONFIG", 503);
		const maxBody = message.operationFamily === "ghidra" ? 276 * 1024 * 1024 : 24 * 1024 * 1024;
		if (!(message.input instanceof ArrayBuffer) || message.input.byteLength > maxBody || !/^[a-f0-9]{24}$/.test(message.user)) throw toolFailure("INVALID_FILE_TASK", 400);
		let decoded;
		try { decoded = JSON.parse(Buffer.from(message.input)); } catch { throw toolFailure("INVALID_FILE_TASK", 400); }
		const task = validateFileTask(decoded, message.operationFamily ?? "file");
		const result = await client.execute({ ...task, user: message.user, signal: controller.signal });
		if (controller.signal.aborted) throw toolFailure("REQUEST_CANCELLED", 499);
		const bytes = Buffer.from(JSON.stringify({ ok: true, ...result }));
		const output = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
		parentPort.postMessage({ id: message.id, ok: true, output }, [output]);
	} catch (error) {
		parentPort.postMessage({ id: message.id, ok: false, code: /^[A-Z_]{1,64}$/.test(error?.code) ? error.code : "FILE_WORKER_UNAVAILABLE", status: error?.status ?? 502 });
	} finally { jobs.delete(message.id); }
});
