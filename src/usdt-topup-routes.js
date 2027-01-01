import { readFileSync, statSync } from "node:fs";
import { USDT_TIERS, usdtOrderReceiver } from "./usdt-config.js";
import { formatUsdtMicros } from "./usdt-topup.js";
import { RMB_TIERS } from "./rmb-topup-config.js";
import { acknowledgeEmptyPanelCallback, topupCallbackPolicy } from "./panel-callbacks.js";
import { isNotModifiedPanelError, isPanelNavigationCurrent, isUneditablePanelError, orderedPanelDisplay } from "./panel-navigation-guard.js";
import { getChatFloodRemainingMs } from "./telegram-chat-flood.js";
import { resolveUserLang, getLangPack, formatEndLabelForLang } from "./i18n.js";
import { normalizeLanguage } from "./user-language.js";
import { formatOrderExpiry, formatOrderRefreshStamp } from "./topup-i18n.js";

const CONTACT = String(process.env.TELEGRAM_SUPPORT_URL || "https://t.me/your_support").trim();
const RMB_SHOP = String(process.env.TELEGRAM_RMB_SHOP_URL || "https://your-shop.example.com").trim();
const MENU_OVERRIDES_CACHE_MS = 1000;
let menuOverridesCache = { path: "", checkedAt: 0, mtimeMs: -1, data: {} };

export function readTopupMenuOverrides({ force = false } = {}) {
	const file = process.env.TOPUP_MENU_OVERRIDES_FILE || "./config/topup-menu-overrides.json";
	const now = Date.now();
	if (!force && menuOverridesCache.path === file && now - menuOverridesCache.checkedAt < MENU_OVERRIDES_CACHE_MS) {
		return menuOverridesCache.data;
	}
	try {
		const st = statSync(file);
		if (!force && menuOverridesCache.path === file && menuOverridesCache.mtimeMs === st.mtimeMs) {
			menuOverridesCache.checkedAt = now;
			return menuOverridesCache.data;
		}
		const parsed = JSON.parse(readFileSync(file, "utf8"));
		const data = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
		menuOverridesCache = { path: file, checkedAt: now, mtimeMs: st.mtimeMs, data };
		return data;
	} catch {
		menuOverridesCache = { path: file, checkedAt: now, mtimeMs: -1, data: {} };
		return {};
	}
}

const number = new Intl.NumberFormat("en-US");

function resolvedContactUrl() {
	const ov = readTopupMenuOverrides();
	return typeof ov.contactUrl === "string" && ov.contactUrl.startsWith("https://") ? ov.contactUrl : CONTACT;
}

export function orderRefreshTime(now, lang = "zh") {
	const code = normalizeLanguage(lang);
	const p = getLangPack(code);
	return p.orderRefreshTimeText(formatOrderRefreshStamp(now, code));
}

export function buildUsdtMenu({ unlimitedPromo = null, lang = "zh" } = {}) {
	const ov = readTopupMenuOverrides();
	const code = normalizeLanguage(lang);
	const p = getLangPack(code);
	const promoActive = typeof ov.usdtUnlimitedEnabled === "boolean" ? ov.usdtUnlimitedEnabled : Boolean(unlimitedPromo?.isActive?.());
	const endLabel = unlimitedPromo?.describe?.()?.endLabel || "12月15日 24:00";
	const endFmt = formatEndLabelForLang(endLabel, code);
	const contactUrl = typeof ov.contactUrl === "string" && ov.contactUrl.startsWith("https://") ? ov.contactUrl : CONTACT;
	const usdtUnlText = code === "zh" && typeof ov.usdtUnlimitedText === "string" && ov.usdtUnlimitedText.trim()
		? ov.usdtUnlimitedText.trim()
		: p.usdtUnlBtn;
	const usdtUnlLine = code === "zh" && typeof ov.usdtUnlimitedLine === "string" && ov.usdtUnlimitedLine.trim()
		? ov.usdtUnlimitedLine.trim()
		: p.usdtUnlLine(endFmt);
	const promoLine = promoActive ? `${usdtUnlLine}\n` : "";
	const tiersText = USDT_TIERS.map(({ baseUsdt, tokens }) => p.usdtTierLine(baseUsdt, tokens / 100_000_000)).join("\n");
	return {
		text: p.usdtMenuText(promoLine, tiersText),
		reply_markup: { inline_keyboard: [
			...(promoActive ? [[{ text: usdtUnlText, callback_data: "topup:tier:unl13" }]] : []),
			...USDT_TIERS.map(({ baseUsdt, tokens }) => [{ text: p.usdtTierBtn(baseUsdt, tokens / 100_000_000), callback_data: `topup:tier:${baseUsdt}` }]),
			[{ text: p.btnMyOrders, callback_data: "topup:orders" }, { text: p.btnContactAdmin, url: contactUrl }],
			[{ text: p.btnBackTopupMethod, callback_data: "topup:home" }],
		] },
	};
}

export function buildPaymentMethodMenu(baseUsdt, { unlimitedPromo = null, lang = "zh" } = {}) {
	const code = normalizeLanguage(lang);
	const p = getLangPack(code);
	if (baseUsdt === "unl13") {
		const endLabel = unlimitedPromo?.describe?.()?.endLabel || "12月15日 24:00";
		return {
			text: p.payMethodUnl(formatEndLabelForLang(endLabel, code)),
			reply_markup: { inline_keyboard: [
				[{ text: p.btnPayUsdtAddr, callback_data: "topup:pay:usdt:unl13" }],
				[{ text: p.btnPayOkpay, callback_data: "topup:pay:okpay:unl13" }],
				[{ text: p.btnBackUsdtTiers, callback_data: "topup:usdt" }],
			] },
		};
	}
	const tier = USDT_TIERS.find((item) => item.baseUsdt === baseUsdt);
	if (!tier) throw new Error("Invalid recharge tier");
	return {
		text: p.payMethodTier(tier.baseUsdt, tier.tokens / 100_000_000),
		reply_markup: { inline_keyboard: [
			[{ text: p.btnPayUsdtAddr, callback_data: `topup:pay:usdt:${tier.baseUsdt}` }],
			[{ text: p.btnPayOkpay, callback_data: `topup:pay:okpay:${tier.baseUsdt}` }],
			[{ text: p.btnBackUsdtTiers, callback_data: "topup:usdt" }],
		] },
	};
}

export function buildTopupMenu(lang = "zh") {
	const code = normalizeLanguage(lang);
	const p = getLangPack(code);
	return {
		text: p.topupChoose,
		reply_markup: { inline_keyboard: [
			[{ text: p.btnTopupUsdt, callback_data: "topup:usdt" }],
			[{ text: p.btnTopupCny, callback_data: "topup:cny" }],
			[{ text: p.btnBackMainPanel, callback_data: "back:main" }],
		] },
	};
}

export function buildCnyMenu({ unlimitedPromo = null, lang = "zh" } = {}) {
	const ov = readTopupMenuOverrides();
	const code = normalizeLanguage(lang);
	const p = getLangPack(code);
	const shopUrl = typeof ov.rmbShopUrl === "string" && ov.rmbShopUrl.startsWith("https://") ? ov.rmbShopUrl : RMB_SHOP;
	const contactUrl = typeof ov.contactUrl === "string" && ov.contactUrl.startsWith("https://") ? ov.contactUrl : CONTACT;
	const promoActive = typeof ov.cnyUnlimitedEnabled === "boolean" ? ov.cnyUnlimitedEnabled : Boolean(unlimitedPromo?.isActive?.());
	const endLabel = unlimitedPromo?.describe?.()?.endLabel || "12月15日 24:00";
	const endFmt = formatEndLabelForLang(endLabel, code);
	const cnyUnlUrl = typeof ov.cnyUnlimitedUrl === "string" && ov.cnyUnlimitedUrl.startsWith("https://") ? ov.cnyUnlimitedUrl : shopUrl;
	const cnyUnlText = code === "zh" && typeof ov.cnyUnlimitedText === "string" && ov.cnyUnlimitedText.trim()
		? ov.cnyUnlimitedText.trim()
		: p.cnyUnlBtn;
	const cnyUnlLine = code === "zh" && typeof ov.cnyUnlimitedLine === "string" && ov.cnyUnlimitedLine.trim()
		? ov.cnyUnlimitedLine.trim()
		: p.cnyUnlLine(endFmt);
	const promoLine = promoActive ? `${cnyUnlLine}\n` : "";
	const tiersText = RMB_TIERS.map(({ yuan, tokens }) => p.cnyTierLine(yuan, tokens / 100_000_000)).join("\n");
	return {
		text: p.cnyMenuText(promoLine, tiersText),
		reply_markup: { inline_keyboard: [
			...(promoActive ? [[{ text: cnyUnlText, url: cnyUnlUrl }]] : []),
			...RMB_TIERS.map(({ yuan, tokens }) => [{ text: p.cnyTierBtn(yuan, tokens / 100_000_000), url: shopUrl }]),
			[{ text: p.btnRedeemCny, callback_data: "topup:cny:redeem" }],
			[{ text: p.btnContactAdmin, url: contactUrl }],
			[{ text: p.btnBackTopupMethod, callback_data: "topup:home" }],
		] },
	};
}

export function formatUsdtOrderAmount(order) {
	const exact = formatUsdtMicros(order.amountMicros);
	return BigInt(order.amountMicros) % 1000n === 0n ? exact.slice(0, -3) : exact;
}

export function buildUsdtOrder(order, now = Date.now(), { endLabel = "12月15日 24:00", lang = "zh" } = {}) {
	const code = normalizeLanguage(lang);
	const p = getLangPack(code);
	const endFmt = formatEndLabelForLang(endLabel, code);
	const isUnlimited = order.product === "unlimited_code";
	const payable = order.status === "pending" && order.expiresAt > now;
	const cancellable = order.status === "pending" || order.status === "expired";
	const legacyPrecision = BigInt(order.amountMicros) % 1000n !== 0n;
	const status = order.status === "paid"
		? (isUnlimited ? p.orderPaidUnl(endFmt) : p.orderPaidTok)
		: order.status === "review" ? p.orderReview
		: order.status === "cancelled" ? p.orderCancelled
		: order.expiresAt <= now ? p.orderExpired : p.orderPending;
	const itemLine = isUnlimited
		? p.orderItemUnl(endFmt)
		: p.orderItemTok(number.format(order.tokens), order.tokens / 100_000_000);
	return {
		text: p.usdtOrderText({
			id: order.id,
			status,
			amount: formatUsdtOrderAmount(order),
			itemLine,
			receiver: usdtOrderReceiver(order),
			expires: formatOrderExpiry(order.expiresAt, code),
			payable,
			legacyPrecision,
		}),
		reply_markup: { inline_keyboard: [
			[{ text: p.btnCheckOrder, callback_data: `topup:check:${order.id}` }],
			...(cancellable ? [[{ text: p.btnCancelOrder, callback_data: `topup:cancel:${order.id}` }]] : []),
			[{ text: p.btnBackUsdtTiers, callback_data: "topup:usdt" }, { text: p.btnContactAdmin, url: resolvedContactUrl() }],
		] },
	};
}

export function usdtNotificationText(notice, { endLabel = "12月15日 24:00", lang = "zh" } = {}) {
	const code = normalizeLanguage(lang);
	const p = getLangPack(code);
	const contactUrl = resolvedContactUrl();
	if (notice.status === "review") return p.notifyUsdtReview(notice.orderId, contactUrl);
	if (notice.product === "unlimited_code") {
		return p.notifyUsdtUnl(notice.orderId, formatEndLabelForLang(endLabel, code));
	}
	return p.notifyUsdtTok(notice.orderId, number.format(notice.tokens));
}

// These handlers must be installed after private-chat, user-access and membership gates.
export function installUsdtTopupRoutes(bot, { topup, unlimitedCodePromo = null, isAlreadyUnlimited = null, userProfiles = null, onError = () => {} }) {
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
	function handler(action) {
		return async (ctx) => {
			// Authorization has already passed. Dismissing the spinner must not
			// add a Telegram round trip before the actual panel operation starts.
			const acknowledgement = acknowledgeEmptyPanelCallback(ctx);
			try { await action(ctx); }
			catch (error) {
				onError(error);
				const lang = await langOf(ctx);
				const p = getLangPack(lang);
				if (error?.code === "USDT_AMOUNT_SPACE_EXHAUSTED") {
					return ctx.reply(p.errAmountExhausted);
				}
				if (error?.code === "USDT_TOO_MANY_ACTIVE_ORDERS") {
					const orders = error.availableOrders ?? await topup.getActiveOrders(String(ctx.from.id));
					return show(ctx, {
						text: p.errTooManyActive,
						reply_markup: { inline_keyboard: [
							...orders.map((order) => [
								{ text: p.btnViewOrder(formatUsdtOrderAmount(order)), callback_data: `topup:check:${order.id}` },
								{ text: p.btnCancelOrder, callback_data: `topup:cancel:${order.id}` },
							]),
							[{ text: p.btnBackUsdtTiers, callback_data: "topup:usdt" }],
						] },
					});
				}
				const message = error?.code === "USDT_ORDER_RATE_LIMITED" || error?.code === "USDT_TOO_MANY_ACTIVE_ORDERS"
					? p.errRateLimited
					: p.errServiceUnavailable;
				await ctx.reply(message, { reply_markup: { inline_keyboard: [[{ text: p.btnContactAdmin, url: resolvedContactUrl() }]] } });
			}
			finally {
				if (!topupCallbackPolicy(ctx.callbackQuery?.data)?.allowCached) await acknowledgement;
			}
		};
	}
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
	bot.action("topup:home", handler(async (ctx) => show(ctx, buildTopupMenu(await langOf(ctx)))));
	bot.action("topup:usdt", handler(async (ctx) => { topup?.prefetchHead?.(); return show(ctx, buildUsdtMenu({ unlimitedPromo: unlimitedCodePromo, lang: await langOf(ctx) })); }));
	bot.action("topup:cny", handler(async (ctx) => show(ctx, buildCnyMenu({ unlimitedPromo: unlimitedCodePromo, lang: await langOf(ctx) }))));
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
	bot.action(/^topup:(?:tier|buy):(5|10|20|30|40|50|80|unl10|unl13)$/, handler(async (ctx) => {
		topup?.prefetchHead?.();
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
	bot.action(/^topup:pay:usdt:(5|10|20|30|40|50|80|unl10|unl13)$/, handler(async (ctx) => {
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
		await show(ctx, buildUsdtOrder(order, Date.now(), { endLabel, lang }), { newOrder: true });
	}));
	bot.action(/^topup:check:([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/, handler(async (ctx) => {
		const [order, lang] = await Promise.all([topup.getOrder(String(ctx.from.id), ctx.match[1]), langOf(ctx)]);
		const code = normalizeLanguage(lang);
		const p = getLangPack(code);
		if (!order) return ctx.reply(p.orderNotFound);
		const now = Date.now();
		if (order.status === "paid" && order.product === "unlimited_code" && unlimitedCodePromo) {
			await unlimitedCodePromo.grantDirectOrder(order.id, order.userId);
		}
		const endLabel = unlimitedCodePromo?.describe?.()?.endLabel || "12月15日 24:00";
		const endFmt = formatEndLabelForLang(endLabel, code);
		const panel = buildUsdtOrder(order, now, { endLabel, lang: code });
		let unchangedMessage = order.product === "unlimited_code" ? p.orderCheckPaidUnl(endFmt) : p.orderCheckPaidTok;
		if (order.status !== "paid") {
			const reminder = order.status === "review" ? p.orderCheckReviewReminder : p.orderCheckWaitReminder;
			panel.text += `\n${reminder}`;
			unchangedMessage = order.status === "review" ? reminder : p.orderCheckUnchanged(reminder);
		}
		panel.text += `\n\n${orderRefreshTime(now, code)}`;
		await show(ctx, panel, { unchangedMessage });
	}));
	bot.action(/^topup:cancel:([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/, handler(async (ctx) => {
		const [result, lang] = await Promise.all([topup.cancelOrder(String(ctx.from.id), ctx.match[1]), langOf(ctx)]);
		const code = normalizeLanguage(lang);
		const p = getLangPack(code);
		if (!result?.order) return ctx.reply(p.orderNotFound);
		const endLabel = unlimitedCodePromo?.describe?.()?.endLabel || "12月15日 24:00";
		// Both messages report the same committed cancellation result. Start them
		// together so a slow panel edit does not delay the separate receipt.
		// A successful receipt remains valid if the edit failed. If the receipt
		// fails, retain the existing retry path: a superseded panel edit may not
		// have displayed anything even when the display scheduler returned.
		const text = result.cancelled
			? p.orderCancelDone
			: result.order.status === "paid"
				? p.orderCancelAlreadyPaid
				: result.order.status === "cancelled"
					? p.orderCancelAlreadyCancelled
					: p.orderCancelReviewBlocked;
		const deliveries = await Promise.allSettled([
			show(ctx, buildUsdtOrder(result.order, Date.now(), { endLabel, lang: code })),
			Promise.resolve().then(() => ctx.reply(text)),
		]);
		if (deliveries[1].status === "rejected") {
			throw deliveries[0].status === "rejected" ? deliveries[0].reason : deliveries[1].reason;
		}
		if (deliveries[0].status === "rejected") onError(deliveries[0].reason);
	}));
	async function orderHistory(userId) {
		if (typeof topup.getOrderHistory === "function") return topup.getOrderHistory(userId);
		const [active, recent] = await Promise.all([topup.getActiveOrders(userId), topup.getRecentOrders(userId)]);
		return { active, recent };
	}
	bot.action("topup:orders", handler(async (ctx) => {
		const [{ active, recent }, lang] = await Promise.all([orderHistory(String(ctx.from.id)), langOf(ctx)]);
		const code = normalizeLanguage(lang);
		const p = getLangPack(code);
		const ids = new Set(active.map((order) => order.id));
		const orders = [...active, ...recent.filter((order) => !ids.has(order.id))];
		if (!orders.length) {
			return show(ctx, {
				text: p.ordersEmpty,
				reply_markup: { inline_keyboard: [[{ text: p.btnSelectUsdtTier, callback_data: "topup:usdt" }]] },
			});
		}
		const now = Date.now();
		const statusLabel = (order) => order.status === "paid"
			? p.orderShortPaid
			: order.status === "review"
				? p.orderShortReview
				: order.status === "cancelled"
					? p.orderShortCancelled
					: order.expiresAt <= now
						? p.orderShortExpired
						: p.orderShortPending;
		await show(ctx, {
			text: p.ordersSummary(active.length),
			reply_markup: { inline_keyboard: [
				...orders.map((order) => [
					{
						text: `${formatUsdtOrderAmount(order)}U${order.product === "unlimited_code" ? ` · ${p.orderUnlimitedShort}` : ""} · ${statusLabel(order)}`,
						callback_data: `topup:check:${order.id}`,
					},
					...(order.status === "pending" || order.status === "expired" ? [{ text: p.btnCancelOrder, callback_data: `topup:cancel:${order.id}` }] : []),
				]),
				[{ text: p.btnBackUsdtTiers, callback_data: "topup:usdt" }],
			] },
		});
	}));
}
