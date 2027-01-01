import { connect } from "node:net";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { DeepSeekHarness, TransportClosedError } from "@deepseek-ai/dsh-sdk-client";
import { BrokerHarnessClient } from "./broker-harness-client.js";

export const DEFAULT_RUNTIME_SOCKET = "/run/deepseeknb/runtime.sock";
const KEY = /^[a-f0-9]{24}$/;
const SCOPE = /^[a-f0-9]{64}$/;

function invalidRuntime() {
	return Object.assign(new Error("Invalid isolated runtime configuration"), { code: "INVALID_RUNTIME_CONFIG" });
}

export function validateRuntimeRequest(request) {
	if (!request || typeof request !== "object" || Array.isArray(request)) throw invalidRuntime();
	const fields = ["stop", "storage", "storage-reset"].includes(request.action) ? ["action", "key"] : ["action", "key", "scopeKey", "model", "contextWindow", "maxTokens"];
	if (request.action === "run" && Object.hasOwn(request, "resetStartup")) {
		if (request.resetStartup !== true) throw invalidRuntime();
		fields.push("resetStartup");
	}
	if (!["run", "stop", "storage", "storage-reset"].includes(request.action) || Object.keys(request).length !== fields.length || fields.some((field) => !Object.hasOwn(request, field))) throw invalidRuntime();
	if (typeof request.key !== "string" || !KEY.test(request.key)) throw invalidRuntime();
	if (["stop", "storage", "storage-reset"].includes(request.action)) return { action: request.action, key: request.key };
	if (typeof request.scopeKey !== "string" || !SCOPE.test(request.scopeKey)) throw invalidRuntime();
	if (typeof request.model !== "string" || request.model.length < 1 || request.model.length > 200 || /[\x00-\x20\x7f]/.test(request.model)) throw invalidRuntime();
	if (!Number.isSafeInteger(request.contextWindow) || request.contextWindow < 1024 || request.contextWindow > 2_097_152) throw invalidRuntime();
	if (!Number.isSafeInteger(request.maxTokens) || request.maxTokens < 1 || request.maxTokens > 128_000 || request.maxTokens > request.contextWindow) throw invalidRuntime();
	return Object.fromEntries(fields.map((field) => [field, request[field]]));
}

export function runtimeRequestFromEnvironment(env) {
	const resetStartup = env.TELEGRAM_RUNTIME_RESET_STARTUP;
	if (resetStartup !== undefined && resetStartup !== "1") throw invalidRuntime();
	return validateRuntimeRequest({
		action: "run",
		key: env.TELEGRAM_RUNTIME_USER_KEY,
		scopeKey: env.TELEGRAM_RUNTIME_SCOPE_KEY,
		model: env.TELEGRAM_LLM_MODEL,
		contextWindow: Number(env.TELEGRAM_LLM_CONTEXT_WINDOW),
		maxTokens: Number(env.TELEGRAM_LLM_MAX_TOKENS),
		...(resetStartup === "1" ? { resetStartup: true } : {}),
	});
}

export function isolatedHarnessOptions({ root, userKey, scopeKey, model, contextWindow = 128000, maxTokens = 4096, brokerSocket = DEFAULT_RUNTIME_SOCKET, resetStartup }) {
	const request = validateRuntimeRequest({ action: "run", key: userKey, scopeKey, model, contextWindow, maxTokens,
		...(resetStartup === undefined ? {} : { resetStartup }) });
	if (typeof root !== "string" || !root || typeof brokerSocket !== "string" || !brokerSocket || /[\x00\r\n]/.test(brokerSocket)) throw invalidRuntime();
	return {
		dshBin: join(resolve(root), "src", "isolated-dsh-launcher.js"),
		profile: "sdk",
		processCwd: resolve(root),
		cwd: "/user/workspace",
		provider: "telegram-openai",
		model,
		maxTokens,
		reasoningEffort: "max",
		initializeTimeoutMs: 180000,
		requestTimeoutMs: 60000,
		disposeEofGraceMs: 10000,
		disposeGraceMs: 3000,
		env: {
			PATH: "/usr/local/bin:/usr/bin:/bin",
			TELEGRAM_RUNTIME_BROKER_SOCKET: brokerSocket,
			TELEGRAM_RUNTIME_USER_KEY: request.key,
			TELEGRAM_RUNTIME_SCOPE_KEY: request.scopeKey,
			TELEGRAM_LLM_MODEL: request.model,
			TELEGRAM_LLM_CONTEXT_WINDOW: String(request.contextWindow),
			TELEGRAM_LLM_MAX_TOKENS: String(request.maxTokens),
			...(request.resetStartup ? { TELEGRAM_RUNTIME_RESET_STARTUP: "1" } : {}),
		},
	};
}

// Broker removal, process reaping and final verification can together take over 40 seconds.
export function stopIsolatedRuntime(key, { brokerSocket = DEFAULT_RUNTIME_SOCKET, timeoutMs = 60000, connectSocket = connect } = {}) {
	const request = validateRuntimeRequest({ action: "stop", key });
	return new Promise((resolveStop, reject) => {
		let socket;
		let response = Buffer.alloc(0);
		let settled = false;
		const timer = setTimeout(() => finish(false), timeoutMs);
		const finish = (ok) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			socket?.destroy();
			if (ok) resolveStop();
			else reject(Object.assign(new Error("Isolated runtime cleanup was not confirmed"), { code: "RUNTIME_CLEANUP_FAILED" }));
		};
		try { socket = connectSocket({ path: brokerSocket }); }
		catch { finish(false); return; }
		socket.once("connect", () => socket.write(JSON.stringify(request) + "\n"));
		socket.on("data", (chunk) => {
			response = Buffer.concat([response, chunk]);
			const newline = response.indexOf(10);
			if (response.length > 1024 || (newline !== -1 && response.length !== newline + 1)) { finish(false); return; }
			if (newline === -1) return;
			try {
				const acknowledgement = JSON.parse(response.subarray(0, newline).toString("utf8"));
				finish(acknowledgement?.ok === true && Object.keys(acknowledgement).length === 1);
			} catch { finish(false); }
		});
		socket.once("error", () => finish(false));
		socket.once("close", () => finish(false));
	});
}

const resetAdmissionReasons = new Set([
	"STORAGE_LEASE_BUSY", "COLD_RECALL_BUSY", "COLD_RECALL_PENDING", "COLD_STAGE_SPACE_LOW", "COLD_RESTORE_SPACE_LOW", "COLD_STAGE_BUSY",
	"COLD_ADMISSION_UNAVAILABLE", "COLD_TRANSACTION_INCOMPLETE", "COLD_RECALL_UNCONFIRMED", "COLD_DIRECTORY_UNPROTECTED",
	"VOLUME_SPACE_LOW", "VOLUME_POOL_SPACE_LOW", "VOLUME_RESERVATION_INCOMPLETE", "VOLUME_INVALID",
	"OS_SPACE_LOW", "OS_QUOTA_EXCEEDED", "OS_PERMISSION_DENIED", "OS_READ_ONLY", "OS_IO_ERROR", "OS_NOT_FOUND",
	"TIMEOUT", "OS_ERROR", "INVALID_STATE", "RUNTIME_ERROR",
]);

function storageUnavailable(reason) {
	return Object.assign(new Error("Runtime storage is unavailable"), { code: "RUNTIME_STORAGE_UNAVAILABLE", status: 503, reason });
}

class RetryableResetAdmission extends Error {
	constructor(reason) {
		super(reason);
		this.reason = reason;
	}
}

/** Hold a broker storage lease until the operation has closed every file descriptor. */
export function withRuntimeStorage(key, operation, options) {
	return withBrokerStorage("storage", key, operation, options);
}

/** Reset alone may acknowledge confirmed absent data without creating a volume. */
export async function withRuntimeResetStorage(key, operation, options = {}) {
	const originalTimeout = options.timeoutMs ?? 60000;
	const deadline = performance.now() + originalTimeout;
	const leaseRetryDelays = [100, 250, 500, 1000];
	let leaseRetries = 0;
	let coldRetryDelay = 250;
	let attemptOptions = options;
	while (true) {
		try {
			return await withBrokerStorage("storage-reset", key, operation, attemptOptions, originalTimeout);
		} catch (error) {
			if (!(error instanceof RetryableResetAdmission)) throw error;
			const delay = error.reason === "STORAGE_LEASE_BUSY" ? leaseRetryDelays[leaseRetries++] : coldRetryDelay;
			if (error.reason !== "STORAGE_LEASE_BUSY") coldRetryDelay = Math.min(coldRetryDelay * 2, 2000);
			const remaining = deadline - performance.now();
			if (!delay || remaining <= delay) throw storageUnavailable(error.reason);
			await sleep(delay, undefined, { signal: options.signal });
			const timeoutMs = Math.floor(deadline - performance.now());
			if (timeoutMs < 1) throw storageUnavailable(error.reason);
			attemptOptions = { ...options, timeoutMs };
		}
	}
}

async function withBrokerStorage(action, key, operation, { brokerSocket = DEFAULT_RUNTIME_SOCKET, timeoutMs = 60000, connectSocket = connect, signal } = {}, releaseTimeoutMs = timeoutMs) {
	const request = validateRuntimeRequest({ action, key });
	if (typeof operation !== "function" || typeof connectSocket !== "function" || typeof brokerSocket !== "string" || !brokerSocket || /[\x00\r\n]/.test(brokerSocket)
		|| !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2_147_483_647) throw invalidRuntime();
	signal?.throwIfAborted();
	const controller = new AbortController();
	let socket;
	let connected = false;
	let acquired = false;
	let empty = false;
	let releasing = false;
	let releaseConfirmed = false;
	let releaseResolve;
	let releaseReject;
	let releaseTimer;
	let finished = false;
	let failure;
	let response = Buffer.alloc(0);
	let readyResolve;
	let readyReject;
	const ready = new Promise((resolveReady, rejectReady) => { readyResolve = resolveReady; readyReject = rejectReady; });
	const fail = (error) => {
		if (finished || failure) return;
		failure = error;
		controller.abort(error);
		readyReject(error);
		releaseReject?.(error);
		// Once acquired, keep the reservation until the callback's finally blocks
		// finish, including when the parent cancels a pending filesystem operation.
		if (!acquired) socket?.destroy();
	};
	const disconnected = () => fail(storageUnavailable(releasing ? "LEASE_RELEASE_UNCONFIRMED" : connected ? "BROKER_CLOSED" : "BROKER_CONNECT_FAILED"));
	const cancel = () => fail(signal.reason instanceof Error ? signal.reason : new DOMException("Storage operation cancelled", "AbortError"));
	const timer = setTimeout(() => fail(storageUnavailable("BROKER_TIMEOUT")), timeoutMs);
	signal?.addEventListener("abort", cancel, { once: true });
	try {
		try { socket = connectSocket({ path: brokerSocket }); }
		catch { disconnected(); }
		if (socket) {
			socket.once("connect", () => {
				if (failure || finished) return;
				connected = true;
				try { socket.write(JSON.stringify(request) + "\n"); } catch { disconnected(); }
			});
			socket.on("data", (chunk) => {
				if (finished || failure || !chunk.length) return;
				if (acquired || response.length + chunk.length > 1024) { fail(storageUnavailable("BROKER_PROTOCOL")); return; }
				response = Buffer.concat([response, chunk]);
				const newline = response.indexOf(10);
				if (newline === -1) return;
				// This also rejects duplicate keys, extra fields, malformed UTF-8 and
				// trailing protocol data; this channel carries no SDK stream.
				const acknowledgement = response.toString("utf8");
				if (acknowledgement === '{"ok":false}\n') { fail(storageUnavailable("BROKER_REFUSED")); return; }
				const refusal = action === "storage-reset" && newline === response.length - 1
					&& /^\{"ok":false,"code":"([A-Z_]+)"\}\n$/.exec(acknowledgement);
				if (refusal && resetAdmissionReasons.has(refusal[1])) {
					const reason = refusal[1];
					if (["STORAGE_LEASE_BUSY", "COLD_RECALL_BUSY", "COLD_STAGE_BUSY", "COLD_RECALL_PENDING"].includes(reason)) fail(new RetryableResetAdmission(reason));
					else fail(storageUnavailable(reason));
					return;
				}
				empty = action === "storage-reset" && /^\{[ \t]*"ok"[ \t]*:[ \t]*true[ \t]*,[ \t]*"empty"[ \t]*:[ \t]*true[ \t]*\}\n$/.test(acknowledgement);
				if (newline !== response.length - 1 || (!empty && !/^\{[ \t]*"ok"[ \t]*:[ \t]*true[ \t]*\}\n$/.test(acknowledgement))) { fail(storageUnavailable("BROKER_PROTOCOL")); return; }
				acquired = true;
				response = Buffer.alloc(0);
				clearTimeout(timer);
				readyResolve();
			});
			socket.once("error", disconnected);
			socket.once("end", () => {
				if (releasing && !failure) {
					releaseConfirmed = true;
					clearTimeout(releaseTimer);
					releaseResolve();
				}
				else disconnected();
			});
			socket.once("close", () => { if (!releaseConfirmed) disconnected(); });
		}
		if (signal?.aborted) cancel();
		await ready;
		controller.signal.throwIfAborted();
		const result = empty ? undefined : await operation(controller.signal);
		controller.signal.throwIfAborted();
		if (action === "storage-reset") {
			// The broker closes its side only after release_storage completes.
			// Wait for that EOF before autostart may submit a new run for this key.
			const released = new Promise((resolveRelease, rejectRelease) => {
				releaseResolve = resolveRelease;
				releaseReject = rejectRelease;
			});
			releasing = true;
			releaseTimer = setTimeout(disconnected, Math.min(releaseTimeoutMs, 10000));
			try { socket.end(); } catch { disconnected(); }
			await released;
			controller.signal.throwIfAborted();
		}
		return result;
	} catch (error) {
		throw failure || error;
	} finally {
		finished = true;
		clearTimeout(timer);
		clearTimeout(releaseTimer);
		signal?.removeEventListener("abort", cancel);
		// EOF releases the reservation. Never return while callback-owned I/O is
		// still running merely because a socket or cancellation signal completed.
		socket?.destroy();
	}
}

export function createIsolatedRuntime(options, { Harness = DeepSeekHarness, stopRuntime = stopIsolatedRuntime } = {}) {
	const launchOptions = isolatedHarnessOptions(options);
	const key = launchOptions.env.TELEGRAM_RUNTIME_USER_KEY;
	const brokerSocket = launchOptions.env.TELEGRAM_RUNTIME_BROKER_SOCKET;
	const request = runtimeRequestFromEnvironment(launchOptions.env);
	const harness = new Harness(launchOptions, () => new BrokerHarnessClient(launchOptions, {
		request, brokerSocket,
		confirmStopped: () => stopRuntime(key, { brokerSocket }),
	}));
	let closing;
	return {
		harness,
		close() {
			closing ||= (async () => {
				const [, harnessResult] = await Promise.allSettled([
					Promise.resolve().then(() => stopRuntime(key, { brokerSocket })),
					Promise.resolve().then(() => harness.close()),
				]);
				// A launcher still starting can submit run after the first stop acknowledgement.
				await stopRuntime(key, { brokerSocket });
				// A dead SDK transport is expected after a broker-confirmed removal.
				// Keep all other SDK failures fatal, especially unconfirmed process termination.
				if (harnessResult.status === "rejected" && !(harnessResult.reason instanceof TransportClosedError)) {
					throw harnessResult.reason;
				}
			})().catch((error) => {
				closing = undefined;
				throw error;
			});
			return closing;
		},
	};
}
