import { randomBytes } from "node:crypto";
import { closeSync, fsyncSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { acknowledgeEmptyPanelCallback } from "./panel-callbacks.js";
import { buildLowBalanceKeyboard } from "./quick-actions.js";
import { chargedTokens } from "./token-ledger.js";
import { isHostLoopbackOrPrivate, isSelfTargetProbeError } from "./self-target-guard.js";

const MAX_REMOTE_IMAGE_BYTES = 20 * 1024 * 1024;

const MAX_TTS_CHARS = 1200;
const MAX_DRAW_PROMPT_CHARS = 1000;
const MAX_CACHED_PROMPTS = 1024;
const DRAW_TIMEOUT_MS = 75_000;
const TTS_TIMEOUT_MS = 35_000;

const VOICE_ALIASES = Object.freeze({
	nova: "nova",
	female: "nova",
	女声: "nova",
	alloy: "alloy",
	male: "alloy",
	男声: "alloy",
	echo: "echo",
	radio: "echo",
	主播: "echo",
});

export function formatApproxTokens(tokens) {
	const n = Number(tokens) || 0;
	if (n <= 0) return "0";
	if (n >= 10_000) {
		const wan = n / 10_000;
		const rounded = Math.round(wan);
		if (Math.abs(wan - rounded) <= 0.05) return `${rounded} 万`;
		return `${wan.toFixed(1).replace(/\.0$/, "")} 万`;
	}
	return n.toLocaleString("en-US");
}

/** Strip heavy Markdown/URL/code noise before feeding assistant replies into TTS. */
export function cleanTextForSpeech(raw, maxChars = MAX_TTS_CHARS) {
	let text = String(raw || "")
		.replace(/```[\s\S]*?```/g, "（代码片段略）")
		.replace(/`([^`\n]+)`/g, "$1")
		.replace(/\[([^\]]+)\]\(https?:\/\/[^\s)]+\)/g, "$1")
		.replace(/https?:\/\/\S+/g, "")
		.replace(/[*_~#>|]/g, "")
		.replace(/\s+/g, " ")
		.trim();
	if (text.length > maxChars) {
		text = text.slice(0, maxChars - 1) + "…";
	}
	return text;
}

export function createMediaCommands({
	providers = [],
	ledger,
	isAdmin,
	isUnlimited = () => false,
	userAccess,
	membershipGate,
	targetInputGuard,
	skillDisclosure,
	rateLimited,
	hotConfig,
	topupEnabled = true,
	dailyFreeDraws,
	freeDrawQuotaFile = null,
	now = Date.now,
	fetchImpl = fetch,
	onSelfTargetProbe,
	onError = () => {},
} = {}) {
	const mediaProvider = providers.find((p) => p.id === "dumate") || providers.find((p) => /9444|9080|dumate/i.test(String(p.baseUrl)));
	const lastDrawPrompts = new Map();
	const dateFormatter = new Intl.DateTimeFormat("en-CA", {
		timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit",
	});
	function todayDate() { return dateFormatter.format(new Date(now())); }
	function getDailyFreeDrawLimit() {
		if (Number.isSafeInteger(dailyFreeDraws) && dailyFreeDraws >= 0) return dailyFreeDraws;
		const configured = hotConfig?.get()?.mediaCosts?.dailyFreeDraws;
		return Number.isSafeInteger(configured) && configured >= 0 ? configured : 2;
	}
	let quotaDate = todayDate();
	let quotaCounts = Object.create(null);
	let inFlightFree = new Map();
	if (freeDrawQuotaFile) {
		try {
			const parsed = JSON.parse(readFileSync(freeDrawQuotaFile, "utf8"));
			if (parsed && typeof parsed === "object" && parsed.date === quotaDate && parsed.counts && typeof parsed.counts === "object") {
				for (const [uid, cnt] of Object.entries(parsed.counts)) {
					if (Number.isSafeInteger(cnt) && cnt > 0) quotaCounts[uid] = cnt;
				}
			}
		} catch {}
	}
	function syncQuotaDate() {
		const d = todayDate();
		if (d !== quotaDate) {
			quotaDate = d;
			quotaCounts = Object.create(null);
			inFlightFree = new Map();
		}
		return d;
	}
	function persistQuota() {
		if (!freeDrawQuotaFile) return;
		const tmp = `${freeDrawQuotaFile}.tmp.${process.pid}.${Date.now()}.${randomBytes(4).toString("hex")}`;
		try {
			const fd = openSync(tmp, "wx", 0o600);
			try {
				writeFileSync(fd, JSON.stringify({ date: quotaDate, counts: quotaCounts }) + "\n", "utf8");
				fsyncSync(fd);
			} finally { closeSync(fd); }
			renameSync(tmp, freeDrawQuotaFile);
		} catch (err) {
			try { unlinkSync(tmp); } catch {}
			onError(err, "free-draw-quota");
		}
	}
	function getFreeUsed(userId) {
		syncQuotaDate();
		return quotaCounts[String(userId)] || 0;
	}
	function getFreeRemaining(userId) {
		const limit = getDailyFreeDrawLimit();
		if (limit <= 0) return 0;
		const uid = String(userId);
		const used = getFreeUsed(uid);
		const inflight = inFlightFree.get(uid) || 0;
		return Math.max(0, limit - used - inflight);
	}
	function reserveFreeDrawSlot(userId) {
		const limit = getDailyFreeDrawLimit();
		if (limit <= 0) return null;
		const date = syncQuotaDate();
		const uid = String(userId);
		const used = quotaCounts[uid] || 0;
		const inflight = inFlightFree.get(uid) || 0;
		if (used + inflight >= limit) return null;
		inFlightFree.set(uid, inflight + 1);
		return { date, uid, limit };
	}
	function releaseFreeDrawSlot(slot) {
		if (!slot) return;
		if (slot.date !== quotaDate) return;
		const cur = inFlightFree.get(slot.uid) || 0;
		if (cur <= 1) inFlightFree.delete(slot.uid);
		else inFlightFree.set(slot.uid, cur - 1);
	}
	function commitFreeDraw(slot) {
		if (!slot) return 0;
		syncQuotaDate();
		if (slot.date !== quotaDate) {
			quotaCounts[slot.uid] = (quotaCounts[slot.uid] || 0) + 1;
		} else {
			quotaCounts[slot.uid] = (quotaCounts[slot.uid] || 0) + 1;
		}
		persistQuota();
		return quotaCounts[slot.uid];
	}

	function rememberDrawPrompt(userId, prompt) {
		const uid = String(userId);
		lastDrawPrompts.delete(uid);
		lastDrawPrompts.set(uid, prompt);
		if (lastDrawPrompts.size > MAX_CACHED_PROMPTS) {
			lastDrawPrompts.delete(lastDrawPrompts.keys().next().value);
		}
	}

	async function checkGate(ctx, userId, text, minBalance = 1) {
		if (!await userAccess.ensureAccess(ctx)) return false;
		if (membershipGate && !await membershipGate.ensureAccess(ctx)) return false;
		if (rateLimited?.(userId)) {
			await ctx.reply("操作太频繁，请稍等一分钟再试。");
			return false;
		}
		if (skillDisclosure?.blocksRequest?.(text, userId)) {
			await ctx.reply("该内容包含受限词句，无法执行。");
			return false;
		}
		if (targetInputGuard) {
			try { await targetInputGuard.check(text); }
			catch (error) {
				if (isSelfTargetProbeError(error)) {
					await onSelfTargetProbe?.(userId, ctx, error, "media_command");
					return false;
				}
				await ctx.reply("该内容未通过安全校验，无法执行。");
				return false;
			}
		}
		const account = await ledger.ensureAccount(userId);
		const billingExempt = isAdmin(userId) || isUnlimited(userId) === true;
		if (minBalance > 0 && !billingExempt && (!account || account.balanceTokens < minBalance)) {
			const needHint = minBalance > 1 ? `（本次约需 ${formatApproxTokens(minBalance)} token）` : "";
			await ctx.reply(`token 余额不足${needHint}，请先领取每日 600 万额度或充值后再试。`, {
				reply_markup: buildLowBalanceKeyboard(topupEnabled),
			});
			return false;
		}
		return true;
	}

	async function handleDraw(ctx, rawPrompt) {
		const userId = String(ctx.from.id);
		if (hotConfig && !hotConfig.isEnabled("imageGen")) {
			await ctx.reply("AI 绘画功能暂未开启。");
			return;
		}
		const rawCost = hotConfig?.get()?.mediaCosts?.drawRawTokens ?? 833333;
		const chargedCost = rawCost > 0 ? chargedTokens(rawCost) : 0;
		const freeLimit = getDailyFreeDrawLimit();
		const prompt = String(rawPrompt || "").trim().slice(0, MAX_DRAW_PROMPT_CHARS);
		if (!prompt) {
			const remainingFree = getFreeRemaining(userId);
			const freeNote = freeLimit > 0 ? `每人每天免费 ${freeLimit} 张（今日剩余 ${remainingFree} 张），超出后` : "";
			const costNote = chargedCost > 0 ? `${freeNote}每张约消耗 ${formatApproxTokens(chargedCost)} token（失败不扣次数、不扣费）。` : "失败不扣费。";
			await ctx.reply(
				`🎨 AI 绘画（/draw 或 /imagine）\n\n用法示例：\n· /draw 赛博朋克风格的雨夜东京街头，霓虹灯倒影，电影级光影\n· /draw 一只极简扁平风格的橘猫头像，纯白背景\n\n生成约需 15–35 秒，${costNote}`,
			);
			return;
		}
		if (!mediaProvider) {
			await ctx.reply("当前上游未配置绘画通道，请联系管理员。");
			return;
		}
		const adminUser = isAdmin(userId) || isUnlimited(userId) === true;
		const initiallyHasFree = !adminUser && getFreeRemaining(userId) > 0;
		if (!await checkGate(ctx, userId, prompt, initiallyHasFree ? 0 : Math.max(1, chargedCost))) return;
		// Atomically reserve a free slot after async gate checks to block concurrent burst bypasses.
		const freeSlot = !adminUser ? reserveFreeDrawSlot(userId) : null;
		if (initiallyHasFree && !freeSlot && !adminUser && chargedCost > 0) {
			const account = await ledger.ensureAccount(userId);
			if (!account || account.balanceTokens < Math.max(1, chargedCost)) {
				const needHint = chargedCost > 1 ? `（本次约需 ${formatApproxTokens(chargedCost)} token）` : "";
				await ctx.reply(`token 余额不足${needHint}，请先领取每日 600 万额度或充值后再试。`, {
					reply_markup: buildLowBalanceKeyboard(topupEnabled),
				});
				return;
			}
		}

		rememberDrawPrompt(userId, prompt);
		const status = await ctx.reply("🎨 正在为你绘制图片（约需 15–35 秒）…").catch(() => null);
		try {
			const base = mediaProvider.baseUrl.replace(/\/$/, "");
			const resp = await fetchImpl(base + "/images/generations", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: "Bearer " + mediaProvider.apiKey,
				},
				body: JSON.stringify({ prompt, size: "1024x1024", response_format: "b64_json" }),
				signal: AbortSignal.timeout(DRAW_TIMEOUT_MS),
			});
			const data = await resp.json().catch(() => null);
			if (!resp.ok || !data?.data?.[0]) {
				const errText = resp.status === 429
					? "当前绘画通道繁忙，请稍后重试。"
					: "图片生成未成功（可能触发内容规范或上游超时），本次未扣费，请调整描述后重试。";
				if (status?.message_id) {
					await ctx.telegram.editMessageText(ctx.chat.id, status.message_id, undefined, errText).catch(() => ctx.reply(errText));
				} else {
					await ctx.reply(errText);
				}
				return;
			}
			const item = data.data[0];
			let photoInput;
			if (typeof item.b64_json === "string" && item.b64_json.length > 100) {
				photoInput = { source: Buffer.from(item.b64_json, "base64"), filename: "draw.png" };
			} else if (typeof item.url === "string" && /^https?:\/\//i.test(item.url)) {
				let imgUrl;
				try { imgUrl = new URL(item.url); } catch { throw Object.assign(new Error("Invalid image URL"), { code: "INVALID_IMAGE_URL" }); }
				if (imgUrl.protocol !== "https:" || imgUrl.username || imgUrl.password || isHostLoopbackOrPrivate(imgUrl.hostname)) {
					throw Object.assign(new Error("Blocked unsafe image URL"), { code: "IMAGE_URL_BLOCKED" });
				}
				const imgResp = await fetchImpl(imgUrl.href, { signal: AbortSignal.timeout(30_000), redirect: "error" });
				if (!imgResp.ok) throw new Error("Image fetch failed");
				const declaredLen = imgResp.headers?.get?.("content-length");
				if (declaredLen && (!/^\d+$/.test(declaredLen) || Number(declaredLen) > MAX_REMOTE_IMAGE_BYTES)) {
					await imgResp.body?.cancel?.().catch(() => {});
					throw Object.assign(new Error("Remote image too large"), { code: "IMAGE_TOO_LARGE" });
				}
				let imgBuf;
				if (imgResp.body && typeof imgResp.body[Symbol.asyncIterator] === "function") {
					const chunks = [];
					let total = 0;
					for await (const chunk of imgResp.body) {
						const part = Buffer.from(chunk);
						total += part.length;
						if (total > MAX_REMOTE_IMAGE_BYTES) {
							await imgResp.body?.cancel?.().catch(() => {});
							throw Object.assign(new Error("Remote image too large"), { code: "IMAGE_TOO_LARGE" });
						}
						chunks.push(part);
					}
					imgBuf = Buffer.concat(chunks, total);
				} else {
					imgBuf = Buffer.from(await imgResp.arrayBuffer());
					if (imgBuf.length > MAX_REMOTE_IMAGE_BYTES) throw Object.assign(new Error("Remote image too large"), { code: "IMAGE_TOO_LARGE" });
				}
				if (!imgBuf.length) throw new Error("Empty image payload");
				photoInput = { source: imgBuf, filename: "draw.png" };
			} else {
				throw new Error("Empty image payload");
			}
			let freeCaptionSuffix = "";
			if (freeSlot) {
				const usedNow = commitFreeDraw(freeSlot);
				const left = Math.max(0, freeSlot.limit - usedNow);
				freeCaptionSuffix = left > 0
					? `\n🎁 今日免费生图 ${usedNow}/${freeSlot.limit}（剩余 ${left} 张）`
					: `\n🎁 今日免费生图 ${usedNow}/${freeSlot.limit}（已用完，超出约 ${formatApproxTokens(chargedCost)} token/张）`;
			} else if (!adminUser && rawCost > 0) {
				await ledger.recordUsage(userId, rawCost).catch((err) => onError(err, userId));
			}
			if (status?.message_id) {
				await ctx.telegram.deleteMessage(ctx.chat.id, status.message_id).catch(() => {});
			}
			const shortCaption = `🎨 ${prompt.length > 180 ? prompt.slice(0, 179) + "…" : prompt}${freeCaptionSuffix}`;
			await ctx.replyWithPhoto(photoInput, {
				caption: shortCaption,
				reply_markup: {
					inline_keyboard: [[
						{ text: "🔄 重新绘制一张", callback_data: "media:redraw" },
					]],
				},
			});
		} catch (error) {
			onError(error, userId);
			const msg = freeSlot
				? "图片生成超时或暂时不可用，本次未扣除免费次数，请稍后重试。"
				: "图片生成超时或暂时不可用，本次未扣费，请稍后重试。";
			if (status?.message_id) {
				await ctx.telegram.editMessageText(ctx.chat.id, status.message_id, undefined, msg).catch(() => ctx.reply(msg));
			} else {
				await ctx.reply(msg).catch(() => {});
			}
		} finally {
			releaseFreeDrawSlot(freeSlot);
		}
	}

	async function handleSpeak(ctx, rawInput) {
		const userId = String(ctx.from.id);
		if (hotConfig && !hotConfig.isEnabled("ttsOutput")) {
			await ctx.reply("语音朗读功能暂未开启。");
			return;
		}
		if (!mediaProvider) {
			await ctx.reply("当前上游未配置语音合成通道，请联系管理员。");
			return;
		}
		let voice = "nova";
		let textInput = String(rawInput || "").trim();
		const voicePrefix = /^(nova|alloy|echo|female|male|radio|女声|男声|主播)\s+([\s\S]+)$/i.exec(textInput);
		if (voicePrefix) {
			voice = VOICE_ALIASES[voicePrefix[1].toLowerCase()] || "nova";
			textInput = voicePrefix[2].trim();
		}
		const rawCost = hotConfig?.get()?.mediaCosts?.ttsRawTokens ?? 166666;
		const chargedCost = rawCost > 0 ? chargedTokens(rawCost) : 0;
		const speechText = cleanTextForSpeech(textInput, MAX_TTS_CHARS);
		if (!speechText) {
			const costNote = chargedCost > 0 ? `每次约消耗 ${formatApproxTokens(chargedCost)} token（失败不扣费）。` : "失败不扣费。";
			await ctx.reply(`🔊 文字转语音（/speak）\n\n用法示例：\n· /speak 你好，欢迎使用全能 AI 助手\n· /speak 男声 早上好，今天天气晴朗\n\n也可以直接点击回复下方的「🔊 朗读」按钮。${costNote}`);
			return;
		}
		if (!await checkGate(ctx, userId, speechText, Math.max(1, chargedCost))) return;

		const status = await ctx.reply("🔊 正在合成语音…").catch(() => null);
		try {
			const base = mediaProvider.baseUrl.replace(/\/$/, "");
			const resp = await fetchImpl(base + "/audio/speech", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: "Bearer " + mediaProvider.apiKey,
				},
				body: JSON.stringify({ input: speechText, voice, response_format: "mp3" }),
				signal: AbortSignal.timeout(TTS_TIMEOUT_MS),
			});
			if (!resp.ok) {
				const errText = resp.status === 429 ? "当前语音合成繁忙，请稍后重试。" : "语音合成失败，请稍后重试。";
				if (status?.message_id) {
					await ctx.telegram.editMessageText(ctx.chat.id, status.message_id, undefined, errText).catch(() => ctx.reply(errText));
				} else {
					await ctx.reply(errText);
				}
				return;
			}
			const audioBuf = Buffer.from(await resp.arrayBuffer());
			if (audioBuf.length < 100) throw new Error("Empty TTS audio");
			if (!isAdmin(userId) && isUnlimited(userId) !== true && rawCost > 0) {
				await ledger.recordUsage(userId, rawCost).catch((err) => onError(err, userId));
			}
			if (status?.message_id) {
				await ctx.telegram.deleteMessage(ctx.chat.id, status.message_id).catch(() => {});
			}
			await ctx.replyWithAudio(
				{ source: audioBuf, filename: "speech.mp3" },
				{ title: "AI 语音朗读", performer: "AI Assistant" },
			);
		} catch (error) {
			onError(error, userId);
			const msg = "语音合成超时或暂时不可用，本次未扣费，请稍后重试。";
			if (status?.message_id) {
				await ctx.telegram.editMessageText(ctx.chat.id, status.message_id, undefined, msg).catch(() => ctx.reply(msg));
			} else {
				await ctx.reply(msg).catch(() => {});
			}
		}
	}

	function installRoutes(bot) {
		bot.action("media:redraw", async (ctx) => {
			const ack = acknowledgeEmptyPanelCallback(ctx);
			try {
				const userId = String(ctx.from.id);
				const prompt = lastDrawPrompts.get(userId);
				if (!prompt) {
					await ctx.reply("上次绘画提示词已过期，请重新发送 /draw <描述>。");
					return;
				}
				await handleDraw(ctx, prompt);
			} catch (error) {
				onError(error, String(ctx.from?.id || "0"));
			} finally { await ack; }
		});
	}

	return Object.freeze({ handleDraw, handleSpeak, installRoutes, available: Boolean(mediaProvider) });
}
