const MAX_NAME = 256;

function failure(code) {
	return Object.assign(new Error("Model alias lookup failed (" + code + ")"), { code, status: code === "MODEL_ALIAS_AMBIGUOUS" ? 400 : 503 });
}

/** Formatting and explicit same-model aliases; model families and suffixes survive. */
export function canonicalModelAlias(value) {
	if (typeof value !== "string" || !value.trim() || value.length > MAX_NAME
		|| /[\x00-\x1f\x7f]/.test(value)) return null;
	const normalized = value.normalize("NFKC").trim().toLowerCase();
	// Keep numeric versions intact; only the explicit DeepSeek aliases below
	// may equate a compact spelling such as 41flash with 4.1 Flash.
	const tokens = normalized.match(/[a-z]+|\d+(?:\.\d+)*|[^a-z\d\s_\-/]/g);
	if (!tokens?.length) return null;
	for (let index = 0; index < Math.min(tokens.length, 3); index++) {
		const joinedFamily = /^(deepseek|deepssk|glm|kimi|moonshot|minimax|hunyuan|hy|qwen|llama|mistral|claude|gpt)(v|r|k|m|sonnet|opus|haiku)$/.exec(tokens[index]);
		if (joinedFamily) tokens.splice(index, 1, joinedFamily[1], joinedFamily[2]);
		if (tokens[index] === "deepssk") tokens[index] = "deepseek";
		if (tokens[index] === "hy") tokens[index] = "hunyuan";
	}
	const officialPrefixes = {
		openai: ["gpt", "o"], anthropic: ["claude"], zhipu: ["glm"],
		zai: ["glm"], tencent: ["hunyuan", "hy"], alibaba: ["qwen"],
		meta: ["llama"], mistralai: ["mistral"], moonshot: ["kimi"],
		moonshotai: ["kimi"], minimaxai: ["minimax"],
	};
	if (tokens[0] === "deepseek" && tokens[1] === "ai" && ["deepseek", "deepssk"].includes(tokens[2])) tokens.splice(0, 2);
	if (officialPrefixes[tokens[0]]?.includes(tokens[1])) tokens.shift();
	if (tokens[0] === "z" && tokens[1] === "ai" && tokens[2] === "glm") tokens.splice(0, 2);
	if (tokens[0] === "hy") tokens[0] = "hunyuan";
	// Moonshot's K-series and Kimi's K-series are the same family; v1 is not.
	if (tokens[0] === "moonshot" && tokens[1] === "k" && /^\d/.test(tokens[2] ?? "")) tokens[0] = "kimi";
	if (["deepseek", "qwen", "minimax", "kimi", "glm", "hunyuan", "llama", "mistral"].includes(tokens[0])
		&& tokens[0] === tokens[1]) tokens.shift();
	// Optional version marker is accepted directly before numeric versions.
	for (let index = tokens.length - 2; index >= 1; index--) {
		if (tokens[index] === "v" && /^\d/.test(tokens[index + 1])) tokens.splice(index, 1);
	}
	// Several catalogs spell decimal model versions with dashes. Only combine
	// the first version of a known family and one-digit components; parameter
	// sizes, dates, later suffix numbers and the major-only version stay distinct.
	if (["deepseek", "glm", "kimi", "minimax", "hunyuan", "gpt", "claude", "qwen", "llama", "mistral", "o"].includes(tokens[0])) {
		const version = tokens.findIndex((token, index) => index > 0 && /^\d/.test(token));
		if (version > 0 && /^\d{1,2}$/.test(tokens[version])) {
			let end = version + 1;
			while (end < tokens.length && end <= version + 2 && /^\d$/.test(tokens[end])
				&& !["b", "k", "m"].includes(tokens[end + 1])) end++;
			if (end > version + 1) tokens.splice(version, end - version, tokens.slice(version, end).join("."));
		}
	}
	// These deployed DeepSeek catalogs use 41/4.1 and 40/4.0/v4 for
	// the same named Flash/Pro variants. Restrict the exception to complete
	// model names so sizes, dated suffixes and other model families stay distinct.
	if (tokens[0] === "v" && tokens.length === 3 && /^(?:4|40|4\.0|41|4\.1)$/.test(tokens[1])
		&& ["flash", "pro"].includes(tokens[2])) tokens.shift();
	if (tokens.length === 2 && /^(?:4|40|4\.0|41|4\.1)$/.test(tokens[0])
		&& ["flash", "pro"].includes(tokens[1])) tokens.unshift("deepseek");
	if (tokens.length === 3 && tokens[0] === "deepseek" && ["flash", "pro"].includes(tokens[2])) {
		if (tokens[1] === "41") tokens[1] = "4.1";
		if (["40", "4.0"].includes(tokens[1])) tokens[1] = "4";
	}
	const compact = [];
	for (const token of tokens) {
		if (/^[a-z]+$/.test(token) && /^[a-z]+$/.test(compact.at(-1) ?? "")) compact[compact.length - 1] += token;
		else compact.push(token);
	}
	return compact.join("|");
}

export function matchModelAlias(models, requestedId) {
	if (!Array.isArray(models)) throw failure("INVALID_MODEL_CATALOG_RESPONSE");
	const exact = models.filter((model) => model?.id === requestedId);
	if (exact.length > 1) throw failure("MODEL_ALIAS_AMBIGUOUS");
	if (exact.length === 1) return exact[0];
	const wanted = canonicalModelAlias(requestedId);
	if (!wanted) return null;
	const matches = models.filter((model) => canonicalModelAlias(model?.id) === wanted
		|| canonicalModelAlias(model?.name) === wanted);
	if (matches.length > 1) throw failure("MODEL_ALIAS_AMBIGUOUS");
	return matches[0] ?? null;
}
