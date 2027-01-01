export const RETIRED_MODEL_REPLACEMENT = "deepseek-v4.1-flash";

/** Provider prefixes do not make a retired model selectable again. */
export function isRetiredModel(model) {
	return typeof model === "string"
		&& /^(?:(?:(?:cn|global):)?deepseek-v4-flash|(?:(?:[a-z0-9-]+)[:/])*deepseek[-_ ]*v?[-_ ]*(?:4(?:[.-][01])?|4[01])[-_ ]*pro(?:[-_](?:0813|preview|max|dev))*)$/i.test(model.trim().replace(/\[1M\]$/i, ""));
}

export function normalizeRetiredModel(model) {
	return isRetiredModel(model) ? RETIRED_MODEL_REPLACEMENT : model;
}
