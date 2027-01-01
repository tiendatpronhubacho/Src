import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, readdir, unlink } from "node:fs/promises";
import { resolve } from "node:path";
import { opaqueUserKey } from "./core.js";
import { acknowledgeEmptyPanelCallback } from "./panel-callbacks.js";
import { isNotModifiedPanelError, isPanelNavigationCurrent } from "./panel-navigation-guard.js";
import { buildFloodAlertText, extractTelegramRetryAfterMs, getChatFloodRemainingMs } from "./telegram-chat-flood.js";
import { resolveUserLang, getLangPack } from "./i18n.js";
import { artifactPathComponents, sanitizeArtifactFilename, withArtifactFileStream } from "./telegram-artifacts.js";

const PAGE_SIZE = 6;
const MAX_LIST_FILES = 100;
const MAX_DEPTH = 2;
const MAX_DOWNLOAD_BYTES = 20 * 1024 * 1024;
const DIR_FLAGS = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;

function fdPath(dir, name) { return `/proc/self/fd/${dir.fd}/${name}`; }

async function openDirectoryChain(absolutePath) {
	const clean = resolve(absolutePath);
	let dir = await open("/", DIR_FLAGS);
	try {
		for (const part of clean.split("/").filter(Boolean)) {
			const next = await open(fdPath(dir, part), DIR_FLAGS);
			await dir.close();
			dir = next;
		}
		return dir;
	} catch (err) {
		await dir.close().catch(() => {});
		throw err;
	}
}

async function openWorkspaceDir(dataDir, userId) {
	const base = await openDirectoryChain(dataDir);
	let current = base;
	try {
		for (const name of ["users", opaqueUserKey(String(userId)), "workspace"]) {
			const next = await open(fdPath(current, name), DIR_FLAGS);
			await current.close();
			current = next;
		}
		return current;
	} catch (err) {
		await current.close().catch(() => {});
		throw err;
	}
}

function formatBytes(bytes) {
	if (bytes < 1024) return `${bytes} B`;
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
	return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export async function listUserWorkspaceFiles({ dataDir, userId, withStorage, signal } = {}) {
	const scan = async (activeSignal) => {
		let rootDir;
		try {
			rootDir = await openWorkspaceDir(dataDir, userId);
		} catch (err) {
			if (err?.code === "ENOENT") return [];
			throw err;
		}
		try {
			return await scanOpenWorkspaceDir(rootDir, activeSignal);
		} finally {
			await rootDir.close().catch(() => {});
		}
	};
	if (withStorage) return withStorage(opaqueUserKey(String(userId)), (leaseSignal) => scan(leaseSignal), { signal });
	return scan(signal);
}

async function scanOpenWorkspaceDir(rootDir, activeSignal) {
	const files = [];
	async function walk(dir, relPrefix, depth) {
		activeSignal?.throwIfAborted();
		if (files.length >= MAX_LIST_FILES || depth > MAX_DEPTH) return;
		const rawEntries = await readdir(fdPath(dir, "."), { withFileTypes: true }).catch(() => []);
		const filtered = rawEntries.filter((e) => e.name && e.name !== "." && e.name !== ".." && !e.name.startsWith("."));
		const subdirs = [];
		for (let i = 0; i < filtered.length && files.length < MAX_LIST_FILES; i += 32) {
			activeSignal?.throwIfAborted();
			const chunk = filtered.slice(i, i + 32);
			const stats = await Promise.all(chunk.map((entry) => lstat(fdPath(dir, entry.name)).catch(() => null)));
			for (let j = 0; j < chunk.length && files.length < MAX_LIST_FILES; j++) {
				const info = stats[j];
				if (!info || info.isSymbolicLink()) continue;
				const name = chunk[j].name;
				const relPath = relPrefix ? `${relPrefix}/${name}` : name;
				if (info.isFile()) {
					files.push({ path: relPath, name, size: info.size, mtimeMs: Math.round(info.mtimeMs) });
				} else if (info.isDirectory() && depth < MAX_DEPTH) {
					subdirs.push({ name, relPath });
				}
			}
		}
		if (subdirs.length && files.length < MAX_LIST_FILES) {
			let cursor = 0;
			const workers = Math.min(6, subdirs.length);
			const runSubdirWorker = async () => {
				while (cursor < subdirs.length && files.length < MAX_LIST_FILES) {
					activeSignal?.throwIfAborted();
					const sub = subdirs[cursor++];
					let child;
					try { child = await open(fdPath(dir, sub.name), DIR_FLAGS); } catch { continue; }
					try { await walk(child, sub.relPath, depth + 1); }
					finally { await child.close().catch(() => {}); }
				}
			};
			await Promise.all(Array.from({ length: workers }, () => runSubdirWorker()));
		}
	}
	await walk(rootDir, "", 0);
	files.sort((a, b) => b.mtimeMs - a.mtimeMs || a.path.localeCompare(b.path));
	return files;
}

export async function deleteUserWorkspaceFileAndList({ dataDir, userId, relPath, withStorage, signal } = {}) {
	const components = artifactPathComponents(relPath);
	const run = async (activeSignal) => {
		let dir = await openWorkspaceDir(dataDir, userId);
		try {
			for (const part of components.slice(0, -1)) {
				const next = await open(fdPath(dir, part), DIR_FLAGS);
				await dir.close();
				dir = next;
			}
			const leaf = components.at(-1);
			const info = await lstat(fdPath(dir, leaf));
			if (info.isSymbolicLink() || !info.isFile()) {
				throw Object.assign(new Error("Only regular workspace files can be deleted"), { code: "ARTIFACT_NOT_REGULAR" });
			}
			await unlink(fdPath(dir, leaf));
		} finally {
			await dir.close().catch(() => {});
		}
		let rootDir;
		try { rootDir = await openWorkspaceDir(dataDir, userId); }
		catch (err) { if (err?.code === "ENOENT") return []; throw err; }
		try { return await scanOpenWorkspaceDir(rootDir, activeSignal); }
		finally { await rootDir.close().catch(() => {}); }
	};
	if (withStorage) return withStorage(opaqueUserKey(String(userId)), (leaseSignal) => run(leaseSignal), { signal });
	return run(signal);
}

export async function deleteUserWorkspaceFile({ dataDir, userId, relPath, withStorage, signal } = {}) {
	const components = artifactPathComponents(relPath);
	const remove = async () => {
		let dir = await openWorkspaceDir(dataDir, userId);
		try {
			for (const part of components.slice(0, -1)) {
				const next = await open(fdPath(dir, part), DIR_FLAGS);
				await dir.close();
				dir = next;
			}
			const leaf = components.at(-1);
			const info = await lstat(fdPath(dir, leaf));
			if (info.isSymbolicLink() || !info.isFile()) {
				throw Object.assign(new Error("Only regular workspace files can be deleted"), { code: "ARTIFACT_NOT_REGULAR" });
			}
			await unlink(fdPath(dir, leaf));
			return true;
		} finally {
			await dir.close().catch(() => {});
		}
	};
	if (withStorage) return withStorage(opaqueUserKey(String(userId)), () => remove(), { signal });
	return remove();
}

export function installWorkspaceFileRoutes(bot, {
	dataDir,
	withStorage,
	disclosureGuard,
	toolsEnabled = true,
	userProfiles = null,
	onError = () => {},
} = {}) {
	// Per-user ephemeral map from short token -> relative path + 15s file list cache (max 1024 users)
	const tokenMaps = new Map();
	const listCache = new Map();
	const inFlightScans = new Map();
	const LIST_CACHE_TTL_MS = 120_000;
	const LIST_STALE_TTL_MS = 300_000;

	function setListCache(uid, files) {
		listCache.delete(uid);
		listCache.set(uid, { files, ts: Date.now() });
		if (listCache.size > 2048) listCache.delete(listCache.keys().next().value);
	}

	function invalidateCache(userId) {
		listCache.delete(String(userId));
	}

	function startScan(uid) {
		const scan = listUserWorkspaceFiles({ dataDir, userId: uid, withStorage }).then((files) => {
			setListCache(uid, files);
			return files;
		});
		inFlightScans.set(uid, scan);
		void scan.finally(() => { if (inFlightScans.get(uid) === scan) inFlightScans.delete(uid); }).catch(() => {});
		return scan;
	}

	async function getFiles(userId, { force = false } = {}) {
		const uid = String(userId);
		if (!force) {
			const hit = listCache.get(uid);
			if (hit) {
				const age = Date.now() - hit.ts;
				if (age < LIST_CACHE_TTL_MS) return hit.files;
				if (age < LIST_STALE_TTL_MS) {
					if (!inFlightScans.has(uid)) void startScan(uid).catch(() => {});
					return hit.files;
				}
			}
			const pending = inFlightScans.get(uid);
			if (pending) return pending;
		}
		return startScan(uid);
	}

	function rememberTokens(userId, files) {
		const uid = String(userId);
		const tokenToPath = new Map();
		const pathToToken = new Map();
		for (const file of files) {
			const token = file._token || createHash("sha256").update(`${uid}:${file.path}`).digest("hex").slice(0, 14);
			file._token = token;
			tokenToPath.set(token, file.path);
			pathToToken.set(file.path, token);
		}
		tokenMaps.delete(uid);
		tokenMaps.set(uid, tokenToPath);
		if (tokenMaps.size > 1024) tokenMaps.delete(tokenMaps.keys().next().value);
		return pathToToken;
	}

	function resolveToken(userId, token) {
		return tokenMaps.get(String(userId))?.get(token);
	}

	function buildPanel(userId, files, requestedPage = 0, note = "", lang = "zh") {
		const p = getLangPack(lang);
		const pathToToken = rememberTokens(userId, files);
		const totalSize = files.reduce((sum, f) => sum + f.size, 0);
		if (!files.length) {
			return {
				text: `${p.filesEmptyTitle}\n\n${p.filesEmptyBody}${note ? "\n\n" + note : ""}`,
				reply_markup: { inline_keyboard: [[{ text: p.btnRefresh, callback_data: "files:refresh:0" }, { text: p.btnHomeMain, callback_data: "back:main" }]] },
			};
		}
		const lastPage = Math.max(0, Math.ceil(files.length / PAGE_SIZE) - 1);
		const page = Math.min(Math.max(0, requestedPage), lastPage);
		const slice = files.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE);
		const lines = [
			p.filesHeader(files.length, formatBytes(totalSize)),
			p.filesPageLine(page + 1, lastPage + 1),
			"",
		];
		const rows = [];
		for (let i = 0; i < slice.length; i++) {
			const file = slice[i];
			const token = pathToToken.get(file.path) || createHash("sha256").update(`${String(userId)}:${file.path}`).digest("hex").slice(0, 14);
			const shortName = file.path.length > 26 ? "…" + file.path.slice(-25) : file.path;
			lines.push(`${page * PAGE_SIZE + i + 1}. ${file.path}（${formatBytes(file.size)}）`);
			rows.push([
				{ text: `📥 ${shortName}`, callback_data: `files:get:${token}` },
				{ text: "🗑", callback_data: `files:del:${token}` },
			]);
		}
		if (lastPage > 0) {
			rows.push([
				...(page > 0 ? [{ text: p.btnPrevPage, callback_data: `files:page:${page - 1}` }] : []),
				{ text: `${page + 1}/${lastPage + 1}`, callback_data: `files:page:${page}` },
				...(page < lastPage ? [{ text: p.btnNextPage, callback_data: `files:page:${page + 1}` }] : []),
			]);
		}
		rows.push([
			{ text: p.btnRefresh, callback_data: `files:refresh:${page}` },
			{ text: p.btnHomeMain, callback_data: "back:main" },
		]);
		if (note) lines.push("", note);
		return { text: lines.join("\n"), reply_markup: { inline_keyboard: rows } };
	}

	async function replyFilesPanel(ctx, page = 0) {
		if (!toolsEnabled) return ctx.reply("当前运行模式未启用工作区文件存储。");
		const userId = String(ctx.from.id);
		const [files, lang] = await Promise.all([getFiles(userId, { force: true }), resolveUserLang(userProfiles, userId)]);
		const panel = buildPanel(userId, files, page, "", lang);
		return ctx.reply(panel.text, { reply_markup: panel.reply_markup });
	}

	async function editOrReply(ctx, panel) {
		if (ctx.callbackQuery?.message?.photo) {
			await ctx.reply(panel.text, { reply_markup: panel.reply_markup });
			void ctx.deleteMessage().catch(() => {});
			return;
		}
		try { await ctx.editMessageText(panel.text, { reply_markup: panel.reply_markup }); }
		catch (err) {
			if (isNotModifiedPanelError(err)) return;
			if (!isPanelNavigationCurrent(ctx)) return;
			if (extractTelegramRetryAfterMs(err) > 0 || getChatFloodRemainingMs(ctx.chat?.id) > 15_000) return;
			await ctx.reply(panel.text, { reply_markup: panel.reply_markup }).catch(() => {});
		}
	}

	bot.action(/^files:page:(\d{1,3})$/, async (ctx) => {
		void acknowledgeEmptyPanelCallback(ctx);
		try {
			const userId = String(ctx.from.id);
			const [files, lang] = await Promise.all([getFiles(userId, { force: false }), resolveUserLang(userProfiles, userId)]);
			await editOrReply(ctx, buildPanel(userId, files, Number(ctx.match[1]), "", lang));
		} catch (error) {
			onError(error, String(ctx.from?.id || "0"));
			await ctx.reply("读取工作区文件失败，请稍后重试。").catch(() => {});
		}
	});

	bot.action(/^files:refresh:(\d{1,3})$/, async (ctx) => {
		void acknowledgeEmptyPanelCallback(ctx);
		try {
			const userId = String(ctx.from.id);
			const [files, lang] = await Promise.all([getFiles(userId, { force: true }), resolveUserLang(userProfiles, userId)]);
			await editOrReply(ctx, buildPanel(userId, files, Number(ctx.match[1]), "", lang));
		} catch (error) {
			onError(error, String(ctx.from?.id || "0"));
			await ctx.reply("读取工作区文件失败，请稍后重试。").catch(() => {});
		}
	});

	const activeDownloads = new Set();
	const lastDownloadAt = new Map();
	bot.action(/^files:get:([a-f0-9]{14})$/, async (ctx) => {
		const userId = String(ctx.from.id);
		const floodRem = getChatFloodRemainingMs(ctx.chat?.id);
		if (floodRem > 15_000) {
			await ctx.answerCbQuery(buildFloodAlertText(floodRem), { show_alert: true }).catch(() => {});
			return;
		}
		const nowMs = Date.now();
		if (activeDownloads.has(userId) || (nowMs - (lastDownloadAt.get(userId) || 0)) < 2500) {
			await ctx.answerCbQuery("下载间隔需 2.5 秒且请等上一个文件发完（避免触发 Telegram 限流）。", { show_alert: false }).catch(() => {});
			return;
		}
		activeDownloads.add(userId);
		lastDownloadAt.set(userId, nowMs);
		if (lastDownloadAt.size > 4096) lastDownloadAt.delete(lastDownloadAt.keys().next().value);
		void acknowledgeEmptyPanelCallback(ctx);
		try {
			const relPath = resolveToken(userId, ctx.match[1]);
			if (!relPath) {
				await ctx.reply("文件列表已过期，请发送 /files 重新打开。");
				return;
			}
			const sendFile = async (fileObj) => {
				await ctx.replyWithDocument(
					{ source: fileObj.source, filename: sanitizeArtifactFilename(fileObj.filename) },
					{ caption: `📥 工作区文件：${relPath}` },
				);
			};
			await withArtifactFileStream({
				dataDir, userId, filePath: relPath, maxBytes: MAX_DOWNLOAD_BYTES, withStorage,
			}, async (fileObj) => {
				if (disclosureGuard && disclosureGuard.artifactScanEnabled !== false) {
					await disclosureGuard.withVerifiedArtifact(fileObj, {}, (snapshot) => sendFile(snapshot));
				} else {
					await sendFile(fileObj);
				}
			});
		} catch (error) {
			onError(error, userId);
			const ra = extractTelegramRetryAfterMs(error);
			if (ra > 0 || getChatFloodRemainingMs(ctx.chat?.id) > 15_000) return;
			const code = String(error?.code || "");
			const msg = code === "INTERNAL_SKILL_DISCLOSURE_BLOCKED"
				? "未发送。本地防泄露检查拦截了该文件，禁止下载。"
				: (code === "ARTIFACT_FORMAT_UNINSPECTABLE" || code.startsWith("ARTIFACT_INSPECTION_"))
					? "未发送。本地文件安全检查未通过，暂无法下载。"
					: code === "ARTIFACT_TOO_LARGE"
						? "该文件超过 20 MB，暂无法通过快捷面板直接下载（可在对话中让机器人分卷压缩后发回）。"
						: code === "ENOENT"
							? "该文件已不存在，请刷新 /files。"
							: "下载工作区文件失败，请稍后重试。";
			await ctx.reply(msg).catch(() => {});
		} finally { activeDownloads.delete(userId); }
	});

	bot.action(/^files:del:([a-f0-9]{14})$/, async (ctx) => {
		void acknowledgeEmptyPanelCallback(ctx);
		const userId = String(ctx.from.id);
		const token = ctx.match[1];
		const relPath = resolveToken(userId, token);
		if (!relPath) {
			await ctx.reply("文件列表已过期，请发送 /files 重新打开。");
			return;
		}
		await editOrReply(ctx, {
			text: `⚠️ 确认删除工作区文件？\n\n文件名：${relPath}\n删除后无法恢复。`,
			reply_markup: {
				inline_keyboard: [[
					{ text: "✅ 确认删除", callback_data: `files:delok:${token}` },
					{ text: "取消返回", callback_data: "files:page:0" },
				]],
			},
		});
	});

	bot.action(/^files:delok:([a-f0-9]{14})$/, async (ctx) => {
		void acknowledgeEmptyPanelCallback(ctx);
		const userId = String(ctx.from.id);
		try {
			const relPath = resolveToken(userId, ctx.match[1]);
			if (!relPath) {
				await ctx.reply("文件列表已过期，请发送 /files 重新打开。");
				return;
			}
			const [files, lang] = await Promise.all([
				deleteUserWorkspaceFileAndList({ dataDir, userId, relPath, withStorage }),
				resolveUserLang(userProfiles, userId),
			]);
			setListCache(userId, files);
			await editOrReply(ctx, buildPanel(userId, files, 0, `✅ 已删除：${relPath}`, lang));
		} catch (error) {
			onError(error, userId);
			await ctx.reply("删除文件失败，请稍后重试。").catch(() => {});
		}
	});

	return Object.freeze({ replyFilesPanel, invalidateCache });
}
