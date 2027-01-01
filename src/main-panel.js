import { formatTelegramReply } from "./telegram-format.js";
import { getLangPack, formatEndLabelForLang } from "./i18n.js";
import { normalizeLanguage } from "./user-language.js";

const numbers = new Intl.NumberFormat("en-US", { maximumFractionDigits: 20 });

function displayNumber(value, name, integer = false) {
	if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || (integer && !Number.isSafeInteger(value))) {
		throw new RangeError(name + " must be a nonnegative " + (integer ? "safe integer" : "finite number"));
	}
	return numbers.format(value);
}

const introCache = new Map();
function introFor(code, introSource) {
	let cached = introCache.get(code);
	if (!cached) {
		const [parsed] = formatTelegramReply(introSource, 4096);
		cached = { source: introSource, parsed };
		introCache.set(code, cached);
	}
	return cached;
}

export function buildMainPanel({ balance = 0, dailyTokens = 0, dailyMessages = 0, claimedOn, admin = false, joinUrl = String(process.env.TELEGRAM_COMMUNITY_GROUP_URL || "https://t.me/your_group").trim(), topupEnabled = false, unlimitedPromo = null, lang = "zh" } = {}) {
	const url = new URL(joinUrl);
	if (url.protocol !== "https:" || url.hostname !== "t.me" || url.username || url.password || !url.pathname.slice(1)) {
		throw new Error("The group join URL must be an HTTPS t.me link");
	}
	const code = normalizeLanguage(lang);
	const p = getLangPack(code);
	const introEntry = introFor(code, p.intro);
	const displayedBalance = admin ? p.unlimitedWord : displayNumber(balance, "balance");
	const promoUnlocked = !admin && Boolean(unlimitedPromo?.active && unlimitedPromo?.unlocked);
	const isCodePromo = promoUnlocked && unlimitedPromo?.source === "code";
	const endText = unlimitedPromo?.endLabel ? formatEndLabelForLang(unlimitedPromo.endLabel, code) : "";
	const msgCount = displayNumber(dailyMessages, "dailyMessages", true);
	const dailyUsed = displayNumber(dailyTokens, "dailyTokens", true);
	const balanceLine = promoUnlocked
		? (isCodePromo
			? p.balanceCodeUnlimited(endText, displayedBalance, msgCount)
			: p.balanceInviteUnlimited(endText, displayedBalance, msgCount))
		: p.balanceNormal(displayedBalance, dailyUsed, msgCount);
	const promoLine = unlimitedPromo?.active
		? (unlimitedPromo.unlocked
			? (isCodePromo
				? p.promoCodeActive(endText)
				: p.promoInviteActive(unlimitedPromo.threshold, endText))
			: p.promoInviteProgress(endText, unlimitedPromo.threshold, unlimitedPromo.count))
		: "";
	const tail = `${balanceLine}\n${p.dailyInviteLine}${promoLine}\n\n${p.groupLine(joinUrl)}`;
	const simpleLink = typeof joinUrl === "string" && /^https:\/\/t\.me\/[A-Za-z0-9_+]{1,64}$/.test(joinUrl);
	const parts = formatTelegramReply(simpleLink ? tail : introEntry.source + "\n\n" + tail, 4096);
	if (parts.length !== 1) throw new RangeError("The main panel exceeds Telegram's message limit");
	const body = parts[0];
	if (simpleLink) {
		const offset = introEntry.parsed.text.length + 2;
		body.text = introEntry.parsed.text + "\n\n" + body.text;
		if (body.text.length > 4096) throw new RangeError("The main panel exceeds Telegram's message limit");
		for (const entity of body.entities) entity.offset += offset;
		body.entities = [...introEntry.parsed.entities.map((entity) => ({ ...entity })), ...body.entities];
	}
	return {
		...body,
		reply_markup: { inline_keyboard: [[
			{ text: claimedOn ? p.btnClaimed : p.btnClaimDaily, callback_data: "balance:claim" },
			{ text: p.btnJoinGroup, url: joinUrl },
		], [
			{ text: p.btnClearChat, callback_data: "conversation:clear" },
			topupEnabled ? { text: p.btnTopup, callback_data: "topup:home" } : { text: p.btnTopup, url: String(process.env.TELEGRAM_CHANNEL_URL || "https://t.me/your_channel").trim() },
		], [
			{ text: p.btnSwitchModel, callback_data: "model:home" },
			{ text: p.btnMoreTools, callback_data: "tools:home" },
		],
		...(admin ? [[{ text: p.btnAdmin, callback_data: "admin:home" }]] : []),
		[
			{ text: p.btnModelStatus, callback_data: "model:status" },
			{ text: p.btnLanguage, callback_data: "lang:home" },
		]] },
		link_preview_options: { is_disabled: true },
	};
}
