import { isOwnBotCallback, isPrivateActor, synchronousAdminRole } from "./admin-auth.js";

function ownTextAnswer(ctx) {
	const message = ctx.update?.message;
	if (!message || typeof message.text !== "string" || message.text.trim().startsWith("/")) return false;
	return !["forward_origin", "forward_from", "forward_from_chat", "forward_date", "forward_sender_name", "forward_signature", "via_bot"]
		.some((field) => message[field] !== undefined);
}

const OP_SYMBOLS = { "+": "+", "-": "-", "*": "×" };

function questionText(result) {
	const symbol = OP_SYMBOLS[result.question.op] || "+";
	return `请先完成人机验证：\n\n${result.question.left} ${symbol} ${result.question.right} = ?\n\n请直接发送数字答案。剩余 ${result.attemptsRemaining} 次机会；连续答错 3 次将冻结 5 分钟。`;
}

export function createHumanVerificationGate({ store, onVerified, now = Date.now, onError = () => {}, isAdmin }) {
	if (!store || typeof onVerified !== "function") throw new TypeError("Human verification requires a store and completion handler");
	const pending = new Map();
	function serial(userId, action) {
		const previous = pending.get(userId) || Promise.resolve();
		const operation = previous.catch(() => {}).then(action);
		pending.set(userId, operation);
		void operation.finally(() => { if (pending.get(userId) === operation) pending.delete(userId); }).catch(() => {});
		return operation;
	}

	async function middleware(ctx, next) {
		if (ctx.chat?.type !== "private" && !ctx.callbackQuery) return next();
		if (!isPrivateActor(ctx) || (!ctx.update?.message && !ctx.callbackQuery)) return;
		const userId = String(ctx.from.id);
		if (typeof isAdmin === "function" && synchronousAdminRole(isAdmin, userId) === true) return next();
		let allowed;
		try {
			allowed = await serial(userId, async () => {
				const current = await store.inspect(userId);
				const updateId = ctx.update?.update_id;
				if (!Number.isSafeInteger(updateId) || updateId < 0) return false;
				// The successful answer must remain consumed even if Telegram replays it after restart.
				if (current.status === "verified") {
					// Update IDs belong to a bot, so a replacement bot may start below the
					// stored verification answer. Its own private button is not that answer
					// replay; downstream membership, access and transaction checks still run.
					if (isOwnBotCallback(ctx)) return true;
					const verifiedTime = Date.parse(current.verifiedAt);
					const messageDate = ctx.update?.message?.date;
					// Telegram may randomize update IDs after a week without updates.
					const newerMessage = Number.isSafeInteger(messageDate) && messageDate > Math.floor(verifiedTime / 1000);
					return current.lastUpdateId === null || updateId > current.lastUpdateId || newerMessage || now() - verifiedTime > 7 * 86400000;
				}
				// Dismissing a spinner is independent of the durable challenge and
				// its visible reply. A slow ACK must not hold this user's gate lock.
				if (ctx.callbackQuery) void Promise.resolve(ctx.state?.panelCallbackAcknowledgement || ctx.answerCbQuery()).catch(() => {});
				const metadata = { updateId, messageDate: ctx.update?.message?.date };
				const result = ownTextAnswer(ctx)
					? await store.answer(userId, ctx.update.message.text, metadata)
					: await store.challenge(userId, metadata);
				if (result.duplicate) return false;
				if (result.status === "verified") {
					// Verification is already durable. A failed confirmation message
					// must not skip membership checks and pending referral rewards.
					const confirmation = (async () => {
						try { await ctx.reply("验证通过，以后无需再次验证。"); }
						catch (error) { try { await onError(error, userId); } catch {} }
					})();
					// Authorization can overlap the notice; its visible menu waits for
					// this barrier so Telegram messages retain their original order.
					try { await onVerified(ctx, { beforeVisible: confirmation }); }
					finally { await confirmation; }
				} else if (result.status === "locked") {
					const seconds = Math.max(1, Math.ceil((result.lockedUntil - now()) / 1000));
					await ctx.reply(`答错已达 3 次，暂时冻结。请在 ${seconds} 秒后再发送消息，重新答题。`);
				} else {
					await ctx.reply((result.status === "incorrect" ? "答案不正确。\n\n" : "") + questionText(result));
				}
				return false;
			});
		} catch (error) {
			try { await onError(error, userId); } catch {}
			await ctx.reply("验证暂时不可用，请稍后重试。").catch(() => {});
			return;
		}
		// Never hold the verification lock while a normal AI turn runs.
		if (allowed) return next();
	}

	return { middleware, drain: () => Promise.allSettled([...pending.values()]) };
}
