import { acknowledgeEmptyPanelCallback } from "./panel-callbacks.js";
import { isNotModifiedPanelError, isPanelNavigationCurrent, isUneditablePanelError } from "./panel-navigation-guard.js";
import { getChatFloodRemainingMs } from "./telegram-chat-flood.js";

import { createHash } from "node:crypto";
import { matchModelAlias } from "./model-aliases.js";
import { isRetiredModel, normalizeRetiredModel } from "./model-policy.js";
import { resolveUserLang, getLangPack } from "./i18n.js";

const PAGE_SIZE = 8;
const CACHE_LIMIT = 256;
const tokens = new Map();

export const EFFORT_CHOICES = Object.freeze([
	{ value: "default", short: "默认深度", label: "🧠 默认（深度思考·推荐）", desc: "默认高档思考，回答更聪明；觉得慢可切极速模式" },
	{ value: "off", short: "极速", label: "⚡ 极速模式（关闭思考）", desc: "1–3 秒直接回复，适合日常聊天" },
	{ value: "low", short: "均衡", label: "⚖️ 均衡模式（快且准）", desc: "简短思考后回答，兼顾速度与质量" },
	{ value: "high", short: "深度", label: "🧠 深度模式（更聪明）", desc: "适合写代码、分析、长文写作" },
	{ value: "max", short: "满血", label: "🔥 满血模式（最强）", desc: "思考最深，耗时稍长，适合难题" },
]);

export function effortDisplayName(effort, lang = "zh") {
	const key = effort || "default";
	const p = getLangPack(lang);
	if (p.efforts?.[key]?.short) return p.efforts[key].short;
	const found = EFFORT_CHOICES.find((item) => item.value === key);
	return found ? found.short : String(key);
}

function modelToken(id) {
	const cached = tokens.get(id);
	if (cached !== undefined) return cached;
	const token = createHash("sha256").update(id).digest("hex").slice(0, 20);
	if (tokens.size >= CACHE_LIMIT) tokens.delete(tokens.keys().next().value);
	tokens.set(id, token);
	return token;
}

function boundedId(entry) {
	const id = entry?.id;
	return typeof id === "string" && id.length <= 200 ? id : undefined;
}

function createModelOrdering() {
	let previous;
	return (entries) => {
		if (!Array.isArray(entries)) throw new TypeError("Model catalog must return an array");
		if (previous && previous.ids.length === entries.length && previous.ids.every((id, index) => id === boundedId(entries[index]))) {
			return previous.order.map(index => entries[index]);
		}
		const ids = Array.from(entries, boundedId);
		const seen = new Set();
		const order = [];
		for (let index = 0; index < ids.length; index++) {
			const id = ids[index];
			if (!id || /[\x00-\x20\x7f]/.test(id) || seen.has(id)) continue;
			seen.add(id);
			order.push(index);
		}
		order.sort((left, right) => ids[left].localeCompare(ids[right]));
		previous = entries.length <= CACHE_LIMIT ? { ids, order } : undefined;
		return order.map(index => entries[index]);
	};
}

function short(value, limit = 42) {
	if (typeof value === "string" && value.length <= limit) return value;
	const chars = [...String(value)];
	return chars.length <= limit ? chars.join("") : chars.slice(0, limit - 1).join("") + "…";
}

function selected(preferences, defaultModel) {
	return normalizeRetiredModel(preferences?.model || defaultModel);
}

function modelLabel(model) {
	return (typeof model?.name === "string" && model.name.trim()) || model?.id;
}

const LEGACY_MODEL_MAP = Object.freeze({
	"dm-auto-model/text.L1": "deepseek-v41-flash",
	"dm-auto-model/text.L2": "deepseek-v41-flash",
	"kimi-k31": "deepseek-v41-flash",
	"qwen4-max": "deepseek-v41-flash",
});

function modelPanel(models, preferences, defaultModel, requestedPage = 0, note = "", lang = "zh") {
	const p = getLangPack(lang);
	const modelId = selected(preferences, defaultModel);
	const lookupId = LEGACY_MODEL_MAP[modelId] || modelId;
	let current;
	let ambiguous = false;
	try { current = matchModelAlias(models, lookupId); }
	catch (error) { if (error?.code !== "MODEL_ALIAS_AMBIGUOUS") throw error; ambiguous = true; }
	if (!current && !ambiguous && models.length > 0) {
		try { current = matchModelAlias(models, defaultModel) || models[0]; } catch {}
	}
	const lastPage = Math.max(0, Math.ceil(models.length / PAGE_SIZE) - 1);
	const page = Math.min(Math.max(0, requestedPage), lastPage);
	const rows = [];
	for (const model of models.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE)) {
		rows.push([{ text: `${model.id === current?.id ? "✓ " : ""}${short(modelLabel(model))}`, callback_data: "model:pick:" + modelToken(model.id) }]);
	}
	if (lastPage > 0) rows.push([
		...(page > 0 ? [{ text: "‹", callback_data: `model:page:${page - 1}` }] : []),
		{ text: `${page + 1}/${lastPage + 1}`, callback_data: `model:page:${page}` },
		...(page < lastPage ? [{ text: "›", callback_data: `model:page:${page + 1}` }] : []),
	]);
	const effortName = effortDisplayName(preferences?.effort, lang);
	rows.push([{ text: p.btnSpeedAdjust(effortName), callback_data: "model:effort" }]);
	rows.push([{ text: p.btnBackMain, callback_data: "back:main" }]);
	return {
		text: `${p.modelTitle}\n${p.modelCurrent}${short(modelLabel(current) || modelId, 100)}${current ? "" : ambiguous ? p.modelAmbiguous : p.modelUnavailable}\n${p.modelThinkingLine(effortName)}${note ? "\n\n" + note : ""}${models.length ? "" : "\n\n" + p.modelNone}`,
		reply_markup: { inline_keyboard: rows },
	};
}

function effortPanel(models, preferences, defaultModel, note = "", lang = "zh") {
	const p = getLangPack(lang);
	const modelId = selected(preferences, defaultModel);
	const lookupId = LEGACY_MODEL_MAP[modelId] || modelId;
	let current;
	try { current = matchModelAlias(models, lookupId); } catch {}
	if (!current && models.length > 0) {
		try { current = matchModelAlias(models, defaultModel) || models[0]; } catch {}
	}
	const currentEffort = preferences?.effort || "default";
	const rows = [];
	for (const item of EFFORT_CHOICES) {
		const isSelected = currentEffort === item.value;
		const loc = p.efforts?.[item.value] || item;
		rows.push([{
			text: `${isSelected ? "✓ " : ""}${loc.label}`,
			callback_data: `model:effort:pick:${item.value}`,
		}]);
	}
	rows.push([
		{ text: p.btnChangeModel, callback_data: "model:home" },
		{ text: p.btnBackMainPanel, callback_data: "back:main" },
	]);
	const lines = [
		p.effortTitle,
		p.effortCurrent(effortDisplayName(currentEffort, lang), short(modelLabel(current) || modelId, 60)),
		"",
		...EFFORT_CHOICES.map((c) => { const loc = p.efforts?.[c.value] || c; return `· ${loc.short}: ${loc.desc}`; }),
		...(note ? ["", note] : []),
	];
	return {
		text: lines.join("\n"),
		reply_markup: { inline_keyboard: rows },
	};
}

async function edit(ctx, panel) {
	if (ctx.callbackQuery?.message?.photo) {
		await ctx.reply(panel.text, { reply_markup: panel.reply_markup });
		void ctx.deleteMessage().catch(() => {});
		return true;
	}
	try { await ctx.editMessageText(panel.text, { reply_markup: panel.reply_markup }); }
	catch (error) {
		if (isNotModifiedPanelError(error)) return true;
		if (isUneditablePanelError(error)) return false;
		throw error;
	}
	return true;
}

export function installModelSelectionRoutes(bot, { preferences, catalog, catalogForUser = () => catalog, defaultModel, userProfiles = null }) {
	if (typeof preferences?.get !== "function" || typeof preferences?.setModel !== "function"
		|| typeof catalog?.list !== "function"
		|| typeof catalogForUser !== "function"
		|| typeof defaultModel !== "string" || !defaultModel) throw new TypeError("Invalid model selection dependencies");

	const modelsFrom = createModelOrdering();
	async function snapshot(userId, navigation = false) {
		const selectedCatalog = catalogForUser(userId);
		const listing = navigation && typeof selectedCatalog.listForNavigation === "function"
			? selectedCatalog.listForNavigation() : selectedCatalog.list();
		const [models, preference, lang] = await Promise.all([listing, preferences.get(userId), resolveUserLang(userProfiles, userId)]);
		return { models: modelsFrom(models).filter((model) => !isRetiredModel(model.id)), preference, lang };
	}

	function action(pattern, task, { readOnly = false } = {}) {
		bot.action(pattern, async (ctx) => {
			const acknowledgement = acknowledgeEmptyPanelCallback(ctx);
			try {
				const displayed = await task(ctx, String(ctx.from.id)).catch(async (error) => {
					if (isUneditablePanelError(error)) return false;
					try {
						return await edit(ctx, {
							text: error?.code === "MODEL_CATALOG_REFRESHING"
								? "模型列表正在更新，请稍后重试。" : "模型设置暂时不可用，请稍后重试。",
							reply_markup: { inline_keyboard: [[{ text: "重试", callback_data: "model:home" }], [{ text: "返回主面板", callback_data: "back:main" }]] },
						});
					} catch (fallbackError) {
						if (isUneditablePanelError(fallbackError)) return false;
						throw fallbackError;
					}
				});
				if (!displayed && isPanelNavigationCurrent(ctx) && getChatFloodRemainingMs(ctx.chat?.id) <= 15_000) {
					await ctx.reply("这条模型面板消息无法更新，请重新打开。", {
						reply_markup: { inline_keyboard: [[{ text: "重新打开模型面板", callback_data: "model:home" }]] },
					});
				}
			}
			finally { if (!readOnly) await acknowledgement; }
		});
	}

	const showModels = async (ctx, userId) => {
		const { models, preference, lang } = await snapshot(userId, true);
		return edit(ctx, modelPanel(models, preference, defaultModel, 0, "", lang));
	};
	const showEfforts = async (ctx, userId) => {
		const { models, preference, lang } = await snapshot(userId, true);
		return edit(ctx, effortPanel(models, preference, defaultModel, "", lang));
	};

	action("model:home", showModels, { readOnly: true });
	action(/^model:page:(\d{1,4})$/, async (ctx, userId) => {
		const { models, preference, lang } = await snapshot(userId, true);
		return edit(ctx, modelPanel(models, preference, defaultModel, Number(ctx.match[1]), "", lang));
	}, { readOnly: true });
	action(/^model:pick:([a-f0-9]{20})$/, async (ctx, userId) => {
		const { models, preference, lang } = await snapshot(userId, true);
		const token = ctx.match[1];
		const matches = models.filter((model) => modelToken(model.id) === token);
		if (matches.length !== 1) {
			return edit(ctx, modelPanel(models, preference, defaultModel, 0, lang === "zh" ? "该模型已不可选，请重新选择。" : "Model is no longer available; please pick another.", lang));
		}
		const sequence = ctx.state?.taskPriority;
		const targetId = matches[0].id;
		const needsWrite = (Number.isSafeInteger(sequence) && sequence > 0) || targetId !== selected(preference, defaultModel);
		if (!needsWrite) {
			const page = Math.max(0, Math.floor(models.findIndex((model) => model.id === selected(preference, defaultModel)) / PAGE_SIZE));
			return edit(ctx, modelPanel(models, preference, defaultModel, page, "", lang));
		}
		const optimistic = { ...preference, model: targetId, ...(targetId !== preference?.model ? { effort: null } : {}) };
		const optimisticPage = Math.max(0, Math.floor(models.findIndex((model) => model.id === targetId) / PAGE_SIZE));
		const persistPromise = Number.isSafeInteger(sequence) && sequence > 0
			? Promise.resolve(preferences.setModel(userId, targetId, { sequence, defaultModel })).then((u) => u ?? preferences.get(userId))
			: Promise.resolve(preferences.setModel(userId, targetId)).then((u) => u ?? preferences.get(userId));
		const [updated, displayed] = await Promise.all([
			persistPromise,
			edit(ctx, modelPanel(models, optimistic, defaultModel, optimisticPage, "", lang)),
		]);
		if (selected(updated, defaultModel) !== targetId || (updated?.effort ?? null) !== (optimistic.effort ?? null)) {
			const finalPage = Math.max(0, Math.floor(models.findIndex((model) => model.id === selected(updated, defaultModel)) / PAGE_SIZE));
			return edit(ctx, modelPanel(models, updated, defaultModel, finalPage, "", lang));
		}
		return displayed;
	});

	action("model:effort", showEfforts, { readOnly: true });
	action(/^model:effort:pick:(default|off|none|minimal|low|medium|high|xhigh|max)$/, async (ctx, userId) => {
		const raw = ctx.match[1];
		const normalized = raw === "default" ? null : raw === "none" ? "off" : raw;
		const [models, currentPref, lang] = await Promise.all([
			(catalogForUser(userId).listForNavigation ?? catalogForUser(userId).list)().then((m) => modelsFrom(m).filter((item) => !isRetiredModel(item.id))),
			preferences.get(userId),
			resolveUserLang(userProfiles, userId),
		]);
		const optimistic = { ...(currentPref || { model: null, effort: null }), effort: normalized };
		const note = lang === "zh"
			? `✅ 已切换为：${effortDisplayName(optimistic.effort, lang)}（下一条消息生效）`
			: `✅ Switched to: ${effortDisplayName(optimistic.effort, lang)} (active on next message)`;
		const [, displayed] = await Promise.all([
			typeof preferences.setEffort === "function" ? preferences.setEffort(userId, normalized) : undefined,
			edit(ctx, effortPanel(models, optimistic, defaultModel, note, lang)),
		]);
		return displayed;
	});

	async function replyModelPanel(ctx) {
		const userId = String(ctx.from.id);
		const { models, preference, lang } = await snapshot(userId, true);
		const panel = modelPanel(models, preference, defaultModel, 0, "", lang);
		return ctx.reply(panel.text, { reply_markup: panel.reply_markup });
	}
	async function replyThinkingPanel(ctx, directArg = "") {
		const userId = String(ctx.from.id);
		const arg = String(directArg || "").trim().toLowerCase();
		const aliases = new Map([
			["default", "default"], ["auto", "default"], ["默认", "default"],
			["off", "off"], ["none", "off"], ["0", "off"], ["fast", "off"], ["关", "off"], ["关闭", "off"], ["极速", "off"],
			["low", "low"], ["1", "low"], ["轻", "low"], ["轻量", "low"], ["标准", "low"],
			["high", "high"], ["2", "high"], ["on", "high"], ["开", "high"], ["深度", "high"],
			["max", "max"], ["3", "max"], ["满血", "max"], ["极限", "max"],
		]);
		let note = "";
		if (arg) {
			const mapped = aliases.get(arg);
			if (mapped && typeof preferences.setEffort === "function") {
				await preferences.setEffort(userId, mapped === "default" ? null : mapped);
				note = `✅ 已切换思考深度为：${effortDisplayName(mapped === "default" ? null : mapped)}（下一条消息立即生效）`;
			} else {
				note = "未识别的档位参数，请点击下方按钮选择（支持 off / low / high / max / default）。";
			}
		}
		const { models, preference, lang } = await snapshot(userId, true);
		const panel = effortPanel(models, preference, defaultModel, note, lang);
		return ctx.reply(panel.text, { reply_markup: panel.reply_markup });
	}

	return Object.freeze({ replyModelPanel, replyThinkingPanel, snapshot });
}
