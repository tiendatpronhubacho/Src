import { createHash, randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename, unlink } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { isRetiredModel, normalizeRetiredModel } from "./model-policy.js";

const VERSION = 1;
const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:/+-]{0,199}$/;
const EFFORTS = new Set(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);

function failure(code) {
	return Object.assign(new Error("Model preferences operation failed (" + code + ")"), { code });
}

function canonicalUserId(value) {
	const id = String(value);
	if (!/^[1-9]\d*$/.test(id) || !Number.isSafeInteger(Number(id))) throw failure("INVALID_MODEL_PREFERENCES_USER");
	return id;
}

function validateState(value, userId) {
	if (!value || typeof value !== "object" || Array.isArray(value)
		|| value.version !== VERSION || value.userId !== userId
		|| value.model !== null && !MODEL_ID.test(value.model)
		|| value.effort !== null && !EFFORTS.has(value.effort)
		|| Object.keys(value).some((key) => !["version", "userId", "model", "effort"].includes(key))) {
		throw failure("INVALID_MODEL_PREFERENCES_STATE");
	}
	return Object.freeze({ model: value.model, effort: value.effort });
}

async function atomicWrite(file, state) {
	await mkdir(dirname(file), { recursive: true, mode: 0o700 });
	const temporary = file + "." + randomUUID() + ".tmp";
	let handle;
	try {
		handle = await open(temporary, "wx", 0o600);
		await handle.writeFile(JSON.stringify(state) + "\n");
		await handle.sync();
		await handle.close(); handle = undefined;
		await rename(temporary, file);
		if (process.platform !== "win32") {
			const directory = await open(dirname(file), "r");
			try { await directory.sync(); } finally { await directory.close(); }
		}
	} finally {
		await handle?.close().catch(() => {});
		await unlink(temporary).catch(() => {});
	}
}

const MAX_PREF_CACHE = 65536;

export function createModelPreferences({ directory, writeState = atomicWrite, warmCacheFile } = {}) {
	if (typeof directory !== "string" || !directory.trim() || typeof writeState !== "function") {
		throw failure("INVALID_MODEL_PREFERENCES_OPTIONS");
	}
	const root = resolve(directory);
	const warmFile = typeof warmCacheFile === "string" && warmCacheFile.trim() ? resolve(warmCacheFile) : undefined;
	const cache = new Map();
	const tails = new Map();
	const latestSelection = new Map();
	const fileFor = (id) => join(root, createHash("sha256").update(id).digest("hex") + ".json");
	let warmDirty = false;
	let warmTimer;
	let warmWrite = Promise.resolve();

	function setCached(id, state, markDirty = false) {
		cache.delete(id);
		cache.set(id, state);
		if (cache.size > MAX_PREF_CACHE) cache.delete(cache.keys().next().value);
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
			const entries = {};
			let count = 0;
			for (const [id, st] of cache) {
				if (st && (st.model !== null || st.effort !== null)) {
					entries[id] = [st.model, st.effort];
					count++;
				}
			}
			await atomicWrite(warmFile, { version: VERSION, savedAt: Date.now(), entries });
			return count;
		});
		return warmWrite;
	}

	async function loadWarmCache() {
		if (!warmFile) return 0;
		try {
			const parsed = JSON.parse(await readFile(warmFile, "utf8"));
			if (parsed?.version !== VERSION || !parsed.entries || typeof parsed.entries !== "object" || Array.isArray(parsed.entries)) return 0;
			let count = 0;
			for (const [rawId, pair] of Object.entries(parsed.entries)) {
				if (!Array.isArray(pair) || pair.length < 2) continue;
				try {
					const id = canonicalUserId(rawId);
					if (cache.has(id)) continue;
					const st = validateState({ version: VERSION, userId: id, model: pair[0], effort: pair[1] }, id);
					if (isRetiredModel(st.model)) continue;
					setCached(id, st, false);
					count++;
				} catch {}
			}
			return count;
		} catch { return 0; }
	}

	async function load(id) {
		if (cache.has(id)) return cache.get(id);
		let raw;
		try { raw = await readFile(fileFor(id), "utf8"); }
		catch (error) {
			if (error?.code !== "ENOENT") throw failure("MODEL_PREFERENCES_READ_FAILED");
			const defaults = Object.freeze({ model: null, effort: null });
			setCached(id, defaults, false);
			return defaults;
		}
		let state;
		try { state = validateState(JSON.parse(raw), id); }
		catch { throw failure("INVALID_MODEL_PREFERENCES_STATE"); }
		if (isRetiredModel(state.model)) {
			state = Object.freeze({ model: normalizeRetiredModel(state.model), effort: null });
			try { await writeState(fileFor(id), { version: VERSION, userId: id, ...state }); }
			catch { throw failure("MODEL_PREFERENCES_WRITE_FAILED"); }
		}
		setCached(id, state, true);
		return state;
	}

	function serialized(id, action) {
		const previous = tails.get(id) ?? Promise.resolve();
		const operation = previous.then(action);
		const tail = operation.catch(() => {});
		tails.set(id, tail);
		void tail.finally(() => { if (tails.get(id) === tail) tails.delete(id); });
		return operation;
	}

	function update(id, key, value, selection) {
		return serialized(id, async () => {
			const current = await load(id);
			if (selection && (latestSelection.get(id) !== selection.sequence
				|| (current.model ?? selection.defaultModel) === value)) return current;
			const next = { ...current, [key]: value,
				...(key === "model" && value !== current.model ? { effort: null } : {}) };
			if (next.model === current.model && next.effort === current.effort) return current;
			try { await writeState(fileFor(id), { version: VERSION, userId: id, ...next }); }
			catch { throw failure("MODEL_PREFERENCES_WRITE_FAILED"); }
			const frozen = Object.freeze(next);
			setCached(id, frozen, true);
			return frozen;
		});
	}

	return {
		ready: () => loadWarmCache(),
		flush: async () => { while (tails.size) await Promise.all([...tails.values()]); await flushWarmCache().catch(() => {}); },
		get(userId) {
			const id = canonicalUserId(userId);
			// A delayed cold read must finish before a later write can replace
			// the cached snapshot. Concurrent readers reuse that first load.
			if (!cache.has(id)) return serialized(id, () => load(id));
			return (tails.get(id) ?? Promise.resolve()).then(() => load(id));
		},
		setModel(userId, model, selection) {
			const id = canonicalUserId(userId);
			if (model !== null && (typeof model !== "string" || !MODEL_ID.test(model))) throw failure("INVALID_MODEL_PREFERENCES_MODEL");
			if (isRetiredModel(model)) throw failure("MODEL_RETIRED");
			if (selection !== undefined) {
				if (!Number.isSafeInteger(selection?.sequence) || selection.sequence < 1
					|| typeof selection.defaultModel !== "string") throw failure("INVALID_MODEL_SELECTION_ORDER");
				// Sequence is process-local, just like receipt of each callback. A
				// later authorized choice, even a no-op, supersedes an older one.
				if (selection.sequence <= (latestSelection.get(id) ?? 0)) return serialized(id, () => load(id));
				latestSelection.set(id, selection.sequence);
			}
			return update(id, "model", model, selection);
		},
		setEffort(userId, effort) {
			const id = canonicalUserId(userId);
			if (effort !== null && !EFFORTS.has(effort)) throw failure("INVALID_MODEL_PREFERENCES_EFFORT");
			return update(id, "effort", effort);
		},
	};
}
