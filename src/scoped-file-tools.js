import { createHash } from "node:crypto";
import { validateGhidraOptions } from "./ghidra-task-policy.js";
import { toolFailure } from "./file-worker-client.js";
import { createFileMemoryBudget } from "./file-memory-budget.js";

const MAX_FILE_INPUT = 16 * 1024 * 1024;
const MAX_FILE_BODY = 24 * 1024 * 1024;
const MAX_GHIDRA_INPUT = 200 * 1024 * 1024;
const MAX_GHIDRA_BODY = 276 * 1024 * 1024;
function isCanonicalBase64(value) {
	if (typeof value !== "string" || !value.length || (value.length & 3) !== 0) return false;
	const pad = value.endsWith("==") ? 2 : value.endsWith("=") ? 1 : 0;
	const end = value.length - pad;
	if (end === 0) return false;
	for (let i = 0; i < end; i += 65536) {
		if (/[^A-Za-z0-9+/]/.test(value.slice(i, Math.min(end, i + 65536)))) return false;
	}
	if (pad === 2) return /[AQgw]/.test(value[end - 1]);
	if (pad === 1) return /[AEIMQUYcgkosw048]/.test(value[end - 1]);
	return true;
}
const INTEGER_OPTIONS = { ocr: { psm: [0, 13] }, pdf_render: { page: [1, 10000], dpi: [36, 150] }, image_resize: { width: [1, 4096], height: [1, 4096] } };
export function validateFileTask(value, operationFamily) {
	if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).some((key) => !["operation", "options", "inputBase64", "inputSha256"].includes(key))
		|| (!Object.hasOwn(INTEGER_OPTIONS, value.operation) && value.operation !== "ghidra")) throw toolFailure("INVALID_FILE_TASK", 400);
	if (operationFamily !== undefined && (operationFamily === "ghidra" ? value.operation !== "ghidra" : operationFamily !== "file" || value.operation === "ghidra")) throw toolFailure("INVALID_FILE_TASK", 400);
	const options = value.options ?? {};
	if (!options || typeof options !== "object" || Array.isArray(options)) throw toolFailure("INVALID_FILE_OPTIONS", 400);
	if (value.operation === "ghidra") validateGhidraOptions(options);
	for (const [key, option] of Object.entries(value.operation === "ghidra" ? {} : options)) {
		if (value.operation === "ocr" && key === "language" && ["eng", "chi_sim", "chi_sim+eng"].includes(option)) continue;
		const bounds = Object.hasOwn(INTEGER_OPTIONS[value.operation], key) ? INTEGER_OPTIONS[value.operation][key] : undefined;
		if (!bounds || !Number.isSafeInteger(option) || option < bounds[0] || option > bounds[1]) throw toolFailure("INVALID_FILE_OPTIONS", 400);
	}
	const maxInput = value.operation === "ghidra" ? MAX_GHIDRA_INPUT : MAX_FILE_INPUT;
	if (typeof value.inputBase64 !== "string" || !value.inputBase64.length || value.inputBase64.length > Math.ceil(maxInput / 3) * 4
		|| (value.inputBase64.length % 4 !== 0 || /[^A-Za-z0-9+/=]/.test(value.inputBase64))) throw toolFailure("INVALID_FILE_INPUT", 400);
	const canonical = isCanonicalBase64(value.inputBase64);
	const bytes = Buffer.from(value.inputBase64, "base64");
	if (!bytes.length || bytes.length > maxInput || !canonical || createHash("sha256").update(bytes).digest("hex") !== value.inputSha256) throw toolFailure("FILE_INPUT_HASH_MISMATCH", 400);
	return { operation: value.operation, options, inputBase64: value.inputBase64, inputSha256: value.inputSha256 };
}
function open(signal) { if (signal.aborted) throw toolFailure("REQUEST_CANCELLED", 499); }
async function body(req, signal, memory, maxBody = MAX_FILE_BODY) {
	if (req.headers["content-type"]?.split(";")[0] !== "application/json" || req.headers["content-length"] && (!/^\d+$/.test(req.headers["content-length"]) || Number(req.headers["content-length"]) > maxBody)) throw toolFailure("FILE_REQUEST_LIMIT", 413);
	const chunks = []; let size = 0;
	const abort = () => req.destroy();
	signal.addEventListener("abort", abort, { once: true });
	try { open(signal); for await (const chunk of req) { open(signal); size += chunk.length; if (size > maxBody) throw toolFailure("FILE_REQUEST_LIMIT", 413); memory.resize(size * 2); chunks.push(chunk); } }
	finally { signal.removeEventListener("abort", abort); }
	return Buffer.concat(chunks, size);
}
function sendSerialized(res, bytes, signal) {
	return new Promise((resolve, reject) => {
		let settled = false;
		const finish = (error) => {
			if (settled) return;
			settled = true;
			res.off("finish", onFinish); res.off("close", onClose); res.off("error", onError);
			signal.removeEventListener("abort", onAbort);
			if (error) reject(error); else resolve();
		};
		const onFinish = () => finish();
		const onClose = () => finish(res.writableFinished ? undefined : toolFailure("REQUEST_CANCELLED", 499));
		const onError = () => { finish(toolFailure("FILE_RESPONSE_FAILED", 502)); res.destroy(); };
		const onAbort = () => { finish(toolFailure("REQUEST_CANCELLED", 499)); res.destroy(); };
		res.once("finish", onFinish); res.once("close", onClose); res.once("error", onError);
		signal.addEventListener("abort", onAbort, { once: true });
		if (signal.aborted || res.destroyed || res.writableEnded) { onAbort(); return; }
		try {
			res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
			res.end(bytes);
		} catch { onError(); res.destroy(); }
	});
}
export function createScopedFileTools({ relay, worker, maxPerUser = 4, memoryBudget = createFileMemoryBudget({ limitBytes: 2048 * 1024 * 1024 }) }) {
	if (typeof relay?.identifyScope !== "function" || typeof relay?.authorizeScope !== "function" || (typeof worker?.executeRaw !== "function" && typeof worker?.execute !== "function") || ![2, 4].includes(maxPerUser)) throw toolFailure("INVALID_FILE_GATEWAY", 503);
	const owners = new Map();
	async function authorize(token, signal) {
		open(signal);
		const memory = memoryBudget.claim(16 * 1024);
		// Cancellation reaches the owned authorization read. Keep the owner's
		// admission and memory reservation until the real read settles, even if
		// an underlying provider cannot stop immediately.
		try { const owner = await relay.authorizeScope(token, { signal }); open(signal); return owner; }
		finally { memory.release(); }
	}
	return async function handle(req, res, signal) {
		let user, memory;
		function send(status, value) { if (res.destroyed || res.writableEnded) return; res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" }); res.end(JSON.stringify(value)); }
		try {
			const token = /^Bearer ([a-f0-9]{64})$/.exec(req.headers.authorization ?? "")?.[1];
			if (!token) throw toolFailure("INVALID_SCOPE", 401);
			open(signal);
			// Identify only from the host's capability table, then reserve before
			// any fresh access/membership RPC. All scopes of one user share slots.
			const owner = relay.identifyScope(token);
			if (!owner || !/^[1-9]\d{0,15}$/.test(String(owner.userId)) || !Number.isSafeInteger(Number(owner.userId))) throw toolFailure("SCOPE_NOT_ACTIVE", 403);
			const id = String(owner.userId);
			if ((owners.get(id) ?? 0) >= maxPerUser) throw toolFailure("USER_CONCURRENCY_LIMIT", 429);
			owners.set(id, (owners.get(id) ?? 0) + 1); user = id;
			const admitted = await authorize(token, signal);
			if (!admitted || String(admitted.userId) !== id || admitted.id !== owner.id || admitted.generation !== owner.generation) throw toolFailure("SCOPE_NOT_ACTIVE", 403);
			const operationFamily = req.url === "/process-ghidra" ? "ghidra" : "file";
			const maxBody = operationFamily === "ghidra" ? MAX_GHIDRA_BODY : MAX_FILE_BODY;
			memory = memoryBudget.claim();
			const input = await body(req, signal, memory, maxBody);
			const confirmed = await authorize(token, signal);
			if (!confirmed || String(confirmed.userId) !== id || confirmed.id !== owner.id || confirmed.generation !== owner.generation) throw toolFailure("SCOPE_NOT_ACTIVE", 403);
			open(signal);
			const userKey = createHash("sha256").update(id).digest("hex").slice(0, 24);
			// Production uses executeRaw: parsing, base64, hashes, TLS and response
			// serialization happen in its worker thread. execute is test injection.
			const result = worker.executeRaw ? await worker.executeRaw({ user: userKey, body: input, signal, operationFamily })
				: await worker.execute({ ...validateFileTask(JSON.parse(input), operationFamily), user: userKey, signal });
			open(signal);
			const finalOwner = await authorize(token, signal);
			if (!finalOwner || String(finalOwner.userId) !== id || finalOwner.id !== owner.id || finalOwner.generation !== owner.generation) throw toolFailure("SCOPE_NOT_ACTIVE", 403);
			open(signal);
			if (result.serialized) {
				memory.resize(result.serialized.byteLength);
				// Keep admission while a slow reader still owns the large send buffer.
				await sendSerialized(res, result.serialized, signal);
			} else send(200, { ok: true, ...result });
		} catch (error) {
			req.resume(); send([400, 401, 403, 408, 409, 413, 422, 429, 499, 503, 504].includes(error?.status) ? error.status : 502, { ok: false, code: /^[A-Z_]{1,64}$/.test(error?.code) ? error.code : "FILE_PROCESSING_FAILED" });
		} finally { memory?.release(); if (user !== undefined) { const n = owners.get(user) - 1; if (n) owners.set(user, n); else owners.delete(user); } }
	};
}
