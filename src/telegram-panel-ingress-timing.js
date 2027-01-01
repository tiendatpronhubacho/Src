import { performance } from "node:perf_hooks";
import { panelTimingOperation } from "./telegram-panel-timing.js";
import { PANEL_INGRESS } from "./panel-operations.js";

// Fixed operation labels only. Never emit update IDs, callback data or payloads.
const OPERATIONS = new Set(["start", "back:main", "balance:claim", "rewards:daily", "rewards:invite",
	"membership:recheck", "model:navigation", "model:selection", "topup:navigation", "topup:cancel",
	"topup:create", "topup:payment-check", "topup:redemption", "admin:navigation", "admin:broadcast",
	"admin:management", "conversation:open", "conversation:confirm", "conversation:cancel",
	"conversation:navigation", "information:navigation", "admin:upstream", "task:control", "callback:unknown"]);
const BOUNDS = [1, 2, 5, 10, 20, 50, 100, 200, 400, 800, 1200, 2000, 5000, 10000, 30000, 60000, 120000, Infinity];
const PHASES = ["batchToHandlerMs", "handlerToMiddlewareMs", "batchToMiddlewareMs",
	"middlewareSetupMs", "batchToPanelTimingMs"];
const POLL_PHASES = ["successDurationMs", "failureDurationMs", "idleAfterSuccessMs", "idleAfterFailureMs"];
const object = (value) => value !== null && typeof value === "object";
const valid = (value) => typeof value === "number" && Number.isFinite(value) && value >= 0;
const distribution = () => ({ count: 0, total: 0, max: 0, buckets: Array(BOUNDS.length).fill(0) });

function add(row, value) {
	if (!valid(value)) return;
	row.count++; row.total += value; row.max = Math.max(row.max, value);
	row.buckets[BOUNDS.findIndex((bound) => value <= bound)]++;
}

function summary(row) {
	const percentile = (fraction) => {
		let seen = 0;
		for (let i = 0; row.count && i < BOUNDS.length; i++) {
			seen += row.buckets[i];
			if (seen >= Math.ceil(row.count * fraction)) return Math.round(Math.min(row.max, BOUNDS[i]) * 100) / 100;
		}
		return null;
	};
	return { count: row.count, meanMs: row.count ? Math.round(row.total / row.count * 100) / 100 : null,
		maxMs: row.count ? Math.round(row.max * 100) / 100 : null, p50UpperMs: percentile(.5),
		p95UpperMs: percentile(.95), buckets: [...row.buckets] };
}

function pollRow() {
	return { started: 0, succeeded: 0, failed: 0, overlapping: 0, returnedUpdates: 0,
		trackedUpdates: 0, untrackedUpdates: 0, invalidBatches: 0, handlerEntries: 0,
		...Object.fromEntries(POLL_PHASES.map((name) => [name, distribution()])) };
}

/**
 * Passive ingress measurements. No timer, logging, request, queue or timeout is
 * introduced. Flush from the existing diagnostics timer. Poll timing includes
 * long-poll waiting and is not the user's click-to-screen latency.
 */
export function createTelegramPanelIngressTiming({ clock = () => performance.now(),
	operationForContext = panelTimingOperation, roleForContext, maxBatchUpdates = 1000 } = {}) {
	if (typeof clock !== "function" || typeof operationForContext !== "function"
		|| (roleForContext !== undefined && typeof roleForContext !== "function")
		|| !Number.isSafeInteger(maxBatchUpdates) || maxBatchUpdates < 1 || maxBatchUpdates > 10000) {
		throw new TypeError("Invalid panel ingress timing options");
	}
	let updates = new WeakMap();
	let rows = new Map();
	let polls = pollRow();
	let inFlight = 0;
	let lastPollEnd;
	let windowStarted = clock();
	let closed = false;
	let installation;
	const timestamp = () => { const at = clock(); return valid(at) ? at : undefined; };
	function beginPoll() {
		if (closed) return;
		const at = timestamp();
		if (at === undefined) return;
		polls.started++;
		if (inFlight) polls.overlapping++;
		else if (lastPollEnd) add(polls[lastPollEnd.ok ? "idleAfterSuccessMs" : "idleAfterFailureMs"], at - lastPollEnd.at);
		inFlight++;
		return { at, done: false };
	}
	function endPoll(measurement, ok, result) {
		if (!measurement || measurement.done) return;
		measurement.done = true;
		inFlight = Math.max(0, inFlight - 1);
		if (closed) return;
		const at = timestamp();
		if (at === undefined) return;
		polls[ok ? "succeeded" : "failed"]++;
		add(polls[ok ? "successDurationMs" : "failureDurationMs"], at - measurement.at);
		lastPollEnd = { at, ok };
		if (!ok) return;
		if (!Array.isArray(result)) { polls.invalidBatches++; return; }
		polls.returnedUpdates += result.length;
		const count = Math.min(result.length, maxBatchUpdates);
		for (let index = 0; index < count; index++) {
			if (!object(result[index])) { polls.untrackedUpdates++; continue; }
			updates.set(result[index], { batchAt: at });
			polls.trackedUpdates++;
		}
		polls.untrackedUpdates += result.length - count;
	}
	function enterHandler(update) {
		if (closed || !object(update)) return;
		const at = timestamp();
		if (at === undefined) return;
		polls.handlerEntries++;
		const previous = updates.get(update);
		// Reuse before first entry only. A manually reused object must not inherit
		// a previous delivery's batch time or be treated as a new Telegram click.
		const entry = previous && previous.handlerAt === undefined ? previous : {};
		entry.handlerAt = at;
		updates.set(update, entry);
	}
	function install(bot) {
		if (closed) return;
		if (installation?.bot === bot) return;
		if (installation || typeof bot?.telegram?.callApi !== "function" || typeof bot?.handleUpdate !== "function") {
			throw new TypeError("Panel ingress timing requires one bot");
		}
		const telegram = bot.telegram;
		const originalApi = telegram.callApi;
		const originalHandler = bot.handleUpdate;
		function callApi(...args) {
			if (closed || args[0] !== "getUpdates") return Reflect.apply(originalApi, this, args);
			let measurement;
			try { measurement = beginPoll(); } catch { /* Observation cannot fail polling. */ }
			let result;
			try { result = Reflect.apply(originalApi, this, args); }
			catch (error) {
				try { endPoll(measurement, false); } catch {}
				throw error;
			}
			return Promise.resolve(result).then((value) => {
				try { endPoll(measurement, true, value); } catch {}
				return value;
			}, (error) => {
				try { endPoll(measurement, false); } catch {}
				throw error;
			});
		}
		function handleUpdate(...args) {
			try { enterHandler(args[0]); } catch { /* Preserve original handler behavior. */ }
			// Return the original promise directly: no await or serialized work.
			return Reflect.apply(originalHandler, this, args);
		}
		telegram.callApi = callApi;
		bot.handleUpdate = handleUpdate;
		installation = { bot, telegram, originalApi, originalHandler, callApi, handleUpdate };
	}
	function middlewareEntered(ctx) {
		try {
			if (closed || !object(ctx?.update)) return;
			const at = timestamp();
			if (at === undefined) return;
			const operation = operationForContext(ctx);
			if (!OPERATIONS.has(operation)) { updates.delete(ctx.update); return; }
			const role = roleForContext?.(ctx);
			if (roleForContext && role !== "admin" && role !== "ordinary") { updates.delete(ctx.update); return; }
			const entry = updates.get(ctx.update) || {};
			if (entry.middlewareAt !== undefined) return;
			entry.operation = operation;
			entry.role = role;
			entry.middlewareAt = at;
			updates.set(ctx.update, entry);
		} catch { /* Classification is diagnostic only. */ }
	}
	function panelTimingStarted(ctx, receivedAt) {
		try {
			if (closed || !object(ctx?.update)) return;
			const entry = updates.get(ctx.update);
			updates.delete(ctx.update);
			if (!entry?.operation || !valid(entry.middlewareAt)) return;
			// A numeric, symbol-keyed timestamp only; never an ID or payload.
			if (valid(entry.batchAt)) ctx[PANEL_INGRESS] = entry.batchAt;
			const at = valid(receivedAt) ? receivedAt : timestamp();
			const key = entry.role === undefined ? entry.operation : entry.role + "\0" + entry.operation;
			let row = rows.get(key);
			if (!row) rows.set(key, row = { operation: entry.operation,
				...(entry.role === undefined ? {} : { role: entry.role }), received: 0, missingBatch: 0,
				missingHandler: 0, ...Object.fromEntries(PHASES.map((name) => [name, distribution()])) });
			row.received++;
			if (!valid(entry.batchAt)) row.missingBatch++;
			if (!valid(entry.handlerAt)) row.missingHandler++;
			add(row.batchToHandlerMs, entry.handlerAt - entry.batchAt);
			add(row.handlerToMiddlewareMs, entry.middlewareAt - entry.handlerAt);
			add(row.batchToMiddlewareMs, entry.middlewareAt - entry.batchAt);
			add(row.middlewareSetupMs, at - entry.middlewareAt);
			add(row.batchToPanelTimingMs, at - entry.batchAt);
		} catch { /* Observation cannot change middleware behavior. */ }
	}
	function flush() {
		if (closed) return;
		try {
			const at = timestamp();
			const output = { windowMs: at === undefined ? null : Math.max(0, Math.round(at - windowStarted)),
				bucketUpperMs: BOUNDS.map((bound) => Number.isFinite(bound) ? bound : null),
				poll: { ...polls, inFlight, ...Object.fromEntries(POLL_PHASES.map((name) => [name, summary(polls[name])])) },
				operations: [...rows.values()].sort((a, b) => a.operation.localeCompare(b.operation) || (a.role || "").localeCompare(b.role || ""))
					.map((row) => ({ ...row, ...Object.fromEntries(PHASES.map((name) => [name, summary(row[name])])) })) };
			polls = pollRow(); rows = new Map();
			if (at !== undefined) windowStarted = at;
			return output;
		} catch { /* Observation cannot affect service. */ }
	}
	function close() {
		if (closed) return;
		closed = true;
		if (installation) {
			const { bot, telegram, originalApi, originalHandler, callApi, handleUpdate } = installation;
			// Do not overwrite a wrapper installed by another component later.
			if (telegram.callApi === callApi) telegram.callApi = originalApi;
			if (bot.handleUpdate === handleUpdate) bot.handleUpdate = originalHandler;
		}
		installation = undefined; updates = new WeakMap(); rows.clear(); lastPollEnd = undefined;
	}
	return { install, middlewareEntered, panelTimingStarted, flush, close };
}
