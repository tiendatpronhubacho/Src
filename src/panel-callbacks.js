import { isOwnBotCallback, isPrivateActor, synchronousAdminRole } from "./admin-auth.js";
import { buildFloodAlertText, getChatFloodRemainingMs } from "./telegram-chat-flood.js";

const TIERS = "(?:5|10|20|30|40|50|80|unl10|unl13)";
const ORDER_ID = "[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}";
const TOPUP_NAVIGATION = new Set(["topup:home", "topup:usdt", "topup:cny", "topup:orders",
	"topup:choose", "topup:okpay", "topup:okpay:orders"]);
const TOPUP_TIER = new RegExp(`^topup:(?:(?:tier|buy):|okpay:buy:)${TIERS}$`);
const TOPUP_CREATE = new RegExp(`^topup:pay:(?:usdt|okpay):${TIERS}$`);
const TOPUP_ORDER = new RegExp(`^topup:check:${ORDER_ID}$`);
const TOPUP_PAYMENT_CHECK = new RegExp(`^topup:okpay:check:${ORDER_ID}$`);
const TOPUP_CANCEL = new RegExp(`^topup:cancel:${ORDER_ID}$`);
const NAVIGATION = Object.freeze({ allowCached: true, operation: "topup:navigation" });
const CREATE = Object.freeze({ allowCached: false, operation: "topup:create" });
const PAYMENT_CHECK = Object.freeze({ allowCached: false, operation: "topup:payment-check" });
const CANCEL = Object.freeze({ allowCached: false, operation: "topup:cancel" });
const REDEMPTION = Object.freeze({ allowCached: false, operation: "topup:redemption" });
const MAIN_ACKNOWLEDGEMENTS = new Map([
	["balance:claim", undefined], ["rewards:daily", undefined],
	["rewards:invite", undefined],
	["back:main", undefined], ["membership:recheck", undefined],
]);
const EMPTY_MODEL_ACKNOWLEDGEMENT = /^model:(?:home|status(?::refresh)?|effort|page:\d{1,4}|pick:[a-f0-9]{20}|effort:pick:[a-z][a-z0-9_-]{0,31})$/;
const EMPTY_EXTRA_ACKNOWLEDGEMENT = /^(?:lang:home|tools:(?:home|draw_tip)|mode:(?:home|pick:[a-z]+)|mem:(?:home|del:[a-f0-9]{8}|clear)|slot:(?:home|switch:[1-5])|files:(?:(?:page|refresh):\d{1,3}|del:[a-f0-9]{14}|delok:[a-f0-9]{14})|sched:(?:home|del:[a-f0-9]{10})|qa:(?:retry|continue|switch_retry|fast_retry|export(?::(?:md|html|txt))?|tts)|media:redraw)$/;
const EMPTY_ADMIN_ACKNOWLEDGEMENT = /^admin:(?:home|page:\d+|user:[1-9]\d*|search|balances(?::[a-f0-9]{16}:\d+)?|results:[a-f0-9]{16}:\d+|upstream|test-upstream|cancel)$/;

// These labels contain no callback suffixes. Payment status checks can settle
// an OKPay payment, so they require a fresh membership decision like creation.
export function topupCallbackPolicy(data) {
	if (typeof data !== "string") return;
	if (TOPUP_NAVIGATION.has(data) || TOPUP_TIER.test(data) || TOPUP_ORDER.test(data)) return NAVIGATION;
	if (TOPUP_CREATE.test(data)) return CREATE;
	if (TOPUP_PAYMENT_CHECK.test(data)) return PAYMENT_CHECK;
	if (TOPUP_CANCEL.test(data)) return CANCEL;
	if (data === "topup:cny:redeem") return REDEMPTION;
}

function sharedAcknowledgement(ctx, text, extra) {
	ctx.state ||= {};
	return ctx.state.panelCallbackAcknowledgement ||= Promise.resolve()
		.then(() => extra ? ctx.answerCbQuery(text, extra) : ctx.answerCbQuery(text)).catch(() => {});
}

function currentPageNotice(ctx, data) {
	const match = /^model:page:(\d{1,4})$/.exec(data);
	if (!match || !isOwnBotCallback(ctx)) return;
	const page = Number(match[1]) + 1;
	const rows = ctx.callbackQuery.message.reply_markup?.inline_keyboard;
	if (!Array.isArray(rows)) return;
	for (const row of rows.slice(0, 20)) if (Array.isArray(row)) {
		for (const button of row.slice(0, 10)) {
			if (button.callback_data !== data || typeof button.text !== "string") continue;
			const label = /^(\d{1,4})\/(\d{1,4})$/.exec(button.text);
			if (label && Number(label[1]) === page && Number(label[2]) >= page) return `当前已是第 ${page} 页。`;
		}
	}
}

// This only dismisses the spinner. It cannot start business work or grant
// access, and must never consume a route's authorization/result alert.
export function acknowledgeInaccessiblePanelCallback(ctx) {
	const callback = ctx.callbackQuery;
	if (callback?.message?.date === 0 && callback.message.from === undefined && callback.inline_message_id === undefined
		&& Number.isSafeInteger(callback.message.message_id) && callback.message.message_id > 0 && isPrivateActor(ctx)) {
		return sharedAcknowledgement(ctx, "这条面板消息已失效，请发送 /start 重新打开。", { show_alert: true });
	}
}

export function acknowledgePanelCallback(ctx, { isAdmin } = {}) {
	if (!isPrivateActor(ctx)) return;
	const inaccessible = acknowledgeInaccessiblePanelCallback(ctx);
	if (inaccessible) return inaccessible;
	const floodRem = getChatFloodRemainingMs(ctx.chat?.id);
	if (floodRem > 15_000) {
		ctx.state ||= {};
		ctx.state.chatFloodBlocked = true;
		return sharedAcknowledgement(ctx, buildFloodAlertText(floodRem), { show_alert: true });
	}
	const data = ctx.callbackQuery?.data;
	if (MAIN_ACKNOWLEDGEMENTS.has(data)) return sharedAcknowledgement(ctx, MAIN_ACKNOWLEDGEMENTS.get(data));
	if (typeof data === "string" && (EMPTY_MODEL_ACKNOWLEDGEMENT.test(data) || EMPTY_EXTRA_ACKNOWLEDGEMENT.test(data) || topupCallbackPolicy(data))) {
		return sharedAcknowledgement(ctx, currentPageNotice(ctx, data));
	}
	if (typeof data === "string" && EMPTY_ADMIN_ACKNOWLEDGEMENT.test(data)
		&& typeof isAdmin === "function" && synchronousAdminRole(isAdmin, String(ctx.from.id)) === true) {
		return sharedAcknowledgement(ctx);
	}
}

// Authorized handlers whose existing acknowledgement is empty reuse the
// receive-stage request. Expired/failed acknowledgements never block edits.
export function acknowledgeEmptyPanelCallback(ctx) { return sharedAcknowledgement(ctx); }

