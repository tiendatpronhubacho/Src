import { expandAssistantStream } from "@deepseek-ai/dsh-llm/assistant-stream";

const USAGE_FIELDS = ["inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens", "reasoningTokens"];

function tokenCount(value) {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function exactTotal(usage) {
	if (!usage || typeof usage !== "object" || !tokenCount(usage.totalTokens)) return null;
	if (USAGE_FIELDS.some((field) => Object.hasOwn(usage, field) && !tokenCount(usage[field]))) return null;
	if (usage.reasoningTokens !== undefined && usage.outputTokens !== undefined && usage.reasoningTokens > usage.outputTokens) return null;
	const knownParts = ["inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens"]
		.reduce((sum, field) => sum + BigInt(usage[field] ?? 0), 0n);
	if (knownParts > BigInt(usage.totalTokens)) return null;
	return usage.totalTokens;
}

function eventTotal(event) {
	const data = event.data;
	if (!data || typeof data !== "object") return null;
	// The assembled usage and embedded stream describe the same call.
	if (event.type === "assistant/message" && Object.hasOwn(data, "usage")) return exactTotal(data.usage);
	if (!Array.isArray(data.stream)) return null;
	try {
		const chunks = expandAssistantStream(data.stream);
		const usage = chunks.findLast(({ chunk }) => chunk.type === "usage")?.chunk.usage;
		return exactTotal(usage);
	} catch {
		return null;
	}
}

/** Extract root-session API tokens from the SDK's complete durable event list. */
export function extractTurnUsage(result, options = {}) {
	if (!Array.isArray(result?.events)) return { upstreamTokens: null, reportedTokens: 0, missingUsage: true, attempts: 0 };
	const settlements = new Map();
	const unsequenced = new Set();
	let malformedAttempts = 0;
	for (const event of result.events) {
		if (!event || !["assistant/message", "assistant/attempt"].includes(event.type)) continue;
		if (!tokenCount(event.seq)) {
			if (!unsequenced.has(event)) { malformedAttempts++; unsequenced.add(event); }
			continue;
		}
		const total = eventTotal(event);
		const previous = settlements.get(event.seq);
		if (!previous) settlements.set(event.seq, { type: event.type, total });
		else if (previous.type !== event.type || previous.total !== total) previous.total = null;
	}
	const attempts = settlements.size + malformedAttempts;
	if (!attempts) {
		const ended = result.events.some((event) => event?.type === "turn/end" && typeof event.data?.reason?.kind === "string");
		const complete = ended && options.complete !== false;
		return { upstreamTokens: complete ? 0 : null, reportedTokens: 0, missingUsage: !complete, attempts: 0 };
	}
	let missingUsage = malformedAttempts > 0 || options.complete === false;
	let reportedTokens = 0;
	for (const { total } of settlements.values()) {
		if (total === null) { missingUsage = true; continue; }
		reportedTokens += total;
		if (!Number.isSafeInteger(reportedTokens)) return { upstreamTokens: null, reportedTokens: null, missingUsage: true, attempts };
	}
	return { upstreamTokens: missingUsage ? null : reportedTokens, reportedTokens, missingUsage, attempts };
}
