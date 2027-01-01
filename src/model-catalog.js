import { isRetiredModel, normalizeRetiredModel, RETIRED_MODEL_REPLACEMENT } from "./model-policy.js";

const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:/+-]{0,199}$/;
const EFFORTS = new Set(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);
const EFFORT_ORDER = ["max", "xhigh", "high", "medium", "low", "minimal"];
const EFFORT_RANK = new Map([["off", 0], ["minimal", 1], ["low", 2], ["medium", 3], ["high", 4], ["xhigh", 5], ["max", 6]]);
const MAX_RESPONSE_BYTES = 512 * 1024;
const MAX_MODELS = 256;
const NAVIGATION_MAX_AGE_MS = 120_000;
const NAVIGATION_WAIT_MS = 500;
const BACKGROUND_RETRY_MS = 10_000;

// Shared by runtime creation and every turn; stored user preferences cannot override it.
export const BOT_MODEL_SELECTION = Object.freeze({ model: RETIRED_MODEL_REPLACEMENT, effort: "max" });

function failure(code) {
	return Object.assign(new Error("Model catalog request failed (" + code + ")"), { code });
}

function endpointFor(baseUrl) {
	let url;
	try { url = new URL(baseUrl); } catch { throw failure("INVALID_MODEL_CATALOG_CONFIG"); }
	if (!(["http:", "https:"].includes(url.protocol)) || url.username || url.password || url.search || url.hash
		|| url.protocol === "http:" && !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)) {
		throw failure("INVALID_MODEL_CATALOG_CONFIG");
	}
	url.pathname = url.pathname.replace(/\/$/, "") + "/models";
	return url;
}

export function normalizeReasoningEffort(value) {
	if (typeof value !== "string") return undefined;
	const trimmed = value.trim().toLowerCase();
	const mapped = trimmed === "none" ? "off" : trimmed;
	return EFFORTS.has(mapped) ? mapped : undefined;
}

function optionalEffort(value) {
	return normalizeReasoningEffort(value);
}

/**
 * Parse env/config reasoning effort overrides:
 *   "none" | "off" | "high"           -> { "*": "off" | "high" }
 *   "dumate:none,trae:high"           -> { dumate: "off", trae: "high" }
 */
export function parseReasoningEffortOverride(raw) {
	if (raw === undefined || raw === null) return null;
	const text = String(raw).trim();
	if (!text) return null;
	const map = Object.create(null);
	for (const entry of text.split(",")) {
		const item = entry.trim();
		if (!item) continue;
		const colon = item.indexOf(":");
		if (colon === -1) {
			const effort = normalizeReasoningEffort(item);
			if (!effort) throw failure("INVALID_REASONING_EFFORT_OVERRIDE");
			map["*"] = effort;
		} else {
			const providerId = item.slice(0, colon).trim().toLowerCase();
			const effort = normalizeReasoningEffort(item.slice(colon + 1));
			if (!/^(?:\*|[a-z][a-z0-9_-]{0,31})$/.test(providerId) || !effort) {
				throw failure("INVALID_REASONING_EFFORT_OVERRIDE");
			}
			map[providerId] = effort;
		}
	}
	return Object.keys(map).length ? Object.freeze(map) : null;
}

function parseModel(value) {
	if (!value || typeof value !== "object" || Array.isArray(value)
		|| typeof value.id !== "string" || !MODEL_ID.test(value.id)) throw failure("INVALID_MODEL_CATALOG_RESPONSE");
	const name = typeof value.name === "string" && value.name.length <= 128 && !/[\x00-\x1f\x7f]/.test(value.name)
		? value.name : value.id;
	const dumateMeta = value.dumate && typeof value.dumate === "object" && !Array.isArray(value.dumate)
		? value.dumate : undefined;
	const advertisedEfforts = value.reasoning_efforts ?? value.supported_reasoning_efforts ?? dumateMeta?.reasoningVariants;
	const efforts = Array.isArray(advertisedEfforts)
		? [...new Set(advertisedEfforts.map((effort) => optionalEffort(effort)).filter(Boolean))]
		: undefined;
	const supportsReasoning = typeof value.supports_reasoning === "boolean" ? value.supports_reasoning
		: typeof dumateMeta?.reasoning === "boolean" ? dumateMeta.reasoning : undefined;
	const reasoningCanDisable = typeof value.reasoning_can_disable === "boolean" ? value.reasoning_can_disable
		: efforts?.includes("off") ? true : undefined;
	const contextLength = value.context_length;
	const maxOutputTokens = value.max_output_tokens;
	return Object.freeze({
		id: value.id, name,
		...(supportsReasoning !== undefined ? { supportsReasoning } : {}),
		...(efforts === undefined ? {} : { reasoningEfforts: Object.freeze(efforts) }),
		...(optionalEffort(value.reasoning_fixed_effort) ? { reasoningFixedEffort: optionalEffort(value.reasoning_fixed_effort) } : {}),
		...(optionalEffort(value.reasoning_default_effort) ? { reasoningDefaultEffort: optionalEffort(value.reasoning_default_effort) } : {}),
		...(reasoningCanDisable !== undefined ? { reasoningCanDisable } : {}),
		...(Number.isSafeInteger(contextLength) && contextLength > 0 ? { contextLength } : {}),
		...(Number.isSafeInteger(maxOutputTokens) && maxOutputTokens > 0 ? { maxOutputTokens } : {}),
	});
}

export function highestReasoningSelection(models, preference, defaultModel) {
	const model = normalizeRetiredModel(preference?.model || defaultModel);
	const details = models.find((item) => item.id === model);
	if (!details) throw failure("UNKNOWN_MODEL");
	if (details.supportsReasoning === false) return { model, effort: null };
	const effort = details.reasoningFixedEffort
		|| EFFORT_ORDER.find((value) => details.reasoningEfforts?.includes(value))
		|| details.reasoningDefaultEffort || null;
	return { model, effort };
}

/**
 * Select reasoning effort for a resolved catalog model, applying an explicit
 * host-level override only when the target model advertises support for it
 * (fail-closed: never sends "off"/"none" to models that cannot disable thinking).
 */
export function selectReasoningEffort(models, preference, defaultModel, { effortOverride } = {}) {
	const base = highestReasoningSelection(models, preference, defaultModel);
	const requested = normalizeReasoningEffort(effortOverride);
	if (!requested) return base;
	const details = models.find((item) => item.id === base.model);
	if (!details || details.supportsReasoning === false) return { model: base.model, effort: null };
	if (details.reasoningFixedEffort) return { model: base.model, effort: details.reasoningFixedEffort };
	if (requested === "off") {
		if (details.reasoningCanDisable === true || details.reasoningEfforts?.includes("off")) {
			return { model: base.model, effort: "off" };
		}
		return base;
	}
	if (Array.isArray(details.reasoningEfforts) && details.reasoningEfforts.length) {
		if (details.reasoningEfforts.includes(requested)) return { model: base.model, effort: requested };
		const targetRank = EFFORT_RANK.get(requested) ?? 0;
		const clamped = EFFORT_ORDER.find((value) =>
			details.reasoningEfforts.includes(value) && (EFFORT_RANK.get(value) ?? 0) <= targetRank);
		if (clamped) return { model: base.model, effort: clamped };
	}
	return base;
}

async function boundedJson(response) {
	if (!response.body || !/application\/(?:[a-z0-9.+-]*\+)?json(?:\s*;|$)/i.test(response.headers.get("content-type") ?? "")) {
		throw failure("INVALID_MODEL_CATALOG_RESPONSE");
	}
	const chunks = [];
	let size = 0;
	for await (const chunk of response.body) {
		size += chunk.byteLength;
		if (size > MAX_RESPONSE_BYTES) throw failure("INVALID_MODEL_CATALOG_RESPONSE");
		chunks.push(Buffer.from(chunk));
	}
	try { return JSON.parse(Buffer.concat(chunks).toString("utf8")); }
	catch { throw failure("INVALID_MODEL_CATALOG_RESPONSE"); }
}

/** Authenticated upstream model catalog; never logs a key or upstream response body. */
export function createModelCatalog({ baseUrl, apiKey, fetchImpl = fetch, ttlMs = 30_000, timeoutMs = 8_000, now = Date.now } = {}) {
	const endpoint = endpointFor(baseUrl);
	if (typeof apiKey !== "string" || !apiKey || /[\r\n]/.test(apiKey)
		|| typeof fetchImpl !== "function" || typeof now !== "function"
		|| !Number.isSafeInteger(ttlMs) || ttlMs < 0 || ttlMs > 3_600_000
		|| !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 60_000) {
		throw failure("INVALID_MODEL_CATALOG_CONFIG");
	}
	let cached;
	let cachedAt;
	let expiresAt = 0;
	let pending;
	let failedAt;

	async function refresh() {
		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(), timeoutMs);
		timer.unref?.();
		try {
			const response = await fetchImpl(endpoint, {
				method: "GET", headers: { authorization: "Bearer " + apiKey, accept: "application/json" },
				signal: controller.signal,
			});
			if (!response?.ok) throw failure("MODEL_CATALOG_UNAVAILABLE");
			const body = await boundedJson(response);
			if (!body || body.object !== "list" || !Array.isArray(body.data) || body.data.length > MAX_MODELS) {
				throw failure("INVALID_MODEL_CATALOG_RESPONSE");
			}
			const models = body.data.map(parseModel);
			if (new Set(models.map((model) => model.id)).size !== models.length) throw failure("INVALID_MODEL_CATALOG_RESPONSE");
			cached = Object.freeze(models.filter((model) => !isRetiredModel(model.id)));
			cachedAt = now();
			expiresAt = cachedAt + ttlMs;
			failedAt = undefined;
			return cached;
		} catch (error) {
			// Release the fetch body even when status or content type was rejected before reading it.
			controller.abort();
			if (error?.code === "INVALID_MODEL_CATALOG_RESPONSE") throw error;
			throw failure("MODEL_CATALOG_UNAVAILABLE");
		} finally { clearTimeout(timer); }
	}

	function requestRefresh() {
		if (!pending) {
			pending = refresh().catch((error) => {
				failedAt = now();
				throw error;
			});
			void pending.finally(() => { pending = undefined; }).catch(() => {});
		}
		return pending;
	}

	function backgroundRefresh(time) {
		// A fresh selection may already be retrying; observing it adds no request.
		if (pending) return pending;
		if (failedAt !== undefined && time >= failedAt && time - failedAt < BACKGROUND_RETRY_MS) return null;
		return requestRefresh();
	}

	function waitForNavigation(request) {
		let timer;
		const deadline = new Promise((_, reject) => {
			timer = setTimeout(() => reject(failure("MODEL_CATALOG_REFRESHING")), NAVIGATION_WAIT_MS);
			timer.unref?.();
		});
		// This deadline only releases the panel; it must not abort a shared fetch.
		return Promise.race([request, deadline]).finally(() => clearTimeout(timer));
	}

	return {
		list() {
			const time = now();
			if (cached && time >= cachedAt && time < expiresAt) return Promise.resolve(cached);
			return requestRefresh();
		},
		listForNavigation() {
			const time = now();
			const age = cached ? time - cachedAt : Infinity;
			if (cached && age >= 0 && age <= NAVIGATION_MAX_AGE_MS) {
				// Start a shared refresh while the user is viewing the menu, before
				// a nearly expired catalog becomes a blocking selection request.
				// list() still requires a fresh catalog; this adds no stale selection
				// fallback and no polling when nobody is using this menu.
				if (age >= ttlMs - Math.min(10_000, ttlMs / 3)) void backgroundRefresh(time)?.catch(() => {});
				return Promise.resolve(cached);
			}
			const request = backgroundRefresh(time);
			return request ? waitForNavigation(request) : Promise.reject(failure("MODEL_CATALOG_UNAVAILABLE"));
		},
		snapshot() {
			const time = now();
			if (cached && time >= expiresAt) void backgroundRefresh(time)?.catch(() => {});
			return cached ?? null;
		},
	};
}
