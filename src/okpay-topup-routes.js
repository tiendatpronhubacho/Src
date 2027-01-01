import { USDT_TIERS, formatUsdtMicros } from "./usdt-config.js";
import { buildTopupMenu, buildUsdtMenu, buildPaymentMethodMenu, orderRefreshTime, readTopupMenuOverrides } from "./usdt-topup-routes.js";
import { resolveUserLang, getLangPack, formatEndLabelForLang } from "./i18n.js";
import { normalizeLanguage } from "./user-language.js";
import { formatOrderExpiry } from "./topup-i18n.js";
import { acknowledgeEmptyPanelCallback } from "./panel-callbacks.js";
import { isNotModifiedPanelError, isPanelNavigationCurrent, isUneditablePanelError, orderedPanelDisplay } from "./panel-navigation-guard.js";
import { getChatFloodRemainingMs } from "./telegram-chat-flood.js";
import { validOkpayUrl } from "./okpay-client.js";

const CONTACT = String(process.env.TELEGRAM_SUPPORT_URL || "https://t.me/your_support").trim();
const numbers = new Intl.NumberFormat("en-US");
const ORDER_ID = "([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})";

function resolvedContactUrl() {
	const ov = readTopupMenuOverrides();
	return typeof ov.contactUrl === "string" && ov.contactUrl.startsWith("https://") ? ov.contactUrl : CONTACT;
}

function amount(order) {
	return formatUsdtMicros(order.amountMicros).replace(/\.?0+$/, "");
}

function statusText(order, now = Date.now(), endLabel = "12月15日 24:00", lang = "zh") {
	const code = normalizeLanguage(lang);
	const p = getLangPack(code);
	const endFmt = formatEndLabelForLang(endLabel, code);
	if (order.status === "paid") return order.product === "unlimited_code" ? p.orderPaidUnl(endFmt) : p.orderPaidTok;
	if (order.status === "review") return p.okpayStatusReview;
	if (order.status === "closed" || order.status === "cancelled") return p.okpayStatusClosed;
	if (order.status === "creating") return p.okpayStatusCreating;
	if (Number.isFinite(order.expiresAt) && order.expiresAt <= now) return p.okpayStatusExpired;
	return p.okpayStatusPending;
}

export function buildOkpayMenu(options) { return buildUsdtMenu(options); }

export function buildOkpayOrder(order, now = Date.now(), { endLabel = "12月15日 24:00", lang = "zh" } = {}) {
	const code = normalizeLanguage(lang);
	const p = getLangPack(code);
	const endFmt = formatEndLabelForLang(endLabel, code);
	const isUnlimited = order.product === "unlimited_code";
	const url = order.payUrl;
	const payable = order.status === "pending" && Number.isFinite(order.expiresAt) && order.expiresAt > now && validOkpayUrl(url);
	const expires = Number.isFinite(order.expiresAt) ? formatOrderExpiry(order.expiresAt, code) : "";
	const itemLine = isUnlimited
		? p.orderItemUnl(endFmt)
		: p.orderItemTok(numbers.format(order.tokens), order.tokens / 100_000_000);
	return {
		text: p.okpayOrderText({
			id: order.id,
			status: statusText(order, now, endLabel, code),
			amount: amount(order),
			itemLine,
			expires,
			payable,
			orderStatus: order.status,
		}),
		reply_markup: { inline_keyboard: [
			...(payable ? [[{ text: p.btnGoOkpay, url }]] : []),
			[{ text: p.btnCheckOrder, callback_data: `topup:okpay:check:${order.id}` }],
			[{ text: p.btnMyOkpayOrders, callback_data: "topup:okpay:orders" }],
			[{ text: p.btnBackUsdtTiers, callback_data: "topup:usdt" }, { text: p.btnContactAdmin, url: resolvedContactUrl() }],
		] },
	};
}

export function okpayNotificationText(notice, { endLabel = "12月15日 24:00", lang = "zh" } = {}) {
	const code = normalizeLanguage(lang);
	const p = getLangPack(code);
	const contactUrl = resolvedContactUrl();
	if (notice.status === "review") return p.notifyOkpayReview(notice.orderId, contactUrl);
	if (notice.product === "unlimited_code") {
		return p.notifyOkpayUnl(notice.orderId, formatEndLabelForLang(endLabel, code));
	}
	return p.notifyOkpayTok(notice.orderId, numbers.format(notice.tokens));
}

// Install after the existing private-chat, access, human and membership gates.
export function installOkpayTopupRoutes(bot, { topup, unlimitedCodePromo = null, isAlreadyUnlimited = null, userProfiles = null, onError = () => {} }) {
	const langOf = (ctx) => resolveUserLang(userProfiles, ctx.from?.id);

	async function show(ctx, panel, { unchangedMessage, newOrder = false } = {}) {
		const { text, ...extra } = panel;
		if (ctx.callbackQuery?.message?.photo) {
			await orderedPanelDisplay(ctx, async () => {
				await ctx.reply(text, extra);
				void ctx.deleteMessage().catch(() => {});
			}, newOrder ? () => ctx.reply(text, extra) : undefined);
			return;
		}
		try {
			await orderedPanelDisplay(ctx, () => ctx.editMessageText(text, extra),
				newOrder ? () => ctx.reply(text, extra) : undefined);
		}
		catch (error) {
			if (isNotModifiedPanelError(error)) {
				if (unchangedMessage) await ctx.reply(unchangedMessage);
				return;
			}
			if (isUneditablePanelError(error)) {
				if (isPanelNavigationCurrent(ctx) && getChatFloodRemainingMs(ctx.chat?.id) <= 15_000) {
					await ctx.reply(text, extra);
				}
				return;
			}
			throw error;
		}
	}
	const handler = (action) => async (ctx) => {
		// A slow/expired callback acknowledgement must not delay the panel or order.
		void acknowledgeEmptyPanelCallback(ctx);
		try { await action(ctx); }
		catch (error) {
			onError(error);
			const lang = await langOf(ctx);
			const p = getLangPack(lang);
			const endLabel = unlimitedCodePromo?.describe?.()?.endLabel || "12月15日 24:00";
			if (error?.code === "OKPAY_CREATE_UNCERTAIN" && error.order) {
				return show(ctx, buildOkpayOrder(error.order, Date.now(), { endLabel, lang }), { newOrder: true });
			}
			const uncertain = error?.code === "OKPAY_CREATE_UNCERTAIN";
			await ctx.reply(uncertain ? p.okpayErrUncertain : p.okpayErrUnavailable, {
				reply_markup: { inline_keyboard: [
					[{ text: p.btnMyOkpayOrders, callback_data: "topup:okpay:orders" }],
					[{ text: p.btnBackUsdtTiers, callback_data: "topup:usdt" }, { text: p.btnContactAdmin, url: resolvedContactUrl() }],
				] },
			});
		}
	};
	// 'choose' bridges live bots whose older middleware rewrites topup:home.
	bot.action("topup:choose", handler(async (ctx) => show(ctx, buildTopupMenu(await langOf(ctx)))));
	function unlimitedGuardPanel(uid, lang = "zh") {
		const code = normalizeLanguage(lang);
		const p = getLangPack(code);
		const endLabel = unlimitedCodePromo?.describe?.()?.endLabel || "12月15日 24:00";
		const endFmt = formatEndLabelForLang(endLabel, code);
		if (!unlimitedCodePromo?.isActive?.()) {
			return {
				text: p.guardPromoEnded(endFmt),
				reply_markup: { inline_keyboard: [[{ text: p.btnBackUsdtTiers, callback_data: "topup:usdt" }]] },
			};
		}
		if (unlimitedCodePromo.isUnlocked(uid) || (typeof isAlreadyUnlimited === "function" && isAlreadyUnlimited(uid) === true)) {
			return {
				text: p.guardAlreadyUnlimited(endFmt),
				reply_markup: { inline_keyboard: [[{ text: p.btnBackMainPanel, callback_data: "back:main" }], [{ text: p.btnBackUsdtTiers, callback_data: "topup:usdt" }]] },
			};
		}
		return null;
	}
	bot.action("topup:okpay", handler(async (ctx) => show(ctx, buildOkpayMenu({ unlimitedPromo: unlimitedCodePromo, lang: await langOf(ctx) }))));
	function stalePricePanel(lang = "zh") {
		const p = getLangPack(lang);
		return {
			text: p.stalePriceNotice,
			reply_markup: { inline_keyboard: [
				...(unlimitedCodePromo?.isActive?.() ? [[{ text: p.usdtUnlBtn, callback_data: "topup:tier:unl13" }]] : []),
				[{ text: p.btnBackUsdtTiers, callback_data: "topup:usdt" }],
			] },
		};
	}
	bot.action(/^topup:okpay:buy:(5|10|20|30|40|50|80|unl10|unl13)$/, handler(async (ctx) => {
		const raw = ctx.match[1];
		const lang = await langOf(ctx);
		if (raw === "unl10") return show(ctx, stalePricePanel(lang));
		if (raw === "unl13") {
			const blocked = unlimitedGuardPanel(String(ctx.from.id), lang);
			if (blocked) return show(ctx, blocked);
			return show(ctx, buildPaymentMethodMenu("unl13", { unlimitedPromo: unlimitedCodePromo, lang }));
		}
		return show(ctx, buildPaymentMethodMenu(Number(raw), { lang }));
	}));
	bot.action(/^topup:pay:okpay:(5|10|20|30|40|50|80|unl10|unl13)$/, handler(async (ctx) => {
		const raw = ctx.match[1];
		const lang = await langOf(ctx);
		if (raw === "unl10") return show(ctx, stalePricePanel(lang));
		const isUnl = raw === "unl13";
		if (isUnl) {
			const blocked = unlimitedGuardPanel(String(ctx.from.id), lang);
			if (blocked) return show(ctx, blocked);
		}
		const started = performance.now();
		let order;
		try {
			order = isUnl
				? await topup.createOrder(String(ctx.from.id), 13, { product: "unlimited_code" })
				: await topup.createOrder(String(ctx.from.id), Number(raw));
		}
		finally { ctx.state ||= {}; ctx.state.topupOrderMs = performance.now() - started; }
		const endLabel = unlimitedCodePromo?.describe?.()?.endLabel || "12月15日 24:00";
		await show(ctx, buildOkpayOrder(order, Date.now(), { endLabel, lang }), { newOrder: true });
	}));
	bot.action(new RegExp(`^topup:okpay:check:${ORDER_ID}$`), handler(async (ctx) => {
		const [order, lang] = await Promise.all([topup.getOrder(String(ctx.from.id), ctx.match[1]), langOf(ctx)]);
		const code = normalizeLanguage(lang);
		const p = getLangPack(code);
		if (!order) return ctx.reply(p.okpayOrderNotFound);
		const now = Date.now();
		if (order.status === "paid" && order.product === "unlimited_code" && unlimitedCodePromo) {
			await unlimitedCodePromo.grantDirectOrder(order.id, order.userId);
		}
		const endLabel = unlimitedCodePromo?.describe?.()?.endLabel || "12月15日 24:00";
		const endFmt = formatEndLabelForLang(endLabel, code);
		const panel = buildOkpayOrder(order, now, { endLabel, lang: code });
		panel.text += `\n\n${orderRefreshTime(now, code)}`;
		const paidMsg = order.product === "unlimited_code" ? p.orderCheckPaidUnl(endFmt) : p.orderCheckPaidTok;
		await show(ctx, panel, { unchangedMessage: order.status === "paid" ? paidMsg : p.okpayUnchanged });
	}));
	bot.action("topup:okpay:orders", handler(async (ctx) => {
		const [orders, lang] = await Promise.all([topup.getRecentOrders(String(ctx.from.id)), langOf(ctx)]);
		const code = normalizeLanguage(lang);
		const p = getLangPack(code);
		const endLabel = unlimitedCodePromo?.describe?.()?.endLabel || "12月15日 24:00";
		const now = Date.now();
		return show(ctx, {
			text: orders.length ? p.okpayOrdersHeader : p.okpayOrdersEmpty,
			reply_markup: { inline_keyboard: [
				...orders.slice(0, 20).map((order) => [{
					text: `${amount(order)}U${order.product === "unlimited_code" ? ` · ${p.orderUnlimitedShort}` : ""} · ${statusText(order, now, endLabel, code)}`,
					callback_data: `topup:okpay:check:${order.id}`,
				}]),
				[{ text: p.btnBackUsdtTiers, callback_data: "topup:usdt" }],
			] },
		});
	}));
}
