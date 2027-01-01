/**
 * Process-wide per-chat Telegram 429 flood-wait tracker.
 * Telegram's DC enforces separate per-chat FLOOD_WAIT buckets for edits
 * (editMessageText / editMessageReplyMarkup / ...) vs new message sends
 * (sendMessage / sendPhoto / sendDocument / ...), while answerCallbackQuery
 * remains unblocked and can immediately notify the user.
 */

const MAX_TRACKED_CHATS = 4096;
const chatStates = new Map();

const EDIT_FLOOD_METHODS = new Set([
	"editMessageText",
	"editMessageCaption",
	"editMessageMedia",
	"editMessageReplyMarkup",
	"editMessageLiveLocation",
	"stopMessageLiveLocation",
]);

const SEND_FLOOD_METHODS = new Set([
	"sendMessage",
	"sendPhoto",
	"sendDocument",
	"sendAudio",
	"sendVoice",
	"sendVideo",
	"sendAnimation",
	"sendMediaGroup",
	"copyMessage",
	"forwardMessage",
]);

function normalizeChatId(chatId) {
	if (chatId === undefined || chatId === null) return undefined;
	const s = String(chatId).trim();
	return s ? s : undefined;
}

export function classifyTelegramFloodBucket(method = "") {
	const normalized = String(method || "").trim();
	if (!normalized) return "send";
	if (EDIT_FLOOD_METHODS.has(normalized)) return "edit";
	if (SEND_FLOOD_METHODS.has(normalized)) return "send";
	return "other";
}

function getOrCreateState(chatId, create = true) {
	const key = normalizeChatId(chatId);
	if (!key) return undefined;
	const existing = chatStates.get(key);
	if (existing) {
		chatStates.delete(key);
		chatStates.set(key, existing);
		return existing;
	}
	if (!create) return undefined;
	const state = { sendBlockedUntil: 0, editBlockedUntil: 0, lastSendMethod: "", lastEditMethod: "" };
	chatStates.set(key, state);
	while (chatStates.size > MAX_TRACKED_CHATS) {
		chatStates.delete(chatStates.keys().next().value);
	}
	return state;
}

export function extractTelegramRetryAfterMs(error) {
	const code = error?.response?.error_code ?? error?.code;
	if (code !== 429) return 0;
	const direct = Number(error?.response?.parameters?.retry_after ?? error?.parameters?.retry_after);
	if (Number.isFinite(direct) && direct > 0) return Math.ceil(direct * 1000);
	const desc = String(error?.response?.description ?? error?.description ?? error?.message ?? "");
	const match = /retry after\s+(\d+)/i.exec(desc);
	if (match) {
		const parsed = Number(match[1]);
		if (Number.isFinite(parsed) && parsed > 0) return Math.ceil(parsed * 1000);
	}
	return 0;
}

export function observeTelegram429(chatId, retryAfterMs, method = "", now = Date.now()) {
	if (!Number.isFinite(retryAfterMs) || retryAfterMs <= 0) return 0;
	const bucket = classifyTelegramFloodBucket(method);
	if (bucket === "other") return 0;
	const state = getOrCreateState(chatId, true);
	if (!state) return 0;
	const until = now + Math.ceil(retryAfterMs);
	if (bucket === "edit") {
		if (until > state.editBlockedUntil) {
			state.editBlockedUntil = until;
			state.lastEditMethod = String(method || "");
		}
		return Math.max(0, state.editBlockedUntil - now);
	}
	if (until > state.sendBlockedUntil) {
		state.sendBlockedUntil = until;
		state.lastSendMethod = String(method || "");
	}
	return Math.max(0, state.sendBlockedUntil - now);
}

export function observeTelegramSuccess(chatId, method = "") {
	const normalized = String(method || "").trim();
	if (normalized !== "sendMessage" && normalized !== "editMessageText") return;
	const state = getOrCreateState(chatId, false);
	if (!state) return;
	if (normalized === "sendMessage" && state.sendBlockedUntil > 0) {
		state.sendBlockedUntil = 0;
	} else if (normalized === "editMessageText" && state.editBlockedUntil > 0) {
		state.editBlockedUntil = 0;
	}
}

export function getChatSendFloodRemainingMs(chatId, now = Date.now()) {
	const state = getOrCreateState(chatId, false);
	if (!state || state.sendBlockedUntil <= now) return 0;
	return state.sendBlockedUntil - now;
}

export function getChatEditFloodRemainingMs(chatId, now = Date.now()) {
	const state = getOrCreateState(chatId, false);
	if (!state || state.editBlockedUntil <= now) return 0;
	return state.editBlockedUntil - now;
}

// Backward-compatible default: only the send-message bucket gates sending new messages
// and showing the "暂无法下发新消息" flood alert.
export function getChatFloodRemainingMs(chatId, now = Date.now()) {
	return getChatSendFloodRemainingMs(chatId, now);
}

export function formatFloodCooldownText(remainingMs) {
	const sec = Math.max(1, Math.ceil(Number(remainingMs || 0) / 1000));
	if (sec < 60) return `约 ${sec} 秒`;
	const mins = Math.ceil(sec / 60);
	if (mins < 60) return `约 ${mins} 分钟`;
	const hours = Math.floor(mins / 60);
	const remMins = mins % 60;
	return remMins > 0 ? `约 ${hours} 小时 ${remMins} 分钟` : `约 ${hours} 小时`;
}

export function buildFloodAlertText(remainingMs) {
	return `⚠️ Telegram 官方对你的私聊触发了防刷屏冷却（还剩${formatFloodCooldownText(remainingMs)}），暂无法下发新消息。\n请等待冷却结束后再操作，期间请勿反复点击以免延长限制。`;
}

export function resetChatFloodStateForTests() {
	chatStates.clear();
}
