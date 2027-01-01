const RECEIPT_TEXT = "已收到，正在准备处理…";
const RETIRED_TEXT = "此条处理提示已结束。";

function acceptsReceipt(ctx) {
	if (ctx.callbackQuery || ctx.chat?.type !== "private" || !Number.isSafeInteger(ctx.from?.id) || ctx.from.id <= 0
		|| ctx.from.is_bot || ctx.chat.id !== ctx.from.id) return false;
	const message = ctx.message;
	if (!message) return false;
	if (message.from && (message.from.id !== ctx.from.id || message.from.is_bot)) return false;
	if (message.document || Array.isArray(message.photo) && message.photo.length > 0) return true;
	return typeof message.text === "string" && !!message.text.trim() && !message.text.trim().startsWith("/");
}

// This receipt contains no account information and grants no access. Authorization
// still runs in the following middleware and again when a background turn starts.
export function createMessageReceipts({ now = Date.now, intervalMs = 1000, maxEntries = 10000, shouldSuppress = () => false, replyMarkup = undefined } = {}) {
	if (!Number.isSafeInteger(intervalMs) || intervalMs < 1000 || !Number.isSafeInteger(maxEntries) || maxEntries < 1) {
		throw new TypeError("Invalid message receipt limits");
	}
	const latest = new Map();
	const cooldowns = new Map();

	function forget(key, receipt) {
		if (latest.get(key) === receipt) latest.delete(key);
	}

	function start(ctx, key) {
		let discarded = false;
		let adopted = false;
		let removal;
		const receipt = { retained: false };
		const sent = Promise.resolve().then(() => ctx.reply(RECEIPT_TEXT, replyMarkup ? { reply_markup: replyMarkup } : undefined)).catch(() => undefined).then((message) => {
			if (message?.message_id === undefined) {
				discarded = true;
				forget(key, receipt);
			}
			return message;
		});
		receipt.discard = () => {
			if (adopted) return Promise.resolve();
			discarded = true;
			forget(key, receipt);
			removal ||= sent.then(async (message) => {
				if (message?.message_id === undefined) return;
				try { await ctx.telegram.deleteMessage(ctx.chat.id, message.message_id); }
				catch {
					// Leave no active-looking preview when Telegram cannot delete it.
					try { await ctx.telegram.editMessageText(ctx.chat.id, message.message_id, undefined, RETIRED_TEXT, replyMarkup ? { reply_markup: { inline_keyboard: [] } } : undefined); } catch {}
				}
			});
			return removal;
		};
		receipt.adopt = async () => {
			const message = await sent;
			if (discarded || adopted || message?.message_id === undefined) return undefined;
			adopted = true;
			forget(key, receipt);
			return message;
		};
		receipt.retain = () => { if (!discarded) receipt.retained = true; };
		return receipt;
	}

	async function middleware(ctx, next) {
		if (!acceptsReceipt(ctx) || shouldSuppress(ctx)) return next();
		ctx.state ||= {};
		const key = String(ctx.from.id);
		const time = now();
		const previous = cooldowns.get(key);
		const priority = ctx.state.taskPriority;
		if (previous && Number.isSafeInteger(priority) && Number.isSafeInteger(previous.priority) && priority <= previous.priority) return next();
		// A newly received message supersedes a receipt still awaiting authorization
		// or old-task cleanup, even when the new receipt itself is rate limited.
		void latest.get(key)?.discard();
		if (previous && time >= previous.at && time - previous.at < intervalMs) return next();
		for (const [entryKey, value] of cooldowns) {
			if (time >= value.at && time - value.at < intervalMs) break;
			cooldowns.delete(entryKey);
		}
		if (latest.size >= maxEntries) return next();
		cooldowns.delete(key);
		cooldowns.set(key, { at: time, priority });
		if (cooldowns.size > maxEntries) cooldowns.delete(cooldowns.keys().next().value);
		const receipt = start(ctx, key);
		ctx.state.messageReceipt = receipt;
		latest.set(key, receipt);
		try { return await next(); }
		finally { if (!receipt.retained) void receipt.discard(); }
	}

	return {
		middleware,
		retain: (ctx) => ctx.state?.messageReceipt?.retain(),
		adopt: (ctx) => ctx.state?.messageReceipt?.adopt() ?? Promise.resolve(undefined),
		discard: (ctx) => ctx.state?.messageReceipt?.discard() ?? Promise.resolve(),
	};
}
