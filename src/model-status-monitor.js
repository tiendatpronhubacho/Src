import { createHash, randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename, unlink } from "node:fs/promises";
import { dirname } from "node:path";
import http from "node:http";
import https from "node:https";
import { renderModelStatusCardPng, resolveModelDisplayMeta } from "./model-status-card.js";
import { acknowledgeEmptyPanelCallback } from "./panel-callbacks.js";
import { isNotModifiedPanelError } from "./panel-navigation-guard.js";
import { resolveUserLang, getLangPack } from "./i18n.js";

const DEFAULT_INTERVAL_MS = 300_000;
const PROBE_TIMEOUT_MS = 25_000;
const DEGRADED_CHAT_MS = 6_000;
const SEVEN_DAYS_MS = 7 * 86_400_000;
const MAX_HISTORY_PER_MODEL = 2048;
const PROBE_CONCURRENCY = 1;

const insecureHttpsAgent = new https.Agent({ rejectUnauthorized: false, keepAlive: true, maxSockets: 8 });
const httpAgent = new http.Agent({ keepAlive: true, maxSockets: 8 });

function isLocalhostOrPrivateIp(hostname) {
	return hostname === "127.0.0.1" || hostname === "localhost"
		|| /^(?:10\.|172\.(?:1[6-9]|2\d|3[01])\.|192\.168\.|173\.231\.22\.131$)/.test(hostname);
}

async function atomicWriteFile(file, data) {
	await mkdir(dirname(file), { recursive: true, mode: 0o700 });
	const tmp = `${file}.${randomUUID()}.tmp`;
	let handle;
	try {
		handle = await open(tmp, "wx", 0o600);
		await handle.writeFile(data);
		await handle.sync();
		await handle.close();
		handle = undefined;
		await rename(tmp, file);
	} catch (error) {
		if (handle) await handle.close().catch(() => {});
		await unlink(tmp).catch(() => {});
		throw error;
	}
}

function probeEndpointPing(baseUrl, apiKey) {
	return new Promise((resolve) => {
		let url;
		try { url = new URL(baseUrl.replace(/\/+$/, "") + "/models"); }
		catch { return resolve({ ok: false, pingMs: null, status: 0 }); }
		const isHttps = url.protocol === "https:";
		const lib = isHttps ? https : http;
		const agent = isHttps ? (isLocalhostOrPrivateIp(url.hostname) ? insecureHttpsAgent : undefined) : httpAgent;
		const started = performance.now();
		let settled = false;
		const finish = (res) => { if (!settled) { settled = true; resolve(res); } };
		const req = lib.request({
			hostname: url.hostname,
			port: url.port || (isHttps ? 443 : 80),
			path: url.pathname + url.search,
			method: "GET",
			agent,
			timeout: 10_000,
			headers: { Authorization: `Bearer ${apiKey}` },
		}, (res) => {
			res.resume();
			res.on("end", () => {
				const pingMs = Math.max(1, Math.round(performance.now() - started));
				finish({ ok: res.statusCode >= 200 && res.statusCode < 400, pingMs, status: res.statusCode || 0 });
			});
			res.on("error", () => finish({ ok: false, pingMs: null, status: res.statusCode || 0 }));
		});
		req.on("timeout", () => { req.destroy(); finish({ ok: false, pingMs: null, status: 0 }); });
		req.on("error", () => finish({ ok: false, pingMs: null, status: 0 }));
		req.end();
	});
}

function probeModelChat(baseUrl, apiKey, modelId) {
	return new Promise((resolve) => {
		let url;
		try { url = new URL(baseUrl.replace(/\/+$/, "") + "/chat/completions"); }
		catch { return resolve({ status: "down", chatMs: null, httpStatus: 0, errorCode: "invalid_url" }); }
		const isHttps = url.protocol === "https:";
		const lib = isHttps ? https : http;
		const agent = isHttps ? (isLocalhostOrPrivateIp(url.hostname) ? insecureHttpsAgent : undefined) : httpAgent;
		const body = JSON.stringify({
			model: modelId,
			messages: [{ role: "user", content: "1" }],
			max_tokens: 8,
			stream: true,
			reasoning_effort: "none",
		});
		const started = performance.now();
		let settled = false;
		const finish = (out) => {
			if (settled) return;
			settled = true;
			resolve({ ...out, chatMs: Math.round(performance.now() - started) });
		};
		const req = lib.request({
			hostname: url.hostname,
			port: url.port || (isHttps ? 443 : 80),
			path: url.pathname + url.search,
			method: "POST",
			agent,
			timeout: PROBE_TIMEOUT_MS,
			headers: {
				"Content-Type": "application/json",
				Authorization: `Bearer ${apiKey}`,
				"Content-Length": Buffer.byteLength(body),
			},
		}, (res) => {
			const httpStatus = res.statusCode || 0;
			if (httpStatus !== 200) {
				res.resume();
				res.on("end", () => finish({
					status: "down",
					httpStatus,
					errorCode: httpStatus === 429 ? "rate_limited" : `http_${httpStatus}`,
				}));
				return;
			}
			let buf = "";
			res.setEncoding("utf8");
			res.on("data", (chunk) => {
				buf += chunk;
				const lines = buf.split("\n");
				buf = lines.pop() ?? "";
				for (const ln of lines) {
					if (!ln.startsWith("data:")) continue;
					const payload = ln.slice(5).trim();
					if (!payload) continue;
					if (payload === "[DONE]") {
						res.destroy();
						const elapsed = Math.round(performance.now() - started);
						finish({ status: elapsed >= DEGRADED_CHAT_MS ? "degraded" : "ok", httpStatus: 200, errorCode: "" });
						return;
					}
					try {
						const parsed = JSON.parse(payload);
						if (parsed?.error) {
							res.destroy();
							finish({ status: "down", httpStatus: 200, errorCode: "stream_error" });
							return;
						}
						const choice = parsed?.choices?.[0];
						const deltaText = String(choice?.delta?.content || "");
						if (/^（(?:请求参数有误|当前模型已被上游暂时停用|请求的模型不存在|服务暂时不可用|模型服务暂时不可用)/.test(deltaText)) {
							res.destroy();
							finish({ status: "down", httpStatus: 200, errorCode: "soft_rejected" });
							return;
						}
						if (deltaText || choice?.delta?.reasoning_content || choice?.finish_reason) {
							res.destroy();
							const elapsed = Math.round(performance.now() - started);
							finish({ status: elapsed >= DEGRADED_CHAT_MS ? "degraded" : "ok", httpStatus: 200, errorCode: "" });
							return;
						}
					} catch {}
				}
				if (buf.length > 8192) buf = buf.slice(-2048);
			});
			res.on("end", () => finish({ status: "down", httpStatus, errorCode: "empty_stream" }));
			res.on("error", () => finish({ status: "down", httpStatus, errorCode: "stream_reset" }));
		});
		req.on("timeout", () => { req.destroy(); finish({ status: "down", httpStatus: 0, errorCode: "timeout" }); });
		req.on("error", () => finish({ status: "down", httpStatus: 0, errorCode: "network_error" }));
		req.end(body);
	});
}

function formatBjtShort(ms) {
	if (!Number.isFinite(ms) || ms <= 0) return "--:--:--";
	const d = new Date(ms + 8 * 3600 * 1000);
	const hh = String(d.getUTCHours()).padStart(2, "0");
	const mm = String(d.getUTCMinutes()).padStart(2, "0");
	const ss = String(d.getUTCSeconds()).padStart(2, "0");
	return `${hh}:${mm}:${ss}`;
}

export function createModelStatusMonitor({
	providers,
	upstreamControl,
	historyFile,
	imageFile,
	intervalMs = DEFAULT_INTERVAL_MS,
	userProfiles = null,
	onError = (error) => console.error("model status monitor error", error?.message || error),
} = {}) {
	const providerById = new Map((providers || []).map((p) => [p.id, p]));
	const history = new Map(); // modelId -> Array<{ ts, status, chatMs, pingMs, httpStatus, errorCode }>
	let latestSnapshot = null;
	let latestPng = null;
	let latestPngHash = "";
	let generation = 0;
	let cachedFileId = null;
	let cachedFileIdGen = -1;
	let persistedFileIdCache = null;
	let fileIdSaveTimer = null;
	const coldUploadByGen = new Map();
	const keyboardCache = new Map();
	let nextProbeAt = 0;
	let probing = null;
	let timer = null;
	let stopped = false;

	function pngDigest(buf) {
		return Buffer.isBuffer(buf) ? createHash("sha256").update(buf).digest("hex") : "";
	}

	function scheduleFileIdSave() {
		if (!historyFile || stopped || fileIdSaveTimer) return;
		fileIdSaveTimer = setTimeout(() => {
			fileIdSaveTimer = null;
			void saveHistory().catch((e) => onError(e));
		}, 5000);
		fileIdSaveTimer.unref?.();
	}

	async function loadHistory() {
		if (!historyFile) return;
		try {
			const raw = JSON.parse(await readFile(historyFile, "utf8"));
			const cutoff = Date.now() - SEVEN_DAYS_MS;
			if (raw && typeof raw.models === "object") {
				for (const [id, list] of Object.entries(raw.models)) {
					if (!Array.isArray(list)) continue;
					const valid = list
						.filter((x) => x && Number.isFinite(x.ts) && x.ts >= cutoff && ["ok", "degraded", "down"].includes(x.status))
						.slice(-MAX_HISTORY_PER_MODEL);
					if (valid.length) history.set(id, valid);
				}
			}
			if (raw?.fileIdCache && typeof raw.fileIdCache.pngHash === "string" && typeof raw.fileIdCache.fileId === "string" && raw.fileIdCache.fileId) {
				persistedFileIdCache = { pngHash: raw.fileIdCache.pngHash, fileId: raw.fileIdCache.fileId };
			}
		} catch {}
	}

	async function saveHistory() {
		if (!historyFile) return;
		const cutoff = Date.now() - SEVEN_DAYS_MS;
		const modelsObj = {};
		for (const [id, list] of history.entries()) {
			const trimmed = list.filter((x) => x.ts >= cutoff).slice(-MAX_HISTORY_PER_MODEL);
			history.set(id, trimmed);
			if (trimmed.length) modelsObj[id] = trimmed;
		}
		const fileIdCache = cachedFileId && cachedFileIdGen === generation && latestPngHash
			? { pngHash: latestPngHash, fileId: cachedFileId }
			: persistedFileIdCache;
		await atomicWriteFile(historyFile, JSON.stringify({ version: 1, updatedAt: Date.now(), models: modelsObj, ...(fileIdCache ? { fileIdCache } : {}) }) + "\n");
	}

	async function activeProviderAndModels() {
		await upstreamControl.ready();
		const activeId = upstreamControl.describe().activeId;
		const provider = providerById.get(activeId);
		if (!provider) throw new Error(`Active provider ${activeId} not found`);
		const models = await upstreamControl.catalog.list();
		const seen = new Set();
		const ordered = [];
		for (const m of models || []) {
			if (!m?.id || seen.has(m.id)) continue;
			seen.add(m.id);
			ordered.push({ id: m.id, name: m.name || m.id });
		}
		return { provider, models: ordered };
	}

	function buildSnapshot(modelList, updatedAt) {
		const cutoff = updatedAt - SEVEN_DAYS_MS;
		const items = modelList.map((m) => {
			const records = (history.get(m.id) || []).filter((x) => x.ts >= cutoff);
			const latest = records.at(-1);
			const total = records.length;
			const avail = records.filter((x) => x.status === "ok" || x.status === "degraded").length;
			const availabilityPct = total > 0 ? (avail / total) * 100 : null;
			return {
				id: m.id,
				name: m.name,
				status: latest ? latest.status : "pending",
				chatMs: latest ? latest.chatMs : null,
				pingMs: latest ? latest.pingMs : null,
				errorCode: latest ? latest.errorCode : "",
				availabilityPct,
				sampleCount: total,
				recent: records.slice(-60).map((x) => ({ ts: x.ts, status: x.status, chatMs: x.chatMs })),
			};
		});
		return {
			generation,
			updatedAt,
			intervalMs,
			models: items,
		};
	}

	async function runProbeOnce() {
		if (probing) return probing;
		probing = (async () => {
			try {
				const { provider, models } = await activeProviderAndModels();
				if (!models.length) return latestSnapshot;
				const pingRes = await probeEndpointPing(provider.baseUrl, provider.apiKey);
				const now = Date.now();
				const results = new Array(models.length);
				let cursor = 0;
				const worker = async () => {
					while (true) {
						const idx = cursor++;
						if (idx >= models.length) return;
						const m = models[idx];
						const r = await probeModelChat(provider.baseUrl, provider.apiKey, m.id);
						results[idx] = {
							id: m.id,
							sample: {
								ts: Date.now(),
								status: r.status,
								chatMs: r.chatMs,
								pingMs: pingRes.pingMs,
								httpStatus: r.httpStatus,
								errorCode: r.errorCode || "",
							},
						};
					}
				};
				await Promise.all(Array.from({ length: Math.min(PROBE_CONCURRENCY, models.length) }, () => worker()));
				for (const item of results) {
					if (!item) continue;
					const list = history.get(item.id) || [];
					list.push(item.sample);
					history.set(item.id, list.slice(-MAX_HISTORY_PER_MODEL));
				}
				const finishedAt = Date.now();
				generation += 1;
				const snap = buildSnapshot(models, finishedAt);
				const png = await renderModelStatusCardPng(snap);
				latestSnapshot = snap;
				latestPng = png;
				latestPngHash = pngDigest(png);
				cachedFileId = persistedFileIdCache?.pngHash === latestPngHash ? persistedFileIdCache.fileId : null;
				cachedFileIdGen = cachedFileId ? generation : -1;
				coldUploadByGen.clear();
				nextProbeAt = finishedAt + intervalMs;
				await saveHistory().catch((e) => onError(e));
				if (imageFile) await atomicWriteFile(imageFile, png).catch((e) => onError(e));
				console.log("model status probe completed", JSON.stringify({
					generation,
					models: snap.models.map((m) => ({ id: m.id, status: m.status, chatMs: m.chatMs, pingMs: m.pingMs, avail: m.availabilityPct?.toFixed(2) })),
					durationMs: finishedAt - now,
				}));
				return snap;
			} catch (error) {
				onError(error);
				nextProbeAt = Date.now() + intervalMs;
				return latestSnapshot;
			} finally {
				probing = null;
			}
		})();
		return probing;
	}

	async function start() {
		await loadHistory();
		let lastTs = 0;
		try {
			const { models } = await activeProviderAndModels();
			if (models.length) {
				lastTs = Math.max(0, ...models.map((m) => (history.get(m.id)?.at(-1)?.ts || 0)));
				latestSnapshot = buildSnapshot(models, lastTs || Date.now());
				latestPng = await renderModelStatusCardPng(latestSnapshot);
				latestPngHash = pngDigest(latestPng);
				if (persistedFileIdCache?.pngHash === latestPngHash) {
					cachedFileId = persistedFileIdCache.fileId;
					cachedFileIdGen = generation;
				}
			}
		} catch (e) { onError(e); }

		const scheduleNext = (delayMs) => {
			if (stopped) return;
			nextProbeAt = Date.now() + delayMs;
			timer = setTimeout(async () => {
				if (stopped) return;
				await runProbeOnce();
				scheduleNext(intervalMs);
			}, delayMs);
			timer.unref?.();
		};
		// Preserve natural probe cadence across restarts when history is still fresh
		const elapsed = lastTs > 0 ? Date.now() - lastTs : Infinity;
		const initialDelay = elapsed >= 0 && elapsed < intervalMs ? Math.max(2_000, intervalMs - elapsed) : 2_000;
		scheduleNext(initialDelay);
	}

	function stop() {
		stopped = true;
		if (timer) { clearTimeout(timer); timer = null; }
		if (fileIdSaveTimer) { clearTimeout(fileIdSaveTimer); fileIdSaveTimer = null; }
	}

	function buildCaption(snap, lang = "zh") {
		const p = getLangPack(lang);
		if (!snap || !snap.models?.length) {
			return lang === "zh" ? "📊 模型状态正在初始化探测，请稍候点击刷新…" : "📊 Initializing model health probes, please refresh shortly…";
		}
		const ok = snap.models.filter((m) => m.status === "ok").length;
		const deg = snap.models.filter((m) => m.status === "degraded").length;
		const down = snap.models.filter((m) => m.status === "down").length;
		const headIcon = down > 0 ? "🔴" : deg > 0 ? "🟡" : "🟢";
		const headText = down === snap.models.length ? p.statusAllDown : (down > 0 || deg > 0) ? p.statusPartial(ok, snap.models.length) : p.statusAllOk(snap.models.length);
		const remainSec = Math.max(1, Math.ceil((nextProbeAt - Date.now()) / 1000));
		const lines = [
			p.statusTitle(headIcon, headText),
			"",
			...snap.models.map((m) => {
				const meta = resolveModelDisplayMeta(m.id, m.name);
				const icon = m.status === "ok" ? "🟢" : m.status === "degraded" ? "🟡" : m.status === "down" ? "🔴" : "⚪";
				const statusWord = p.statusWords[m.status] || p.statusWords.pending;
				const lat = Number.isFinite(m.chatMs) && m.status !== "down"
					? `${m.chatMs}ms`
					: (m.errorCode === "timeout" ? p.statusErrs.timeout : m.errorCode === "rate_limited" ? p.statusErrs.rate_limited : p.statusErrs.other);
				const pct = Number.isFinite(m.availabilityPct) ? `${m.availabilityPct.toFixed(1)}%` : "--";
				return `${icon} ${meta.title} · ${statusWord} · ${lat} · ${p.statusDay7} ${pct}`;
			}),
			"",
			p.statusFooter(formatBjtShort(snap.updatedAt), Math.round(intervalMs / 1000), remainSec),
		];
		return lines.join("\n");
	}

	function statusKeyboard(lang = "zh") {
		const cached = keyboardCache.get(lang);
		if (cached) return cached;
		const p = getLangPack(lang);
		const kb = {
			inline_keyboard: [
				[
					{ text: p.btnRefreshStatus, callback_data: "model:status:refresh" },
					{ text: p.btnSwitchModel, callback_data: "model:home" },
				],
				[
					{ text: p.btnBackMain, callback_data: "back:main" },
				],
			],
		};
		keyboardCache.set(lang, kb);
		return kb;
	}

	async function ensureRendered() {
		if (!latestPng) {
			await runProbeOnce();
		}
		return { snapshot: latestSnapshot, png: latestPng, generation };
	}

	function rememberFileId(msg, gen) {
		const photos = msg?.photo;
		if (Array.isArray(photos) && photos.length > 0 && gen === generation) {
			const best = photos[photos.length - 1];
			if (best?.file_id) {
				const changed = cachedFileId !== best.file_id || cachedFileIdGen !== gen;
				cachedFileId = best.file_id;
				cachedFileIdGen = gen;
				if (latestPngHash) persistedFileIdCache = { pngHash: latestPngHash, fileId: best.file_id };
				if (changed) scheduleFileIdSave();
				return best.file_id;
			}
		}
		return null;
	}

	async function resolveMediaForGen(gen, png) {
		if (cachedFileId && cachedFileIdGen === gen) return { media: cachedFileId, leader: null };
		const existing = coldUploadByGen.get(gen);
		if (existing) {
			let timerId;
			const waited = await Promise.race([
				existing.promise.catch(() => null),
				new Promise((r) => { timerId = setTimeout(() => r(null), 450); timerId.unref?.(); }),
			]);
			clearTimeout(timerId);
			if (waited && cachedFileIdGen === gen) return { media: waited, leader: null };
			if (cachedFileId && cachedFileIdGen === gen) return { media: cachedFileId, leader: null };
			return { media: { source: png, filename: "model-status.png" }, leader: null };
		}
		const leader = Promise.withResolvers();
		coldUploadByGen.set(gen, leader);
		return { media: { source: png, filename: "model-status.png" }, leader };
	}

	function finishColdUpload(gen, leader, fileId) {
		if (!leader) return;
		if (coldUploadByGen.get(gen) === leader) coldUploadByGen.delete(gen);
		leader.resolve(fileId || null);
	}

	const renderedMessageGen = new Map();
	const MAX_RENDERED_MESSAGES = 4096;
	function rememberRenderedMsg(chatId, messageId, gen) {
		if (!chatId || !messageId) return;
		const key = `${chatId}:${messageId}`;
		renderedMessageGen.delete(key);
		renderedMessageGen.set(key, gen);
		if (renderedMessageGen.size > MAX_RENDERED_MESSAGES) {
			renderedMessageGen.delete(renderedMessageGen.keys().next().value);
		}
	}

	function installRoutes(bot) {
		async function sendStatusPhoto(ctx) {
			const [{ snapshot, png, generation: gen }, lang] = await Promise.all([ensureRendered(), resolveUserLang(userProfiles, ctx.from?.id)]);
			const caption = buildCaption(snapshot, lang);
			const reply_markup = statusKeyboard(lang);
			if (!png) {
				await ctx.reply(caption, { reply_markup });
				return;
			}
			const { media, leader } = await resolveMediaForGen(gen, png);
			let fid = null;
			try {
				const sent = await ctx.replyWithPhoto(media, { caption, reply_markup });
				fid = rememberFileId(sent, gen);
				rememberRenderedMsg(sent?.chat?.id ?? ctx.chat?.id, sent?.message_id, gen);
			} finally {
				finishColdUpload(gen, leader, fid);
			}
		}

		bot.action("model:status", async (ctx) => {
			void acknowledgeEmptyPanelCallback(ctx);
			await sendStatusPhoto(ctx);
		});

		bot.action("model:status:refresh", async (ctx) => {
			void acknowledgeEmptyPanelCallback(ctx);
			const [{ snapshot, png, generation: gen }, lang] = await Promise.all([ensureRendered(), resolveUserLang(userProfiles, ctx.from?.id)]);
			const caption = buildCaption(snapshot, lang);
			const reply_markup = statusKeyboard(lang);
			const msg = ctx.callbackQuery?.message;
			const isPhotoMsg = Boolean(msg?.photo);
			if (isPhotoMsg && png) {
				const msgKey = msg?.chat?.id && msg?.message_id ? `${msg.chat.id}:${msg.message_id}` : "";
				const sameCardGen = Boolean(msgKey && renderedMessageGen.get(msgKey) === gen);
				if (sameCardGen) {
					try {
						await ctx.editMessageCaption(caption, { reply_markup });
						return;
					} catch (capErr) {
						if (isNotModifiedPanelError(capErr)) return;
					}
				}
				const { media, leader } = await resolveMediaForGen(gen, png);
				let fid = null;
				try {
					const edited = await ctx.editMessageMedia(
						{ type: "photo", media, caption },
						{ reply_markup },
					);
					fid = rememberFileId(edited, gen);
					rememberRenderedMsg(msg?.chat?.id ?? ctx.chat?.id, msg?.message_id, gen);
				} catch (error) {
					if (!isNotModifiedPanelError(error)) {
						try { await ctx.editMessageCaption(caption, { reply_markup }); }
						catch (capErr) { if (!isNotModifiedPanelError(capErr)) throw capErr; }
					}
				} finally {
					finishColdUpload(gen, leader, fid);
				}
			} else {
				await sendStatusPhoto(ctx);
			}
		});

		bot.command("status", async (ctx) => {
			await sendStatusPhoto(ctx);
		});
	}

	return Object.freeze({
		start,
		stop,
		runProbeOnce,
		installRoutes,
		getSnapshot: () => latestSnapshot,
		getPng: () => latestPng,
	});
}
