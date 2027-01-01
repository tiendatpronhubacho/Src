import { request as httpsRequest } from "node:https";
import { checkServerIdentity } from "node:tls";
import { createHash, randomBytes } from "node:crypto";
import { readFileSync, lstatSync } from "node:fs";
import { createThreadFileWorker } from "./file-worker-dispatch.js";
import { createFileMemoryBudget } from "./file-memory-budget.js";

const MAX_OUTPUT = 16 * 1024 * 1024;
const MAX_RESPONSE = 24 * 1024 * 1024;
export function toolFailure(code, status = 502) {
	return Object.assign(new Error("文件处理失败（" + code + "）"), { code, status });
}
function pinnedIdentity(host, cert, fingerprint) {
	const error = checkServerIdentity(host, cert);
	if (error) return error;
	if (!cert?.raw || createHash("sha256").update(cert.raw).digest("hex") !== fingerprint) return toolFailure("WORKER_IDENTITY_MISMATCH");
}
export function createFileWorkerClient({ baseUrl, token, ca, certificateSha256 }, { requestImpl = httpsRequest, responseBudget = createFileMemoryBudget({ limitBytes: 512 * 1024 * 1024 }) } = {}) {
	const base = new URL(baseUrl);
	if (base.protocol !== "https:" || typeof token !== "string" || !/^[A-Za-z0-9_-]{48,128}$/.test(token)
		|| !Buffer.isBuffer(ca) || !ca.length || ca.length > 16384 || !/^[a-f0-9]{64}$/.test(certificateSha256)) throw toolFailure("INVALID_WORKER_CONFIG", 503);
	function post(path, value, { signal, timeoutMs = 140000 } = {}) {
		return new Promise((resolve, reject) => {
			if (signal?.aborted) { reject(toolFailure("REQUEST_CANCELLED", 499)); return; }
			const body = Buffer.from(JSON.stringify(value));
			let settled = false, timer, request;
			const memory = responseBudget.claim();
			const finish = (error, result) => { if (settled) return; settled = true; clearTimeout(timer); signal?.removeEventListener("abort", abort); if (error) { memory.release(); reject(error); } else resolve({ value: result, release: () => memory.release() }); };
			const abort = () => { request?.destroy(); finish(toolFailure("REQUEST_CANCELLED", 499)); };
			try {
				request = requestImpl(new URL(path, base), { method: "POST", ca, rejectUnauthorized: true,
					checkServerIdentity: (host, cert) => pinnedIdentity(host, cert, certificateSha256),
					headers: { "content-type": "application/json", "content-length": body.length, authorization: "Bearer " + token } }, (response) => {
					const chunks = []; let length = 0;
					response.on("data", (chunk) => { if (settled) return; length += chunk.length; if (length > MAX_RESPONSE) { finish(toolFailure("WORKER_RESPONSE_LIMIT")); response.destroy(); request.destroy(); } else { try { memory.resize(length * 3); chunks.push(chunk); } catch { finish(toolFailure("MEMORY_PRESSURE", 503)); response.destroy(); request.destroy(); } } });
					response.once("error", () => finish(toolFailure("WORKER_CONNECTION_FAILED")));
					response.once("aborted", () => finish(toolFailure("WORKER_CONNECTION_FAILED")));
					response.once("end", () => {
						if (settled) return;
						let result;
						try { result = JSON.parse(Buffer.concat(chunks, length)); } catch { finish(toolFailure("INVALID_WORKER_RESPONSE")); return; }
						if (response.statusCode !== 200 || result?.ok !== true) { finish(toolFailure(/^[A-Z_]{1,64}$/.test(result?.error) ? result.error : "WORKER_UNAVAILABLE", [408, 409, 422, 429, 503].includes(response.statusCode) ? response.statusCode : 502)); return; }
						finish(null, result);
					});
				});
				request.once("error", () => finish(toolFailure("WORKER_CONNECTION_FAILED")));
				timer = setTimeout(() => { request.destroy(); finish(toolFailure("WORKER_TIMEOUT", 504)); }, timeoutMs);
				signal?.addEventListener("abort", abort, { once: true });
				if (signal?.aborted) { abort(); return; }
				request.end(body);
			} catch { request?.destroy(); finish(toolFailure("WORKER_CONNECTION_FAILED")); }
		});
	}
	return {
		async execute({ user, operation, options, inputBase64, inputSha256, signal }) {
			const requestId = randomBytes(16).toString("hex");
			let result, received;
			try {
				received = await post("/v1/jobs", { user, requestId, operation, options, inputBase64, inputSha256 }, { signal, timeoutMs: operation === "ghidra" ? 900000 : 140000 }); result = received.value;
				const expectedFile = operation === "ghidra" ? "result.json" : operation === "ocr" ? "result.txt" : "result.png";
				if (result.requestId !== requestId || result.file !== expectedFile || typeof result.outputBase64 !== "string"
					|| result.outputBase64.length > Math.ceil(MAX_OUTPUT / 3) * 4 || (result.outputBase64.length % 4 !== 0 || /[^A-Za-z0-9+/=]/.test(result.outputBase64))) throw toolFailure("INVALID_WORKER_OUTPUT");
				const output = Buffer.from(result.outputBase64, "base64");
				if (output.toString("base64") !== result.outputBase64 || output.length > MAX_OUTPUT || createHash("sha256").update(output).digest("hex") !== result.outputSha256) throw toolFailure("WORKER_OUTPUT_HASH_MISMATCH");
				return { outputBase64: result.outputBase64, outputSha256: result.outputSha256, file: expectedFile };
			} catch (error) {
				// No replay: cancellation is a separate idempotent operation, including
				// the race in which abort arrives before the worker admits the job.
				try { const cancelled = await post("/v1/cancel", { user, requestId }, { timeoutMs: 5000 }); cancelled.release(); } catch {}
				throw error;
			} finally { received?.release(); }
		},
	};
}
function trustedFile(path, { privateConfig = false } = {}) {
	if (typeof path !== "string" || !/^\/[a-zA-Z0-9_.\/-]+$/.test(path)) throw toolFailure("INVALID_WORKER_CONFIG", 503);
	const parent = lstatSync(path.slice(0, path.lastIndexOf("/")) || "/");
	const info = lstatSync(path);
	if (!parent.isDirectory() || parent.isSymbolicLink() || parent.uid !== 0 || (parent.mode & 0o022)
		|| !info.isFile() || info.isSymbolicLink() || info.uid !== 0 || (info.mode & (privateConfig ? 0o027 : 0o022)) || info.size > 16384) throw toolFailure("INVALID_WORKER_CONFIG", 503);
	return readFileSync(path);
}
export function clientFromConfigFile(path) {
	try {
		const config = JSON.parse(trustedFile(path, { privateConfig: true }));
		if (!config || Object.keys(config).some((key) => !["baseUrl", "token", "caFile", "certificateSha256"].includes(key))) throw toolFailure("INVALID_WORKER_CONFIG", 503);
		return createFileWorkerClient({ ...config, ca: trustedFile(config.caFile) });
	} catch { throw toolFailure("INVALID_WORKER_CONFIG", 503); }
}
export function configuredFileWorker(env = process.env) {
	if (!env.TELEGRAM_FILE_WORKER_CONFIG) return undefined;
	return createThreadFileWorker({ configPath: env.TELEGRAM_FILE_WORKER_CONFIG });
}
