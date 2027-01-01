import { randomBytes } from "node:crypto";
import { conversationResetUserFacingError } from "./conversation-reset-errors.js";
import { resolveUserLang, getLangPack } from "./i18n.js";

const SUCCESS_TEXT = "已清除全部对话和工作区文件，将自动以“女儿”开始新对话。";
const FAILURE_TEXT = "清除对话未完成，请稍后重试。";
const EXPIRED_TEXT = "确认已失效，请重新操作。";
const CANCEL_TEXT = "已取消，原有对话保持不变。";

// Install after private-chat authorization and membership verification.
export function installConversationResetRoutes(bot, {
	clearConversation, onError = () => {}, getConversationRevision = () => undefined,
	getChatFloodRemainingMs = () => 0, buildFloodAlertText = (ms) => `Telegram 冷却中（约 ${Math.ceil(ms / 1000)} 秒），请稍后再试。`,
	userProfiles = null, now = Date.now, confirmationTtlMs = 5 * 60_000, sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
}) {
	const pending = new Map();

	function scope(ctx) {
		if (ctx.chat?.type !== "private" || ctx.from?.id === undefined || String(ctx.chat.id) !== String(ctx.from.id)) return;
		const userId = String(ctx.from.id);
		return { userId, chatId: String(ctx.chat.id), key: userId + ":" + ctx.chat.id };
	}

	function replyQuietly(ctx, text) {
		return Promise.resolve().then(() => ctx.reply(text)).catch(() => {});
	}

	function answerQuietly(ctx, text) {
		return Promise.resolve().then(() => ctx.answerCbQuery(text)).catch(() => {});
	}

	async function closeConfirmation(ctx, text, { retryShort429 = false } = {}) {
		for (let attempt = 0; attempt < 2; attempt++) {
			try {
				await ctx.editMessageText(text, { reply_markup: { inline_keyboard: [] } });
				return true;
			} catch (error) {
				if (error?.response?.error_code === 400
					&& typeof error.response.description === "string"
					&& /^Bad Request: message is not modified(?:\b|:)/i.test(error.response.description)) {
					return true;
				}
				const retrySec = Number(error?.response?.parameters?.retry_after || 0);
				if (error?.response?.error_code === 429) {
					if (retryShort429 && attempt === 0 && retrySec > 0 && retrySec <= 30) {
						await sleep(retrySec * 1000 + 250);
						continue;
					}
					if (retrySec > 15) return "flood";
				}
				return false;
			}
		}
		return false;
	}

	function recordFailure(error, userId) {
		try { void Promise.resolve(onError(error, userId)).catch(() => {}); }
		catch { /* Reporting failures must not expose reset errors to users. */ }
	}

	function reportFailure(ctx, error, userId) {
		recordFailure(error, userId);
		return replyQuietly(ctx, FAILURE_TEXT);
	}

	function beginClear(ctx, userId) {
		let resetting;
		// Only a validated, one-time confirmation may invalidate work, before yielding.
		try { resetting = clearConversation(userId, ctx); }
		catch (error) { resetting = Promise.reject(error); }
		let settled = false;
		const outcome = Promise.resolve(resetting).then(
			() => { settled = true; return SUCCESS_TEXT; },
			(error) => {
				settled = true;
				recordFailure(error, userId);
				return conversationResetUserFacingError(error, true) || FAILURE_TEXT;
			},
		);
		// An already-settled reset needs only its terminal edit. Give that
		// outcome one microtask before issuing progress; slow cleanup still
		// starts progress immediately, without adding a timer or awaiting ACK.
		const progress = Promise.resolve().then(() => settled ? undefined : closeConfirmation(ctx, "正在清除对话…"));
		async function complete(text) {
			// Update the original confirmation once. Wait for its progress edit so
			// a late Telegram response cannot replace the terminal status.
			await progress;
			const res = await closeConfirmation(ctx, text, { retryShort429: true });
			if (res === false && getChatFloodRemainingMs(ctx.chat?.id) <= 15_000) await replyQuietly(ctx, text);
		}
		void outcome.then(complete).catch(() => {});
		return progress;
	}

	async function requestConfirmation(ctx, action) {
		const actor = scope(ctx);
		if (!actor) return;
		// Bound pending state, and supersede earlier prompts before sending a new one.
		for (const [key, value] of pending) if (value.expiresAt <= now()) pending.delete(key);
		const record = { ...actor, nonce: randomBytes(12).toString("base64url"), expiresAt: now() + confirmationTtlMs };
		try { record.revision = getConversationRevision(actor.userId); }
		catch (error) { return reportFailure(ctx, error, actor.userId); }
		pending.set(actor.key, record);
		const lang = await resolveUserLang(userProfiles, actor.userId);
		const p = getLangPack(lang);
		const text = lang === "zh"
			? (action === "new"
				? "确认开启新对话吗？确认后会停止当前任务、删除你的全部历史对话和 /user/workspace 中的所有文件，并自动以“女儿”开始新对话；取消则保持现状。"
				: "确认清除全部对话和工作区文件吗？确认后会停止当前任务、删除你的全部历史对话及 /user/workspace 中的所有文件，并自动以“女儿”开始新对话；取消则保持现状。")
			: p.resetConfirmTitle;
		try {
			const message = await ctx.reply(text, { reply_markup: { inline_keyboard: [[
				{ text: lang === "zh" ? "确认" : p.btnResetConfirm, callback_data: "conversation:reset:confirm:" + record.nonce },
				{ text: lang === "zh" ? "取消" : p.btnResetCancel, callback_data: "conversation:reset:cancel:" + record.nonce },
			]] } });
			if (pending.get(actor.key) === record) record.messageId = message.message_id;
		} catch {
			if (pending.get(actor.key) === record) pending.delete(actor.key);
		}
	}

	for (const action of ["clear", "new"]) {
		bot.action("conversation:" + action, (ctx) => {
			const floodRem = getChatFloodRemainingMs(ctx.chat?.id);
			if (floodRem > 15_000) {
				return Promise.resolve().then(() => ctx.answerCbQuery(buildFloodAlertText(floodRem), { show_alert: true })).catch(() => {});
			}
			return Promise.allSettled([
				requestConfirmation(ctx, action), answerQuietly(ctx, "请在聊天中确认。"),
			]);
		});
		bot.command(action, (ctx) => {
			if (getChatFloodRemainingMs(ctx.chat?.id) > 15_000) return;
			return requestConfirmation(ctx, action);
		});
	}

	bot.action(/^conversation:reset:(confirm|cancel):([A-Za-z0-9_-]{16})$/, (ctx) => {
		const actor = scope(ctx);
		const record = actor && pending.get(actor.key);
		const [, action, nonce] = ctx.match;
		if (!record || record.nonce !== nonce || record.chatId !== actor.chatId
			|| record.messageId === undefined || record.messageId !== ctx.callbackQuery?.message?.message_id) {
			return answerQuietly(ctx, EXPIRED_TEXT);
		}
		let validRevision = false;
		try { validRevision = record.revision === getConversationRevision(actor.userId); } catch {}
		// Consume synchronously before Telegram awaits to prevent duplicate or racing resets.
		pending.delete(actor.key);
		if (record.expiresAt <= now() || !validRevision) return Promise.allSettled([
			answerQuietly(ctx, EXPIRED_TEXT), closeConfirmation(ctx, EXPIRED_TEXT),
		]);
		if (action === "cancel") return Promise.allSettled([
			answerQuietly(ctx, "已取消"), closeConfirmation(ctx, CANCEL_TEXT),
		]);
		const floodRem = getChatFloodRemainingMs(ctx.chat?.id);
		if (floodRem > 15_000) {
			return Promise.resolve().then(() => ctx.answerCbQuery(buildFloodAlertText(floodRem), { show_alert: true })).catch(() => {});
		}
		const progress = beginClear(ctx, actor.userId);
		return Promise.allSettled([
			answerQuietly(ctx, "正在清除对话…"), progress,
		]);
	});
}
