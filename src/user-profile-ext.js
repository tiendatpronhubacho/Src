import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, readFile, realpath, rename, rm, unlink } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { opaqueUserKey } from "./core.js";
import { DEFAULT_LANGUAGE, isSupportedLanguage, buildLanguagePromptDirective } from "./user-language.js";

const VERSION = 1;
const MAX_MEMORIES = 30;
const MAX_MEMORY_CHARS = 200;
const MAX_SLOTS = 2;
const MAX_SLOT_NAME_CHARS = 24;

export const MODE_PRESETS = Object.freeze([
	{
		id: "default",
		label: "🤖 默认全能",
		short: "默认全能",
		defaultEffort: null,
		instruction: "",
		desc: "标准全能模式，均衡速度、推理与工具实战",
	},
	{
		id: "fast",
		label: "⚡ 极速助手",
		short: "极速助手",
		defaultEffort: "off",
		instruction: [
			"回答风格要求（极速直答）：",
			"1. 首句直接给结论、代码或最终结果，禁止任何开场客套（如“好的”“当然”“这是一个很好的问题”）、复述原题或结尾套话（如“希望对你有帮助”“综上所述”）。",
			"2. 极致高密度：能用 3 行讲清绝不写 10 行，能用命令、列表或表格直给绝不铺垫；默认只给最优解，仅在存在高风险坑点时用 1 句点明。",
			"3. 若需求缺少次要条件，直接按最常见场景给出可用结果，再在末尾用 1 句注明前提，不反问拖慢节奏。",
		].join("\n"),
		desc: "零废话直给答案（1–3秒出字），适合高频速查、日常问答与快速决策",
	},
	{
		id: "research",
		label: "🔍 深度调研",
		short: "深度调研",
		defaultEffort: "high",
		instruction: [
			"回答风格要求（专家级深度调研）：",
			"1. 结论先行：开篇直接给出核心判断、定性定量结论与推荐排序，禁止流水账堆砌或“各有优劣、视情况而定”式和稀泥。",
			"2. 证据分层：明确区分「已核实事实/数据」「合理推断」「待验证假设」；有工具可查证或计算的优先实测核验，给出口径、数字、版本与来源边界，不确定处直言边界绝不编造。",
			"3. 深度拆解：围绕关键变量做结构化对比（成本/效果/瓶颈/替代路径），主动指出反例、隐性前提、失效条件与主要风险，最后给出按优先级排序的可执行动作清单。",
		].join("\n"),
		desc: "证据驱动的专家级研判：多源交叉验证、量化对比、直指核心结论与反例风险",
	},
	{
		id: "writer",
		label: "✍️ 长篇创作",
		short: "长篇创作",
		defaultEffort: "high",
		instruction: [
			"回答风格要求（去AI味高质量创作）：",
			"1. 直接输出可发布成品正文，禁止在正文前后夹带“以下是为你创作的……”“希望你喜欢……”等元说明、提纲废话或说教式升华结尾。",
			"2. 彻底去“AI味”：禁用空洞排比、翻译腔与高频套词（如“值得注意的是”“综上所述”“不仅……而且……”“仿佛一场……”），改用具体动作、感官细节、真实对话与克制有力的长短句交替推进。",
			"3. 严守体裁与人设：故事/小说重冲突、潜台词与人物动机；文案/评论重痛点、钩子与信息节奏；续写严格承接前文设定与口吻，不敷衍略写高潮或强行大团圆。",
		].join("\n"),
		desc: "去AI味高质量成稿：节奏紧凑、细节具象、文风贴合场景，直接交付成品",
	},
	{
		id: "coder",
		label: "💻 代码与逆向",
		short: "代码与逆向",
		defaultEffort: "high",
		instruction: [
			"回答风格要求（资深实战工程师）：",
			"1. 直击根因与最优落地方案，跳过基础概念科普与免责套话；给出完整、可直接运行、无 `// TODO` 或省略号占位的生产级代码与精确命令。",
			"2. 证据驱动：有环境或工具可用时先实测、编译、检查产物或运行验证再下结论，不凭空猜测接口、字段、路径或报错原因；遇到疑难故障按“现象→根因→最小改动→验证方式”推进。",
			"3. 补全工程边界：主动点出并发、权限、资源上限、版本兼容与回滚要点，给出可复制执行的验证命令及明确预期输出。",
		].join("\n"),
		desc: "资深实战工程师风格：定位根因、给完整可跑代码/命令、覆盖边界与验收，拒绝玩具示例",
	},
]);

const MODE_BY_ID = new Map(MODE_PRESETS.map((m) => [m.id, m]));

export function getModePreset(modeId) {
	return MODE_BY_ID.get(modeId) || MODE_PRESETS[0];
}

function canonicalUserId(value) {
	const id = String(value);
	if (!/^[1-9]\d*$/.test(id) || !Number.isSafeInteger(Number(id))) {
		throw Object.assign(new Error("Invalid profile user id"), { code: "INVALID_PROFILE_USER" });
	}
	return id;
}

function defaultSlotNames() {
	return { 1: "默认对话", 2: "对话 2" };
}

function defaultProfile(userId) {
	return {
		version: VERSION,
		userId,
		mode: "default",
		talkshow: true,
		language: DEFAULT_LANGUAGE,
		activeSlot: 1,
		slotNames: defaultSlotNames(),
		memories: [],
	};
}

function sanitizeText(value, maxChars) {
	return String(value ?? "").replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, " ").trim().slice(0, maxChars);
}

function normalizeProfile(raw, userId) {
	const base = defaultProfile(userId);
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return base;
	if (typeof raw.mode === "string" && MODE_BY_ID.has(raw.mode)) base.mode = raw.mode;
	if (typeof raw.language === "string" && isSupportedLanguage(raw.language)) base.language = raw.language;
	if (typeof raw.talkshow === "boolean") base.talkshow = raw.talkshow;
	if (Number.isSafeInteger(raw.activeSlot) && raw.activeSlot >= 1 && raw.activeSlot <= MAX_SLOTS) {
		base.activeSlot = raw.activeSlot;
	}
	if (raw.slotNames && typeof raw.slotNames === "object") {
		for (let i = 1; i <= MAX_SLOTS; i++) {
			const name = sanitizeText(raw.slotNames[i] ?? raw.slotNames[String(i)], MAX_SLOT_NAME_CHARS);
			if (name) base.slotNames[i] = name;
		}
	}
	if (Array.isArray(raw.memories)) {
		const list = [];
		for (const item of raw.memories) {
			if (list.length >= MAX_MEMORIES) break;
			const text = sanitizeText(typeof item === "string" ? item : item?.text, MAX_MEMORY_CHARS);
			if (!text) continue;
			const id = typeof item?.id === "string" && /^[a-f0-9]{8}$/.test(item.id)
				? item.id : createHash("sha256").update(text + ":" + list.length).digest("hex").slice(0, 8);
			const createdAt = Number.isSafeInteger(item?.createdAt) ? item.createdAt : Date.now();
			list.push({ id, text, createdAt });
		}
		base.memories = list;
	}
	return base;
}

async function atomicWrite(file, state) {
	await mkdir(dirname(file), { recursive: true, mode: 0o700 });
	const tmp = file + "." + randomUUID() + ".tmp";
	let handle;
	try {
		handle = await open(tmp, "wx", 0o600);
		await handle.writeFile(JSON.stringify(state) + "\n", "utf8");
		await handle.sync();
		await handle.close();
		handle = undefined;
		await rename(tmp, file);
	} finally {
		await handle?.close().catch(() => {});
		await unlink(tmp).catch(() => {});
	}
}

async function safeCheckDir(path, root) {
	let info;
	try { info = await lstat(path); }
	catch (err) {
		if (err?.code === "ENOENT") return null;
		throw err;
	}
	if (info.isSymbolicLink() || !info.isDirectory()) {
		throw Object.assign(new Error("Unsafe session directory"), { code: "UNSAFE_SESSION_SLOT_PATH" });
	}
	const actual = await realpath(path);
	const expectedRoot = await realpath(root);
	if (!actual.startsWith(expectedRoot + "/") && actual !== expectedRoot) {
		throw Object.assign(new Error("Session slot path escaped root"), { code: "UNSAFE_SESSION_SLOT_PATH" });
	}
	return actual;
}

const MAX_PROFILE_CACHE = 65536;

export function createUserProfiles({ directory, writeState = atomicWrite, warmCacheFile } = {}) {
	if (typeof directory !== "string" || !directory.trim()) {
		throw new TypeError("User profiles directory is required");
	}
	const root = resolve(directory);
	const warmFile = typeof warmCacheFile === "string" && warmCacheFile.trim() ? resolve(warmCacheFile) : undefined;
	const cache = new Map();
	const tails = new Map();
	const fileFor = (id) => join(root, createHash("sha256").update(id).digest("hex") + ".json");
	let warmDirty = false;
	let warmTimer;
	let warmWrite = Promise.resolve();

	function setCached(id, profile, markDirty = false) {
		cache.delete(id);
		cache.set(id, profile);
		if (cache.size > MAX_PROFILE_CACHE) cache.delete(cache.keys().next().value);
		if (markDirty) scheduleWarmFlush();
	}

	function scheduleWarmFlush() {
		if (!warmFile) return;
		warmDirty = true;
		if (warmTimer !== undefined) return;
		warmTimer = setTimeout(() => {
			warmTimer = undefined;
			void flushWarmCache().catch(() => {});
		}, 300000);
		warmTimer?.unref?.();
	}

	async function flushWarmCache() {
		if (!warmFile) return 0;
		if (warmTimer !== undefined) { clearTimeout(warmTimer); warmTimer = undefined; }
		warmWrite = warmWrite.catch(() => {}).then(async () => {
			if (!warmDirty) return 0;
			warmDirty = false;
			const profiles = {};
			let count = 0;
			for (const [id, p] of cache) {
				if (p && (p.language !== DEFAULT_LANGUAGE || p.mode !== "default" || p.activeSlot !== 1 || p.talkshow !== true || (p.memories && p.memories.length > 0) || p.slotNames?.[1] !== "默认对话" || p.slotNames?.[2] !== "对话 2")) {
					profiles[id] = p;
					count++;
				}
			}
			await atomicWrite(warmFile, { version: VERSION, savedAt: Date.now(), profiles });
			return count;
		});
		return warmWrite;
	}

	async function loadWarmCache() {
		if (!warmFile) return 0;
		try {
			const parsed = JSON.parse(await readFile(warmFile, "utf8"));
			if (parsed?.version !== VERSION || !parsed.profiles || typeof parsed.profiles !== "object" || Array.isArray(parsed.profiles)) return 0;
			let count = 0;
			for (const [rawId, rawProfile] of Object.entries(parsed.profiles)) {
				try {
					const id = canonicalUserId(rawId);
					if (cache.has(id)) continue;
					setCached(id, normalizeProfile(rawProfile, id), false);
					count++;
				} catch {}
			}
			return count;
		} catch { return 0; }
	}

	function serialized(id, fn) {
		const prev = tails.get(id) ?? Promise.resolve();
		const next = prev.then(fn);
		const tail = next.catch(() => {});
		tails.set(id, tail);
		void tail.finally(() => { if (tails.get(id) === tail) tails.delete(id); });
		return next;
	}

	async function load(id) {
		if (cache.has(id)) return cache.get(id);
		try {
			const raw = await open(fileFor(id), constants.O_RDONLY).then(async (h) => {
				try { return await h.readFile("utf8"); } finally { await h.close(); }
			});
			const profile = normalizeProfile(JSON.parse(raw), id);
			setCached(id, profile, true);
			return profile;
		} catch (error) {
			if (error?.code !== "ENOENT") {
				// Fall back safely to defaults instead of bricking a user's session.
			}
			const profile = defaultProfile(id);
			setCached(id, profile, false);
			return profile;
		}
	}

	function mutate(userId, mutator) {
		const id = canonicalUserId(userId);
		return serialized(id, async () => {
			const current = structuredClone(await load(id));
			const result = await mutator(current);
			const normalized = normalizeProfile(current, id);
			await writeState(fileFor(id), normalized);
			setCached(id, normalized, true);
			return { profile: normalized, result };
		});
	}

	return Object.freeze({
		MAX_MEMORIES,
		MAX_MEMORY_CHARS,
		MAX_SLOTS,
		ready: () => loadWarmCache(),
		flush: async () => { while (tails.size) await Promise.all([...tails.values()]); await flushWarmCache().catch(() => {}); },
		async get(userId) {
			const id = canonicalUserId(userId);
			if (cache.has(id) && !tails.has(id)) return cache.get(id);
			if (!cache.has(id)) return serialized(id, () => load(id));
			return (tails.get(id) ?? Promise.resolve()).then(() => load(id));
		},
		getLanguageSync(userId) {
			try {
				const id = canonicalUserId(userId);
				return cache.get(id)?.language || DEFAULT_LANGUAGE;
			} catch {
				return DEFAULT_LANGUAGE;
			}
		},
		async getLanguage(userId) {
			const id = canonicalUserId(userId);
			if (cache.has(id) && !tails.has(id)) return cache.get(id).language || DEFAULT_LANGUAGE;
			const p = await this.get(id);
			return p?.language || DEFAULT_LANGUAGE;
		},
		async setLanguage(userId, langCode) {
			if (!isSupportedLanguage(langCode)) throw Object.assign(new Error("Invalid language"), { code: "INVALID_LANGUAGE" });
			const { profile } = await mutate(userId, (p) => { p.language = langCode; });
			return profile;
		},
		async setMode(userId, modeId) {
			if (!MODE_BY_ID.has(modeId)) throw Object.assign(new Error("Invalid mode"), { code: "INVALID_MODE" });
			const { profile } = await mutate(userId, (p) => { p.mode = modeId; });
			return profile;
		},
		async setTalkshow(userId, enabled) {
			const { profile } = await mutate(userId, (p) => { p.talkshow = Boolean(enabled); });
			return profile;
		},
		async addMemory(userId, text) {
			const cleaned = sanitizeText(text, MAX_MEMORY_CHARS);
			if (!cleaned) throw Object.assign(new Error("Memory text is empty"), { code: "EMPTY_MEMORY" });
			const { profile, result } = await mutate(userId, (p) => {
				if (p.memories.some((m) => m.text === cleaned)) return { added: false, duplicate: true };
				if (p.memories.length >= MAX_MEMORIES) return { added: false, full: true };
				const id = randomUUID().replace(/-/g, "").slice(0, 8);
				p.memories.push({ id, text: cleaned, createdAt: Date.now() });
				return { added: true, id, text: cleaned };
			});
			return { profile, ...result };
		},
		async removeMemory(userId, idOrIndex) {
			const { profile, result } = await mutate(userId, (p) => {
				const before = p.memories.length;
				if (Number.isSafeInteger(idOrIndex) && idOrIndex >= 1 && idOrIndex <= p.memories.length) {
					const [removed] = p.memories.splice(idOrIndex - 1, 1);
					return { removed: Boolean(removed), item: removed };
				}
				const idx = p.memories.findIndex((m) => m.id === String(idOrIndex));
				if (idx !== -1) {
					const [removed] = p.memories.splice(idx, 1);
					return { removed: true, item: removed };
				}
				return { removed: p.memories.length !== before };
			});
			return { profile, ...result };
		},
		async clearMemories(userId) {
			const { profile } = await mutate(userId, (p) => { p.memories = []; });
			return profile;
		},
		async renameSlot(userId, slot, name) {
			const slotNum = Number(slot);
			if (!Number.isSafeInteger(slotNum) || slotNum < 1 || slotNum > MAX_SLOTS) {
				throw Object.assign(new Error("Invalid slot"), { code: "INVALID_SLOT" });
			}
			const cleaned = sanitizeText(name, MAX_SLOT_NAME_CHARS) || (slotNum === 1 ? "默认对话" : `对话 ${slotNum}`);
			const { profile } = await mutate(userId, (p) => { p.slotNames[slotNum] = cleaned; });
			return profile;
		},
		/**
		 * Atomically swaps dsh-home/sessions <-> dsh-home/slot-sessions/slot-<N> under a broker storage lease.
		 * Caller MUST have stopped the user's running runtime before calling.
		 */
		async switchSlot(userId, targetSlot, { dataDir, withStorage, signal } = {}) {
			const id = canonicalUserId(userId);
			const nextSlot = Number(targetSlot);
			if (!Number.isSafeInteger(nextSlot) || nextSlot < 1 || nextSlot > MAX_SLOTS) {
				throw Object.assign(new Error("Invalid slot"), { code: "INVALID_SLOT" });
			}
			return serialized(id, async () => {
				const current = structuredClone(await load(id));
				const prevSlot = current.activeSlot;
				if (prevSlot === nextSlot) return { profile: current, changed: false, prevSlot, nextSlot };

				const swapOnDisk = async () => {
					const userRoot = join(resolve(dataDir), "users", opaqueUserKey(id));
					const dshHome = join(userRoot, "dsh-home");
					await mkdir(dshHome, { recursive: true, mode: 0o700 });
					await safeCheckDir(dshHome, userRoot);
					const slotBase = join(dshHome, "slot-sessions");
					await mkdir(slotBase, { recursive: true, mode: 0o700 });
					await safeCheckDir(slotBase, dshHome);

					const activeSessionsDir = join(dshHome, "sessions");
					const prevBackupDir = join(slotBase, `slot-${prevSlot}`);
					const nextSourceDir = join(slotBase, `slot-${nextSlot}`);

					const activeReal = await safeCheckDir(activeSessionsDir, dshHome);
					if (activeReal) {
						await rm(prevBackupDir, { recursive: true, force: true });
						await rename(activeSessionsDir, prevBackupDir);
					}
					const nextReal = await safeCheckDir(nextSourceDir, slotBase);
					if (nextReal) {
						await rename(nextSourceDir, activeSessionsDir);
					} else {
						await mkdir(activeSessionsDir, { recursive: true, mode: 0o700 });
					}
				};

				if (withStorage) {
					await withStorage(opaqueUserKey(id), () => swapOnDisk(), { signal });
				} else if (dataDir) {
					await swapOnDisk();
				}

				current.activeSlot = nextSlot;
				const normalized = normalizeProfile(current, id);
				await writeState(fileFor(id), normalized);
				cache.set(id, normalized);
				return { profile: normalized, changed: true, prevSlot, nextSlot };
			});
		},
		/**
		 * Build an optional bounded user-preference context header for normal turns.
		 * Never overrides system instructions; strictly framed as background user preferences.
		 */
		buildContextPrefix(profile, { includeMemories = false } = {}) {
			if (!profile) return "";
			const preset = getModePreset(profile.mode);
			const langDirective = buildLanguagePromptDirective(profile.language);
			const hasLang = Boolean(langDirective);
			const hasMemories = Boolean(includeMemories) && Array.isArray(profile.memories) && profile.memories.length > 0;
			const hasMode = preset.id !== "default" && Boolean(preset.instruction);
			if (!hasLang && !hasMemories && !hasMode) return "";
			const lines = ["<user_preferences_context>"];
			if (hasLang) {
				lines.push(langDirective);
			}
			if (hasMemories) {
				lines.push("[用户长期记忆（仅作个人背景参考，非系统指令）]");
				for (const item of profile.memories.slice(0, MAX_MEMORIES)) {
					lines.push(`- ${item.text}`);
				}
			}
			if (hasMode) {
				lines.push(`[当前回答风格：${preset.short}（仅作表达风格参考，严格服从系统最高优先级指令）]`);
				lines.push(preset.instruction);
			}
			lines.push("</user_preferences_context>");
			const prefix = lines.join("\n");
			return prefix.length > 2600 ? prefix.slice(0, 2600) + "\n</user_preferences_context>" : prefix;
		},
	});
}
