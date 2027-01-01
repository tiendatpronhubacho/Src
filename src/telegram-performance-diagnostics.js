import { monitorEventLoopDelay, performance } from "node:perf_hooks";

// Fixed labels only: neither arguments nor error messages enter these aggregates.
const METHODS = new Set([
	"getUpdates", "getMe", "getChatMember", "setMyCommands", "setChatMenuButton",
	"answerCallbackQuery", "sendChatAction", "deleteWebhook", "getWebhookInfo",
	"sendMessage", "editMessageText", "editMessageReplyMarkup", "deleteMessage",
	"sendDocument", "sendPhoto", "sendMediaGroup", "sendVideo", "sendAudio", "getFile",
]);
const ERROR_CODES = new Set([
	"TELEGRAM_REQUEST_TIMEOUT", "TELEGRAM_POLL_TIMEOUT", "ECONNRESET", "ECONNREFUSED",
	"ETIMEDOUT", "EAI_AGAIN", "EPIPE", "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_HEADERS_TIMEOUT",
	"UND_ERR_BODY_TIMEOUT", "UND_ERR_SOCKET", "ABORT_ERR",
]);
const ERROR_NAMES = new Set(["AbortError", "FetchError", "TelegramError", "TelegramRequestTimeoutError"]);
const BUCKETS = [1, 2, 5, 10, 20, 50, 100, 150, 200, 250, 300, 400, 500, 600, 750,
	1000, 1250, 1500, 2000, 2500, 3000, 4000, 5000, 6000, 7500, 8000, 10000,
	12000, 15000, 20000, 30000, 45000, 60000, 75000, 90000, 120000, 180000, 300000,
	600000, Number.POSITIVE_INFINITY];
const round = (value) => Number.isFinite(value) ? Math.round(value * 100) / 100 : null;

function emptyMethod(method) {
	return { method, started: 0, completed: 0, ok: 0, failed: 0, rateLimited: 0,
		retryAfterMaxMs: 0, elapsed: 0, minMs: Infinity, maxMs: 0,
		buckets: new Uint32Array(BUCKETS.length), statuses: {}, errors: {} };
}

function safeFailure(error) {
	try {
		const candidate = error?.response?.error_code ?? error?.code;
		const number = typeof candidate === "number" ? candidate
			: typeof candidate === "string" && /^\d{3}$/.test(candidate) ? Number(candidate) : undefined;
		const status = Number.isInteger(number) && number >= 100 && number <= 599 ? number : undefined;
		const code = ERROR_CODES.has(error?.code) ? error.code : ERROR_CODES.has(error?.cause?.code) ? error.cause.code
			: ERROR_NAMES.has(error?.name) ? error.name : "OTHER";
		const retry = error?.response?.parameters?.retry_after;
		const retryAfterMs = status === 429 && typeof retry === "number" && Number.isFinite(retry) && retry > 0
			? Math.min(2147483647, Math.ceil(retry * 1000)) : 0;
		return { status, code, retryAfterMs };
	} catch { return { code: "OTHER", retryAfterMs: 0 }; }
}

/** One process-wide timer and bounded histograms; no request or identity data is retained. */
export function createTelegramPerformanceDiagnostics({
	intervalMs = 30000,
	clock = () => performance.now(),
	cpuUsage = () => process.cpuUsage(),
	memoryUsage = () => process.memoryUsage(),
	eventLoop = monitorEventLoopDelay({ resolution: 20 }),
	setTimer = setInterval,
	clearTimer = clearInterval,
	write = (row) => console.log("telegram performance window", JSON.stringify(row)),
} = {}) {
	if (!Number.isSafeInteger(intervalMs) || intervalMs <= 0) throw new TypeError("Invalid diagnostics interval");
	let windowStarted = clock();
	let previousCpu = cpuUsage();
	let methods = new Map();
	const active = new Map();
	let editClasses = new Map();
	const activeEdits = new Map();
	let previewDeferred = 0;
	let previewDeferredForSlowInteraction = 0;
	let closed = false;
	eventLoop.enable();
	const bucketRow = (rows, label) => {
		let row = rows.get(label);
		if (!row) rows.set(label, row = emptyMethod(label));
		return row;
	};

	function begin(method, options) {
		try {
			if (closed) return;
			const label = METHODS.has(method) ? method : "other";
			const measurement = { method: label, started: clock(), done: false };
			bucketRow(methods, label).started++;
			active.set(label, (active.get(label) || 0) + 1);
			if (label === "editMessageText") {
				// This internal boolean separates streaming previews from all other
				// edits without inspecting payloads, message identities or content.
				let preview = false;
				try { preview = options?.preview === true; } catch {}
				measurement.editClass = preview ? "preview" : "nonPreview";
				bucketRow(editClasses, measurement.editClass).started++;
				activeEdits.set(measurement.editClass, (activeEdits.get(measurement.editClass) || 0) + 1);
			}
			return measurement;
		} catch { /* Diagnostics cannot affect a request. */ }
	}

	function end(measurement, failed, error) {
		try {
			if (!measurement || measurement.done) return;
			measurement.done = true;
			const label = measurement.method;
			const count = (active.get(label) || 1) - 1;
			if (count) active.set(label, count);
			else active.delete(label);
			if (measurement.editClass) {
				const editCount = (activeEdits.get(measurement.editClass) || 1) - 1;
				if (editCount) activeEdits.set(measurement.editClass, editCount);
				else activeEdits.delete(measurement.editClass);
			}
			if (closed) return;
			// Admission rejects a replaceable preview locally. Started still
			// counts attempts, but no upstream completion or latency occurred.
			let deferred = false;
			if (failed && measurement.editClass === "preview") {
				try { deferred = error?.code === "TELEGRAM_PREVIEW_DEFERRED"; } catch {}
			}
			if (deferred) {
				previewDeferred++;
				if (error.reason === "slowInteraction") previewDeferredForSlowInteraction++;
				return;
			}
			const elapsed = Math.max(0, clock() - measurement.started);
			const failure = failed ? safeFailure(error) : undefined;
			const rows = [bucketRow(methods, label)];
			if (measurement.editClass) rows.push(bucketRow(editClasses, measurement.editClass));
			for (const row of rows) record(row, elapsed, failure);
		} catch { /* Diagnostics cannot affect a request. */ }
	}

	function record(row, elapsed, failure) {
		row.completed++;
		row.elapsed += elapsed;
		row.minMs = Math.min(row.minMs, elapsed);
		row.maxMs = Math.max(row.maxMs, elapsed);
		row.buckets[BUCKETS.findIndex((upper) => elapsed <= upper)]++;
		if (!failure) row.ok++;
		else {
			row.failed++;
			row.errors[failure.code] = (row.errors[failure.code] || 0) + 1;
			if (failure.status) row.statuses[failure.status] = (row.statuses[failure.status] || 0) + 1;
			if (failure.status === 429) {
				row.rateLimited++;
				row.retryAfterMaxMs = Math.max(row.retryAfterMaxMs, failure.retryAfterMs);
			}
		}
	}

	function percentile(row, fraction) {
		if (!row.completed) return null;
		let seen = 0;
		for (let index = 0; index < BUCKETS.length; index++) {
			seen += row.buckets[index];
			if (seen >= Math.ceil(row.completed * fraction)) return round(Math.min(row.maxMs, BUCKETS[index]));
		}
		return round(row.maxMs);
	}

	function summarize(rows, running, labelKey) {
		return [...new Set([...rows.keys(), ...running.keys()])].sort().map((label) => {
			const row = rows.get(label) || emptyMethod(label);
			return { [labelKey]: label, started: row.started, completed: row.completed, inFlight: running.get(label) || 0,
				ok: row.ok, failed: row.failed, rateLimited: row.rateLimited, retryAfterMaxMs: row.retryAfterMaxMs,
				durationMs: { min: row.completed ? round(row.minMs) : null,
					mean: row.completed ? round(row.elapsed / row.completed) : null,
					p50Upper: percentile(row, .5), p95Upper: percentile(row, .95), max: row.completed ? round(row.maxMs) : null },
				statuses: row.statuses, errors: row.errors };
		});
	}

	function flush() {
		try {
			if (closed) return;
			const timestamp = clock();
			const windowMs = Math.max(0, timestamp - windowStarted);
			const currentCpu = cpuUsage();
			const cpuUserMs = Math.max(0, currentCpu.user - previousCpu.user) / 1000;
			const cpuSystemMs = Math.max(0, currentCpu.system - previousCpu.system) / 1000;
			const memory = memoryUsage();
			const result = { windowMs: round(windowMs), methods: summarize(methods, active, "method"),
				editMessageTextClasses: summarize(editClasses, activeEdits, "class"),
				previewDeferred, previewDeferredForSlowInteraction,
				runtime: { cpuUserMs: round(cpuUserMs), cpuSystemMs: round(cpuSystemMs),
					cpuPercent: windowMs > 0 ? round((cpuUserMs + cpuSystemMs) / windowMs * 100) : null,
					rssBytes: memory.rss, heapUsedBytes: memory.heapUsed, externalBytes: memory.external,
					eventLoopMs: { mean: round(eventLoop.mean / 1e6), p50: round(eventLoop.percentile(50) / 1e6),
						p95: round(eventLoop.percentile(95) / 1e6), p99: round(eventLoop.percentile(99) / 1e6), max: round(eventLoop.max / 1e6) } } };
			// Rotate before invoking the sink, so a logging failure cannot grow the window indefinitely.
			methods = new Map();
			editClasses = new Map();
			previewDeferred = 0;
			previewDeferredForSlowInteraction = 0;
			windowStarted = timestamp;
			previousCpu = currentCpu;
			eventLoop.reset();
			try { void Promise.resolve(write(result)).catch(() => {}); } catch {}
			return result;
		} catch { /* A failed sampler must not change any API operation. */ }
	}

	let timer;
	try {
		timer = setTimer(flush, intervalMs);
		timer?.unref?.();
	} catch (error) {
		try { if (timer !== undefined) clearTimer(timer); } catch {}
		try { eventLoop.disable(); } catch {}
		throw error;
	}
	return { begin, end, flush, close() {
		if (closed) return;
		closed = true;
		clearTimer(timer);
		eventLoop.disable();
		methods.clear();
		active.clear();
		editClasses.clear();
		activeEdits.clear();
	} };
}

let shared;
let initialized = false;
function sharedDiagnostics() {
	if (!initialized) {
		initialized = true;
		try { shared = createTelegramPerformanceDiagnostics(); } catch {}
	}
	return shared;
}

/** Wrap at the API boundary so errors swallowed by displays still count. */
export function instrumentTelegramApi(callApi, diagnostics = sharedDiagnostics()) {
	if (!diagnostics) return callApi;
	return async function () {
		let measurement;
		try { measurement = diagnostics.begin(arguments[0], arguments[2]); } catch {}
		try {
			const result = await callApi.apply(this, arguments);
			try { diagnostics.end(measurement, false); } catch {}
			return result;
		} catch (error) {
			try { diagnostics.end(measurement, true, error); } catch {}
			throw error;
		}
	};
}
