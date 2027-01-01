import { buildMainPanel } from "./main-panel.js";
import { canonicalTelegramUserId, synchronousAdminRole } from "./admin-auth.js";
import { buildRewardsPanel } from "./rewards-panel.js";
import { acknowledgePanelCallback } from "./panel-callbacks.js";
import { isNotModifiedPanelError, isUneditablePanelError, replyPanelRetry } from "./panel-navigation-guard.js";
import { resolveUserLang, getLangPack } from "./i18n.js";
export { acknowledgePanelCallback } from "./panel-callbacks.js";

const ACCOUNT_PANEL_CALLBACKS = new Set(["back:main"]);

function panelAccount(ledger, userId) {
	return (ledger.ensurePanelAccount ?? ledger.ensureAccount).call(ledger, userId);
}

function claimedOn(account) {
	return account.dailyClaimed === true && /^\d{4}-\d{2}-\d{2}$/.test(account.today?.date) ? account.today.date : undefined;
}

function panelAlreadyShowsClaimedToday(ctx, account) {
	const date = claimedOn(account);
	if (!date) return false;
	const msg = ctx.callbackQuery?.message;
	if (typeof msg?.text !== "string") return false;
	const bal = String(account.balanceTokens);
	const hasBal = msg.text.includes(`${bal}token`) || msg.text.includes(`${bal} tokens`);
	if (!hasBal) return false;
	if (typeof account.inviteRewards === "number") {
		const inv = String(account.inviteRewards);
		const invRe = new RegExp(`(?::|：)\\s*${inv}(?:\\D|$)`);
		if (!msg.text.includes(`你一共邀请的人数:${inv}`) && !invRe.test(msg.text)) return false;
	}
	const rows = msg.reply_markup?.inline_keyboard;
	if (!Array.isArray(rows)) return false;
	return rows.some((row) => Array.isArray(row) && row.some((btn) => btn?.callback_data === "rewards:daily" && typeof btn.text === "string" && btn.text.startsWith(`✓ ${date}`)));
}

export const BOT_COMMANDS = [
	{ command: "start", description: "主菜单与余额" },
	{ command: "model", description: "换模型 / 调速度" },
	{ command: "draw", description: "AI 画图" },
	{ command: "chat", description: "多对话切换" },
	{ command: "files", description: "查看/下载文件" },
	{ command: "clear", description: "清空当前对话" },
	{ command: "stop", description: "停止生成" },
	{ command: "lang", description: "🌐 语言选择 / Language" },
	{ command: "help", description: "使用帮助 / Help" },
];

export async function configureCommandMenu(telegram, { adminUserIds = [] } = {}) {
	const adminCommands = [...BOT_COMMANDS, { command: "admin", description: "打开管理员后台" }];
	const registrations = [
		() => telegram.setMyCommands(BOT_COMMANDS),
		() => telegram.setChatMenuButton({ menuButton: { type: "commands" } }),
		...[...adminUserIds].map((userId) => () => {
			const scope = { type: "chat", chat_id: Number(userId) };
			return telegram.setMyCommands(adminCommands, { scope })
				.catch(() => console.warn("Administrator command menu could not be configured"));
		}),
	];
	// The button, default commands and per-chat scopes are independent.
	// Keep registration bounded to two requests, without serial startup RTTs.
	let next = 0;
	async function registerNext() {
		while (next < registrations.length) await registrations[next++]();
	}
	await Promise.all([registerNext(), registerNext()]);
}

export async function sendMainPanel(telegram, { ledger, isAdmin, joinUrl, topupEnabled = false, invitePromo, userProfiles = null }, userId, chatId = userId, { messageId, isCurrent = () => true, prefetchedLang } = {}) {
	const accountId = canonicalTelegramUserId(userId);
	if (!accountId || canonicalTelegramUserId(chatId) !== accountId) throw new Error("Invalid private panel recipient");
	const [account, lang] = await Promise.all([
		panelAccount(ledger, accountId),
		prefetchedLang !== undefined ? prefetchedLang : resolveUserLang(userProfiles, accountId),
	]);
	const { text, ...extra } = buildMainPanel({
		balance: account.balanceTokens,
		claimedOn: claimedOn(account),
		dailyTokens: account.today.chargedTokens,
		dailyMessages: account.today.messages,
		admin: synchronousAdminRole(isAdmin, accountId) === true,
		joinUrl,
		topupEnabled,
		unlimitedPromo: invitePromo?.getStatus?.(accountId) ?? null,
		lang,
	});
	if (!isCurrent()) return;
	if (messageId !== undefined) {
		try { return await telegram.editMessageText(chatId, messageId, undefined, text, extra); }
		catch (error) {
			if (!String(error?.description || error?.response?.description || "").includes("message is not modified")) throw error;
			return true;
		}
	}
	return telegram.sendMessage(chatId, text, extra);
}

// Install after private-chat authorization and membership verification.
export function installMainPanelRoutes(bot, { ledger, isAdmin, joinUrl, referrals, topupEnabled = false, dailyClaimDisplay, invitePromo, userProfiles = null }) {
	bot.use(async (ctx, next) => {
		acknowledgePanelCallback(ctx);
		// Main panels need an account here. Rewards fetch their account and
		// invite link together after authorization; unrelated routes do neither.
		const needsAccount = ctx.callbackQuery
			? ACCOUNT_PANEL_CALLBACKS.has(ctx.callbackQuery.data)
			: !ctx.state.membershipMainPanelShown && /^\/start(?:@\w+)?(?:\s|$)/i.test(ctx.message?.text || "");
		if (!needsAccount) return next();
		try {
			const [account, lang] = await Promise.all([accountFor(ctx), resolveUserLang(userProfiles, ctx.from?.id)]);
			ctx.state.tokenAccount = account;
			ctx.state.userLang = lang;
		}
		catch (error) { await replyPanelRetry(ctx).catch(() => {}); throw error; }
		return next();
	});

	async function accountFor(ctx) {
		const started = performance.now();
		try {
			const account = await panelAccount(ledger, String(ctx.from.id));
			dailyClaimDisplay?.remember(ctx, account);
			return account;
		}
		finally { ctx.state.panelAccountMs = (ctx.state.panelAccountMs || 0) + performance.now() - started; }
	}

	async function panelFor(ctx) {
		const uid = String(ctx.from.id);
		const account = ctx.state.tokenAccount;
		const lang = ctx.state.userLang ?? await resolveUserLang(userProfiles, uid);
		return buildMainPanel({
			balance: account.balanceTokens,
			claimedOn: claimedOn(account),
			dailyTokens: account.today.chargedTokens,
			dailyMessages: account.today.messages,
			admin: synchronousAdminRole(isAdmin, uid) === true,
			joinUrl,
			topupEnabled,
			unlimitedPromo: invitePromo?.getStatus?.(uid) ?? null,
			lang,
		});
	}

	async function inviteLinkFor(ctx) {
		const userId = String(ctx.from.id);
		const inviteStarted = performance.now();
		try { return await referrals.getInviteLink(userId); }
		finally { ctx.state.inviteLinkMs = (ctx.state.inviteLinkMs || 0) + performance.now() - inviteStarted; }
	}

	async function rewardsFor(ctx, { refreshAccount = false, inviteLink, prefetchedLang } = {}) {
		const uid = String(ctx.from.id);
		const [account, link, lang] = await Promise.all([
			refreshAccount || !ctx.state.tokenAccount ? accountFor(ctx) : ctx.state.tokenAccount,
			inviteLink ?? inviteLinkFor(ctx),
			prefetchedLang !== undefined ? prefetchedLang : resolveUserLang(userProfiles, uid),
		]);
		return buildRewardsPanel({
			balance: account.balanceTokens, inviteRewards: account.inviteRewards, inviteLink: link,
			claimedOn: claimedOn(account),
			referralMilestones: account.referralMilestones,
			unlimitedPromo: invitePromo?.getStatus?.(uid) ?? null,
			lang,
		});
	}

	async function editPanel(ctx, panel) {
		const { text, ...extra } = panel;
		if (ctx.callbackQuery?.message?.photo) {
			await sendTimed(ctx, () => ctx.reply(text, extra));
			void ctx.deleteMessage().catch(() => {});
			return;
		}
		try { await sendTimed(ctx, () => ctx.editMessageText(text, extra)); }
		catch (error) {
			if (isNotModifiedPanelError(error)) return;
			if (isUneditablePanelError(error)) {
				await sendTimed(ctx, () => replyPanelRetry(ctx, "expired"));
				return;
			}
			throw error;
		}
	}

	function action(data, readOnly, task) {
		bot.action(data, async (ctx) => {
			const acknowledgement = acknowledgePanelCallback(ctx);
			try { return await task(ctx); }
			catch (error) { await replyPanelRetry(ctx).catch(() => {}); throw error; }
			// The shared acknowledgement already observes errors and has a network
			// deadline. Read-only displays release their update slot when visible.
			finally { if (!readOnly) await acknowledgement; }
		});
	}

	async function sendTimed(ctx, action) {
		const started = performance.now();
		try { return await action(); }
		finally { ctx.state.panelSendMs = (ctx.state.panelSendMs || 0) + performance.now() - started; }
	}

	bot.start(async (ctx) => {
		if (ctx.state.membershipMainPanelShown) return;
		const { text, ...extra } = await panelFor(ctx);
		await sendTimed(ctx, () => ctx.reply(text, extra));
	});

	action("balance:claim", true, async (ctx) => {
		await rewardsFor(ctx).then((panel) => editPanel(ctx, panel));
	});

	action("rewards:daily", false, async (ctx) => {
		if (dailyClaimDisplay?.isDisplay(ctx)) {
			ctx.state.dailyClaimDisplayHit = true;
			// The membership gate admitted only a display for this update. Never
			// turn it into a mutation if its date changes while reads are pending.
			const [account, lang] = await Promise.all([accountFor(ctx), resolveUserLang(userProfiles, ctx.from?.id)]);
			const sameDay = dailyClaimDisplay.isSameDay(ctx);
			const skipEdit = sameDay && panelAlreadyShowsClaimedToday(ctx, account);
			const replyTask = (async () => {
				const replyStarted = performance.now();
				const msg = lang === "zh"
					? (sameDay ? "今天已经领取过了，明天再来领取。" : "领取日期已更新，请再次点击领取。")
					: (sameDay ? "You already claimed today's bonus. Come back tomorrow!" : "Daily reset updated — please tap Claim again.");
				try { await ctx.reply(msg); }
				finally { ctx.state.dailyReplyMs = performance.now() - replyStarted; }
			})();
			if (skipEdit) { await replyTask; return; }
			ctx.state.tokenAccount = account;
			const panel = await rewardsFor(ctx, { refreshAccount: false, prefetchedLang: lang });
			await Promise.all([editPanel(ctx, panel), replyTask]);
			return;
		}
		const claim = (async () => {
			const claimStarted = performance.now();
			try {
				const claimed = await ledger.claimDaily(String(ctx.from.id), { initializeAccount: true });
				dailyClaimDisplay?.remember(ctx, claimed);
				return claimed;
			}
			finally { ctx.state.claimMs = performance.now() - claimStarted; }
		})();
		// Both operations have already passed authorization. Overlap their
		// durable writes, then render from the latest committed account snapshot.
		const inviteLink = inviteLinkFor(ctx);
		const langPromise = resolveUserLang(userProfiles, ctx.from?.id);
		await Promise.all([
			acknowledgePanelCallback(ctx),
			Promise.all([claim, inviteLink, langPromise]).then(([claimed, link, lang]) => {
				if (claimed && !claimed.claimedNow && panelAlreadyShowsClaimedToday(ctx, claimed)) return null;
				if (claimed && typeof claimed.balanceTokens === "number" && claimed.today && typeof claimed.inviteRewards === "number" && claimed.referralMilestones !== undefined) {
					return buildRewardsPanel({
						balance: claimed.balanceTokens, inviteRewards: claimed.inviteRewards, inviteLink: link,
						claimedOn: claimedOn(claimed), referralMilestones: claimed.referralMilestones,
						unlimitedPromo: invitePromo?.getStatus?.(String(ctx.from.id)) ?? null,
						lang,
					});
				}
				return rewardsFor(ctx, { refreshAccount: true, inviteLink: link, prefetchedLang: lang });
			}).then((panel) => panel ? editPanel(ctx, panel) : undefined),
			Promise.all([claim, langPromise]).then(async ([claimed, lang]) => {
				const replyStarted = performance.now();
				const msg = lang === "zh"
					? (claimed.claimedNow ? "已领取今日 600 万 token。" : "今天已经领取过了，明天再来领取。")
					: (claimed.claimedNow ? "✅ Claimed today's 6,000,000 tokens!" : "You already claimed today's bonus. Come back tomorrow!");
				try { await ctx.reply(msg); }
				finally { ctx.state.dailyReplyMs = performance.now() - replyStarted; }
			}),
		]);
	});

	action("rewards:invite", true, async (ctx) => {
		await rewardsFor(ctx).then((panel) => editPanel(ctx, panel));
	});

	action("back:main", true, async (ctx) => {
		await panelFor(ctx).then((panel) => editPanel(ctx, panel));
	});
}
