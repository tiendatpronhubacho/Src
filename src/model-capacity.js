import { canonicalModelAlias } from "./model-aliases.js";
import { OFFICIAL_MODEL_CONTEXTS } from "./official-model-contexts.js";

const MAX_CONTEXT = 16_777_216;
const positive = (value) => Number.isSafeInteger(value) && value >= 1024 && value <= MAX_CONTEXT;
const validOutput = (value) => Number.isSafeInteger(value) && value >= 1 && value <= MAX_CONTEXT;

/** A verified model specification takes precedence over a channel's cached catalog.
 * Unverified aliases retain their channel metadata; never guess from a family name.
 */
export function modelCapacity(details) {
	const canonical = canonicalModelAlias(details?.id);
	const official = canonical ? OFFICIAL_MODEL_CONTEXTS.find((entry) =>
		entry.models.some((model) => canonicalModelAlias(model) === canonical)) : undefined;
	const contextWindow = official?.contextWindow ?? details?.contextLength;
	// Some channels omit output metadata (including the DSH API catalog).
	// Preserve a stricter channel maximum and use verified vendor limits when
	// the channel omits them. Never promote a channel's smaller output budget.
	const outputLimits = [details?.maxOutputTokens, official?.maxOutputTokens].filter(validOutput);
	const maxOutputTokens = outputLimits.length ? Math.min(...outputLimits) : undefined;
	return Object.freeze({
		...(positive(contextWindow) ? { contextWindow } : {}),
		...(validOutput(maxOutputTokens) ? { maxOutputTokens } : {}),
		source: official ? "official" : positive(contextWindow) ? "upstream-catalog" : "unavailable",
	});
}

/** Host-only prompt expansion consumes the same window as runtime-visible input.
 * Cap model-declared context windows by the host-configured contextWindow ceiling
 * (symmetric with maxTokens capping) so compaction thresholds stay bounded.
 */
export function runtimeModelCapacity(capacity, { contextWindow, maxTokens, promptReserveTokens = 0 }) {
	const total = capacity?.contextWindow !== undefined && contextWindow !== undefined
		? Math.min(capacity.contextWindow, contextWindow)
		: (capacity?.contextWindow ?? contextWindow);
	const output = Math.min(maxTokens, capacity?.maxOutputTokens ?? maxTokens);
	if (!positive(total) || !Number.isSafeInteger(promptReserveTokens) || promptReserveTokens < 0
		|| !Number.isSafeInteger(output) || output < 1 || total - promptReserveTokens <= output + 1024) {
		throw Object.assign(new Error("Invalid model capacity configuration"), { code: "INVALID_MODEL_CAPACITY" });
	}
	return Object.freeze({ contextWindow: total - promptReserveTokens, maxTokens: output,
		inputReserveTokens: promptReserveTokens });
}
