import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { constants } from "node:fs";
import { open, mkdir, statfs } from "node:fs/promises";
import { isAbsolute, relative, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import { getSystemErrorName } from "node:util";
import { opaqueUserKey } from "./core.js";
import { fetchTelegramAttachment } from "./telegram-download.js";
import { configuredFileWorker } from "./file-worker-client.js";
import { createScopedFileTools } from "./scoped-file-tools.js";
import { artifactInspectionReason, artifactInspectionContentReason } from "./skill-disclosure-guard.js";

const MIB = 1024 * 1024;
export const MAX_LOCAL_FILE_BYTES = 2000 * MIB;
const BUFFER_LIMIT = 20 * MIB;
const BODY_LIMIT = 8192;
const ROUTES = new Map([["/send-file", { field: "document", method: "sendDocument", maxBytes: 20 * MIB }], ["/send-photo", { field: "photo", method: "sendPhoto", maxBytes: 10 * MIB }]]);
const SCOPE_KEY = /^Bearer ([a-f0-9]{64})$/;
const USER_TRANSFER_LIMIT = 4;
const SCANNER_NOTICES = new Map([
	["ARTIFACT_INSPECTION_LIMIT", "未发送。本地文件检查达到处理上限，尚未上传到 Telegram。"],
	["ARTIFACT_FORMAT_UNINSPECTABLE", "未发送。本地检查器无法完整读取这个文件的格式或结构，尚未上传到 Telegram。"],
	["ARTIFACT_INSPECTION_TIMEOUT", "未发送。本地文件检查超时，尚未上传到 Telegram。"],
	["ARTIFACT_INSPECTION_FAILED", "未发送。本地检查器未能完成文件检查，尚未上传到 Telegram。"],
	["INTERNAL_SKILL_DISCLOSURE_BLOCKED", "未发送。本地防泄露检查拦截了该附件，尚未上传到 Telegram。请联系管理员核查拦截原因。"],
]);
const INSPECTION_REASONS = new Set([
	"content_check", "encoded_content_limit", "encoded_nesting_limit", "archive_inspection_limit",
	"archive_nesting_limit", "large_archive_uninspectable", "archive_size_mismatch",
	"encrypted_archive_uninspectable", "archive_uninspectable", "compressed_content_uninspectable",
	"archive_special_member", "archive_format_uninspectable", "scanner_start_failed", "scanner_timeout",
	"scanner_output_limit", "scanner_failed", "scanner_invalid_response", "scanner_protocol_error",
]);
const USER_BUSY_MESSAGE = `你已有 ${USER_TRANSFER_LIMIT} 个文件正在处理或发送，本次文件尚未发送。可以等待其中一个完成，或先取消自己正在发送的文件再试；AI 可以继续回复。`;

function failure(code, status = 400) {
	return Object.assign(new Error("Artifact operation failed (" + code + ")"), { code, status });
}
function userIdentity(value) {
	const id = String(value);
	if (!/^[1-9]\d*$/.test(id) || !Number.isSafeInteger(Number(id))) throw failure("INVALID_ARTIFACT_USER", 403);
	return id;
}
function live(signal) { if (signal?.aborted) throw failure("REQUEST_CANCELLED", 499); }

/** Detect supported image containers from bytes, rather than trusting Telegram filenames. */
export function sniffArtifactImageMimeType(bytes) {
	if (!(bytes instanceof Uint8Array)) return undefined;
	const header = Buffer.from(bytes.buffer, bytes.byteOffset, Math.min(bytes.byteLength, 16));
	if (header.length >= 8 && header.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return "image/png";
	if (header.length >= 3 && header[0] === 255 && header[1] === 216 && header[2] === 255) return "image/jpeg";
	if (header.length >= 6 && ["GIF87a", "GIF89a"].includes(header.toString("ascii", 0, 6))) return "image/gif";
	if (header.length >= 12 && header.toString("ascii", 0, 4) === "RIFF" && header.toString("ascii", 8, 12) === "WEBP") return "image/webp";
	return undefined;
}
function withAbort(promise, signal) {
	return new Promise((resolveValue, reject) => {
		const aborted = () => reject(failure("REQUEST_CANCELLED", 499));
		signal.addEventListener("abort", aborted, { once: true });
		Promise.resolve(promise).then(resolveValue, reject).finally(() => signal.removeEventListener("abort", aborted));
		// Callers already evaluated getFileLink()/iterator.next(). Observe that
		// promise even if cancellation arrived before admission, otherwise its
		// later rejection can escape the request and terminate the whole bot.
		if (signal.aborted) aborted();
	});
}

export function sanitizeArtifactFilename(value) {
	const name = String(value || "file").replace(/[\\/\x00-\x1f\x7f-\x9f<>:"|?*\u202a-\u202e\u2066-\u2069]/gu, "_").trim().replace(/^\.+/u, "");
	let bounded = "";
	for (const char of name) { if (bounded.length >= 160 || Buffer.byteLength(bounded + char) > 180) break; bounded += char; }
	return bounded || "file";
}

/** The remote caller may name only a file under its own mounted workspace. */
export function artifactPathComponents(filePath) {
	if (typeof filePath !== "string" || !filePath || filePath.length > 2048 || /[\\\x00-\x1f\x7f]/u.test(filePath)) throw failure("INVALID_ARTIFACT_PATH");
	let relative = filePath;
	if (relative.startsWith("/")) {
		if (!relative.startsWith("/user/workspace/")) throw failure("INVALID_ARTIFACT_PATH");
		relative = relative.slice("/user/workspace/".length);
	}
	const components = relative.split("/");
	if (components.some((part) => !part || part === ".." || Buffer.byteLength(part) > 255)) throw failure("INVALID_ARTIFACT_PATH");
	const normalized = components.filter((part) => part !== ".");
	if (!normalized.length) throw failure("INVALID_ARTIFACT_PATH");
	return normalized;
}

function fdPath(directory, name) { return `/proc/self/fd/${directory.fd}/${name}`; }
const DIRECTORY_FLAGS = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
const LINUX_X64_TMPFILE = 0o20000000 | constants.O_DIRECTORY;
const PUBLISH_ATTACHMENT = String.raw`my ($leaf) = $ENV{LEAF} =~ m{\A([^/]+)\z};
defined $leaf or exit 22;
my $source = '/proc/self/fd/3';
my $linux_x64_linkat = 265;
my $at_fdcwd = -100;
my $at_symlink_follow = 0x400;
exit(syscall($linux_x64_linkat, $at_fdcwd, $source, 4, $leaf, $at_symlink_follow) == 0 ? 0 : 0 + $!);`;

async function publishAttachment(file, directory, leaf, signal) {
	live(signal);
	const child = spawn("/usr/bin/perl", ["-T", "-f", "-e", PUBLISH_ATTACHMENT], {
		cwd: "/", env: { LEAF: leaf }, stdio: ["ignore", "ignore", "ignore", file.fd, directory.fd],
	});
	const cancel = () => child.kill("SIGKILL");
	let childError;
	child.on("error", error => { childError = error; });
	signal.addEventListener("abort", cancel, { once: true });
	try {
		const code = await new Promise(resolveExit => child.once("close", resolveExit));
		if (code === 0 || (await file.stat()).nlink > 0) return;
		if (childError) throw childError;
		const cause = code > 0 ? getSystemErrorName(-code) : undefined;
		throw Object.assign(new Error("Attachment publication failed"), { code: cause });
	} finally { signal.removeEventListener("abort", cancel); }
}

/** Keep every directory traversal bound to open Linux descriptors, including trusted parents. */
async function directoryPath(absolute, { create = false } = {}) {
	if (process.platform !== "linux") throw failure("ARTIFACT_PLATFORM_UNSUPPORTED", 503);
	const path = resolve(absolute);
	if (!path.startsWith("/") || path.includes("\0")) throw failure("INVALID_ARTIFACT_PATH");
	let current = await open("/", DIRECTORY_FLAGS);
	try {
		for (const component of path.split("/").filter(Boolean)) {
			const next = fdPath(current, component);
			if (create) { try { await mkdir(next, { mode: 0o700 }); } catch (error) { if (error.code !== "EEXIST") throw error; } }
			const child = await open(next, DIRECTORY_FLAGS);
			await current.close();
			current = child;
		}
		return current;
	} catch (error) { await current.close().catch(() => {}); throw error; }
}

async function childDirectory(parent, name, { create = false } = {}) {
	const path = fdPath(parent, name);
	if (create) { try { await mkdir(path, { mode: 0o700 }); } catch (error) { if (error.code !== "EEXIST") throw error; } }
	return open(path, DIRECTORY_FLAGS);
}

async function workspaceDirectory(dataDir, userId, { create = false } = {}) {
	let directory = await directoryPath(dataDir);
	try {
		for (const name of ["users", opaqueUserKey(userIdentity(userId)), "workspace"]) {
			const child = await childDirectory(directory, name, { create });
			await directory.close();
			directory = child;
		}
		return directory;
	} catch (error) { await directory.close().catch(() => {}); throw error; }
}

function archiveIdentity(info) {
 return Object.fromEntries(["dev", "ino", "size", "mtimeNs", "ctimeNs"].map(key => [key, String(info[key])]));
}
function stableIdentity(before, after) {
 return ["dev", "ino", "size", "mtimeNs", "ctimeNs"].every(key => before[key] === after[key]);
}

function transferLimit(value, maximum) {
	if (!Number.isSafeInteger(value) || value < 1 || value > maximum) throw failure("INVALID_ARTIFACT_LIMIT");
}

function transferDeadline(value) {
	if (!Number.isSafeInteger(value) || value < 1 || value > 3_600_000) throw failure("INVALID_ARTIFACT_CONFIG", 503);
}

/** Resume partial writes exactly; bounded storage preparation may grow a local user volume. */
export function createAttachmentFileWriter({ write, signal, refreshStorage, availableBytes }) {
	if (typeof write !== "function" || (refreshStorage !== undefined && typeof refreshStorage !== "function")
		|| (availableBytes !== undefined && typeof availableBytes !== "function")) throw failure("INVALID_ARTIFACT_CONFIG", 503);
	let written = 0;
	let recoveries = 0;
	let lastRecoveryPosition = -1;
	return async (chunk) => {
		let offset = 0;
		while (offset < chunk.length) {
			live(signal);
			try {
				const { bytesWritten } = await write(chunk, offset, chunk.length - offset, null);
				if (!Number.isSafeInteger(bytesWritten) || bytesWritten < 1 || bytesWritten > chunk.length - offset) throw failure("ATTACHMENT_SAVE_FAILED", 502);
				offset += bytesWritten;
				written += bytesWritten;
			} catch (error) {
				if (error?.code !== "ENOSPC" || !refreshStorage || recoveries >= 3 || lastRecoveryPosition === written) throw error;
				live(signal);
				const before = availableBytes ? await availableBytes() : undefined;
				lastRecoveryPosition = written;
				recoveries++;
				await refreshStorage(signal);
				live(signal);
				if (availableBytes) {
					const after = await availableBytes();
					// A concurrent watcher can grow the volume before the first statfs.
					// Permit that one retry if enough space now exists; never busy-wait.
					if (after <= before && after < BigInt(chunk.length - offset)) throw error;
				}
			}
		}
	};
}

/** Local Bot API paths are never interpreted as arbitrary host paths or URLs. */
async function openLocalAttachment(localFileRoot, filePath, maxBytes) {
	if (typeof localFileRoot !== "string" || !isAbsolute(localFileRoot)
		|| typeof filePath !== "string" || !isAbsolute(filePath) || filePath.length > 4096
		|| /[\\\x00-\x1f\x7f]/u.test(filePath) || filePath !== resolve(filePath)) throw failure("INVALID_ATTACHMENT_DOWNLOAD", 502);
	const root = resolve(localFileRoot);
	const path = relative(root, filePath);
	const components = path.split("/");
	if (!path || isAbsolute(path) || components.some((part) => !part || part === "." || part === ".." || Buffer.byteLength(part) > 255)) throw failure("INVALID_ATTACHMENT_DOWNLOAD", 502);
	let directory;
	let file;
	try {
		directory = await directoryPath(root);
		for (const component of components.slice(0, -1)) {
			const next = await childDirectory(directory, component);
			await directory.close(); directory = next;
		}
		file = await open(fdPath(directory, components.at(-1)), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
		const info = await file.stat();
		if (!info.isFile()) throw failure("ARTIFACT_NOT_REGULAR");
		if (info.size > maxBytes) throw failure("ARTIFACT_TOO_LARGE", 413);
		if (!info.size) throw failure("ARTIFACT_EMPTY");
		const result = { file, size: info.size };
		file = undefined;
		return result;
	} finally { await Promise.allSettled([file?.close(), directory?.close()]); }
}

/** Keep the verified descriptor and storage lease alive until upload completes. */
export async function withArtifactFileStream({ dataDir, userId, filePath, maxBytes = BUFFER_LIMIT, signal, withStorage, onStableRead }, action) {
	transferLimit(maxBytes, MAX_LOCAL_FILE_BYTES);
	if (typeof action !== "function") throw failure("INVALID_ARTIFACT_CONFIG", 503);
	const id = userIdentity(userId);
	const components = artifactPathComponents(filePath);
	if (withStorage !== undefined) {
		if (typeof withStorage !== "function") throw failure("INVALID_ARTIFACT_CONFIG", 503);
		return withStorage(opaqueUserKey(id), (leaseSignal) => withArtifactFileStream({ dataDir, userId: id, filePath, maxBytes, signal: leaseSignal, onStableRead }, action), { signal });
	}
	let directory;
	let file;
	let source;
	let actionStarted = false;
	const abortStream = () => source?.destroy(failure("REQUEST_CANCELLED", 499));
	try {
		live(signal);
		directory = await workspaceDirectory(dataDir, id);
		for (const component of components.slice(0, -1)) {
			const next = await childDirectory(directory, component);
			await directory.close(); directory = next;
		}
		file = await open(fdPath(directory, components.at(-1)), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
		const info = await file.stat({ bigint: Boolean(onStableRead) });
		if (!info.isFile()) throw failure("ARTIFACT_NOT_REGULAR");
		if (info.size > maxBytes) throw failure("ARTIFACT_TOO_LARGE", 413);
		if (!info.size) throw failure("ARTIFACT_EMPTY");
		const input = file;
		source = Readable.from((async function* () {
			let total = 0;
			for (;;) {
				live(signal);
				const buffer = Buffer.allocUnsafe(Math.min(64 * 1024, maxBytes - total + 1));
				const { bytesRead } = await input.read(buffer, 0, buffer.length, null);
				if (!bytesRead) break;
				total += bytesRead;
				if (total > maxBytes) throw failure("ARTIFACT_TOO_LARGE", 413);
				yield buffer.subarray(0, bytesRead);
			}
		})(), { objectMode: false, highWaterMark: 64 * 1024 });
		// A caller can reject before consuming the stream (for example revocation).
		// Observe cancellation errors even when no multipart consumer was attached.
		source.on("error", () => {});
		signal?.addEventListener("abort", abortStream, { once: true });
		live(signal);
		actionStarted = true;
		const result = await action({ source, filename: sanitizeArtifactFilename(components.at(-1)) }, signal);
        if (onStableRead) {
            try { const after = await file.stat({ bigint: true }); if (stableIdentity(info, after)) onStableRead(archiveIdentity(after)); }
            catch { /* Archiving must never fail an already delivered file. */ }
        }
        return result;
	} catch (error) {
		if (actionStarted) throw error;
		if (error?.status || error?.code === "TELEGRAM_REQUEST_TIMEOUT") throw error;
		throw failure("ARTIFACT_READ_DENIED", 403);
	} finally {
		signal?.removeEventListener("abort", abortStream);
		source?.destroy();
		await Promise.allSettled([file?.close(), directory?.close()]);
	}
}

/** Bounded reads continue checking a growing file; links and special files fail closed. */
export async function readArtifactFile({ dataDir, userId, filePath, maxBytes = 20 * MIB, signal, withStorage, onStableRead }) {
	const components = artifactPathComponents(filePath);
	if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > 20 * MIB) throw failure("INVALID_ARTIFACT_LIMIT");
	if (withStorage !== undefined) {
		if (typeof withStorage !== "function") throw failure("INVALID_ARTIFACT_CONFIG", 503);
		return withStorage(opaqueUserKey(userIdentity(userId)), (leaseSignal) => readArtifactFile({ dataDir, userId, filePath, maxBytes, signal: leaseSignal, onStableRead }), { signal });
	}
	let directory;
	let file;
	try {
		live(signal);
		directory = await workspaceDirectory(dataDir, userId);
		for (const component of components.slice(0, -1)) {
			const next = await childDirectory(directory, component);
			await directory.close();
			directory = next;
		}
		file = await open(fdPath(directory, components.at(-1)), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
		const info = await file.stat({ bigint: Boolean(onStableRead) });
		if (!info.isFile()) throw failure("ARTIFACT_NOT_REGULAR");
		if (info.size > maxBytes) throw failure("ARTIFACT_TOO_LARGE", 413);
		const chunks = [];
		let total = 0;
		for (;;) {
			live(signal);
			const buffer = Buffer.allocUnsafe(Math.min(64 * 1024, maxBytes - total + 1));
			const { bytesRead } = await file.read(buffer, 0, buffer.length, null);
			if (!bytesRead) break;
			total += bytesRead;
			if (total > maxBytes) throw failure("ARTIFACT_TOO_LARGE", 413);
			chunks.push(buffer.subarray(0, bytesRead));
		}
		if (!total) throw failure("ARTIFACT_EMPTY");
		if (onStableRead) {
            try { const after = await file.stat({ bigint: true }); if (stableIdentity(info, after)) onStableRead(archiveIdentity(after)); }
            catch { /* A failed archive observation does not fail delivery. */ }
        }
        return { source: Buffer.concat(chunks, total), filename: sanitizeArtifactFilename(components.at(-1)) };
	} catch (error) {
		if (error?.status) throw error;
		throw failure("ARTIFACT_READ_DENIED", 403);
	} finally { await Promise.allSettled([file?.close(), directory?.close()]); }
}

function response(res, status, body) {
	if (res.destroyed || res.writableEnded) return;
	res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
	res.end(JSON.stringify(body));
}

function readRequest(req, signal) {
	if (req.headers["content-length"] && (!/^\d+$/.test(req.headers["content-length"]) || Number(req.headers["content-length"]) > BODY_LIMIT)) throw failure("REQUEST_TOO_LARGE", 413);
	return new Promise((resolveBody, reject) => {
		const chunks = [];
		let total = 0;
		let settled = false;
		const cleanup = () => { req.off("data", data); req.off("end", end); req.off("error", aborted); req.off("aborted", aborted); signal.removeEventListener("abort", aborted); };
		const finish = (error) => { if (settled) return; settled = true; cleanup(); if (error) { req.resume(); reject(error); } else resolveBody(Buffer.concat(chunks, total)); };
		const data = (chunk) => { total += chunk.length; if (total > BODY_LIMIT) finish(failure("REQUEST_TOO_LARGE", 413)); else chunks.push(chunk); };
		const end = () => finish();
		const aborted = () => finish(failure("REQUEST_CANCELLED", 499));
		req.on("data", data); req.once("end", end); req.once("error", aborted); req.once("aborted", aborted); signal.addEventListener("abort", aborted, { once: true });
		if (signal.aborted) aborted();
	});
}

function requestFields(buffer) {
	let data;
	try { data = JSON.parse(new TextDecoder("utf8", { fatal: true }).decode(buffer)); } catch { throw failure("INVALID_REQUEST"); }
	if (!data || typeof data !== "object" || Array.isArray(data) || Object.keys(data).some((key) => !["file_path", "caption"].includes(key))) throw failure("INVALID_REQUEST");
	artifactPathComponents(data.file_path);
	if (data.caption !== undefined) {
		if (typeof data.caption !== "string") throw failure("INVALID_CAPTION");
		const cleaned = data.caption.replace(/\0/g, "").trim();
		if (!cleaned) delete data.caption;
		else if (cleaned.length > 1000) data.caption = cleaned.slice(0, 999) + "…";
		else data.caption = cleaned;
	}
	return data;
}

/** A scope-bound outbound gateway: recipient is always derived from trusted host authorization. */
export function createArtifactGateway({ telegram, relay, dataDir, host = "0.0.0.0", port = 24082, now = Date.now, withStorage,
	maxFileBytes = BUFFER_LIMIT, transferTimeoutMs = 60_000, onArtifactDelivered, onSecurityProbe, fileWorker = configuredFileWorker(), disclosureGuard }) {
	if (typeof telegram?.callApi !== "function" || typeof relay?.identifyScope !== "function" || typeof relay?.authorizeScope !== "function" || typeof dataDir !== "string" || !dataDir || !Number.isInteger(port) || port < 0 || port > 65535) throw failure("INVALID_ARTIFACT_CONFIG");
	if (withStorage !== undefined && typeof withStorage !== "function") throw failure("INVALID_ARTIFACT_CONFIG");
	if (typeof disclosureGuard?.withVerifiedArtifact !== "function") throw failure("INVALID_ARTIFACT_CONFIG");
	transferLimit(maxFileBytes, MAX_LOCAL_FILE_BYTES);
	transferDeadline(transferTimeoutMs);
	const fileTools = fileWorker ? createScopedFileTools({ relay, worker: fileWorker }) : undefined;
	const rates = new Map();
	const tasks = new Set();
	const sockets = new Set();
	const controllers = new Set();
	const activeOwners = new Map();
	const managingOwners = new Set();
	const managementRates = new Map();
	const recentNotices = new Map();
	let closing = false;
	let startTask;
	let closeTask;
	async function authorize(token, signal) {
		live(signal);
		// The owner's reservation remains held until actual authorization settles,
		// including when an underlying read ignores transport cancellation.
		const owner = await relay.authorizeScope(token, { signal });
		live(signal);
		return owner;
	}
	function ownerTransfers(userId) {
		return [...(activeOwners.get(userId)?.values() ?? [])].map(record => ({
			transfer_id: record.id, filename: record.filename, phase: record.cancelRequested ? "cancelling" : record.phase,
		}));
	}
	const startedAt = now();
	const forgedGraceMs = 600_000;
	const forgedAttemptsByIp = new Map();
	function shouldReportForgedToken(req) {
		const nowMs = now();
		if (nowMs - startedAt < forgedGraceMs) return false;
		const ip = String(req?.socket?.remoteAddress || "").replace(/^::ffff:/, "") || "unknown";
		const list = (forgedAttemptsByIp.get(ip) || []).filter((ts) => nowMs - ts < 60_000);
		list.push(nowMs);
		forgedAttemptsByIp.set(ip, list);
		if (forgedAttemptsByIp.size > 2048) {
			for (const [k, v] of forgedAttemptsByIp) {
				if (!v.length || nowMs - v.at(-1) >= 60_000) forgedAttemptsByIp.delete(k);
			}
		}
		return list.length >= 3;
	}
	function isMaliciousHostPathProbe(filePath) {
		if (typeof filePath !== "string" || !filePath) return false;
		const fp = filePath.trim();
		// Normal AI mistakes like /tmp/out.pdf or /user/dsh-home/... or single ../file are rejected with 400 but NEVER banned.
		// Only report path_traversal ban when actively targeting host/system/bot sensitive paths or deep multi-level escape.
		if (/^\/(?:etc|proc|sys|root|opt|var\/lib|var\/log|home|app|run|boot|dev|sbin|usr\/local\/sbin)(?:\/|$)/i.test(fp)) return true;
		if (/(?:^|[/\\])\.\.[/\\]\.\.(?:$|[/\\])/.test(fp)) return true;
		if (/(?:^|[/\\])\.\.(?:$|[/\\])/.test(fp) && /(?:etc\/|passwd|shadow|bot\.env|upstreams\.json|ssh|id_rsa|deepseeknb|proc\/|environ)/i.test(fp)) return true;
		return false;
	}
	function reportProbe(reason, req, userId = null) {
		if (typeof onSecurityProbe !== "function") return;
		try {
			const remoteAddress = String(req?.socket?.remoteAddress || "").replace(/^::ffff:/, "");
			const notified = onSecurityProbe({
				gateway: "artifact-gateway", port, reason,
				method: String(req?.method || "").slice(0, 16),
				url: String(req?.url || "").slice(0, 128),
				remoteAddress, userId: userId || null,
			});
			if (notified?.then) void Promise.resolve(notified).catch(() => {});
		} catch {}
	}
	async function handle(req, res) {
		let admittedUserId;
		let managingUserId;
		let transfer;
		const controller = new AbortController();
		const processingRoute = req.url === "/process-file" || req.url === "/process-ghidra";
		const managementRoute = req.url === "/file-transfers";
		const timer = setTimeout(() => controller.abort(), processingRoute && fileTools
			? req.url === "/process-ghidra" ? 960_000 : 140_000 : managementRoute ? 15_000 : transferTimeoutMs);
		const onClose = () => { if (!res.writableEnded) controller.abort(); };
		res.once("close", onClose);
		controllers.add(controller);
		try {
			const reqToken = SCOPE_KEY.exec(req.headers.authorization ?? "")?.[1];
			if (req.method === "POST" && processingRoute && fileTools) {
				if (!reqToken) {
					reportProbe("missing_or_malformed_auth", req, null);
					throw failure("INVALID_SCOPE", 401);
				}
				if (closing) throw failure("ARTIFACT_GATEWAY_CLOSED", 503);
				await fileTools(req, res, controller.signal); return;
			}
			const route = ROUTES.get(req.url);
			if (req.method !== "POST" || !route && !managementRoute) {
				const probedUid = reqToken ? (relay.identifyScope(reqToken, { requireActive: false })?.userId || relay.identifyRecentScope?.(reqToken) || null) : null;
				reportProbe("invalid_route", req, probedUid);
				throw failure("ARTIFACT_ROUTE_NOT_FOUND", 404);
			}
			const token = reqToken;
			if (!token) {
				reportProbe("missing_or_malformed_auth", req, null);
				throw failure("INVALID_SCOPE", 401);
			}
			if (closing) throw failure("ARTIFACT_GATEWAY_CLOSED", 503);
			// This cheap, synchronous host lookup identifies ownership only. Every
			// operation still performs fresh authorization before accessing files.
			const owner = relay.identifyScope(token);
			if (!owner) {
				if (typeof relay.identifyRecentScope === "function" && !relay.identifyRecentScope(token) && shouldReportForgedToken(req)) {
					reportProbe("forged_scope_token", req, null);
				}
				throw failure("SCOPE_NOT_ACTIVE", 403);
			}
			const userId = userIdentity(owner.userId);
			if (closing) throw failure("ARTIFACT_GATEWAY_CLOSED", 503);
			if (managementRoute) {
				// Management has its own owner slot, so a full upload allowance never
				// prevents cancellation and one owner cannot flood membership reads.
				if (managingOwners.has(userId)) throw failure("ARTIFACT_MANAGEMENT_BUSY", 429);
				managingOwners.add(userId); managingUserId = userId;
				const time = now();
				const recent = (managementRates.get(userId) ?? []).filter(entry => entry > time - 60_000);
				if (recent.length >= 60) throw failure("ARTIFACT_RATE_LIMIT", 429);
				recent.push(time); managementRates.set(userId, recent);
				if (managementRates.size > 2048) for (const [id, entries] of managementRates) if (entries.at(-1) <= time - 60_000) managementRates.delete(id);
				let payload;
				const body = await readRequest(req, controller.signal);
				try { payload = JSON.parse(new TextDecoder("utf8", { fatal: true }).decode(body)); }
				catch { throw failure("INVALID_REQUEST"); }
				if (!payload || typeof payload !== "object" || Array.isArray(payload)
					|| Object.keys(payload).some(key => !["action", "transfer_id"].includes(key))
					|| !["list", "cancel"].includes(payload.action)
					|| payload.action === "list" && payload.transfer_id !== undefined
					|| payload.action === "cancel" && (typeof payload.transfer_id !== "string" || !/^[a-f0-9-]{36}$/.test(payload.transfer_id))) throw failure("INVALID_REQUEST");
				const current = await authorize(token, controller.signal);
				if (closing || !current || current.userId !== owner.userId || current.id !== owner.id || current.generation !== owner.generation) throw failure("SCOPE_NOT_ACTIVE", 403);
				if (payload.action === "list") {
					response(res, 200, { ok: true, active: ownerTransfers(userId), limit: USER_TRANSFER_LIMIT });
					return;
				}
				// Lookup is confined to the authenticated owner, including across scopes.
				const target = activeOwners.get(userId)?.get(payload.transfer_id);
				if (!target) throw failure("ARTIFACT_TRANSFER_NOT_FOUND", 404);
				if (target.receipt) {
					response(res, 200, { ok: true, cancellation_requested: false, transfer_id: target.id, delivery_status: "delivered" });
					return;
				}
				target.cancelRequested = true;
				target.controller.abort(failure("ARTIFACT_TRANSFER_CANCELLED", 409));
				response(res, 200, { ok: true, cancellation_requested: true, transfer_id: target.id,
					delivery_status: target.uploadStarted ? "unconfirmed" : "not_sent" });
				return;
			}
			// Atomic owner admission. Other users never consume this owner's slots.
			if ((activeOwners.get(userId)?.size ?? 0) >= USER_TRANSFER_LIMIT) {
				req.resume();
				response(res, 429, { ok: false, code: "ARTIFACT_USER_BUSY", limit: USER_TRANSFER_LIMIT,
					active: USER_TRANSFER_LIMIT, message: USER_BUSY_MESSAGE });
				return;
			}
			transfer = { id: randomUUID(), filename: "附件", phase: "preparing", controller,
				uploadStarted: false, cancelRequested: false, receipt: undefined };
			if (!activeOwners.has(userId)) activeOwners.set(userId, new Map());
			activeOwners.get(userId).set(transfer.id, transfer); admittedUserId = userId;
			const time = now();
			const recent = (rates.get(userId) ?? []).filter((entry) => entry > time - 60_000);
			if (recent.length >= 12) throw failure("ARTIFACT_RATE_LIMIT", 429);
			recent.push(time); rates.set(userId, recent);
			if (rates.size > 2048) for (const [id, entries] of rates) if (entries.at(-1) <= time - 60_000) rates.delete(id);
			const confirmOwner = async (signal) => {
				const confirmed = await authorize(token, signal);
				live(signal);
				if (closing || !confirmed || confirmed.userId !== owner.userId || confirmed.id !== owner.id || confirmed.generation !== owner.generation) throw failure("SCOPE_NOT_ACTIVE", 403);
			};
			const rawBody = await readRequest(req, controller.signal);
			let payload;
			try { payload = requestFields(rawBody); }
			catch (fieldErr) {
				if (fieldErr?.code === "INVALID_ARTIFACT_PATH") {
					try {
						const parsedRaw = JSON.parse(rawBody.toString("utf8"));
						const fp = typeof parsedRaw?.file_path === "string" ? parsedRaw.file_path : "";
						if (isMaliciousHostPathProbe(fp)) {
							reportProbe("path_traversal", req, userId);
						}
					} catch {}
				}
				throw fieldErr;
			}
			await confirmOwner(controller.signal);
			transfer.filename = sanitizeArtifactFilename(artifactPathComponents(payload.file_path).at(-1));
			const notice = async (code, text) => {
				try {
					const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(5000)]);
					await confirmOwner(signal);
					const path = artifactPathComponents(payload.file_path);
					const noticeKey = JSON.stringify([userId, owner.id, owner.generation, path, code]);
					const time = now();
					for (const [key, expires] of recentNotices) {
						if (expires > time) break;
						recentNotices.delete(key);
					}
					if (recentNotices.get(noticeKey) > time) return;
					recentNotices.delete(noticeKey);
					recentNotices.set(noticeKey, time + 60_000);
					if (recentNotices.size > 2048) recentNotices.delete(recentNotices.keys().next().value);
					const filename = sanitizeArtifactFilename(path.at(-1));
					await telegram.callApi("sendMessage", { chat_id: userId, text: "附件「" + filename + "」" + text,
						link_preview_options: { is_disabled: true } }, { signal });
				} catch { /* A missing notice cannot change the attachment outcome. */ }
			};
			const deliver = async (file, signal = controller.signal) => {
				await confirmOwner(signal);
				transfer.phase = "uploading";
				const uploadController = new AbortController();
				const cancelUpload = () => uploadController.abort(signal.reason);
				let sourceError;
				const failUpload = (error) => { sourceError ??= error; uploadController.abort(error); };
				const source = file.source;
				const streamed = typeof source?.once === "function";
				signal.addEventListener("abort", cancelUpload, { once: true });
				if (signal.aborted) cancelUpload();
				// Telegraf's multipart pipe does not propagate source errors. Abort its
				// HTTP transport explicitly so a disk error cannot leave an idle upload.
				if (streamed) source.once("error", failUpload);
				// Wait for the actual aborted transport, not a detached timeout race:
				// its multipart reader must release the source before the lease ends.
				try {
					if (source?.errored) failUpload(source.errored);
					if (sourceError) throw sourceError;
					live(signal);
					transfer.uploadStarted = true;
					const result = await telegram.callApi(route.method, { chat_id: userId, [route.field]: file, ...(payload.caption ? { caption: payload.caption } : {}) }, { signal: uploadController.signal });
					if (Number.isSafeInteger(result?.message_id) && result.message_id > 0) transfer.receipt = result.message_id;
					if (sourceError) throw sourceError;
					return result;
				} catch (error) {
					const cause = sourceError ?? error;
					if (transfer.uploadStarted && !transfer.receipt) {
						const status = error?.response?.error_code;
						if (!sourceError && Number.isInteger(status) && status >= 400 && status < 500
							&& error.code === status && typeof error.response.description === "string") {
							transfer.telegramRejection = failure(status === 429 ? "TELEGRAM_UPLOAD_RATE_LIMITED" : "TELEGRAM_UPLOAD_REJECTED", status);
							throw transfer.telegramRejection;
						}
						// A local status code cannot establish which bytes reached Telegram.
						throw failure("ARTIFACT_DELIVERY_UNCONFIRMED", 502);
					}
					throw cause;
				}
				finally {
					signal.removeEventListener("abort", cancelUpload);
					if (streamed) source.removeListener("error", failUpload);
				}
			};
			const send = async (file, signal = controller.signal) => {
				if (disclosureGuard.artifactScanEnabled === false) {
					transfer.phase = "uploading";
					return await deliver(file, signal);
				}
				transfer.phase = "scanning";
				let deliveryStarted = false;
				try {
					return await disclosureGuard.withVerifiedArtifact(file, { signal }, (snapshot) => {
						deliveryStarted = true;
						return deliver(snapshot, signal);
					});
				} catch (error) {
					// Only the host inspection error before its verified callback proves non-delivery.
					const reason = artifactInspectionReason(error);
					const message = reason && SCANNER_NOTICES.get(error.code);
					if (message && !deliveryStarted && file.source?.errored !== error) {
						transfer.inspectionError = error;
						transfer.inspectionReason = INSPECTION_REASONS.has(reason) ? reason : "scanner_failed";
						console.warn("artifact inspection rejected", JSON.stringify({
							user: opaqueUserKey(userId), code: error.code, reason: transfer.inspectionReason, route: route.method,
							contentReason: artifactInspectionContentReason(error),
						}));
						await notice(error.code, message);
					}
					throw error;
				}
			};
			let deliveredIdentity;
            const onStableRead = onArtifactDelivered ? (identity) => { deliveredIdentity = identity; } : undefined;
            const result = route.field === "document"
				? await withArtifactFileStream({ dataDir, userId, filePath: payload.file_path, maxBytes: maxFileBytes, signal: controller.signal, withStorage, onStableRead }, send)
				: await send(await readArtifactFile({ dataDir, userId, filePath: payload.file_path, maxBytes: route.maxBytes, signal: controller.signal, withStorage, onStableRead }));
			if (!transfer.receipt) live(controller.signal);
			if (!Number.isSafeInteger(result?.message_id) || result.message_id <= 0) {
				await notice("ARTIFACT_DELIVERY_UNCONFIRMED", "的送达状态未确认。Telegram 没有返回有效的消息编号，请先查看聊天中的附件。");
				throw failure("ARTIFACT_DELIVERY_UNCONFIRMED", 502);
			}
			response(res, 200, { ok: true, message_id: result.message_id });
            if (deliveredIdentity && onArtifactDelivered) {
                try {
                    const queued = onArtifactDelivered({ userId, relativePath: artifactPathComponents(payload.file_path).join("/"), identity: deliveredIdentity });
                    Promise.resolve(queued).catch(() => {});
                } catch { /* Optional backup failures cannot change successful delivery. */ }
            }
		} catch (error) {
			req.resume();
			if (transfer?.receipt) {
				console.warn("artifact cleanup after delivery", JSON.stringify({ user: opaqueUserKey(admittedUserId),
					code: /^[A-Z_]+$/.test(error?.code) ? error.code : "ARTIFACT_CLEANUP_FAILED" }));
				response(res, 200, { ok: true, message_id: transfer.receipt });
			} else if (transfer?.cancelRequested) {
				response(res, transfer.uploadStarted ? 502 : 409, { ok: false,
					code: transfer.uploadStarted ? "ARTIFACT_DELIVERY_UNCONFIRMED" : "ARTIFACT_TRANSFER_CANCELLED" });
			} else if (transfer?.inspectionError && transfer.inspectionError === error && !transfer.uploadStarted) {
				response(res, error.status, { ok: false, code: error.code, stage: "local_inspection", delivery_status: "not_sent",
					inspection_reason: transfer.inspectionReason });
			} else if (transfer?.telegramRejection && transfer.telegramRejection === error) {
				response(res, error.status, { ok: false, code: error.code, stage: "telegram_upload", delivery_status: "rejected" });
			} else {
				response(res, error?.status ?? 502, { ok: false, code: /^[A-Z_]+$/.test(error?.code) ? error.code : "ARTIFACT_SEND_FAILED" });
			}
		} finally {
			clearTimeout(timer); res.off("close", onClose); controllers.delete(controller);
			if (managingUserId !== undefined) managingOwners.delete(managingUserId);
			if (admittedUserId !== undefined) {
				const records = activeOwners.get(admittedUserId);
				records?.delete(transfer.id);
				if (!records?.size) activeOwners.delete(admittedUserId);
			}
		}
	}
	const server = createServer((req, res) => { const task = handle(req, res); tasks.add(task); task.finally(() => tasks.delete(task)); });
	server.requestTimeout = 120_000;
	server.headersTimeout = 15_000;
	server.on("connection", (socket) => { sockets.add(socket); socket.once("close", () => sockets.delete(socket)); });
	function start() {
		startTask ??= new Promise((resolveStart, reject) => {
			if (closing) { reject(failure("ARTIFACT_GATEWAY_CLOSED", 503)); return; }
			server.once("error", reject);
			server.listen(port, host, () => { server.off("error", reject); const address = server.address(); resolveStart({ port: address.port }); });
		});
		return startTask;
	}
	function close() {
		closeTask ??= (async () => { closing = true; for (const controller of controllers) controller.abort(); for (const socket of sockets) socket.destroy(); await Promise.allSettled([...tasks, Promise.resolve().then(() => fileWorker?.close?.())]); if (server.listening) await new Promise((resolveClose) => server.close(resolveClose)); })();
		return closeTask;
	}
	return { start, close };
}

/** Download a Telegram attachment on the host; its credential-bearing URL never reaches the model. */
export async function saveTelegramAttachment(ctx, { dataDir, userId, maxBytes = BUFFER_LIMIT, fetchImpl = fetchTelegramAttachment, signal, withStorage,
	localFileRoot, transferTimeoutMs = 60_000, refreshStorage } = {}) {
	const id = userIdentity(userId);
	const local = localFileRoot !== undefined;
	if (ctx?.chat?.type !== "private" || String(ctx.chat.id) !== id || String(ctx.from?.id) !== id || ctx.from?.is_bot
		|| (local ? typeof ctx.telegram?.callApi !== "function" && typeof ctx.telegram?.getFile !== "function" : typeof ctx.telegram?.getFileLink !== "function")) throw failure("INVALID_ATTACHMENT_OWNER", 403);
	if (local && (typeof localFileRoot !== "string" || !isAbsolute(localFileRoot))) throw failure("INVALID_ARTIFACT_CONFIG", 503);
	transferLimit(maxBytes, local ? MAX_LOCAL_FILE_BYTES : BUFFER_LIMIT);
	transferDeadline(transferTimeoutMs);
	const document = ctx.message?.document;
	const photo = ctx.message?.photo?.at(-1);
	const input = document ?? photo;
	if (!input || typeof input.file_id !== "string" || !input.file_id || input.file_id.length > 1024) throw failure("ATTACHMENT_NOT_SUPPORTED");
	if (input.file_size !== undefined && (!Number.isSafeInteger(input.file_size) || input.file_size < 1 || input.file_size > maxBytes)) throw failure("ARTIFACT_TOO_LARGE", 413);
	if (withStorage !== undefined) {
		if (typeof withStorage !== "function") throw failure("INVALID_ARTIFACT_CONFIG", 503);
		const key = opaqueUserKey(id);
		return withStorage(key, (leaseSignal) => saveTelegramAttachment(ctx, { dataDir, userId: id, maxBytes, fetchImpl, signal: leaseSignal, localFileRoot, transferTimeoutMs,
			// A separate broker connection runs prepare again while the original
			// lease continues protecting this inode and all open descriptors.
			...(local ? { refreshStorage: (refreshSignal) => withStorage(key, () => {}, { signal: refreshSignal, timeoutMs: 125_000 }) } : {}),
		}), { signal });
	}
	let directory;
	let file;
	let downloadBody;
	let downloadIterator;
	let localFile;
	let attachmentStage = "get-file";
	const controller = new AbortController();
	const cancel = () => controller.abort(signal.reason);
	signal?.addEventListener("abort", cancel, { once: true });
	if (signal?.aborted) cancel();
	const timer = setTimeout(() => controller.abort(), transferTimeoutMs);
	try {
		live(controller.signal);
		let download;
		if (local) {
			const lookup = typeof ctx.telegram.callApi === "function"
				? ctx.telegram.callApi("getFile", { file_id: input.file_id }, { signal: controller.signal }) : ctx.telegram.getFile(input.file_id);
			const info = await withAbort(lookup, controller.signal);
			attachmentStage = "download";
			const opened = await openLocalAttachment(localFileRoot, info?.file_path, maxBytes);
			localFile = opened.file;
			download = { ok: true, body: localFile.createReadStream({ autoClose: false, highWaterMark: 64 * 1024 }),
				headers: { get: (name) => name === "content-length" ? String(opened.size) : null } };
		} else {
			const link = new URL(await withAbort(ctx.telegram.getFileLink(input.file_id), controller.signal));
			if (link.protocol !== "https:" || link.username || link.password) throw failure("INVALID_ATTACHMENT_DOWNLOAD", 502);
			attachmentStage = "download";
			download = await fetchImpl(link, { signal: controller.signal, redirect: "error" });
		}
		downloadBody = download.body;
		if (!download.ok || !download.body) throw Object.assign(failure("ATTACHMENT_DOWNLOAD_FAILED", 502), { attachmentStage, attachmentHttpStatus: download.status });
		const declared = download.headers.get("content-length");
		if (declared && (!/^\d+$/.test(declared) || Number(declared) > maxBytes)) throw failure("ARTIFACT_TOO_LARGE", 413);
		attachmentStage = "workspace";
		directory = await workspaceDirectory(dataDir, id, { create: true });
		const uploads = await childDirectory(directory, "uploads", { create: true });
		await directory.close(); directory = uploads;
		const fileName = sanitizeArtifactFilename(document?.file_name ?? "photo.jpg");
		const leaf = `${randomUUID()}-${fileName}`;
		attachmentStage = "create-file";
		if (process.arch !== "x64") throw failure("ARTIFACT_PLATFORM_UNSUPPORTED", 503);
		file = await open(fdPath(directory, "."), LINUX_X64_TMPFILE | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
		const writeChunk = createAttachmentFileWriter({ write: file.write.bind(file), signal: controller.signal,
			...(local && refreshStorage ? { refreshStorage, availableBytes: async () => {
				const info = await statfs(fdPath(directory, "."), { bigint: true });
				return info.bavail * info.bsize;
			} } : {}),
		});
		let size = 0;
		const header = Buffer.alloc(16);
		let headerSize = 0;
		downloadIterator = download.body[Symbol.asyncIterator]();
		while (true) {
			attachmentStage = "download-body";
			const next = await withAbort(downloadIterator.next(), controller.signal);
			if (next.done) break;
			const chunk = next.value;
			live(controller.signal);
			size += chunk.length;
			if (size > maxBytes) throw failure("ARTIFACT_TOO_LARGE", 413);
			const headerBytes = Math.min(header.length - headerSize, chunk.length);
			if (headerBytes > 0) { header.set(chunk.subarray(0, headerBytes), headerSize); headerSize += headerBytes; }
			attachmentStage = "write-file";
			await writeChunk(chunk);
		}
		if (!size) throw failure("ARTIFACT_EMPTY");
		if ((declared != null && size !== Number(declared)) || (input.file_size !== undefined && size !== input.file_size)) {
			throw failure("ATTACHMENT_DOWNLOAD_FAILED", 502);
		}
		attachmentStage = "sync-file";
		await file.sync();
		live(controller.signal);
		const imageMimeType = sniffArtifactImageMimeType(header.subarray(0, headerSize));
		attachmentStage = "publish-file";
		await publishAttachment(file, directory, leaf, controller.signal);
		return { containerPath: "/user/workspace/uploads/" + leaf, fileName, ...(imageMimeType ? { imageMimeType } : {}) };
	} catch (error) {
		if (controller.signal.aborted) throw failure("REQUEST_CANCELLED", 499);
		if (error?.status) throw error;
		const code = ["get-file", "download", "download-body"].includes(attachmentStage) ? "ATTACHMENT_DOWNLOAD_FAILED" : "ATTACHMENT_SAVE_FAILED";
		const known = new Set(["EACCES", "EPERM", "ENOSPC", "EDQUOT", "EROFS", "EEXIST", "EOPNOTSUPP", "ENOENT", "ENOTDIR", "ELOOP", "ETIMEDOUT", "ECONNRESET", "ECONNREFUSED", "EAI_AGAIN", "ENETUNREACH", "EHOSTUNREACH", "EPIPE", "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_SOCKET"]);
		throw Object.assign(failure(code, 502), { attachmentStage, attachmentCause: [error?.code, error?.cause?.code].find((value) => known.has(value)) ?? "UNKNOWN" });
	} finally {
		clearTimeout(timer);
		signal?.removeEventListener("abort", cancel);
		// Abort the transport immediately; do not let a stuck iterator hold the replacement task.
		controller.abort();
		if (localFile) downloadBody?.destroy();
		if (downloadIterator?.return) void Promise.resolve(downloadIterator.return()).catch(() => {});
		await Promise.allSettled([file?.close(), localFile?.close(), directory?.close(), downloadBody?.cancel?.().catch(() => {})]);
	}
}
