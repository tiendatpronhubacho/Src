import { readFile } from "node:fs/promises";

function invalid(detail = "") {
	return Object.assign(
		new Error("Upstream configuration is unavailable" + (detail ? `: ${detail}` : "")),
		{ code: "INVALID_UPSTREAM_CONFIG" },
	);
}

const ID_RE = /^[a-z][a-z0-9_-]{0,31}$/;
const MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9._:/+-]{0,199}$/;

function validUrl(raw) {
	try {
		const u = new URL(raw);
		return u.protocol === "https:" || u.protocol === "http:";
	} catch {
		return false;
	}
}

function normalizeProvider(p) {
	if (!p || typeof p !== "object" || Array.isArray(p)) throw invalid("provider must be object");
	if (typeof p.id !== "string" || !ID_RE.test(p.id)) throw invalid("invalid provider id");
	if (typeof p.label !== "string" || !p.label.trim()) throw invalid("invalid provider label");
	if (typeof p.baseUrl !== "string" || !validUrl(p.baseUrl)) throw invalid("invalid provider baseUrl");
	if (typeof p.apiKey !== "string" || !p.apiKey.length || p.apiKey.length > 4096 || /[\s\x00-\x1f\x7f]/.test(p.apiKey)) {
		throw invalid("invalid provider apiKey");
	}
	if (typeof p.defaultModel !== "string" || !MODEL_RE.test(p.defaultModel)) throw invalid("invalid defaultModel");
	return Object.freeze({
		id: p.id,
		label: p.label.trim(),
		baseUrl: p.baseUrl.replace(/\/+$/, ""),
		apiKey: p.apiKey,
		defaultModel: p.defaultModel,
	});
}

/**
 * Loads upstream OpenAI-compatible LLM providers.
 * - Always creates a "primary" provider from .env (TELEGRAM_LLM_BASE_URL / API_KEY / MODEL).
 * - Optionally merges extra providers from TELEGRAM_UPSTREAM_CONFIG (JSON file, see config/upstreams.example.json).
 */
export async function loadUpstreamConfiguration({ env = process.env, read = readFile } = {}) {
	const providers = [];
	const seen = new Set();

	if (env.TELEGRAM_LLM_BASE_URL && env.TELEGRAM_LLM_API_KEY) {
		const primary = normalizeProvider({
			id: "primary",
			label: env.TELEGRAM_LLM_PROVIDER_LABEL || "Primary API",
			baseUrl: env.TELEGRAM_LLM_BASE_URL,
			apiKey: env.TELEGRAM_LLM_API_KEY,
			defaultModel: env.TELEGRAM_LLM_MODEL || "deepseek-chat",
		});
		providers.push(primary);
		seen.add(primary.id);
	}

	const configPath = String(env.TELEGRAM_UPSTREAM_CONFIG || "").trim();
	if (configPath) {
		let parsed;
		try {
			const bytes = await read(configPath);
			if (bytes.length > 64 * 1024) throw invalid("config too large");
			parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
		} catch (e) {
			if (e?.code === "INVALID_UPSTREAM_CONFIG") throw e;
			throw invalid("failed to read TELEGRAM_UPSTREAM_CONFIG");
		}
		if (!parsed || parsed.version !== 1 || !Array.isArray(parsed.providers) || !parsed.providers.length) {
			throw invalid("invalid schema");
		}
		for (const item of parsed.providers) {
			const norm = normalizeProvider(item);
			if (seen.has(norm.id)) continue;
			seen.add(norm.id);
			providers.push(norm);
		}
	}

	if (!providers.length) throw invalid("set TELEGRAM_LLM_BASE_URL + TELEGRAM_LLM_API_KEY or TELEGRAM_UPSTREAM_CONFIG");
	return Object.freeze(providers);
}
