import { acknowledgeEmptyPanelCallback } from "./panel-callbacks.js";
import { ANY_REDEMPTION_CODE_SOURCE, RMB_CODE_SOURCE, UNLIMITED_CODE_SOURCE } from "./rmb-code-format.js";
import { resolveUserLang, getLangPack, formatEndLabelForLang } from "./i18n.js";
import { normalizeLanguage } from "./user-language.js";
import { REDEEM_CANCEL_WORDS } from "./topup-i18n.js";

const INPUT_TTL_MS = 10 * 60_000;
const ATTEMPT_WINDOW_MS = 60_000;
const MAX_ATTEMPTS = 5;
const FAIL_LOCK_1_MS = 15 * 60_000;
const FAIL_LOCK_2_MS = 60 * 60_000;
const MAX_USERS = 10_000;
const HAS_CODE = new RegExp(ANY_REDEMPTION_CODE_SOURCE, "i");
const PURE_RMB_CODE = new RegExp("^" + RMB_CODE_SOURCE + "$", "i");
const PURE_UNLIMITED_CODE = new RegExp("^" + UNLIMITED_CODE_SOURCE + "$", "i");
const number = new Intl.NumberFormat("en-US");

// Inspect both text and media captions before any command or model route runs.
// A complete bearer code embedded in prose must never become model input.
export function inspectRmbRedemptionInput(ctx) {
	const message = ctx?.message || ctx?.update?.message;
	const text = typeof message?.text === "string" ? message.text.trim() : "";
	const caption = typeof message?.caption === "string" ? message.caption.trim() : "";
	const textHasCode = text !== "" && HAS_CODE.test(text);
	const captionHasCode = caption !== "" && HAS_CODE.test(caption);
	const hasCode = textHasCode || captionHasCode;
	const pureRmb = textHasCode && !captionHasCode && !caption && PURE_RMB_CODE.test(text);
	const pureUnlimited = textHasCode && !captionHasCode && !caption && PURE_UNLIMITED_CODE.test(text);
	const pure = pureRmb || pureUnlimited;
	const kind = pureUnlimited ? "unlimited" : pureRmb ? "rmb" : undefined;
	return { hasCode, fromCaption: captionHasCode, mixed: hasCode && !pure, code: pure ? text.toUpperCase() : undefined, kind };
}

function numericId(value) { return Number.isSafeInteger(value) && value > 0; }
function privateActor(ctx) {
	const actor = ctx.from, chat = ctx.chat;
	if (!numericId(actor?.id) || actor.is_bot === true || chat?.type !== "private" || chat.id !== actor.id) return false;
	const sender = ctx.message?.from;
	if (sender && (sender.id !== actor.id || sender.is_bot === true)) return false;
	const callback = ctx.callbackQuery;
	return !callback || callback.from?.id === actor.id && callback.from.is_bot !== true
		&& callback.message?.chat?.type === "private" && callback.message.chat.id === actor.id;
}
function ownBotCallback(ctx) {
	const callback = ctx.callbackQuery, message = callback?.message;
	if (!privateActor(ctx) || callback.inline_message_id !== undefined || !numericId(message?.message_id)
		|| !numericId(ctx.botInfo?.id) || message.from?.id !== ctx.botInfo.id || message.from.is_bot !== true) return false;
	return !["forward_origin", "forward_from", "forward_from_chat", "forward_date", "forward_sender_name", "forward_signature", "via_bot"]
		.some((name) => message[name] !== undefined);
}

// Install after the existing access, human-verification and membership gates.
export function installRmbRedemptionRoutes(bot, { ledger, unlimitedCodePromo = null, isAlreadyUnlimited = null, userProfiles = null, ensureFreshAccess, now = Date.now, onError = () => {}, maxUsers = MAX_USERS, sweepIntervalMs = 60_000 }) {
	if (!Number.isSafeInteger(maxUsers) || maxUsers < 1 || !Number.isSafeInteger(sweepIntervalMs) || sweepIntervalMs < 1) throw new TypeError("Invalid redemption limits");
	const waiting = new Map(), attempts = new Map(), failLocks = new Map(), inFlight = new Set(), inFlightCodes = new Set();
	const opening = new Map();
	let closed = false;
	// An input session belongs to the user across all their panel messages.
	// Keep a watermark only while an open request can still arrive out of order.
	function trackPrompt(ctx, next) {
		if (ctx.callbackQuery?.data !== "topup:cny:redeem" || closed || !ownBotCallback(ctx)) return next();
		const user = String(ctx.from.id);
		const pending = opening.get(user) ?? { count: 0, latest: 0 };
		opening.set(user, pending);
		pending.count++;
		return dispatch();
		async function dispatch() {
			try { return await next(); }
			finally { if (--pending.count === 0) opening.delete(user); }
		}
	}
	function acceptPromptIntent(user, sequence) {
		if (!Number.isSafeInteger(sequence) || sequence <= 0) return true;
		const pending = opening.get(user);
		if (pending?.latest > sequence || waiting.get(user)?.sequence > sequence) return false;
		if (pending) pending.latest = sequence;
		return true;
	}
	function sweep() {
		const time = now();
		for (const [user, session] of waiting) if (session.expiresAt <= time) waiting.delete(user);
		for (const [user, recent] of attempts) {
			const active = recent.filter((at) => time >= at && time - at < ATTEMPT_WINDOW_MS);
			if (active.length) attempts.set(user, active); else attempts.delete(user);
		}
		for (const [user, rec] of failLocks) {
			if (rec.lockedUntil <= time && time - rec.lastFailAt >= FAIL_LOCK_2_MS) failLocks.delete(user);
		}
	}
	function failLockRemainingMs(user) {
		const rec = failLocks.get(user);
		if (!rec) return 0;
		const rem = rec.lockedUntil - now();
		return rem > 0 ? rem : 0;
	}
	function recordFailure(user) {
		const time = now();
		const prev = failLocks.get(user);
		const count = prev && time - prev.lastFailAt < FAIL_LOCK_2_MS ? prev.count + 1 : 1;
		let lockedUntil = prev?.lockedUntil > time ? prev.lockedUntil : 0;
		if (count >= 10) lockedUntil = Math.max(lockedUntil, time + FAIL_LOCK_2_MS);
		else if (count >= 5) lockedUntil = Math.max(lockedUntil, time + FAIL_LOCK_1_MS);
		if (!failLocks.has(user) && failLocks.size >= maxUsers) {
			sweep();
			while (failLocks.size >= maxUsers) failLocks.delete(failLocks.keys().next().value);
		}
		failLocks.delete(user);
		failLocks.set(user, { count, lastFailAt: time, lockedUntil });
	}
	function clearFailures(user) {
		failLocks.delete(user);
		attempts.delete(user);
	}
	const timer = setInterval(sweep, sweepIntervalMs);
	timer.unref?.();
	function report(error) {
		try { Promise.resolve(onError(error)).catch(() => {}); } catch {}
	}
	function removeSensitiveMessage(ctx) {
		// Deletion is best effort and is started before all rejection branches.
		// Telegram latency must not hold the ledger operation or its user lock.
		if (ctx?.state?.rmbMessageDeleted) return;
		try {
			if (ctx?.state) ctx.state.rmbMessageDeleted = true;
			Promise.resolve(ctx.deleteMessage?.()).catch(() => {});
		} catch {}
	}
	function attempt(user) {
		const time = now();
		const recent = (attempts.get(user) || []).filter((at) => time >= at && time - at < ATTEMPT_WINDOW_MS);
		if (recent.length >= MAX_ATTEMPTS) return false;
		if (!attempts.has(user) && attempts.size >= maxUsers) {
			sweep();
			if (attempts.size >= maxUsers) return false;
		}
		recent.push(time);
		attempts.set(user, recent);
		return true;
	}
	const backMarkup = (p) => ({ reply_markup: { inline_keyboard: [[{ text: p.btnBackCny, callback_data: "topup:cny" }]] } });
	const mainMarkup = (p) => ({ reply_markup: { inline_keyboard: [[{ text: p.btnBackMainPanel, callback_data: "back:main" }]] } });

	bot.use(async (ctx, next) => {
		const input = inspectRmbRedemptionInput(ctx);
		const redeemButton = ctx.callbackQuery?.data === "topup:cny:redeem";
		if (!privateActor(ctx)) return input.hasCode || redeemButton ? undefined : next();
		const user = String(ctx.from.id);
		if (input.hasCode) removeSensitiveMessage(ctx);
		if (closed) {
			if (input.hasCode || redeemButton) {
				const p = getLangPack(await resolveUserLang(userProfiles, user));
				await ctx.reply(p.redeemClosed);
			}
			return input.hasCode || redeemButton ? undefined : next();
		}
		if (ctx.callbackQuery) {
			const sequence = ctx.state?.taskPriority;
			if (!redeemButton) {
				if ((waiting.size || opening.size) && acceptPromptIntent(user, sequence)) waiting.delete(user);
				return next();
			}
			if (!ownBotCallback(ctx)) return;
			const acknowledgement = acknowledgeEmptyPanelCallback(ctx);
			if (!acceptPromptIntent(user, sequence)) return acknowledgement;
			try {
				const p = getLangPack(await resolveUserLang(userProfiles, user));
				if (!waiting.has(user) && waiting.size >= maxUsers) sweep();
				if (!waiting.has(user) && waiting.size >= maxUsers) return await ctx.reply(p.redeemBusy);
				waiting.set(user, { expiresAt: now() + INPUT_TTL_MS, sequence });
				await ctx.reply(p.redeemPrompt, backMarkup(p));
			} finally { await acknowledgement; }
			return;
		}
		const text = ctx.message?.text;
		const session = waiting.get(user);
		if (!input.hasCode && (!session || typeof text !== "string")) return next();
		const lang = normalizeLanguage(await resolveUserLang(userProfiles, user));
		const p = getLangPack(lang);
		if (session && now() >= session.expiresAt) {
			waiting.delete(user);
			await ctx.reply(p.redeemExpired);
			return;
		}
		// Commands containing a code are sensitive input, never command payloads.
		if (!input.hasCode) {
			const value = text.trim();
			if (REDEEM_CANCEL_WORDS.has(value.toLowerCase())) {
				waiting.delete(user); await ctx.reply(p.redeemCancelled, backMarkup(p)); return;
			}
			if (value.startsWith("/")) { waiting.delete(user); return next(); }
		}
		const lockRemMs = failLockRemainingMs(user);
		if (lockRemMs > 0) {
			const mins = Math.max(1, Math.ceil(lockRemMs / 60_000));
			await ctx.reply(p.redeemLocked(mins));
			return;
		}
		if (input.fromCaption) {
			await ctx.reply(p.redeemCaptionErr);
			return;
		}
		if (!input.code) {
			if (!attempt(user)) { recordFailure(user); await ctx.reply(p.redeemTooManyInvalid); return; }
			recordFailure(user);
			await ctx.reply(input.hasCode ? p.redeemMixedCode : p.redeemInvalidCode);
			return;
		}
		if (inFlight.has(user)) { await ctx.reply(p.redeemUserInFlight); return; }
		if (inFlightCodes.has(input.code)) { await ctx.reply(p.redeemCodeInFlight); return; }
		if (inFlight.size >= maxUsers) { await ctx.reply(p.redeemBusy); return; }
		inFlight.add(user);
		inFlightCodes.add(input.code);
		let result;
		let unlimitedResult = null;
		let existingBalance = null;
		try {
			if (typeof ensureFreshAccess === "function") {
				const freshOk = await ensureFreshAccess(ctx);
				if (!freshOk) return;
			}
			if (input.kind === "unlimited") {
				if (!unlimitedCodePromo) {
					attempt(user);
					recordFailure(user);
					await ctx.reply(p.redeemInvalidCode);
					return;
				}
				const alreadyExternal = typeof isAlreadyUnlimited === "function" ? isAlreadyUnlimited(user) === true : false;
				unlimitedResult = await unlimitedCodePromo.redeem(user, input.code, now(), { alreadyUnlockedExternal: alreadyExternal });
				if (!unlimitedResult?.ok) {
					if (unlimitedResult?.reason === "expired") {
						await ctx.reply(p.redeemPromoExpired(formatEndLabelForLang(unlimitedResult.endLabel, lang)));
					} else if (unlimitedResult?.reason === "already_unlocked") {
						if (waiting.get(user) === session) waiting.delete(user);
						await ctx.reply(p.redeemAlreadyUnlocked(formatEndLabelForLang(unlimitedResult.endLabel, lang)), mainMarkup(p));
					} else {
						attempt(user);
						recordFailure(user);
						await ctx.reply(p.redeemInvalidCode);
					}
					return;
				}
				try {
					const acc = await ledger.ensureAccount(user);
					if (typeof acc?.balanceTokens === "number") existingBalance = acc.balanceTokens;
				} catch {}
			} else {
				result = await ledger.redeemRmbCode(user, input.code);
			}
		}
		catch (error) {
			if (error?.code === "INVALID_RMB_CODE" || error?.code === "RMB_CODE_UNAVAILABLE") {
				attempt(user);
				recordFailure(user);
				await ctx.reply(p.redeemInvalidCode);
			}
			else { report(error); await ctx.reply(p.redeemTempError); }
			return;
		} finally { inFlight.delete(user); inFlightCodes.delete(input.code); }
		clearFailures(user);
		if (waiting.get(user) === session) waiting.delete(user);
		try {
			if (unlimitedResult?.ok) {
				const balFmt = existingBalance !== null ? number.format(existingBalance) : null;
				await ctx.reply(
					p.redeemSuccessUnl(formatEndLabelForLang(unlimitedResult.endLabel, lang), balFmt),
					mainMarkup(p),
				);
			} else {
				await ctx.reply(
					p.redeemSuccessTok(number.format(result.tokens), number.format(result.account.balanceTokens)),
					mainMarkup(p),
				);
			}
		} catch (error) { report(error); }
	});
	return {
		trackPrompt,
		close() { closed = true; clearInterval(timer); waiting.clear(); attempts.clear(); failLocks.clear(); opening.clear(); },
		get state() { return { waiting: waiting.size, attemptUsers: attempts.size, inFlight: inFlight.size, closed }; },
	};
}
