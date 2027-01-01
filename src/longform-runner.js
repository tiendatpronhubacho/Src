import { telegramTurnOutputs } from "./core.js";
import { AUTO_CONTINUATION_INPUT } from "./turn-runner.js";
import { createLongformProgress, detectLongformStop, parseLongformGoal } from "./longform-progress.js";

const MAX_COMPLETION_SEGMENTS = 256;

function lastEnd(result) {
	return (Array.isArray(result?.events) ? result.events : []).findLast(event => event?.type === "turn/end");
}

/** Only settled plain text can enter completion; never repeat an action or refusal. */
export function longformCompletionEligibility(result) {
	const events = Array.isArray(result?.events) ? result.events : [];
	const endIndex = events.findLastIndex(event => event?.type === "turn/end");
	const kind = events[endIndex]?.data?.reason?.kind;
	if (!["completed", "max-tokens"].includes(kind)) return "terminal-error";
	let settlement;
	for (const event of events.slice(0, endIndex + 1)) {
		if (event?.type === "turn/end" && !["completed", "max-tokens"].includes(event.data?.reason?.kind)) return "terminal-error";
		if (typeof event?.type === "string" && /^(?:tool\/|tool-call\/|tool-result\/|subagent\/)/.test(event.type)) return "tool-task";
		// These four envelope records are emitted by the real DSH agent before
		// ordinary requests and forwarded unchanged by its SDK client. They
		// describe instructions/model/tool schemas, not executed tool actions.
		if (!["agent/inbox/spliced", "turn/start", "step/start", "system/message", "developer/message",
			"request/header", "request/context", "user/message", "assistant/message", "assistant/attempt", "step/end", "turn/end"].includes(event?.type)) return "unsupported-event";
		if (!["assistant/message", "assistant/attempt"].includes(event?.type)) continue;
		if (event.data?.interrupted === true) return "interrupted";
		const blocks = event.data?.message?.content;
		if (Array.isArray(blocks)) {
			if (blocks.some(block => block?.type === "refusal")) return "refusal";
			if (blocks.some(block => !["text", "reasoning"].includes(block?.type))) return "tool-task";
		}
		const stream = event.data?.stream;
		if (!Array.isArray(stream)) return "unsupported-stream";
		for (const [position, record] of stream.entries()) {
			if (record?.type === "tool-call-chunks" || record?.chunk?.type === "tool-call-delta"
				|| record?.chunk?.blockType === "tool-call" || record?.chunk?.block?.type === "tool-call") return "tool-task";
			if (record?.chunk?.blockType === "refusal" || record?.chunk?.block?.type === "refusal") return "refusal";
			if (["text-chunks", "reasoning-chunks"].includes(record?.type)) continue;
			if (record?.type !== "chunk") return "unsupported-stream";
			const chunk = record.chunk;
			if (!["block-start", "text-delta", "reasoning-delta", "block-end", "usage", "finish"].includes(chunk?.type)) return "unsupported-stream";
			if (chunk.type === "block-start" && !["text", "reasoning"].includes(chunk.blockType)
				|| chunk.type === "block-end" && !["text", "reasoning"].includes(chunk.block?.type)) return "unsupported-stream";
			if (chunk.type === "finish" && (position !== stream.length - 1 || !["stop", "max-tokens"].includes(chunk.reason?.kind))) return "terminal-mismatch";
		}
		settlement = event;
	}
	if (!settlement || !Array.isArray(settlement.data?.message?.content)
		|| !settlement.data.message.content.some(block => block?.type === "text" && typeof block.text === "string" && block.text.trim())) return "empty";
	const finish = settlement.data.stream?.findLast(record => record?.type === "chunk" && record.chunk?.type === "finish")?.chunk.reason?.kind;
	if (finish !== (kind === "completed" ? "stop" : "max-tokens")) return "terminal-mismatch";
	return "text";
}

/** Complete only an explicit current-message length/chapter target, with a host-enforced text-only runner. */
export async function runWithLongformCompletion({ run, runTextOnly, input, sessionId, enabled = false, signal, isCurrent = () => true }) {
	if (typeof run !== "function" || typeof isCurrent !== "function"
		|| runTextOnly !== undefined && typeof runTextOnly !== "function") throw new TypeError("Invalid longform completion runner");
	const goal = enabled && runTextOnly ? parseLongformGoal(input) : null;
	if (!goal) return run(input);
	const progress = createLongformProgress(goal);
	const events = [], seenEvents = new Set(), seenOutputs = new Set();
	let latest, segments = 0;
	function checkCurrent() {
		if (signal?.aborted) throw signal.reason ?? Object.assign(new Error("Turn aborted"), { code: "ABORTED" });
		if (!isCurrent()) throw Object.assign(new Error("Turn is no longer current"), { code: "ABORTED" });
	}
	function retain(result) {
		if (result?.sessionId !== undefined && result.sessionId !== sessionId) throw Object.assign(new Error("Unexpected completion session"), { name: "SdkProtocolError" });
		latest = result;
		for (const event of Array.isArray(result?.events) ? result.events : []) {
			const key = Number.isSafeInteger(event?.seq) ? event.type + ":" + event.seq : event;
			if (!seenEvents.has(key)) { seenEvents.add(key); events.push(event); }
		}
	}
	function aggregate(phase, stopReason, code) {
		const state = progress.status();
		const result = {
			...latest, sessionId, events: [...events], notifications: [],
			finalResponse: typeof latest?.finalResponse === "string" ? latest.finalResponse : "",
			longform: { phase, stopReason, segments, continuations: Math.max(0, segments - 1),
				targetUnits: goal.targetUnits, targetChapters: goal.targetChapters,
				units: state.units, completedChapters: state.completedChapters },
		};
		if (code) result.events.push({ type: "turn/end", synthetic: true, data: { reason: {
			kind: "error", error: { code, message: "Longform completion paused: " + stopReason },
		} } });
		return result;
	}
	try {
		checkCurrent();
		retain(await run(input)); segments++;
		while (true) {
			checkCurrent();
			const eligibility = longformCompletionEligibility(latest);
			if (eligibility !== "text") return aggregate("paused", eligibility, eligibility === "terminal-error" ? undefined : "LONGFORM_PAUSED");
			const chunks = [];
			let outputStop;
			for (const output of telegramTurnOutputs(latest)) {
				if (seenOutputs.has(output.outputId)) continue;
				seenOutputs.add(output.outputId);
				// The initial truncation/recovery wrapper may return several formal
				// answers. A later refusal must not be hidden behind earlier prose.
				outputStop = detectLongformStop(output.text);
				if (outputStop) break;
				chunks.push(output.text);
			}
			if (outputStop) {
				if (chunks.length) progress.observe(chunks.join("\n\n"));
				return aggregate("paused", outputStop, "LONGFORM_PAUSED");
			}
			const state = progress.observe(chunks.join("\n\n"));
			const ended = lastEnd(latest)?.data?.reason?.kind;
			if (state.stopped) {
				const stopReason = state.stopReason || "no-progress";
				return aggregate("paused", stopReason, stopReason === "no-progress" ? "LONGFORM_NO_PROGRESS" : "LONGFORM_PAUSED");
			}
			if (state.complete && ended === "completed") return aggregate("completed", "target-reached");
			if (segments >= MAX_COMPLETION_SEGMENTS) return aggregate("paused", "segment-limit", "LONGFORM_SEGMENT_LIMIT");
			const instruction = state.complete ? AUTO_CONTINUATION_INPUT : progress.nextInput();
			if (typeof instruction !== "string" || !instruction.trim()) return aggregate("paused", "no-progress", "LONGFORM_NO_PROGRESS");
			checkCurrent();
			retain(await runTextOnly(instruction)); segments++;
		}
	} catch (error) {
		if (error && (typeof error === "object" || typeof error === "function") && latest) {
			const partial = error.turnResult;
			if (partial && (partial.sessionId === undefined || partial.sessionId === sessionId)) retain(partial);
			try { Object.defineProperty(error, "turnResult", { value: aggregate("paused", "failed"), configurable: true }); } catch {}
		}
		throw error;
	}
}
