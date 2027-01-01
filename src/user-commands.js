import { acknowledgeEmptyPanelCallback } from "./panel-callbacks.js";
import { isNotModifiedPanelError, isPanelNavigationCurrent } from "./panel-navigation-guard.js";
import { extractTelegramRetryAfterMs, getChatFloodRemainingMs } from "./telegram-chat-flood.js";
import { buildExportArtifact } from "./export-doc.js";
import { buildLowBalanceKeyboard } from "./quick-actions.js";
import { effortDisplayName } from "./model-selection-routes.js";
import { getModePreset, MODE_PRESETS } from "./user-profile-ext.js";
import { formatBeijingTime, parseScheduleSpec } from "./user-scheduler.js";
import { formatApproxTokens } from "./media-commands.js";
import { chargedTokens } from "./token-ledger.js";
import { isSelfTargetProbeError } from "./self-target-guard.js";
import { resolveUserLang, getLangPack, buildLanguagePanel, formatEndLabelForLang } from "./i18n.js";
import { isSupportedLanguage, getLanguageSpec, normalizeLanguage } from "./user-language.js";

const numbers = new Intl.NumberFormat("en-US", { maximumFractionDigits: 20 });

function commandArg(ctx) {
	const text = String(ctx.message?.text || "").trim();
	const match = /^\/[A-Za-z0-9_]+(?:@[A-Za-z0-9_]+)?(?:\s+([\s\S]*))?$/.exec(text);
	return match?.[1] ? match[1].trim() : "";
}

async function editOrReply(ctx, text, extra = {}) {
	if (ctx.callbackQuery) {
		if (ctx.callbackQuery.message?.photo) {
			await ctx.reply(text, extra);
			void ctx.deleteMessage().catch(() => {});
			return;
		}
		try { await ctx.editMessageText(text, extra); return; }
		catch (err) {
			if (isNotModifiedPanelError(err)) return;
			if (!isPanelNavigationCurrent(ctx)) return;
			if (extractTelegramRetryAfterMs(err) > 0 || getChatFloodRemainingMs(ctx.chat?.id) > 15_000) return;
		}
	}
	await ctx.reply(text, extra);
}

export function installUserCommands(bot, {
	ledger,
	isAdmin,
	invitePromo = null,
	topupEnabled = true,
	modelPreferences,
	modelSelection,
	defaultModel,
	userProfiles,
	quickActionsStore,
	workspaceFiles,
	scheduler,
	dataDir,
	withStorage,
	hasActiveRuntime,
	stopConversationRuntime,
	workQueue,
	conversationReset,
	targetInputGuard,
	skillDisclosure,
	hotConfig,
	dispatchPrompt,
	sanitizeOutput = (t) => t,
	mediaCommands,
	onSelfTargetProbe,
	onError = () => {},
} = {}) {
	function safeCommand(names, handler) {
		for (const name of (Array.isArray(names) ? names : [names])) {
			bot.command(name, async (ctx) => {
				try { await handler(ctx, commandArg(ctx)); }
				catch (error) {
					onError(error, String(ctx.from?.id || "0"));
					await ctx.reply("指令执行暂时失败，请稍后重试。").catch(() => {});
				}
			});
		}
	}

	function safeAction(pattern, handler) {
		bot.action(pattern, async (ctx) => {
			void acknowledgeEmptyPanelCallback(ctx);
			try { await handler(ctx, String(ctx.from.id)); }
			catch (error) {
				onError(error, String(ctx.from?.id || "0"));
				await ctx.reply("操作暂时失败，请稍后重试。").catch(() => {});
			}
		});
	}

	// 0. 🌐 语言选择菜单（支持 16 国国旗与原生语言，英文重点优先）
	safeAction("lang:home", async (ctx, userId) => {
		const lang = await resolveUserLang(userProfiles, userId);
		const panel = buildLanguagePanel(lang);
		await editOrReply(ctx, panel.text, { reply_markup: panel.reply_markup });
	});

	bot.action(/^lang:set:([a-z]{2}(?:-[A-Z]{2})?)$/, async (ctx) => {
		const userId = String(ctx.from.id);
		const target = ctx.match[1];
		if (!isSupportedLanguage(target)) {
			void acknowledgeEmptyPanelCallback(ctx);
			return;
		}
		const spec = getLanguageSpec(target);
		const pack = getLangPack(target);
		void ctx.answerCbQuery(pack.langToast(spec)).catch(() => {});
		try {
			const panel = buildLanguagePanel(target, { switched: true });
			await Promise.all([
				typeof userProfiles?.setLanguage === "function" ? userProfiles.setLanguage(userId, target) : undefined,
				editOrReply(ctx, panel.text, { reply_markup: panel.reply_markup }),
			]);
		} catch (error) {
			onError(error, userId);
			await ctx.reply(pack.actionFailed).catch(() => {});
		}
	});

	safeCommand(["lang", "language"], async (ctx, arg) => {
		const userId = String(ctx.from.id);
		let switched = false;
		let current = await resolveUserLang(userProfiles, userId);
		if (arg) {
			const mapped = normalizeLanguage(arg);
			if (isSupportedLanguage(mapped) && typeof userProfiles?.setLanguage === "function") {
				await userProfiles.setLanguage(userId, mapped);
				current = mapped;
				switched = true;
			}
		}
		const panel = buildLanguagePanel(current, { switched });
		await ctx.reply(panel.text, { reply_markup: panel.reply_markup });
	});

	// 0.5 🧰 二级功能菜单（从主菜单点“更多功能”进入）
	function buildToolboxPanel(lang = "zh") {
		const p = getLangPack(lang);
		return {
			text: p.toolboxText,
			reply_markup: {
				inline_keyboard: [
					[
						{ text: p.btnToolSpeed, callback_data: "model:effort" },
						{ text: p.btnToolMode, callback_data: "mode:home" },
					],
					[
						{ text: p.btnToolSlots, callback_data: "slot:home" },
						{ text: p.btnToolFiles, callback_data: "files:page:0" },
					],
					[
						{ text: p.btnToolDraw, callback_data: "tools:draw_tip" },
						{ text: p.btnToolExport, callback_data: "qa:export" },
					],
					...(hotConfig?.isEnabled("persistentMemory") ? [[
						{ text: p.btnToolMemory, callback_data: "mem:home" },
						{ text: p.btnToolSched, callback_data: "sched:home" },
					]] : [[
						{ text: p.btnToolSched, callback_data: "sched:home" },
					]]),
					[
						{ text: p.btnBackMain, callback_data: "back:main" },
					],
				],
			},
		};
	}

	safeAction("tools:home", async (ctx, userId) => {
		const lang = await resolveUserLang(userProfiles, userId);
		const panel = buildToolboxPanel(lang);
		await editOrReply(ctx, panel.text, { reply_markup: panel.reply_markup });
	});

	safeAction("tools:draw_tip", async (ctx) => {
		const costs = hotConfig?.get()?.mediaCosts || {};
		const drawFee = formatApproxTokens(chargedTokens(costs.drawRawTokens ?? 833333));
		const freeDraws = costs.dailyFreeDraws ?? 2;
		const ttsFee = formatApproxTokens(chargedTokens(costs.ttsRawTokens ?? 166666));
		const sttRaw = costs.sttRawTokens ?? 27777;
		const sttLine = sttRaw > 0
			? `🎙 语音消息：直接发语音转文字（识别约 ${formatApproxTokens(chargedTokens(sttRaw))} token/条）`
			: "🎙 语音消息：直接发语音即可自动转文字回复";
		const freeDrawHint = freeDraws > 0 ? `每人每天免费 ${freeDraws} 张，超出` : "";
		await editOrReply(ctx, [
			"🎨 AI 画图与语音用法",
			"",
			`· AI 画图：/draw 画面描述（${freeDrawHint}约 ${drawFee} token/张，失败不扣费）`,
			"  例子：/draw 赛博朋克雨夜街头，霓虹灯倒影",
			`· 文字朗读：/speak 你想朗读的文字（约 ${ttsFee} token/次，失败不扣费）`,
			`· ${sttLine}`,
			"· 画数据图表：/chart 帮我画一张季度营收对比图",
		].join("\n"), {
			reply_markup: { inline_keyboard: [[{ text: "⬅️ 返回更多功能", callback_data: "tools:home" }, { text: "🏠 主菜单", callback_data: "back:main" }]] },
		});
	});

	// 1. /model
	safeCommand("model", async (ctx) => {
		await modelSelection.replyModelPanel(ctx);
	});

	// 2. /thinking and /think
	safeCommand(["thinking", "think"], async (ctx, arg) => {
		if (hotConfig && !hotConfig.isEnabled("thinkingSwitcher")) {
			await ctx.reply("思考深度切换功能暂未开启。");
			return;
		}
		await modelSelection.replyThinkingPanel(ctx, arg);
	});

	// 3. /balance
	safeCommand("balance", async (ctx) => {
		const userId = String(ctx.from.id);
		const [account, lang] = await Promise.all([
			ledger.ensureAccount(userId),
			resolveUserLang(userProfiles, userId),
		]);
		const code = normalizeLanguage(lang);
		const p = getLangPack(code);
		const admin = isAdmin(userId) === true;
		const promoStatus = invitePromo?.getStatus?.(userId) ?? null;
		const endFmt = promoStatus?.endLabel ? formatEndLabelForLang(promoStatus.endLabel, code) : "";
		const balFmt = numbers.format(account.balanceTokens);
		const balanceStr = admin
			? p.balanceCmdAdmin
			: promoStatus?.unlocked
				? (promoStatus.source === "code"
					? p.balanceCmdCodeUnl(endFmt, balFmt)
					: p.balanceCmdInviteUnl(promoStatus.threshold, endFmt, balFmt))
				: `${balFmt} ${code === "zh" || code === "zh-TW" ? "token" : (p.tokensWord || "tokens")}`;
		const dailyClaimed = account.dailyClaimed === true ? p.balanceCmdDailyClaimed : p.balanceCmdDailyAvailable;
		const colon = code === "zh" || code === "zh-TW" || code === "ja" ? "：" : ": ";
		const lines = [
			p.balanceCmdTitle,
			"",
			`${p.balanceCmdLabel}${colon}${balanceStr}`,
			`${p.balanceCmdDailyLabel}${colon}${dailyClaimed}`,
			`${p.balanceCmdUsedLabel}${colon}${numbers.format(account.today?.chargedTokens || 0)} ${p.tokensWord}`,
			p.balanceCmdMsgsLabel(numbers.format(account.today?.messages || 0)),
			p.balanceCmdInvitesLabel(numbers.format(account.inviteRewards || 0)),
			...(promoStatus?.active
				? [promoStatus.unlocked
					? p.balanceCmdPromoUnlocked(endFmt)
					: p.balanceCmdPromoProgress(promoStatus.count, promoStatus.threshold, endFmt)]
				: []),
		];
		await ctx.reply(lines.join("\n"), { reply_markup: buildLowBalanceKeyboard(topupEnabled, code) });
	});

	// 4. /ctx (context & runtime dashboard)
	safeCommand("ctx", async (ctx) => {
		const userId = String(ctx.from.id);
		const [pref, profile, account] = await Promise.all([
			modelPreferences.get(userId),
			userProfiles.get(userId),
			ledger.ensureAccount(userId),
		]);
		const mode = getModePreset(profile.mode);
		const jobs = scheduler ? scheduler.listUserJobs(userId) : [];
		const lastTurn = quickActionsStore?.get(userId);
		const modelId = pref.model || defaultModel;
		const eff = pref.effort ? effortDisplayName(pref.effort) : (mode.defaultEffort ? `${effortDisplayName(mode.defaultEffort)}（随模式）` : "默认（深度思考）");
		const lines = [
			"📊 当前会话与能力状态（/ctx）",
			"",
			`· 当前模型：${modelId}`,
			`· 思考深度：${eff}`,
			`· 场景模式：${mode.label}`,
			`· 对话窗口：窗口 ${profile.activeSlot}「${profile.slotNames[profile.activeSlot] || (profile.activeSlot === 1 ? "默认对话" : `对话 ${profile.activeSlot}`)}」`,
			`· 过程播报：${profile.talkshow ? "✅ 开启" : "🔕 简洁"}`,
			`· 定时任务：${jobs.length} / ${scheduler?.MAX_JOBS_PER_USER || 5} 个`,
			`· 剩余额度：${isAdmin(userId) ? "不限" : (invitePromo?.getStatus?.(userId)?.unlocked ? `无限 token（福利至 ${invitePromo.getStatus(userId).endLabel}；保留余额 ${numbers.format(account.balanceTokens)} token）` : numbers.format(account.balanceTokens) + " token")}`,
			...(lastTurn?.reply ? [`· 最近回复：约 ${lastTurn.reply.length} 字（可用 /export 导出或点按钮朗读）`] : []),
		];
		await ctx.reply(lines.join("\n"), {
			reply_markup: {
				inline_keyboard: [
					[
						{ text: "🧠 换模型", callback_data: "model:home" },
						{ text: "⚡ 思考深度", callback_data: "model:effort" },
					],
					[
						{ text: "🎭 切换模式", callback_data: "mode:home" },
						{ text: "🗂 切换会话", callback_data: "slot:home" },
					],
					[
						{ text: "⏰ 定时提醒", callback_data: "sched:home" },
						{ text: "📂 工作区文件", callback_data: "files:page:0" },
					],
					[
						{ text: "🗑 清理当前会话", callback_data: "conversation:clear" },
						{ text: "🏠 主面板", callback_data: "back:main" },
					],
				],
			},
		});
	});

	// 5. /talkshow [on|off]
	safeCommand("talkshow", async (ctx, arg) => {
		const userId = String(ctx.from.id);
		const current = await userProfiles.get(userId);
		const lower = arg.toLowerCase();
		const nextVal = ["on", "1", "true", "开", "开启"].includes(lower) ? true
			: ["off", "0", "false", "关", "关闭"].includes(lower) ? false
			: !current.talkshow;
		await userProfiles.setTalkshow(userId, nextVal);
		await ctx.reply(nextVal
			? "✅ 已开启过程播报（/talkshow）：等待思考或调用工具时会实时显示当前阶段与耗时。"
			: "🔕 已切换为简洁模式（/talkshow）：减少中间阶段刷新，直接展示正文。");
	});

	// 6. /mode (scene presets)
	function buildModePanel(profile, note = "") {
		const lang = profile?.language || "zh";
		const p = getLangPack(lang);
		const current = getModePreset(profile.mode);
		const currentLoc = p.modes?.[current.id] || current;
		const lines = [
			p.modeTitle,
			p.modeCurrent(currentLoc.label),
			"",
			...MODE_PRESETS.map((m) => { const loc = p.modes?.[m.id] || m; return `· ${loc.label}: ${loc.desc}`; }),
			...(note ? ["", note] : []),
		];
		const rows = MODE_PRESETS.map((m) => {
			const loc = p.modes?.[m.id] || m;
			return [{
				text: `${m.id === current.id ? "✓ " : ""}${loc.label}`,
				callback_data: `mode:pick:${m.id}`,
			}];
		});
		rows.push([{ text: p.btnBackTools, callback_data: "tools:home" }, { text: p.btnHomeMain, callback_data: "back:main" }]);
		return { text: lines.join("\n"), reply_markup: { inline_keyboard: rows } };
	}

	safeCommand("mode", async (ctx, arg) => {
		const userId = String(ctx.from.id);
		let note = "";
		if (arg) {
			const lower = arg.toLowerCase();
			const aliases = new Map([
				["default", "default"], ["默认", "default"],
				["fast", "fast"], ["极速", "fast"], ["快", "fast"],
				["research", "research"], ["调研", "research"], ["深度", "research"],
				["writer", "writer"], ["写作", "writer"], ["创作", "writer"], ["小说", "writer"],
				["coder", "coder"], ["code", "coder"], ["代码", "coder"], ["逆向", "coder"],
			]);
			const hit = aliases.get(lower);
			if (hit) {
				await userProfiles.setMode(userId, hit);
				note = `✅ 已切换为：${getModePreset(hit).label}`;
			} else {
				note = "未识别模式名称，请点击下方按钮选择。";
			}
		}
		const profile = await userProfiles.get(userId);
		const panel = buildModePanel(profile, note);
		await ctx.reply(panel.text, { reply_markup: panel.reply_markup });
	});

	safeAction("mode:home", async (ctx, userId) => {
		const profile = await userProfiles.get(userId);
		const panel = buildModePanel(profile);
		await editOrReply(ctx, panel.text, { reply_markup: panel.reply_markup });
	});

	safeAction(/^mode:pick:(default|fast|research|writer|coder)$/, async (ctx, userId) => {
		const modeId = ctx.match[1];
		const note = `✅ 已切换为：${getModePreset(modeId).label}（下一条消息立即生效）`;
		if (typeof userProfiles?.get === "function") {
			const current = await userProfiles.get(userId);
			const optimistic = { ...current, mode: modeId };
			const panel = buildModePanel(optimistic, note);
			await Promise.all([
				userProfiles.setMode(userId, modeId),
				editOrReply(ctx, panel.text, { reply_markup: panel.reply_markup }),
			]);
			return;
		}
		const profile = await userProfiles.setMode(userId, modeId);
		const panel = buildModePanel(profile, note);
		await editOrReply(ctx, panel.text, { reply_markup: panel.reply_markup });
	});

	// 7. /memory & /remember (persistent cross-session memory)
	function buildMemoryPanel(profile, note = "") {
		const lines = [
			`🧩 个人长期记忆（${profile.memories.length}/${userProfiles.MAX_MEMORIES} · 清空对话不丢失）`,
			"",
		];
		const rows = [];
		if (!profile.memories.length) {
			lines.push("暂无记忆条目。", "", "添加方式：发送 `/memory add 我习惯用 Python，回答尽量简洁`");
		} else {
			profile.memories.forEach((item, idx) => {
				lines.push(`${idx + 1}. ${item.text}`);
			});
			// Put delete buttons in rows of 5
			for (let i = 0; i < profile.memories.length; i += 5) {
				rows.push(profile.memories.slice(i, i + 5).map((item, offset) => ({
					text: `🗑 #${i + offset + 1}`,
					callback_data: `mem:del:${item.id}`,
				})));
			}
			rows.push([{ text: "🧹 清空全部记忆", callback_data: "mem:clear" }]);
			lines.push("", "添加新记忆：发送 /memory add <你的偏好或背景>");
		}
		if (note) lines.push("", note);
		rows.push([{ text: "🏠 主面板", callback_data: "back:main" }]);
		return { text: lines.join("\n"), reply_markup: { inline_keyboard: rows } };
	}

	async function handleAddMemory(ctx, userId, content) {
		if (!content) {
			await ctx.reply("请在指令后写明要记住的内容，例如：\n/memory add 我是后端工程师，默认用 Go 和 Linux");
			return;
		}
		if (skillDisclosure?.blocksRequest?.(content, userId)) {
			await ctx.reply("该内容包含受限词句，无法写入长期记忆。");
			return;
		}
		if (targetInputGuard) {
			try { await targetInputGuard.check(content); }
			catch (error) {
				if (isSelfTargetProbeError(error)) { await onSelfTargetProbe?.(userId, ctx, error, "memory_command"); return; }
				await ctx.reply("该内容未通过安全校验，无法写入长期记忆。"); return;
			}
		}
		const res = await userProfiles.addMemory(userId, content);
		const note = res.added ? `✅ 已永久记住：${res.text}`
			: res.duplicate ? "ℹ️ 这条记忆已经存在。"
			: `⚠️ 记忆已达上限（${userProfiles.MAX_MEMORIES} 条），请先删除旧条目。`;
		const panel = buildMemoryPanel(res.profile, note);
		await ctx.reply(panel.text, { reply_markup: panel.reply_markup });
	}

	const memoryDisabledMarkup = {
		reply_markup: {
			inline_keyboard: [[{ text: "🧰 更多功能", callback_data: "tools:home" }, { text: "🏠 主菜单", callback_data: "back:main" }]],
		},
	};

	safeCommand(["memory", "remember"], async (ctx, arg) => {
		if (hotConfig && !hotConfig.isEnabled("persistentMemory")) {
			await ctx.reply("长期记忆功能暂未开启。", memoryDisabledMarkup);
			return;
		}
		const userId = String(ctx.from.id);
		const cmdName = String(ctx.message?.text || "").trim().split(/[\s@]/)[0].toLowerCase();
		if (cmdName === "/remember") {
			await handleAddMemory(ctx, userId, arg);
			return;
		}
		if (/^add\s+/i.test(arg)) {
			await handleAddMemory(ctx, userId, arg.replace(/^add\s+/i, "").trim());
			return;
		}
		if (/^clear$/i.test(arg)) {
			const profile = await userProfiles.clearMemories(userId);
			const panel = buildMemoryPanel(profile, "✅ 已清空全部长期记忆。");
			await ctx.reply(panel.text, { reply_markup: panel.reply_markup });
			return;
		}
		const profile = await userProfiles.get(userId);
		const panel = buildMemoryPanel(profile);
		await ctx.reply(panel.text, { reply_markup: panel.reply_markup });
	});

	safeAction("mem:home", async (ctx, userId) => {
		if (hotConfig && !hotConfig.isEnabled("persistentMemory")) {
			await editOrReply(ctx, "长期记忆功能暂未开启。", memoryDisabledMarkup);
			return;
		}
		const profile = await userProfiles.get(userId);
		const panel = buildMemoryPanel(profile);
		await editOrReply(ctx, panel.text, { reply_markup: panel.reply_markup });
	});

	safeAction("mem:clear", async (ctx, userId) => {
		if (hotConfig && !hotConfig.isEnabled("persistentMemory")) {
			await editOrReply(ctx, "长期记忆功能暂未开启。", memoryDisabledMarkup);
			return;
		}
		const profile = await userProfiles.clearMemories(userId);
		const panel = buildMemoryPanel(profile, "✅ 已清空全部长期记忆。");
		await editOrReply(ctx, panel.text, { reply_markup: panel.reply_markup });
	});

	safeAction(/^mem:del:([a-f0-9]{8})$/, async (ctx, userId) => {
		if (hotConfig && !hotConfig.isEnabled("persistentMemory")) {
			await editOrReply(ctx, "长期记忆功能暂未开启。", memoryDisabledMarkup);
			return;
		}
		const memId = ctx.match[1];
		const res = await userProfiles.removeMemory(userId, memId);
		const panel = buildMemoryPanel(res.profile, res.removed ? "🗑 已删除该条记忆。" : "ℹ️ 该记忆已不存在。");
		await editOrReply(ctx, panel.text, { reply_markup: panel.reply_markup });
	});

	// 8. /chat & /sessions (multi-session slots)
	function buildSlotsPanel(profile, note = "") {
		const lines = [
			"🗂 多对话窗口切换",
			`可同时保留 ${userProfiles.MAX_SLOTS} 个互不干扰的对话，切换后原聊天记录不会丢。`,
			"",
		];
		const rows = [];
		for (let i = 1; i <= userProfiles.MAX_SLOTS; i++) {
			const active = profile.activeSlot === i;
			const name = profile.slotNames[i] || (i === 1 ? "默认对话" : `对话 ${i}`);
			lines.push(`${active ? "👉" : "·"} 窗口 ${i}：${name}${active ? "（正在用）" : ""}`);
			rows.push([{ text: `${active ? "✓ " : ""}窗口 ${i}：${name}`, callback_data: `slot:switch:${i}` }]);
		}
		lines.push("", "改当前窗口名：发送 /chat rename 新名字");
		if (note) lines.push("", note);
		rows.push([{ text: "⬅️ 更多功能", callback_data: "tools:home" }, { text: "🏠 主菜单", callback_data: "back:main" }]);
		return { text: lines.join("\n"), reply_markup: { inline_keyboard: rows } };
	}

	async function performSlotSwitch(ctx, userId, targetSlot) {
		if (hotConfig && !hotConfig.isEnabled("multiSession")) {
			await ctx.reply("多会话切换功能暂未开启。");
			return;
		}
		const before = await userProfiles.get(userId);
		if (before.activeSlot === targetSlot) {
			const panel = buildSlotsPanel(before, `已在窗口 ${targetSlot} 中。`);
			await editOrReply(ctx, panel.text, { reply_markup: panel.reply_markup });
			return;
		}
		let progressPromise = null;
		const progressTimer = setTimeout(() => {
			progressPromise = editOrReply(ctx, `⏳ 正在保存当前窗口 ${before.activeSlot} 并切换到窗口 ${targetSlot}…`).catch(() => {});
		}, 450);
		let res;
		try {
			// Stop running turns & container cleanly before swapping dsh-home/sessions
			const needsRuntimeStop = typeof hasActiveRuntime !== "function" || hasActiveRuntime(userId);
			conversationReset?.invalidate?.(userId);
			await workQueue?.cancel?.(userId)?.catch(() => {});
			await workQueue?.whenIdle?.(userId)?.catch(() => {});
			if (stopConversationRuntime && needsRuntimeStop) await stopConversationRuntime(userId);
			try {
				res = await userProfiles.switchSlot(userId, targetSlot, { dataDir, withStorage });
			} catch (switchError) {
				if (stopConversationRuntime && !needsRuntimeStop
					&& switchError?.code === "RUNTIME_STORAGE_UNAVAILABLE" && switchError?.reason === "STORAGE_LEASE_BUSY") {
					await stopConversationRuntime(userId);
					res = await userProfiles.switchSlot(userId, targetSlot, { dataDir, withStorage });
				} else {
					throw switchError;
				}
			}
		} finally {
			clearTimeout(progressTimer);
			if (progressPromise) await progressPromise;
		}
		quickActionsStore?.clear(userId);
		const slotName = res.profile.slotNames[targetSlot] || (targetSlot === 1 ? "默认对话" : `对话 ${targetSlot}`);
		const panel = buildSlotsPanel(res.profile, `✅ 已切换到窗口 ${targetSlot}「${slotName}」，下一条消息将恢复或开启该窗口对话。`);
		await editOrReply(ctx, panel.text, { reply_markup: panel.reply_markup });
	}

	safeCommand(["chat", "sessions"], async (ctx, arg) => {
		const userId = String(ctx.from.id);
		const renameMatch = /^(?:rename|name|改名)\s+([\s\S]+)$/i.exec(arg);
		if (renameMatch) {
			const current = await userProfiles.get(userId);
			const updated = await userProfiles.renameSlot(userId, current.activeSlot, renameMatch[1]);
			const panel = buildSlotsPanel(updated, `✅ 已将当前窗口 ${updated.activeSlot} 重命名为「${updated.slotNames[updated.activeSlot]}」。`);
			await ctx.reply(panel.text, { reply_markup: panel.reply_markup });
			return;
		}
		if (/^[1-9]\d*$/.test(arg)) {
			const n = Number(arg);
			if (n >= 1 && n <= userProfiles.MAX_SLOTS) {
				await performSlotSwitch(ctx, userId, n);
				return;
			}
			const profile = await userProfiles.get(userId);
			const panel = buildSlotsPanel(profile, `目前最多支持 ${userProfiles.MAX_SLOTS} 个对话窗口，请选择窗口 1 或窗口 2。`);
			await ctx.reply(panel.text, { reply_markup: panel.reply_markup });
			return;
		}
		const profile = await userProfiles.get(userId);
		const panel = buildSlotsPanel(profile);
		await ctx.reply(panel.text, { reply_markup: panel.reply_markup });
	});

	safeAction("slot:home", async (ctx, userId) => {
		const profile = await userProfiles.get(userId);
		const panel = buildSlotsPanel(profile);
		await editOrReply(ctx, panel.text, { reply_markup: panel.reply_markup });
	});

	safeAction(/^slot:switch:([1-5])$/, async (ctx, userId) => {
		const n = Number(ctx.match[1]);
		if (n < 1 || n > userProfiles.MAX_SLOTS) {
			const profile = await userProfiles.get(userId);
			const panel = buildSlotsPanel(profile, `目前最多支持 ${userProfiles.MAX_SLOTS} 个对话窗口。`);
			await editOrReply(ctx, panel.text, { reply_markup: panel.reply_markup });
			return;
		}
		await performSlotSwitch(ctx, userId, n);
	});

	// 9. /files
	safeCommand("files", async (ctx) => {
		if (hotConfig && !hotConfig.isEnabled("workspaceFiles")) {
			await ctx.reply("工作区文件浏览功能暂未开启。");
			return;
		}
		await workspaceFiles.replyFilesPanel(ctx, 0);
	});

	// 10. /export [md|html|txt]
	safeCommand("export", async (ctx, arg) => {
		if (hotConfig && !hotConfig.isEnabled("exportDoc")) {
			await ctx.reply("导出文档功能暂未开启。");
			return;
		}
		const userId = String(ctx.from.id);
		const entry = quickActionsStore?.get(userId);
		if (!entry?.reply) {
			await ctx.reply("当前没有可导出的最近回复，先完成一轮对话后再使用 /export（支持 /export md、/export html、/export txt）。");
			return;
		}
		const fmt = arg.toLowerCase();
		if (["md", "html", "txt"].includes(fmt)) {
			const safeReply = await Promise.resolve(sanitizeOutput(entry.reply, { final: true, reasoning: false, recipientId: userId }));
			const safePrompt = entry.prompt
				? await Promise.resolve(sanitizeOutput(entry.prompt, { final: true, reasoning: false, recipientId: userId }))
				: "";
			const doc = buildExportArtifact({ format: fmt, prompt: safePrompt, reply: safeReply, model: entry.model });
			await ctx.replyWithDocument(
				{ source: doc.buffer, filename: doc.filename },
				{ caption: `📄 已导出为 ${doc.filename}${fmt === "html" ? "（浏览器打开即可打印/保存为 PDF）" : ""}` },
			);
			return;
		}
		await ctx.reply("📄 请选择导出最近一次回复的格式：", {
			reply_markup: {
				inline_keyboard: [[
					{ text: "📝 Markdown (.md)", callback_data: "qa:export:md" },
					{ text: "🌐 网页 / 打印PDF (.html)", callback_data: "qa:export:html" },
				], [
					{ text: "📃 纯文本 (.txt)", callback_data: "qa:export:txt" },
				]],
			},
		});
	});

	// 11. /remind & /cron
	function buildSchedulerPanel(userId, note = "") {
		const jobs = scheduler ? scheduler.listUserJobs(userId) : [];
		const lines = [
			`⏰ 定时提醒与 AI 自动任务（${jobs.length}/${scheduler?.MAX_JOBS_PER_USER || 5}）`,
			"",
		];
		const rows = [];
		if (!jobs.length) {
			lines.push(
				"当前没有定时任务。",
				"",
				"快速创建示例：",
				"· 定时提醒：`/remind 30m 准备开会` 或 `/remind 18:30 打卡`",
				"· AI 自动任务：`/cron daily 09:00 帮我汇总今日AI热点`",
				"· 周期巡检：`/cron every 6h 总结科技圈最新动态`",
			);
		} else {
			jobs.forEach((job, i) => {
				const tag = job.kind === "ai" ? "🤖 AI任务" : "⏰ 提醒";
				const preview = job.text.length > 42 ? job.text.slice(0, 41) + "…" : job.text;
				lines.push(`${i + 1}. [${tag} · ${job.scheduleLabel}] 下次：${formatBeijingTime(job.nextRunAt)}\n   ${preview}`);
				rows.push([{ text: `🗑 删除 #${i + 1} (${job.scheduleLabel})`, callback_data: `sched:del:${job.id}` }]);
			});
		}
		if (note) lines.push("", note);
		rows.push([{ text: "🏠 主面板", callback_data: "back:main" }]);
		return { text: lines.join("\n"), reply_markup: { inline_keyboard: rows } };
	}

	async function handleScheduleCommand(ctx, arg, kind) {
		const userId = String(ctx.from.id);
		if (!scheduler || (hotConfig && !hotConfig.isEnabled("scheduler"))) {
			await ctx.reply("定时任务功能暂未开启。");
			return;
		}
		if (!arg || /^(?:list|ls|查看)$/i.test(arg)) {
			const panel = buildSchedulerPanel(userId);
			await ctx.reply(panel.text, { reply_markup: panel.reply_markup });
			return;
		}
		const parsed = parseScheduleSpec(arg, { kind });
		if (parsed.error) {
			await ctx.reply(parsed.error);
			return;
		}
		if (skillDisclosure?.blocksRequest?.(parsed.text, userId)) {
			await ctx.reply("该任务内容包含受限词句，无法创建。");
			return;
		}
		if (targetInputGuard) {
			try { await targetInputGuard.check(parsed.text); }
			catch (error) {
				if (isSelfTargetProbeError(error)) { await onSelfTargetProbe?.(userId, ctx, error, "schedule_command"); return; }
				await ctx.reply("该任务内容未通过安全校验，无法创建。"); return;
			}
		}
		const added = await scheduler.addJob(userId, parsed);
		if (!added.ok) {
			await ctx.reply(added.error);
			return;
		}
		const tag = added.job.kind === "ai" ? "🤖 AI 定时任务" : "⏰ 定时提醒";
		const panel = buildSchedulerPanel(userId, `✅ 已创建${tag}（${added.job.scheduleLabel}），下次触发：${formatBeijingTime(added.job.nextRunAt)}`);
		await ctx.reply(panel.text, { reply_markup: panel.reply_markup });
	}

	safeCommand("remind", async (ctx, arg) => handleScheduleCommand(ctx, arg, "remind"));
	safeCommand("cron", async (ctx, arg) => handleScheduleCommand(ctx, arg, "ai"));

	safeAction("sched:home", async (ctx, userId) => {
		const panel = buildSchedulerPanel(userId);
		await editOrReply(ctx, panel.text, { reply_markup: panel.reply_markup });
	});

	safeAction(/^sched:del:([a-f0-9]{10})$/, async (ctx, userId) => {
		const removed = await scheduler.removeJob(userId, ctx.match[1]);
		const panel = buildSchedulerPanel(userId, removed ? "✅ 已删除该定时任务。" : "该任务不存在或已触发。");
		await editOrReply(ctx, panel.text, { reply_markup: panel.reply_markup });
	});

	// 12. /bg (active background & scheduled tasks overview)
	safeCommand("bg", async (ctx) => {
		const userId = String(ctx.from.id);
		const jobs = scheduler ? scheduler.listUserJobs(userId) : [];
		const lines = [
			"⚙️ 后台任务与定时调度（/bg）",
			"",
			"· 实时任务：直接发送消息即可异步执行；随时发送 /stop 可立即中断。",
			`· 已设定时任务：${jobs.length} 个（使用 /remind 或 /cron 管理）`,
		];
		await ctx.reply(lines.join("\n"), {
			reply_markup: {
				inline_keyboard: [[
					{ text: "📊 会话状态", callback_data: "slot:home" },
					{ text: "📂 工作区文件", callback_data: "files:page:0" },
				], [
					{ text: "🏠 主面板", callback_data: "back:main" },
				]],
			},
		});
	});

	// 13. /chart (quick data visualization & diagram generator via container matplotlib/PIL)
	safeCommand("chart", async (ctx, arg) => {
		if (!arg) {
			await ctx.reply(
				"📈 图表与可视化快捷生成（/chart）\n\n用法示例：\n· `/chart 画一张 2026 Q1-Q4 营收增长对比柱状图：120, 185, 240, 310 万`\n· `/chart 画一个微服务登录鉴权流程图`\n\n我将使用沙盒内 Python (Matplotlib/Pillow) 绘制高清中文 PNG 图表并直接回传给你。",
			);
			return;
		}
		const prompt = `请根据以下需求，使用沙盒内的 Python（matplotlib / Pillow / pandas）生成一张清晰美观的高清 PNG 图表（确保正确设置中文字体如 Noto Sans CJK / WenQuanYi / DejaVu 避免中文乱码、高 DPI、清晰标题和图例），保存后直接用 telegram_send_photo 发给我，再附上简短要点解读。\n\n用户需求：${arg}`;
		await dispatchPrompt(ctx, prompt, "chart");
	});

	// 14. /mod (helpful guide instead of dead command)
	safeCommand("mod", async (ctx) => {
		await ctx.reply(
			"🛡 群管与 TG 自动化助手（/mod）\n\n你可以直接在对话中用自然语言描述需求（如整理群规、起草公告、编写 Telegram Bot 群管脚本、设计反垃圾规则等），我会直接帮你完成或生成可运行代码。",
		);
	});

	// 15. /draw & /imagine & /speak (delegated to mediaCommands if installed)
	if (mediaCommands) {
		safeCommand(["draw", "imagine"], async (ctx, arg) => mediaCommands.handleDraw(ctx, arg));
		safeCommand(["speak", "tts"], async (ctx, arg) => mediaCommands.handleSpeak(ctx, arg));
	}
}
