import { buildExportArtifact } from "./export-doc.js";
import { acknowledgeEmptyPanelCallback } from "./panel-callbacks.js";
import { resolveUserLang, getLangPack } from "./i18n.js";

const MAX_USERS = 4096;
const TTL_MS = 30 * 60 * 1000;
const MAX_STORED_PROMPT = 16_000;
const MAX_STORED_REPLY = 48_000;

export const RECOVERABLE_ERROR_CODES = new Set([
	"UPSTREAM_RATE_LIMIT",
	"RATE_LIMIT",
	"UPSTREAM_UNAVAILABLE",
	"UPSTREAM_PROGRESS_TIMEOUT",
	"UPSTREAM_REQUEST_TIMEOUT",
	"UPSTREAM_IDLE_TIMEOUT",
	"UPSTREAM_DRAIN_TIMEOUT",
	"UPSTREAM_CONNECTION_FAILED",
	"UPSTREAM_STREAM_INTERRUPTED",
	"UPSTREAM_REQUEST_FAILED",
	"INVALID_UPSTREAM_RESPONSE",
	"MODEL_NOT_AVAILABLE_ON_UPSTREAM",
	"REQUEST_LIMIT",
	"EMPTY_RESPONSE",
	"SERVER",
	"TIMEOUT",
	"TRANSPORT",
	"TRANSPORT_CLOSED",
	"REQUEST_TIMEOUT",
]);

export function isRecoverableError(error, imageErrorCode) {
	if (imageErrorCode) return false;
	const code = String(error?.code || "");
	if (RECOVERABLE_ERROR_CODES.has(code)) return true;
	if (["TransportClosedError", "RequestTimeoutError", "SdkProtocolError"].includes(error?.name)) return true;
	const msg = String(error?.message || "");
	return /RATE_LIMIT|429/i.test(msg);
}

export function buildLowBalanceKeyboard(topupEnabled = true, lang = "zh") {
	const p = getLangPack(lang);
	return {
		inline_keyboard: [
			[
				{ text: p.btnClaimDaily, callback_data: "balance:claim" },
				topupEnabled
					? { text: p.btnTopupNow, callback_data: "topup:home" }
					: { text: p.btnTopupNow, url: String(process.env.TELEGRAM_CHANNEL_URL || "https://t.me/your_channel").trim() },
			],
			[
				{ text: p.btnInviteLowBal, callback_data: "rewards:invite" },
				{ text: p.btnHomeMain, callback_data: "back:main" },
			],
		],
	};
}

export function buildContentFilterKeyboard(lang = "zh") {
	const p = getLangPack(lang);
	return {
		inline_keyboard: [[{ text: p.btnClearChat, callback_data: "conversation:clear" }]],
	};
}

export function buildErrorRescueKeyboard({ hasPrompt = true, rateLimited = false, lang = "zh" } = {}) {
	const p = getLangPack(lang);
	const rows = [];
	if (hasPrompt) {
		rows.push([
			{ text: p.btnQaRetrySimple, callback_data: "qa:retry" },
			{ text: p.btnQaSwitchRetry, callback_data: "qa:switch_retry" },
		]);
		rows.push([{ text: p.btnQaManualModel, callback_data: "model:home" }]);
	} else {
		rows.push([{ text: p.btnSwitchModel, callback_data: "model:home" }]);
	}
	return { inline_keyboard: rows };
}

export function buildPostReplyKeyboard({ ttsEnabled = true, exportEnabled = true, lang = "zh" } = {}) {
	const p = getLangPack(lang);
	const row = [{ text: p.btnQaContinue, callback_data: "qa:continue" }];
	if (exportEnabled) row.push({ text: p.btnQaExport, callback_data: "qa:export" });
	if (ttsEnabled) row.push({ text: p.btnQaTts, callback_data: "qa:tts" });
	row.push({ text: p.btnQaRetry, callback_data: "qa:retry" });
	return { inline_keyboard: [row] };
}

export function createQuickActionsStore({ now = Date.now, maxUsers = MAX_USERS, ttlMs = TTL_MS } = {}) {
	const cache = new Map();

	function prune(currentTs) {
		if (cache.size <= maxUsers) return;
		for (const [uid, entry] of cache) {
			if (currentTs - entry.ts > ttlMs || cache.size > maxUsers) {
				cache.delete(uid);
			}
			if (cache.size <= maxUsers) break;
		}
	}

	function recordPrompt(userId, prompt, { model, effort } = {}) {
		const uid = String(userId);
		const text = typeof prompt === "string" ? prompt.trim().slice(0, MAX_STORED_PROMPT) : "";
		if (!text) return;
		const existing = cache.get(uid) || {};
		const ts = now();
		cache.delete(uid);
		cache.set(uid, {
			...existing,
			prompt: text,
			model: model || existing.model || "",
			effort: effort ?? existing.effort ?? null,
			ts,
		});
		prune(ts);
	}

	function recordReply(userId, reply, { model, effort } = {}) {
		const uid = String(userId);
		const text = typeof reply === "string" ? reply.trim().slice(0, MAX_STORED_REPLY) : "";
		if (!text) return;
		const existing = cache.get(uid) || {};
		const ts = now();
		cache.delete(uid);
		cache.set(uid, {
			...existing,
			reply: text,
			model: model || existing.model || "",
			effort: effort ?? existing.effort ?? null,
			ts,
		});
		prune(ts);
	}

	function get(userId) {
		const uid = String(userId);
		const entry = cache.get(uid);
		if (!entry) return null;
		if (now() - entry.ts > ttlMs) {
			cache.delete(uid);
			return null;
		}
		return entry;
	}

	function clear(userId) {
		cache.delete(String(userId));
	}

	return Object.freeze({ recordPrompt, recordReply, get, clear });
}

export function pickAlternateModel(models, currentModelId, fallbackPriority = []) {
	if (!Array.isArray(models) || !models.length) return null;
	const availableIds = new Set(models.map((m) => m.id));
	const byId = new Map(models.map((m) => [m.id, m]));
	for (const candidate of fallbackPriority) {
		if (candidate && candidate !== currentModelId && availableIds.has(candidate)) {
			return byId.get(candidate);
		}
	}
	return models.find((m) => m.id !== currentModelId) || null;
}

export function installQuickActionRoutes(bot, {
	store,
	modelPreferences,
	modelCatalog,
	catalogForUser = () => modelCatalog,
	defaultModel,
	hotConfig,
	dispatchPrompt,
	sanitizeOutput = (t) => t,
	synthesizeSpeech,
	userProfiles = null,
	onError = () => {},
} = {}) {
	function wrap(pattern, handler) {
		bot.action(pattern, async (ctx) => {
			void acknowledgeEmptyPanelCallback(ctx);
			try { await handler(ctx, String(ctx.from.id)); }
			catch (error) {
				onError(error, String(ctx.from?.id || "0"));
				await ctx.reply("操作暂时失败，请稍后重试。").catch(() => {});
			}
		});
	}

	wrap("qa:retry", async (ctx, userId) => {
		const entry = store.get(userId);
		if (!entry?.prompt) {
			await ctx.reply("上一条消息已过期或不可重发，请直接重新发送你的问题。");
			return;
		}
		await dispatchPrompt(ctx, entry.prompt, "qa-retry");
	});

	wrap("qa:continue", async (ctx, userId) => {
		const [entry, lang] = [store.get(userId), await resolveUserLang(userProfiles, userId)];
		const p = getLangPack(lang);
		if (!entry?.reply) {
			await dispatchPrompt(ctx, p.qaContinueShort, "qa-continue");
			return;
		}
		await dispatchPrompt(ctx, p.qaContinuePrompt, "qa-continue");
	});

	wrap("qa:switch_retry", async (ctx, userId) => {
		const entry = store.get(userId);
		if (!entry?.prompt) {
			await ctx.reply("上一条消息已过期，请直接重新发送，或使用 /model 手动切换模型。");
			return;
		}
		const catalog = catalogForUser(userId);
		const [models, pref] = await Promise.all([
			catalog.list().catch(() => []),
			modelPreferences.get(userId),
		]);
		const currentId = pref?.model || defaultModel;
		const alt = pickAlternateModel(models, currentId, hotConfig?.get()?.fallbackModels || []);
		if (!alt) {
			await ctx.reply("暂时没有可自动切换的备用模型，请用 /model 手动选择后再试。");
			return;
		}
		await modelPreferences.setModel(userId, alt.id);
		await ctx.reply(`⚡ 已切换为「${alt.name || alt.id}」，正在重新回答上一条消息…`).catch(() => {});
		await dispatchPrompt(ctx, entry.prompt, "qa-switch-retry");
	});

	wrap("qa:fast_retry", async (ctx, userId) => {
		const entry = store.get(userId);
		if (!entry?.prompt) {
			await ctx.reply("上一条消息已过期，请直接重新发送你的问题。");
			return;
		}
		if (typeof modelPreferences.setEffort === "function") {
			await modelPreferences.setEffort(userId, "off");
		}
		await ctx.reply("🚀 已切换为「极速直答（关闭思考）」，正在快速重新回答…").catch(() => {});
		await dispatchPrompt(ctx, entry.prompt, "qa-fast-retry");
	});

	wrap("qa:export", async (ctx, userId) => {
		const entry = store.get(userId);
		if (!entry?.reply) {
			await ctx.reply("当前没有可导出的最近回复，先聊一句再试试吧。");
			return;
		}
		await ctx.reply("📄 请选择导出格式：", {
			reply_markup: {
				inline_keyboard: [[
					{ text: "📝 Markdown (.md)", callback_data: "qa:export:md" },
					{ text: "🌐 精美网页 / 打印PDF (.html)", callback_data: "qa:export:html" },
				], [
					{ text: "📃 纯文本 (.txt)", callback_data: "qa:export:txt" },
				]],
			},
		});
	});

	wrap(/^qa:export:(md|html|txt)$/, async (ctx, userId) => {
		const fmt = ctx.match[1];
		const entry = store.get(userId);
		if (!entry?.reply) {
			await ctx.reply("最近回复已过期，请重新生成后再导出。");
			return;
		}
		const safeReply = await Promise.resolve(sanitizeOutput(entry.reply, { final: true, reasoning: false, recipientId: userId }));
		const safePrompt = entry.prompt
			? await Promise.resolve(sanitizeOutput(entry.prompt, { final: true, reasoning: false, recipientId: userId }))
			: "";
		const doc = buildExportArtifact({ format: fmt, prompt: safePrompt, reply: safeReply, model: entry.model });
		await ctx.replyWithDocument(
			{ source: doc.buffer, filename: doc.filename },
			{ caption: `📄 已导出为 ${doc.filename}${fmt === "html" ? "（浏览器打开后可直接打印/另存为 PDF）" : ""}` },
		);
	});

	wrap("qa:tts", async (ctx, userId) => {
		if (typeof synthesizeSpeech !== "function") {
			await ctx.reply("语音朗读功能当前未启用。");
			return;
		}
		const entry = store.get(userId);
		if (!entry?.reply) {
			await ctx.reply("最近回复已过期，请先生成内容或直接使用 /speak <文字> 朗读。");
			return;
		}
		await synthesizeSpeech(ctx, entry.reply);
	});
}
