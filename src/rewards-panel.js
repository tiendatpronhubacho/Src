import { formatTelegramReply } from "./telegram-format.js";
import { REFERRAL_MILESTONE_TIERS } from "./referral-milestone-policy.js";
import { validBotUsername } from "./telegram-bot-identity.js";
import { getLangPack, formatEndLabelForLang } from "./i18n.js";
import { normalizeLanguage } from "./user-language.js";

function count(value, name) {
	if (!Number.isSafeInteger(value) || value < 0) throw new RangeError(name + " must be a nonnegative safe integer");
	return String(value);
}

function validateInviteLink(inviteLink) {
	const url = new URL(inviteLink);
	if (typeof inviteLink !== "string" || /[\u0000-\u0020\u007f]/.test(inviteLink)
		|| url.protocol !== "https:" || url.hostname !== "t.me" || url.port || url.username || url.password || url.hash
		|| !validBotUsername(url.pathname.slice(1)) || !/^ref_[A-Za-z0-9_-]{22}$/.test(url.searchParams.get("start") || "")
		|| [...url.searchParams.keys()].length !== 1) {
		throw new Error("A dedicated Telegram bot referral link is required");
	}
	return inviteLink;
}

export function buildInviteShareText(inviteLink, lang = "zh") {
	const p = getLangPack(lang);
	return validateInviteLink(inviteLink) + "\n" + p.inviteShareCopy;
}

export function buildInviteShareUrl(inviteLink, lang = "zh") {
	const p = getLangPack(lang);
	const url = new URL("https://t.me/share/url");
	url.searchParams.set("url", validateInviteLink(inviteLink));
	url.searchParams.set("text", p.inviteShareCopy);
	return url.href;
}

const milestoneTime = new Intl.DateTimeFormat("zh-CN", {
	timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit",
	hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
});

function milestonePanel(milestones, code) {
	if (!milestones?.active) return "";
	const progress = count(milestones.count, "referralMilestones.count");
	if (milestones.count > 100 || typeof milestones.startedAt !== "string") {
		throw new RangeError("Invalid referral milestone progress");
	}
	const startedAt = new Date(milestones.startedAt);
	if (!Number.isFinite(startedAt.getTime())) throw new RangeError("Invalid referral milestone start time");
	const started = milestoneTime.format(startedAt);
	const awarded = new Set(milestones.awardedThresholds || []);
	if (code === "zh") {
		const tiers = REFERRAL_MILESTONE_TIERS.map(({ threshold, rewardTokens }) => {
			const reward = rewardTokens >= 100_000_000 ? rewardTokens / 100_000_000 + " 亿" : rewardTokens / 10_000 + " 万";
			return `${threshold} 人 → 额外 +${reward} token${awarded.has(threshold) ? "（已领取）" : ""}`;
		}).join("\n");
		const next = milestones.capped ? "已完成 100 人阶梯，之后每位有效邀请仍奖励 400 万/人（不封顶）。"
			: `下档目标: ${count(milestones.nextThreshold, "referralMilestones.nextThreshold")} 人`;
		return `\n\n🎯 **阶梯邀请奖励**\n活动启用时间: ${started}（北京时间）\n本轮有效邀请: ${progress}/100 人\n已到账阶梯奖励: ${count(milestones.bonusTokens, "referralMilestones.bonusTokens")} token\n${next}\n\n${tiers}\n\n各档奖励分别追加，每档只发一次；100 人后停止阶梯奖励，每人 400 万基础奖励继续（不封顶）。\n仅统计活动启用后的新有效邀请；历史邀请和启用前待验证的邀请不计入本轮。`;
	}
	const tiers = REFERRAL_MILESTONE_TIERS.map(({ threshold, rewardTokens }) => {
		const reward = `${rewardTokens / 1_000_000}M`;
		return `${threshold} invites → Bonus +${reward} tokens${awarded.has(threshold) ? " (Claimed)" : ""}`;
	}).join("\n");
	const next = milestones.capped ? "Completed 100-invite tier! Every new verified invite still earns 4M tokens (unlimited)."
		: `Next tier: ${count(milestones.nextThreshold, "referralMilestones.nextThreshold")} invites`;
	return `\n\n🎯 **Milestone Invite Bonuses**\nStarted: ${started} (UTC+8)\nProgress: ${progress}/100 invites\nEarned Bonus: ${count(milestones.bonusTokens, "referralMilestones.bonusTokens")} tokens\n${next}\n\n${tiers}`;
}

function unlimitedPromoPanel(promo, code) {
	if (!promo?.active) return "";
	const endText = formatEndLabelForLang(promo.endLabel, code);
	if (code === "zh") {
		if (promo.source === "code" && promo.unlocked) {
			return `\n\n🎉 **限时无限 token 福利已生效**\n有效期至: ${promo.endLabel}（北京时间）\n规则: 福利期内使用所有功能均不扣费；${promo.endLabel} 到期后自动恢复正常计费，原有余额与每日/邀请奖励不受影响。`;
		}
		const statusText = promo.unlocked
			? `🎉 已解锁无限用（生效至 ${promo.endLabel}）`
			: `还差 ${count(promo.remaining, "unlimitedPromo.remaining")} 人解锁`;
		return `\n\n🔥 **限时福利（满 ${count(promo.threshold, "unlimitedPromo.threshold")} 人无限用）**\n活动时间: ${promo.startLabel} ～ ${promo.endLabel}（北京时间）\n当前进度: ${count(promo.count, "unlimitedPromo.count")}/${count(promo.threshold, "unlimitedPromo.threshold")} 人（${statusText}）\n规则: 仅统计活动开始后新邀请的有效好友；满 ${count(promo.threshold, "unlimitedPromo.threshold")} 人立即解锁无限使用 token，持续至 ${promo.endLabel} 自动恢复正常计费（原有余额与 400 万/人奖励不受影响）。`;
	}
	if (promo.source === "code" && promo.unlocked) {
		return `\n\n🎉 **Limited Unlimited Tokens Active**\nValid until: ${endText}\nZero token deductions during the promo; normal billing restores automatically afterward with your original balance preserved.`;
	}
	const statusText = promo.unlocked
		? `🎉 Unlocked (valid until ${endText})`
		: `${count(promo.remaining, "unlimitedPromo.remaining")} more needed`;
	return `\n\n🔥 **Limited Promo (Invite ${count(promo.threshold, "unlimitedPromo.threshold")} for Unlimited Tokens)**\nValid until: ${endText}\nProgress: ${count(promo.count, "unlimitedPromo.count")}/${count(promo.threshold, "unlimitedPromo.threshold")} (${statusText})`;
}

export function buildRewardsPanel({ balance = 0, inviteLink, inviteRewards = 0, referralMilestones, claimedOn, unlimitedPromo = null, lang = "zh" } = {}) {
	const code = normalizeLanguage(lang);
	const p = getLangPack(code);
	const shareUrl = buildInviteShareUrl(inviteLink, code);
	const shareText = buildInviteShareText(inviteLink, code);
	const endText = unlimitedPromo?.endLabel ? formatEndLabelForLang(unlimitedPromo.endLabel, code) : "";
	const balStr = count(balance, "balance");
	const balanceDisplay = unlimitedPromo?.active && unlimitedPromo?.unlocked && unlimitedPromo?.source === "code"
		? p.rewardsBalanceCode(endText, balStr)
		: (code === "zh" ? `${balStr}token` : `${balStr} tokens`);
	const source = `${p.rewardsTitle}\n${p.rewardsBalanceLabel}: ${balanceDisplay}\n\n${p.rewardsInviteRule}\n&#32;&#32;${p.rewardsYourLink}[${inviteLink}](${inviteLink})\n&#32;&#32;${p.rewardsInvitedCount}${count(inviteRewards, "inviteRewards")}${unlimitedPromoPanel(unlimitedPromo, code)}${milestonePanel(referralMilestones, code)}`;
	const parts = formatTelegramReply(source, 4096);
	if (parts.length !== 1) throw new RangeError("The rewards panel exceeds Telegram's message limit");
	return {
		...parts[0],
		reply_markup: { inline_keyboard: [
			[{ text: claimedOn ? p.btnRewardsClaimed(claimedOn) : p.btnRewardsClaim, callback_data: "rewards:daily" }],
			[{ text: p.btnRewardsInvite, url: shareUrl }],
			[{ text: p.btnRewardsCopy, copy_text: { text: shareText } }],
			[{ text: p.btnBackMainPanel, callback_data: "back:main" }],
		] },
		link_preview_options: { is_disabled: true },
	};
}
