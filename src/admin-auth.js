export function canonicalTelegramUserId(value) {
	if (typeof value === "number") return Number.isSafeInteger(value) && value > 0 ? String(value) : undefined;
	if (typeof value !== "string" || !/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(Number(value))) return undefined;
	return value;
}

function numericId(value) { return typeof value === "number" && Number.isSafeInteger(value) && value > 0; }

export function requireAdminAssertion(result) {
	if (result !== undefined && result !== true) throw Object.assign(new Error("ADMIN_ACCESS_DENIED"), { code: "ADMIN_ACCESS_DENIED" });
}

export function runSyncAdminCallback(callback, isAssertion) {
	const result = callback();
	if (result && typeof result.then === "function") {
		Promise.resolve(result).catch(() => {});
		throw Object.assign(new Error("ADMIN_SYNC_CALLBACK_REQUIRED"), { code: "ADMIN_SYNC_CALLBACK_REQUIRED" });
	}
	if (isAssertion) requireAdminAssertion(result);
}

function configurationError() {
	return Object.assign(new Error("Invalid explicit administrator IDs"), { code: "INVALID_ADMIN_CONFIGURATION" });
}

export function createAdminPolicy({ superAdminId, adminUserIds = "" } = {}) {
	const ownerId = canonicalTelegramUserId(superAdminId);
	if (!ownerId || typeof adminUserIds !== "string") throw configurationError();
	const ids = new Set([ownerId]);
	for (const value of adminUserIds.split(/[\s,]+/).filter(Boolean)) {
		const id = canonicalTelegramUserId(value);
		if (!id) throw configurationError();
		ids.add(id);
	}
	return Object.freeze({
		isAdmin(value) { const id = canonicalTelegramUserId(value); return id !== undefined && ids.has(id); },
		isSuperAdmin(value) { return canonicalTelegramUserId(value) === ownerId; },
		get administratorIds() { return [...ids]; },
	});
}

// The route and transaction guards must make their decision before yielding.
// An indeterminate role can neither grant privileges nor unprotect a target.
export function synchronousAdminRole(check, userId) {
	const result = check(userId);
	if (result && typeof result.then === "function") void Promise.resolve(result).catch(() => {});
	return typeof result === "boolean" ? result : undefined;
}

export function isPrivateActor(ctx) {
	const actor = ctx?.from;
	const chat = ctx?.chat;
	if (!numericId(actor?.id) || actor.is_bot === true || chat?.type !== "private" || !numericId(chat.id) || chat.id !== actor.id) return false;
	const messageActor = ctx.message?.from;
	if (messageActor && (!numericId(messageActor.id) || messageActor.id !== actor.id || messageActor.is_bot === true)) return false;
	const callback = ctx.callbackQuery;
	if (callback) {
		if (!numericId(callback.from?.id) || callback.from.id !== actor.id || callback.from.is_bot === true) return false;
		const message = callback.message;
		if (message && (message.chat?.type !== "private" || !numericId(message.chat.id) || message.chat.id !== actor.id)) return false;
	}
	return true;
}

export function isOwnBotCallback(ctx) {
	if (!isPrivateActor(ctx)) return false;
	const callback = ctx.callbackQuery;
	const message = callback?.message;
	const botId = ctx.botInfo?.id;
	if (!callback || callback.inline_message_id !== undefined || !message || !numericId(message.message_id)
		|| !numericId(botId) || !numericId(message.from?.id) || message.from.id !== botId || message.from.is_bot !== true) return false;
	// Reject forwarded or inline-bot-supplied messages, including legacy forward fields.
	for (const field of ["forward_origin", "forward_from", "forward_from_chat", "forward_date", "forward_sender_name", "forward_signature", "via_bot"]) {
		if (message[field] !== undefined) return false;
	}
	return true;
}
