import { AsyncLocalStorage } from "node:async_hooks";
import { performance } from "node:perf_hooks";
import { topupCallbackPolicy } from "./panel-callbacks.js";
import { panelTimingDetail, PANEL_INGRESS } from "./panel-operations.js";

const VISIBLE_METHODS = new Set(["sendMessage", "editMessageText", "editMessageReplyMarkup", "editMessageCaption",
	"sendPhoto", "sendDocument", "sendAnimation", "sendVideo", "sendAudio", "sendMediaGroup"]);
const EDIT_METHODS = new Set(["editMessageText", "editMessageReplyMarkup", "editMessageCaption"]);
const BOUNDS = [50, 100, 200, 300, 400, 600, 800, 1000, 1200, 1500, 2000, 3000, 5000, 8000, 15000, 30000, 60000, Infinity];
const CONTEXT = Symbol("telegram panel timing context");

// Only fixed labels leave this module. Callback suffixes, command arguments,
// account identifiers, message payloads and error descriptions are never logged.
export function panelTimingOperation(ctx) {
	if (ctx.chat?.type !== "private" || !Number.isSafeInteger(ctx.chat.id) || ctx.chat.id <= 0
		|| ctx.chat.id !== ctx.from?.id || ctx.from?.is_bot) return;
	const data = ctx.callbackQuery?.data;
	if (typeof data === "string") {
		if (["balance:claim", "rewards:daily", "rewards:invite", "back:main", "membership:recheck"].includes(data)) return data;
		if (/^model:(?:home|status(?::refresh)?|page|effort)(?::|$)/.test(data)) return "model:navigation";
		if (data === "lang:home") return "lang:navigation";
		if (/^lang:set:/.test(data)) return "lang:selection";
		if (/^model:pick:/.test(data)) return "model:selection";
		const topupPolicy = topupCallbackPolicy(data);
		if (topupPolicy) return topupPolicy.operation;
		// Keep fixed labels for legacy/malformed callbacks too; these are only
		// diagnostics and do not make them eligible for preflight or early ACK.
		if (/^topup:(?:home|usdt|orders|check|buy)(?::|$)/.test(data)) return "topup:navigation";
		if (/^topup:cancel:/.test(data)) return "topup:cancel";
		if (/^admin:(?:home|page|user|search|results|balances)(?::|$)/.test(data)) return "admin:navigation";
		if (/^admin:broadcast(?::|$)/.test(data)) return "admin:broadcast";
		if (/^admin:upstream(?::|$)/.test(data)) return "admin:upstream";
		if (/^admin:(?:add|deduct|message|ban|unban|confirm|cancel)(?::|$)/.test(data)) return "admin:management";
		if (/^conversation:(?:clear|new)$/.test(data)) return "conversation:open";
		if (/^conversation:reset:confirm:[A-Za-z0-9_-]{16}$/.test(data)) return "conversation:confirm";
		if (/^conversation:reset:cancel:[A-Za-z0-9_-]{16}$/.test(data)) return "conversation:cancel";
		if (/^conversation:(?:clear|new|reset)(?::|$)/.test(data)) return "conversation:navigation";
		return "callback:unknown";
	}
	const command = /^\/(start|admin|clear|new|help|whoami|stop|cancel|lang|language)(?:@\w+)?(?:\s|$)/i.exec(ctx.message?.text || "")?.[1]?.toLowerCase();
	return command === "start" ? "start" : command === "admin" ? "admin:navigation"
		: command === "stop" ? "task:control" : command === "cancel" ? "admin:management"
		: command === "lang" || command === "language" ? "lang:navigation"
		: command === "help" || command === "whoami" ? "information:navigation"
		: command ? "conversation:open" : undefined;
}

function distribution() { return { count: 0, total: 0, max: 0, within1200: 0, buckets: Array(BOUNDS.length).fill(0) }; }
function add(row, elapsed) {
	const ms = Math.max(0, elapsed);
	row.count++; row.total += ms; row.max = Math.max(row.max, ms);
	if (ms <= 1200) row.within1200++;
	row.buckets[BOUNDS.findIndex((bound) => ms <= bound)]++;
}
function summary(row) {
	const percentile = (fraction) => {
		if (!row.count) return null;
		let seen = 0;
		for (let i = 0; i < BOUNDS.length; i++) {
			seen += row.buckets[i];
			if (seen >= Math.ceil(row.count * fraction)) return Math.round(Math.min(row.max, BOUNDS[i]));
		}
	};
	return { count: row.count, meanMs: row.count ? Math.round(row.total / row.count) : null,
		p50UpperMs: percentile(.5), p95UpperMs: percentile(.95), maxMs: row.count ? Math.round(row.max) : null,
		within1200: row.within1200, over1200: row.count - row.within1200, buckets: [...row.buckets] };
}
function operationRow(operation, role, detail) {
	return { operation, ...(role === undefined ? {} : { role }), ...(detail === undefined ? {} : { detail }), started: 0, completed: 0, noVisibleUpdate: 0, noPanelEdit: 0, noStartPanel: 0, expired: 0, overflow: 0,
		visible: distribution(), visibleApi: distribution(), acknowledgement: distribution(), unchanged: distribution(),
		preAcknowledgement: distribution(), acknowledgementApi: distribution(), firstFeedback: distribution(),
		acknowledgementAttempts: 0, duplicateAcknowledgementAttempts: 0, firstFeedbackKinds: {},
		panelEdit: distribution(), panelEditApi: distribution(), preEdit: distribution(), panelEditUnchanged: distribution(),
		startPanel: distribution(), startPanelApi: distribution(), preStartPanel: distribution(),
		authorization: distribution(), afterAuthorization: distribution(), startAuthorization: distribution(), afterStartAuthorization: distribution(),
		ingressToVisible: distribution(), ingressToPanelEdit: distribution(), ingressToStartPanel: distribution(),
		visibleMethods: {}, failedVisibleApis: 0, failedAcknowledgements: 0, rateLimitedApis: 0 };
}
function isMainPanelMarkup(markup) {
	// Structural callback names identify the real /start menu; no text is read.
	if (!Array.isArray(markup?.inline_keyboard)) return false;
	const names = new Set();
	for (const row of markup.inline_keyboard.slice(0, 20)) if (Array.isArray(row)) {
		for (const button of row.slice(0, 10)) if (button?.callback_data === "balance:claim" || button?.callback_data === "conversation:clear") names.add(button.callback_data);
	}
	return names.size === 2;
}
function unchanged(error) {
	return Number(error?.response?.error_code ?? error?.error_code ?? error?.status) === 400
		&& /message is not modified/i.test(String(error?.description ?? error?.response?.description ?? ""));
}

export function createTelegramPanelTiming({ clock = () => performance.now(), intervalMs = 30000,
	maxActive = 4096, spanLifetimeMs = 60000, setTimer = setInterval, clearTimer = clearInterval, roleForContext,
	write = (row) => console.log("telegram panel response window", JSON.stringify(row)) } = {}) {
	if (!Number.isSafeInteger(intervalMs) || intervalMs < 1000 || !Number.isSafeInteger(maxActive) || maxActive < 1
		|| !Number.isSafeInteger(spanLifetimeMs) || spanLifetimeMs < 1000) throw new TypeError("Invalid panel timing bounds");
	if (roleForContext !== undefined && typeof roleForContext !== "function") throw new TypeError("Panel role classifier must be a function");
	const storage = new AsyncLocalStorage();
	const installed = new WeakSet();
	const active = new Set();
	let rows = new Map();
	let routes = new Map();
	let windowStarted = clock();
	let closed = false;
	const rowFor = (operation, role, detail) => {
		const map = detail === undefined ? rows : routes;
		const key = (role || "") + "\0" + operation + "\0" + (detail || "");
		let row = map.get(key);
		if (!row) map.set(key, row = operationRow(operation, role, detail));
		return row;
	};
	const observe = (span, action) => {
		action(rowFor(span.operation, span.role));
		action(rowFor(span.operation, span.role, span.detail));
	};
	function finishIfSettled(span) {
		if (!span || span.closed || !span.routeFinished || span.pending) return;
		span.closed = true; active.delete(span);
		observe(span, (row) => {
			row.completed++;
			if (!span.visible) row.noVisibleUpdate++;
			if (span.callbackId !== undefined && !span.panelEdit) row.noPanelEdit++;
			if (span.operation === "start" && !span.startPanel) row.noStartPanel++;
		});
	}
	function beginApi(method, payload) {
		const span = storage.getStore();
		if (closed || !span || span.closed || span.routeFinished || clock() - span.receivedAt > spanLifetimeMs) return;
		const ack = method === "answerCallbackQuery" && span.callbackId !== undefined && payload?.callback_query_id === span.callbackId;
		const visible = VISIBLE_METHODS.has(method) && String(payload?.chat_id) === span.chatId;
		if (!ack && !visible) return;
		const panelEdit = visible && span.authorized && EDIT_METHODS.has(method) && span.messageId !== undefined && payload?.message_id === span.messageId;
		const startPanel = visible && span.operation === "start" && (method === "sendMessage" || method === "editMessageText") && isMainPanelMarkup(payload?.reply_markup);
		if (ack) {
			span.acknowledgementAttempts = (span.acknowledgementAttempts || 0) + 1;
			observe(span, row => {
				row.acknowledgementAttempts++;
				if (span.acknowledgementAttempts > 1) row.duplicateAcknowledgementAttempts++;
			});
		}
		// Keep only fixed kinds; never retain callback text or alert contents.
		const feedbackKind = !ack ? "visible_update" : payload?.show_alert === true ? "callback_alert"
			: typeof payload?.text === "string" && payload.text.length ? "callback_notice" : "callback_empty";
		span.pending++;
		return { span, method, ack, panelEdit, startPanel, feedbackKind, started: clock() };
	}
	function endApi(measurement, error) {
		if (!measurement) return;
		const { span, method, ack, panelEdit, startPanel, feedbackKind, started } = measurement;
		span.pending--;
		if (!closed && !span.closed) {
			const at = clock();
			const elapsed = at - span.receivedAt;
			// The first completed ACK can dismiss a spinner, but is not proof of a
			// refreshed panel. Existing visible/panelEdit distributions stay separate.
			if (!error && !span.feedback) {
				span.feedback = true;
				observe(span, row => {
					add(row.firstFeedback, elapsed);
					row.firstFeedbackKinds[feedbackKind] = (row.firstFeedbackKinds[feedbackKind] || 0) + 1;
				});
			}
			if (error) {
				if (!ack && unchanged(error)) {
					if (!span.unchanged) { span.unchanged = true; observe(span, row => add(row.unchanged, elapsed)); }
					if (panelEdit && !span.panelEditUnchanged) { span.panelEditUnchanged = true; observe(span, row => add(row.panelEditUnchanged, elapsed)); }
				} else observe(span, row => {
					row[ack ? "failedAcknowledgements" : "failedVisibleApis"]++;
					if (Number(error?.response?.error_code ?? error?.error_code ?? error?.status) === 429) row.rateLimitedApis++;
				});
			} else if (ack) {
				if (!span.acknowledged) {
					span.acknowledged = true;
					observe(span, row => {
						add(row.acknowledgement, elapsed);
						add(row.preAcknowledgement, started - span.receivedAt);
						add(row.acknowledgementApi, at - started);
					});
				}
			} else {
				if (!span.visible) {
					span.visible = true;
					observe(span, row => {
						add(row.visible, elapsed); add(row.visibleApi, at - started);
						if (span.batchAt !== undefined) add(row.ingressToVisible, at - span.batchAt);
						row.visibleMethods[method] = (row.visibleMethods[method] || 0) + 1;
					});
				}
				if (panelEdit && !span.panelEdit) {
					span.panelEdit = true;
					observe(span, row => {
						add(row.panelEdit, elapsed); add(row.panelEditApi, at - started); add(row.preEdit, started - span.receivedAt);
						add(row.authorization, span.authorizedAt - span.receivedAt); add(row.afterAuthorization, started - span.authorizedAt);
						if (span.batchAt !== undefined) add(row.ingressToPanelEdit, at - span.batchAt);
					});
				}
				if (startPanel && !span.startPanel) {
					span.startPanel = true;
					observe(span, row => {
						add(row.startPanel, elapsed); add(row.startPanelApi, at - started); add(row.preStartPanel, started - span.receivedAt);
						if (span.authorizedAt !== undefined) {
							add(row.startAuthorization, span.authorizedAt - span.receivedAt); add(row.afterStartAuthorization, started - span.authorizedAt);
						}
						if (span.batchAt !== undefined) add(row.ingressToStartPanel, at - span.batchAt);
					});
				}
			}
		}
		finishIfSettled(span);
	}
	function install(telegram) {
		if (!telegram || installed.has(telegram) || typeof telegram.callApi !== "function") return;
		const original = telegram.callApi;
		telegram.callApi = async function (...args) {
			let measurement;
			try { measurement = beginApi(args[0], args[1]); } catch { /* Observation must not block requests. */ }
			try {
				const result = await original.apply(this, args);
				try { endApi(measurement); } catch { /* Observation must not affect results. */ }
				return result;
			} catch (error) {
				try { endApi(measurement, error); } catch { /* Preserve the original failure. */ }
				throw error;
			}
		};
		installed.add(telegram);
	}
	function receive(ctx, next) {
		let span;
		try {
			const operation = panelTimingOperation(ctx);
			if (!closed && operation) {
				// Capture only a fixed role once; role changes cannot split this span.
				const role = roleForContext?.(ctx);
				if (roleForContext && role !== "admin" && role !== "ordinary") throw new TypeError("Invalid panel role");
				install(ctx.telegram);
				const detail = panelTimingDetail(ctx) || "callback:unknown";
				const tracked = [rowFor(operation, role), rowFor(operation, role, detail)];
				for (const row of tracked) row.started++;
				if (active.size >= maxActive) { for (const row of tracked) row.overflow++; }
				else {
					const at = clock();
					span = { operation, role, detail, receivedAt: Number.isFinite(ctx.state?.receivedAt) ? ctx.state.receivedAt : at,
						chatId: String(ctx.chat.id), callbackId: ctx.callbackQuery?.id,
						messageId: Number.isSafeInteger(ctx.callbackQuery?.message?.message_id) ? ctx.callbackQuery.message.message_id : undefined,
						pending: 0, routeFinished: false, closed: false };
					const batchAt = ctx[PANEL_INGRESS];
					if (Number.isFinite(batchAt) && batchAt >= 0 && batchAt <= span.receivedAt) span.batchAt = batchAt;
					delete ctx[PANEL_INGRESS];
					active.add(span); ctx[CONTEXT] = span;
				}
			}
		} catch { /* Even malformed updates must preserve the original middleware path. */ }
		return storage.run(span, next);
	}
	async function complete(ctx, next) {
		try { return await next(); }
		finally {
			try { const span = ctx[CONTEXT]; if (span) { span.routeFinished = true; finishIfSettled(span); } }
			catch { /* Observation must not change update completion. */ }
		}
	}
	function flush() {
		try {
			const at = clock();
			for (const span of active) if (at - span.receivedAt >= spanLifetimeMs) {
				span.closed = true; active.delete(span); observe(span, row => row.expired++);
			}
			const summarizeRows = (source) => [...source.values()].sort((a, b) => a.operation.localeCompare(b.operation) || (a.role || "").localeCompare(b.role || "")).map((row) => ({
				...row, visible: summary(row.visible), visibleApi: summary(row.visibleApi),
				acknowledgement: summary(row.acknowledgement), unchanged: summary(row.unchanged),
				preAcknowledgement: summary(row.preAcknowledgement), acknowledgementApi: summary(row.acknowledgementApi),
				firstFeedback: summary(row.firstFeedback),
				panelEdit: summary(row.panelEdit), panelEditApi: summary(row.panelEditApi), preEdit: summary(row.preEdit),
				panelEditUnchanged: summary(row.panelEditUnchanged), startPanel: summary(row.startPanel),
				startPanelApi: summary(row.startPanelApi), preStartPanel: summary(row.preStartPanel),
				authorization: summary(row.authorization), afterAuthorization: summary(row.afterAuthorization),
				startAuthorization: summary(row.startAuthorization), afterStartAuthorization: summary(row.afterStartAuthorization),
				ingressToVisible: summary(row.ingressToVisible), ingressToPanelEdit: summary(row.ingressToPanelEdit), ingressToStartPanel: summary(row.ingressToStartPanel),
			}));
			const operations = summarizeRows(rows);
			const details = summarizeRows(routes);
			rows = new Map(); routes = new Map();
			const output = { schemaVersion: 2, windowMs: Math.round(Math.max(0, at - windowStarted)), active: active.size,
				bucketUpperMs: BOUNDS.map((bound) => Number.isFinite(bound) ? bound : null), operations, routes: details };
			windowStarted = at;
			if (operations.length) write(output);
			return output;
		} catch { /* Logging must never affect panel traffic. */ }
	}
	const timer = setTimer(flush, intervalMs); timer?.unref?.();
	return { install, receive, complete, flush, markAuthorized(ctx) {
		try {
			const span = ctx[CONTEXT];
			if (span && !span.closed && !span.authorized) { span.authorized = true; span.authorizedAt = clock(); }
		} catch {}
	}, close() {
		if (closed) return; clearTimer(timer); flush(); closed = true;
		for (const span of active) span.closed = true;
		active.clear(); rows.clear(); routes.clear(); storage.disable();
	} };
}
