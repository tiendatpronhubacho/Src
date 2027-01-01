import { isOwnBotCallback } from "./admin-auth.js";
import { topupCallbackPolicy } from "./panel-callbacks.js";
import { panelEditProof } from "./panel-edit-proof.js";
import { panelTimingDetail } from "./panel-operations.js";
import { createCallbackReceipts } from "./callback-receipts.js";
import { createPanelRefreshCoalescer } from "./panel-refresh-coalescer.js";
import { extractTelegramRetryAfterMs } from "./telegram-chat-flood.js";

const MAIN_NAVIGATION = new Set(["back:main", "balance:claim", "rewards:invite", "tools:home", "tools:draw_tip", "mode:home", "slot:home", "sched:home", "mem:home", "lang:home"]);
const EXTRA_NAVIGATION = /^files:(?:(?:page|refresh):\d{1,3}|del:[a-f0-9]{14})$/;
const MODEL_NAVIGATION = /^model:(?:home|status(?::refresh)?|effort|page:\d{1,4})$/;
const PANEL_MUTATION = /^(?:model:(?:pick:[a-f0-9]{20}|effort:pick:[a-z][a-z0-9_-]{0,31})|mode:pick:(?:default|fast|research|writer|coder)|lang:set:[a-z]{2}(?:-[A-Z]{2})?|slot:switch:[1-5]|files:delok:[a-f0-9]{14}|sched:del:[a-f0-9]{10}|mem:(?:clear|del:[a-f0-9]{8}))$/;
const MODEL_VERIFY_MUTATION = /^model:(?:pick:[a-f0-9]{20}|effort:pick:[a-z][a-z0-9_-]{0,31})$/;

export function isNotModifiedPanelError(error) {
	const description = String(error?.response?.description ?? error?.description ?? error?.message ?? "");
	return /message is not modified/i.test(description);
}

export function isUneditablePanelError(error) {
	const code = Number(error?.response?.error_code ?? error?.error_code ?? error?.code);
	if (code !== 400) return false;
	const description = String(error?.response?.description ?? error?.description ?? error?.message ?? "");
	return /(?:message to edit not found|message can't be edited|there is no text in the message to edit|message_id_invalid|message_id is not specified)/i.test(description);
}
const explicitDisplays = new WeakMap();
const navigationCurrent = new WeakMap();
const stillCurrent = () => true;

// Admin routes run before afterAuthorization and maintain their own flow
// generations. A superseded navigation must not invalidate a newer flow when
// its slower authorization finally completes.
export function isPanelNavigationCurrent(ctx) {
	return navigationCurrent.get(ctx)?.() ?? true;
}

// A failed display must offer a new authorized entry, without resending private
// account data after a possibly lengthy failed edit or a revoked generation.
export async function replyPanelRetry(ctx, reason = "unavailable") {
	if (!isOwnBotCallback(ctx) || !isPanelNavigationCurrent(ctx) || ctx.state?.panelRetryShown) return false;
	const text = reason === "expired"
		? "这条面板消息已无法更新，请点击下面按钮重新打开。"
		: reason === "state-changed" ? "操作期间会话或权限状态已变化，请重新打开面板。"
		: "面板暂时未能更新，请稍后重新打开查看。";
	ctx.state ||= {};
	ctx.state.panelRetryShown = true;
	ctx.state.panelRetryReason = reason;
	await ctx.reply(text, { reply_markup: { inline_keyboard: [[{ text: "重新打开面板", callback_data: "back:main" }]] } });
	return true;
}

export function orderedPanelDisplay(ctx, display, supersededReceipt) {
	const schedule = explicitDisplays.get(ctx);
	return schedule ? schedule(display, supersededReceipt) : display(stillCurrent);
}

function callbackPolicy(ctx) {
	if (!isOwnBotCallback(ctx)) return;
	const data = ctx.callbackQuery.data;
	if (typeof data !== "string") return;
	const topup = topupCallbackPolicy(data);
	if (MAIN_NAVIGATION.has(data) || MODEL_NAVIGATION.test(data) || EXTRA_NAVIGATION.test(data) || topup?.allowCached) return "ordinary";
	if (topup?.operation === "topup:create") return "new-order";
	// A mutation is always dispatched after authorization; only its panel edit can go stale.
	if (data === "rewards:daily" || PANEL_MUTATION.test(data) || topup) return "invalidate";
	// Admin routes keep their own final role and generation checks inside the display callback.
	if (data.startsWith("admin:") && panelTimingDetail(ctx)?.startsWith("admin:")) return "administrator";
}

// Install immediately after the detached update dispatcher, before the first
// asynchronous authorization step. This observes arrival order without making
// users or independent messages wait for another route's business work.
export function createPanelNavigationGuard({ maxActivePanels = 8192,
	isConversationCurrent = () => true, coalesceRefreshes = true,
	maxTransient429RetryMs = 3000, sleep } = {}) {
	if (!Number.isSafeInteger(maxActivePanels) || maxActivePanels < 1) throw new TypeError("Invalid panel navigation capacity");
	const current = new Map();
	const ordinary = new WeakMap();
	const resultPanels = new WeakMap();
	const callbackReceipts = createCallbackReceipts();
	const refreshes = createPanelRefreshCoalescer({ maxPending: maxActivePanels,
		isCurrent: isConversationCurrent });
	let skippedRoutes = 0;
	let closed = false;
	let suppressedEdits = 0;
	let overflow = 0;

	function wake(panel) {
		const change = panel.change;
		panel.change = undefined;
		change?.resolve();
	}

	function release(key, panel) {
		if (!panel.handlers && !panel.renders && current.get(key) === panel) current.delete(key);
	}

	async function waitForRetry(panel, latest, delayMs) {
		if (!latest()) return false;
		if (typeof sleep === "function") {
			await sleep(delayMs);
			return latest();
		}
		panel.change ??= Promise.withResolvers();
		const wakePromise = panel.change.promise;
		let timer;
		try {
			await Promise.race([
				wakePromise,
				new Promise((resolve) => { timer = setTimeout(resolve, delayMs); timer.unref?.(); }),
			]);
		} finally { clearTimeout(timer); }
		return latest();
	}

	function writer(ctx, key, panel, latest) {
		return async function (display, supersededReceipt) {
			panel.renders++;
			let retried429 = false;
			try {
				for (;;) {
					for (;;) {
						if (!latest()) {
							suppressedEdits++;
							ctx.state ||= {};
							ctx.state.panelNavigationSuppressed = true;
							return !closed && supersededReceipt ? supersededReceipt() : true;
						}
						if (!panel.writing) break;
						// A newer click also wakes the superseded waiter immediately.
						panel.change ??= Promise.withResolvers();
						await panel.change.promise;
					}
					panel.writing = true;
					let ownsWrite = true;
					try { return await display(latest); }
					catch (error) {
						const retryMs = maxTransient429RetryMs > 0 ? extractTelegramRetryAfterMs(error) : 0;
						if (retried429 || retryMs <= 0 || retryMs > maxTransient429RetryMs || !latest()) throw error;
						retried429 = true;
						ownsWrite = false;
						panel.writing = false;
						wake(panel);
						const stillCurrent = await waitForRetry(panel, latest, retryMs + 100);
						if (!stillCurrent) {
							suppressedEdits++;
							ctx.state ||= {};
							ctx.state.panelNavigationSuppressed = true;
							return !closed && supersededReceipt ? supersededReceipt() : true;
						}
						continue;
					}
					finally {
						if (ownsWrite) { panel.writing = false; wake(panel); }
					}
				}
			} finally {
				panel.renders--;
				release(key, panel);
			}
		};
	}

	function guardEdit(ctx, schedule) {
		const edit = ctx.editMessageText;
		ctx.editMessageText = function (...args) {
			return schedule(() => Reflect.apply(edit, this, args));
		};
	}

	function middleware(ctx, next) {
		// Observe exact duplicate deliveries before they can replace the latest
		// panel generation. Includes owned callbacks outside navigation routes.
		if (!coalesceRefreshes) return callbackReceipts.run(ctx, () => navigate(ctx, next));
		return callbackReceipts.run(ctx, () => refreshes.run(ctx, () => navigate(ctx, next)));
	}
	async function navigate(ctx, next) {
		const policy = callbackPolicy(ctx);
		if (closed || !policy) return next();
		const key = `${ctx.botInfo.id}:${ctx.from.id}:${ctx.chat.id}:${ctx.callbackQuery.message.message_id}`;
		if (!current.has(key) && current.size >= maxActivePanels) { overflow++; return next(); }
		const panel = current.get(key) ?? { handlers: 0, renders: 0, writing: false };
		current.set(key, panel);
		const generation = {};
		panel.latest = generation;
		panel.handlers++;
		wake(panel);
		const latest = () => !closed && current.get(key) === panel && panel.latest === generation;
		navigationCurrent.set(ctx, latest);
		const schedule = writer(ctx, key, panel, latest);
		if (policy === "ordinary") {
			ordinary.set(ctx, latest);
			guardEdit(ctx, schedule);
		} else if (policy === "administrator" || policy === "new-order") {
			// These routes submit their own late authorization check or required order receipt.
			explicitDisplays.set(ctx, schedule);
		} else {
			// Only the display is supersedable. The authorized mutation and its independent receipt run.
			resultPanels.set(ctx, { install: () => guardEdit(ctx, schedule),
				verify: ctx.callbackQuery.data === "rewards:daily" || MODEL_VERIFY_MUTATION.test(ctx.callbackQuery.data) });
		}
		try { return await next(); }
		finally {
			navigationCurrent.delete(ctx);
			ordinary.delete(ctx);
			resultPanels.delete(ctx);
			explicitDisplays.delete(ctx);
			if (ctx.telegram) panelEditProof.revoke(ctx.telegram);
			panel.handlers--;
			release(key, panel);
		}
	}
	function afterAuthorization(ctx, next) {
		const latest = ordinary.get(ctx);
		// Obsolete main/rewards navigation would only read an account or ensure
		// an invite link before its edit was suppressed below. Skip that work at
		// the same boundary as model/topup navigation, after all access checks.
		// Mutation handlers are never ordinary and retain their side effects.
		if (latest && !latest() && (MAIN_NAVIGATION.has(ctx.callbackQuery.data)
			|| ctx.callbackQuery.data === "topup:orders" || ctx.callbackQuery.data === "topup:okpay:orders"
			|| EXTRA_NAVIGATION.test(ctx.callbackQuery.data)
			|| /^(?:model:(?:home|effort|page:\d{1,4})|topup:(?:home|usdt|cny|choose|okpay|(?:tier|buy|okpay:buy):(?:\d{1,2}|unl10|unl13)))$/.test(ctx.callbackQuery.data))) { skippedRoutes++; return; }
		const result = resultPanels.get(ctx);
		result?.install();
		if ((latest || result?.verify) && ctx.telegram) {
			panelEditProof.authorize(ctx.telegram, ctx.callbackQuery.message, Boolean(latest), ctx.from.id, ctx.botInfo?.id);
		}
		return next();
	}

	function close() { closed = true; refreshes.close(); callbackReceipts.close(); for (const panel of current.values()) wake(panel); current.clear(); }
	function metrics() { return { activePanels: current.size, suppressedEdits, skippedRoutes, avoidedEdits: panelEditProof.count(), joinedEdits: panelEditProof.joinedCount(), overflow,
		callbackReceipts: callbackReceipts.metrics(), refreshes: refreshes.metrics() }; }
	return { middleware, afterAuthorization, close, metrics };
}
