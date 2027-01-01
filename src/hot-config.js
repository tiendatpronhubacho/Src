import { statSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

const DEFAULT_ALLOWED_MODELS = Object.freeze([
	"deepseek-v41-flash",
	"kimi-k3",
	"qwen3.8-max",
	"qwen38-flash",
	"glm-53",
	"glm-53-flash",
]);

const DEFAULT_FALLBACK_MODELS = Object.freeze([
	"deepseek-v41-flash",
	"qwen3.8-max",
	"qwen38-flash",
	"glm-53",
	"glm-53-flash",
	"kimi-k3",
]);

const DEFAULT_FEATURES = Object.freeze({
	quickActionsBar: true,
	rescueButtons: true,
	voiceInput: true,
	imageGen: true,
	ttsOutput: true,
	scheduler: true,
	thinkingSwitcher: true,
	multiSession: true,
	persistentMemory: true,
	workspaceFiles: true,
	exportDoc: true,
});

const DEFAULT_MEDIA_COSTS = Object.freeze({
	drawRawTokens: 833333,
	ttsRawTokens: 166666,
	sttRawTokens: 27777,
	dailyFreeDraws: 2,
});

function sanitizeStringMap(raw, maxEntries = 64, maxLen = 600) {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return Object.freeze({});
	const out = Object.create(null);
	let count = 0;
	for (const [key, value] of Object.entries(raw)) {
		if (count >= maxEntries) break;
		if (typeof key !== "string" || !/^[A-Z0-9_*]{1,64}$/.test(key)) continue;
		if (typeof value !== "string" || !value.trim() || value.length > maxLen) continue;
		out[key] = value;
		count++;
	}
	return Object.freeze(out);
}

function sanitizeFeatures(raw) {
	const merged = { ...DEFAULT_FEATURES };
	if (raw && typeof raw === "object" && !Array.isArray(raw)) {
		for (const key of Object.keys(DEFAULT_FEATURES)) {
			if (typeof raw[key] === "boolean") merged[key] = raw[key];
		}
	}
	return Object.freeze(merged);
}

function sanitizeAllowedModels(raw) {
	if (raw === undefined) return DEFAULT_ALLOWED_MODELS;
	if (raw === null) return Object.freeze([]);
	if (!Array.isArray(raw)) return DEFAULT_ALLOWED_MODELS;
	if (raw.length === 0) return Object.freeze([]);
	const list = [];
	for (const item of raw) {
		if (typeof item === "string" && /^[A-Za-z0-9][A-Za-z0-9._:/+-]{0,199}$/.test(item) && !list.includes(item)) {
			list.push(item);
		}
		if (list.length >= 64) break;
	}
	return Object.freeze(list.length ? list : [...DEFAULT_ALLOWED_MODELS]);
}

function sanitizeFallbackModels(raw) {
	if (!Array.isArray(raw)) return DEFAULT_FALLBACK_MODELS;
	const list = [];
	for (const item of raw) {
		if (typeof item === "string" && /^[A-Za-z0-9][A-Za-z0-9._:/+-]{0,199}$/.test(item) && !list.includes(item)) {
			list.push(item);
		}
		if (list.length >= 20) break;
	}
	return Object.freeze(list.length ? list : [...DEFAULT_FALLBACK_MODELS]);
}

function sanitizeMediaCosts(raw) {
	const merged = { ...DEFAULT_MEDIA_COSTS };
	if (raw && typeof raw === "object" && !Array.isArray(raw)) {
		for (const key of Object.keys(DEFAULT_MEDIA_COSTS)) {
			const val = Number(raw[key]);
			if (Number.isSafeInteger(val) && val >= 0 && val <= 50_000_000) merged[key] = val;
		}
	}
	return Object.freeze(merged);
}

function normalizeConfig(parsed) {
	return Object.freeze({
		errorMessageOverrides: sanitizeStringMap(parsed?.errorMessageOverrides),
		errorMessageSuffixes: sanitizeStringMap(parsed?.errorMessageSuffixes),
		features: sanitizeFeatures(parsed?.features),
		allowedModels: sanitizeAllowedModels(parsed?.allowedModels),
		fallbackModels: sanitizeFallbackModels(parsed?.fallbackModels),
		mediaCosts: sanitizeMediaCosts(parsed?.mediaCosts),
		noticeBanner: typeof parsed?.noticeBanner === "string" && parsed.noticeBanner.trim().length <= 400
			? parsed.noticeBanner.trim() : "",
	});
}

const DEFAULT_CONFIG = normalizeConfig({});

/**
 * Zero-restart hot-reloadable runtime config reader.
 * Polls file mtime+size at most once per checkIntervalMs; malformed edits safely keep last valid snapshot.
 */
export function createHotConfig({ file, checkIntervalMs = 2000, now = Date.now } = {}) {
	const path = typeof file === "string" && file.trim() ? resolve(file) : null;
	let cached = DEFAULT_CONFIG;
	let lastCheckedAt = -Infinity;
	let lastSignature = null;

	function refresh(force = false) {
		if (!path) return cached;
		const at = now();
		if (!force && at - lastCheckedAt < checkIntervalMs) return cached;
		lastCheckedAt = at;
		try {
			const info = statSync(path);
			if (!info.isFile() || info.size > 256 * 1024) return cached;
			const sig = `${info.mtimeMs}:${info.size}`;
			if (!force && sig === lastSignature) return cached;
			const raw = readFileSync(path, "utf8");
			const parsed = JSON.parse(raw);
			cached = normalizeConfig(parsed);
			lastSignature = sig;
		} catch (error) {
			if (error?.code === "ENOENT") {
				cached = DEFAULT_CONFIG;
				lastSignature = "ENOENT";
			}
		}
		return cached;
	}

	function get() { return refresh(false); }
	function reload() { return refresh(true); }
	function isEnabled(featureName) {
		const cfg = get();
		return cfg.features[featureName] !== false;
	}
	function resolveErrorMessage(code, baseMessage) {
		const cfg = get();
		const key = typeof code === "string" ? code : "";
		if (key && cfg.errorMessageOverrides[key]) return cfg.errorMessageOverrides[key];
		const suffix = (key && cfg.errorMessageSuffixes[key]) || "";
		if (suffix && typeof baseMessage === "string" && !baseMessage.includes(suffix)) {
			return baseMessage + suffix;
		}
		return baseMessage;
	}

	return Object.freeze({ get, reload, isEnabled, resolveErrorMessage, path });
}
