import { runHarnessTurn } from "./harness-turn.js";
import { createHash } from "node:crypto";
import { telegramAssistantOutput, telegramTurnOutputs } from "./core.js";

// A new prompt in the existing SDK session resumes its stored conversation. The
// SDK has no documented resume-without-input API. Never replay the user's input
// (which can contain attachments or instructions to perform external actions).
export { OUTPUT_CONTINUATION_INPUT as AUTO_CONTINUATION_INPUT } from "./output-continuation.js";
import { OUTPUT_CONTINUATION_INPUT as AUTO_CONTINUATION_INPUT } from "./output-continuation.js";

function lastEnd(result) {
	return (Array.isArray(result?.events) ? result.events : []).findLast((event) => event?.type === "turn/end");
}

// This is a new continuation in the stored session, never a replay of the
// user's request or attachments. The caller MUST enforce a text-only model
// request and reject tool-call responses; this instruction is not that guard.
export const EMPTY_RESPONSE_RECOVERY_INPUT = "Your previous response ended without providing a final answer. Provide the final user-facing answer to the pending request now, using only the existing conversation and results. Keep all primary system instructions (language, persona, and formatting). Do not repeat, restart, or execute any actions or tool calls. Do not reveal private reasoning. If you cannot complete the request from the existing information, state the limitation briefly.";

function safeCompletedAssistant(data, emptyOnly) {
	if (data?.interrupted === true) return false;
	const blocks = data?.message?.content;
	if (!Array.isArray(blocks)) return false;
	const calls = new Set();
	for (const block of blocks) {
		if (["text", "reasoning"].includes(block?.type)) {
			if (typeof block.text !== "string" || emptyOnly && block.type === "text" && block.text.trim()) return false;
		} else if (!emptyOnly && block?.type === "tool-call" && typeof block.id === "string" && block.id
			&& typeof block.name === "string" && block.name && typeof block.arguments === "string" && !calls.has(block.id)) {
			calls.add(block.id);
		} else return false;
	}
	const stream = data?.stream;
	if (!Array.isArray(stream) || !stream.length) return false;
	for (let position = 0; position < stream.length; position++) {
		const record = stream[position];
		if (["reasoning-chunks", "text-chunks"].includes(record?.type)) {
			if (!Number.isSafeInteger(record.index) || record.index < 0) return false;
			const keys = Object.keys(record);
			// Durable reasoning may be elided to a typed reference. An elided text
			// run cannot prove an empty final answer, so only history accepts it.
			if (keys.length === 2 && keys.every((key) => key === "type" || key === "index")
				&& (record.type === "reasoning-chunks" || !emptyOnly)) continue;
			if (keys.length !== 5 || keys.some((key) => !["type", "index", "time0", "dt", "texts"].includes(key))
				|| !Number.isFinite(record.time0) || record.time0 < 0
				|| !Array.isArray(record.texts) || !record.texts.length || !record.texts.every((text) => typeof text === "string")
				|| !Array.isArray(record.dt) || record.dt.length !== record.texts.length - 1
				|| !record.dt.every((duration) => Number.isFinite(duration) && duration >= 0)
				|| emptyOnly && record.type === "text-chunks" && record.texts.some((text) => text.trim())) return false;
			continue;
		}
		if (record?.type === "tool-call-chunks") {
			if (emptyOnly || !calls.has(record.id) || !Array.isArray(record.args)
				|| !record.args.every((arg) => typeof arg === "string")) return false;
			continue;
		}
		if (record?.type !== "chunk") return false;
		const chunk = record.chunk;
		switch (chunk?.type) {
			case "block-start":
				if (!["reasoning", "text", ...(!emptyOnly ? ["tool-call"] : [])].includes(chunk.blockType)) return false;
				break;
			case "reasoning-delta":
			case "text-delta":
				if (typeof chunk.text !== "string" || emptyOnly && chunk.type === "text-delta" && chunk.text.trim()) return false;
				break;
			case "tool-call-delta":
				if (emptyOnly || !calls.has(chunk.id)) return false;
				break;
			case "block-end":
				if (chunk.block?.type === "tool-call") {
					if (emptyOnly || !calls.has(chunk.block.id)) return false;
				} else if (!["reasoning", "text"].includes(chunk.block?.type) || typeof chunk.block.text !== "string"
					|| emptyOnly && chunk.block.type === "text" && chunk.block.text.trim()) return false;
				break;
			case "usage": break;
			case "finish":
				if (position !== stream.length - 1 || chunk.reason?.kind !== (calls.size ? "tool-calls" : "stop")) return false;
				break;
			default: return false;
		}
	}
	return stream.at(-1)?.chunk?.type === "finish";
}

function terminalRecoveryFailure(reason) {
	// Inspect machine codes only. A later empty completion must never turn an
	// explicit refusal, filtering decision, cancellation or truncation into a retry.
	return [reason, reason?.failure, reason?.error].some((failure) => {
		if (typeof failure?.code !== "string") return false;
		const code = failure.code.toUpperCase().replace(/[^A-Z0-9]/g, "");
		return /CONTENTFILTER|REFUSAL|REFUSED|SAFETY|POLICYVIOLATION|BLOCKED|PROHIBITED|ABORT|CANCEL|USERSTOP|STOPREQUESTED|MAXTOKENS|TRUNCATED|INCOMPLETE/.test(code);
	});
}

/** Recover a completed empty final answer, never replay a tool or failed turn. */
export function isCompletedReasoningOnlyTurn(result) {
	if (typeof result?.finalResponse !== "string" || result.finalResponse.trim()) return false;
	const events = Array.isArray(result.events) ? result.events : [];
	const endIndex = events.findLastIndex((event) => event?.type === "turn/end");
	if (endIndex < 0 || events[endIndex].data?.reason?.kind !== "completed") return false;
	const finalMessage = events.findLast((event) => event?.type === "assistant/message");
	if (!finalMessage || !safeCompletedAssistant(finalMessage.data, true)) return false;
	let turn;
	let step;
	let committed = false;
	let pendingAttempt = false;
	let lastMessage;
	const turns = new Set();
	const steps = new Set();
	const calls = new Map();
	const jobs = new Map();
	let pendingCalls = 0;
	let pendingJobs = 0;
	for (let index = 0; index < events.length; index++) {
		const event = events[index];
		const data = event?.data;
		switch (event?.type) {
			case "agent/inbox/spliced":
				if (data?.outcome === "canceled") return false;
				break;
			case "request/header": case "request/context": case "user/message":
			case "system/message": case "developer/message": case "image/offload":
				// Context bookkeeping is not another model completion or tool action.
				break;
			case "turn/start":
				if (turn !== undefined || !Number.isSafeInteger(data?.turn) || turns.has(data.turn)) return false;
				turn = data.turn;
				turns.add(turn);
				break;
			case "step/start": {
				const key = data?.turn + ":" + data?.step;
				if (turn === undefined || data?.turn !== turn || step !== undefined
					|| !Number.isSafeInteger(data?.step) || steps.has(key) || pendingCalls) return false;
				step = data.step;
				steps.add(key);
				committed = false;
				pendingAttempt = false;
				break;
			}
			case "assistant/attempt":
				if (step === undefined || data?.turn !== turn || data?.step !== step || committed
					|| !Array.isArray(data?.stream) || !data.stream.length) return false;
				// A transient request failure (for example image offload) is safe only
				// after a successful committed message in this same step supersedes it.
				if (data.stream.at(-1)?.chunk?.type !== "finish" || data.stream.at(-1).chunk.reason?.kind !== "error"
					|| data.stream.some((record, position) => record?.type === "chunk" && (record.chunk?.blockType === "refusal"
						|| record.chunk?.block?.type === "refusal" || record.chunk?.type === "refusal-delta"
						|| record.chunk?.type === "finish" && (position !== data.stream.length - 1 || terminalRecoveryFailure(record.chunk.reason))))) return false;
				pendingAttempt = true;
				break;
			case "assistant/message":
				if (step === undefined || data?.turn !== turn || data?.step !== step || committed || pendingCalls
					|| index >= endIndex || !safeCompletedAssistant(data, event === finalMessage)) return false;
				for (const block of data.message.content) {
					if (block.type !== "tool-call") continue;
					if (calls.has(block.id)) return false;
					calls.set(block.id, { turn, step, name: block.name, state: "expected" });
					pendingCalls++;
				}
				committed = true;
				pendingAttempt = false;
				lastMessage = event;
				break;
			case "tool/call": {
				const call = calls.get(data?.callId);
				if (!call || call.state !== "expected" || data?.turn !== turn || data?.step !== step
					|| call.turn !== turn || call.step !== step || data?.name !== call.name) return false;
				call.state = "dispatched";
				break;
			}
			case "tool/result": {
				const message = data?.message;
				const call = calls.get(message?.toolCallId);
				if (!call || call.state !== "dispatched" || data?.turn !== turn || data?.step !== step
					|| call.turn !== turn || call.step !== step || message?.role !== "tool" || message?.isError === true
					|| data?.error != null || message?.source?.kind !== "tool" || message.source.callId !== message.toolCallId) return false;
				call.state = "done";
				pendingCalls--;
				break;
			}
			case "job/registered":
				if (typeof data?.jobId !== "string" || !data.jobId || jobs.has(data.jobId)) return false;
				jobs.set(data.jobId, false);
				pendingJobs++;
				break;
			case "job/settled":
				if (!jobs.has(data?.jobId) || jobs.get(data.jobId) || data?.status !== "completed") return false;
				jobs.set(data.jobId, true);
				pendingJobs--;
				break;
			case "step/end":
				if (step === undefined || data?.turn !== turn || data?.step !== step || !committed || pendingAttempt || pendingCalls) return false;
				step = undefined;
				break;
			case "turn/end":
				if (turn === undefined || data?.turn !== turn || step !== undefined || pendingAttempt || pendingCalls
					|| data?.reason?.kind !== "completed" || pendingJobs) return false;
				turn = undefined;
				break;
			default: return false;
		}
	}
	return turn === undefined && step === undefined && lastMessage === finalMessage
		&& finalMessage.data.turn === events[endIndex].data.turn;
}

/**
 * One text-only recovery inside the existing authorized relay turn. Both calls
 * keep their normal billing, session history and cancellation. Without a
 * trusted text-only runner this helper does not retry anything.
 */
export async function runWithReasoningOnlyRecovery({ run, runTextOnly, sessionId, input, signal, isCurrent = () => true }) {
	if (typeof run !== "function" || typeof isCurrent !== "function"
		|| runTextOnly !== undefined && typeof runTextOnly !== "function") throw new TypeError("Invalid empty-response recovery runner");
	function checkCurrent() {
		if (signal?.aborted) throw signal.reason ?? Object.assign(new Error("Turn aborted"), { code: "ABORTED" });
		if (!isCurrent()) throw Object.assign(new Error("Turn is no longer current"), { code: "ABORTED" });
	}
	function checkSession(result) {
		if (result?.sessionId !== undefined && result.sessionId !== sessionId) throw Object.assign(new Error("Unexpected recovery session"), { name: "SdkProtocolError" });
	}
	function aggregate(initial, recovered) {
		const events = [];
		const seen = new Set();
		for (const event of [...(initial?.events || []), ...(recovered?.events || [])]) {
			const key = Number.isSafeInteger(event?.seq) ? event.type + ":" + event.seq : event;
			if (!seen.has(key)) { seen.add(key); events.push(event); }
		}
		return {
			...initial, ...recovered, sessionId, events, notifications: [],
			// Earlier progress must not become a fabricated final answer.
			finalResponse: typeof recovered?.finalResponse === "string" ? recovered.finalResponse : "",
			emptyRecovery: { attempts: 1 },
		};
	}
	checkCurrent();
	const initial = await run(input);
	checkSession(initial);
	checkCurrent();
	if (!runTextOnly || !isCompletedReasoningOnlyTurn(initial)) return initial;
	let recovered;
	try {
		const next = await runTextOnly(EMPTY_RESPONSE_RECOVERY_INPUT);
		checkSession(next);
		recovered = next;
		checkCurrent();
		return aggregate(initial, recovered);
	} catch (error) {
		// Keep current-turn events for normal partial-output/error delivery; never
		// settle usage or execute another request from this failure path.
		if (error && (typeof error === "object" || typeof error === "function")) {
			const partial = error.turnResult?.sessionId === undefined || error.turnResult.sessionId === sessionId ? error.turnResult : undefined;
			try { Object.defineProperty(error, "turnResult", { value: aggregate(initial, partial ?? recovered), configurable: true }); } catch {}
		}
		throw error;
	}
}

function continuationSafety(result) {
	const events = Array.isArray(result?.events) ? result.events : [];
	const endIndex = events.findLastIndex((event) => event?.type === "turn/end");
	if (endIndex < 0 || events[endIndex].data?.reason?.kind !== "max-tokens") return "not-truncated";
	let settlement;
	for (let index = endIndex - 1; index >= 0; index--) {
		if (events[index]?.type === "turn/start") break;
		if (["assistant/message", "assistant/attempt"].includes(events[index]?.type)) {
			settlement = events[index];
			break;
		}
	}
	if (!settlement || settlement.data?.interrupted === true) return "unsafe-empty";
	const data = settlement.data;
	const stream = Array.isArray(data?.stream) ? data.stream : [];
	const finish = stream.findLast((record) => record?.type === "chunk" && record.chunk?.type === "finish")?.chunk.reason;
	// turn/end is sticky: a plugin can already have continued a truncated step.
	// In that case the final model attempt, not an earlier one, decides eligibility.
	if (finish && finish.kind !== "max-tokens") return "not-truncated";
	const blocks = Array.isArray(data?.message?.content) ? data.message.content : [];
	if (blocks.some((block) => block?.type === "refusal")
		|| stream.some((record) => record?.type === "chunk"
			&& (record.chunk?.blockType === "refusal" || record.chunk?.block?.type === "refusal"))) return "refusal";
	if (blocks.some((block) => block?.type === "tool-call")
		|| stream.some((record) => record?.type === "tool-call-chunks"
			|| record?.type === "chunk" && (record.chunk?.type === "tool-call-delta"
				|| record.chunk?.blockType === "tool-call" || record.chunk?.block?.type === "tool-call"))) return "unsafe-tool";
	return "continue";
}

/**
 * Continue only verified output truncation inside one existing session and one
 * host-relay turn. `run` owns streaming/billing for each segment exactly once;
 * this wrapper only joins its durable results. A zero `maxSegments` imposes no
 * segment limit. An optional `getRemainingTokens` must query a trusted relay
 * budget, including reasoning and retries; SDK-reported usage is not trusted.
 */
export async function runWithAutoContinuation({ run, sessionId, input, signal, isCurrent = () => true, continuation }) {
	if (typeof run !== "function") throw new TypeError("A turn runner is required");
	if (continuation?.enabled !== true) return run(input);
	const maxSegments = continuation.maxSegments ?? 0;
	if (!Number.isSafeInteger(maxSegments) || maxSegments < 0) throw new TypeError("Invalid automatic continuation segment limit");
	if (continuation.getRemainingTokens !== undefined && typeof continuation.getRemainingTokens !== "function"
		|| typeof isCurrent !== "function") throw new TypeError("Invalid automatic continuation callback");
	const events = [];
	const eventKeys = new Set();
	const fingerprints = new Set();
	let noProgress = 0;
	let segments = 0;
	let latest;
	function aggregate(stopReason, stopCode) {
		const result = {
			...latest,
			sessionId,
			// Earlier output must never masquerade as the final segment's success.
			finalResponse: typeof latest?.finalResponse === "string" ? latest.finalResponse : "",
			events: [...events],
			// Live notifications have already been delivered. Do not retain another
			// full transcript (including reasoning) for every continued segment.
			notifications: [],
			continuation: { segments, continuations: Math.max(0, segments - 1), stopReason },
		};
		if (stopCode) {
			// Presentation-only terminal marker, not a durable/billable SDK event.
			// Leave all original event identities and sequence numbers untouched.
			result.events.push({ type: "turn/end", synthetic: true, data: {
				reason: { kind: "error", error: { code: stopCode, message: "Automatic continuation stopped: " + stopReason } },
			} });
		}
		return result;
	}
	function checkCurrent() {
		if (signal?.aborted) throw signal.reason ?? Object.assign(new Error("Turn aborted"), { code: "ABORTED" });
		if (!isCurrent()) throw Object.assign(new Error("Turn is no longer current"), { code: "ABORTED" });
	}
	try {
		while (maxSegments === 0 || segments < maxSegments) {
			checkCurrent();
			if (continuation.getRemainingTokens) {
				const remaining = await continuation.getRemainingTokens();
				checkCurrent();
				if (!Number.isSafeInteger(remaining) || remaining < 0) throw new TypeError("Invalid trusted output budget");
				if (remaining === 0) return aggregate("output-budget", "TURN_OUTPUT_LIMIT");
			}
			const next = segments === 0 ? await run(input) : await run(AUTO_CONTINUATION_INPUT, {
				outputContinuation: { terminalSeq: lastEnd(latest)?.seq },
			});
			segments++;
			if (next?.sessionId !== undefined && next.sessionId !== sessionId) throw Object.assign(new Error("Unexpected continuation session"), { name: "SdkProtocolError" });
			latest = next;
			for (const event of Array.isArray(latest?.events) ? latest.events : []) {
				const key = Number.isSafeInteger(event?.seq) ? event.type + ":" + event.seq : event;
				if (!eventKeys.has(key)) { eventKeys.add(key); events.push(event); }
			}
			checkCurrent();
			const safety = continuationSafety(latest);
			if (safety === "unsafe-tool") return aggregate("partial-tool-call", "OUTPUT_CONTINUATION_UNSAFE");
			if (safety === "unsafe-empty" || safety === "refusal") return aggregate(safety, "CONTINUATION_UNSAFE_RESULT");
			if (safety !== "continue") return aggregate(lastEnd(latest)?.data?.reason?.kind ?? "unknown");
			const body = telegramTurnOutputs(latest).map((output) => output.text).join("\n").trim();
			const fingerprint = body ? createHash("sha256").update(body).digest("hex") : undefined;
			if (!fingerprint || fingerprints.has(fingerprint)) noProgress++;
			else { fingerprints.add(fingerprint); noProgress = 0; }
			if (noProgress >= 2) return aggregate("no-progress", "CONTINUATION_NO_PROGRESS");
			if (maxSegments > 0 && segments >= maxSegments) return aggregate("segment-limit", "CONTINUATION_SEGMENT_LIMIT");
		}
	} catch (error) {
		// Preserve the original transport/ledger error classification and already
		// completed segments for the caller's error display. Never settle again.
		if (error && (typeof error === "object" || typeof error === "function") && segments > 0) {
			try { Object.defineProperty(error, "turnResult", { value: aggregate("failed"), configurable: true }); } catch {}
		}
		throw error;
	}
}

/** Forward live text and retain each completed formal output from the current turn. */
export async function runStreamedTurn({ harness, sessionId, input, onAssistantText, outputContinuation }) {
	let activeAttempt;
	let activeOutputId;
	let activeHasBody = false;
	let lastCompletedAttempt;
	const successfulAttempts = [];
	const outputAttempts = new Map();
	const publishedOutputs = new Set();
	const publish = (snapshot) => {
		if (typeof onAssistantText !== "function") return;
		try {
			const result = onAssistantText({ sessionId, ...snapshot });
			if (result?.then) void Promise.resolve(result).catch(() => {});
		} catch {}
	};
	const publishCommitted = (event, reconciledAttempt, reconciling = false) => {
		const output = telegramAssistantOutput(event);
		if (!output || publishedOutputs.has(output.outputId)) return;
		publishedOutputs.add(output.outputId);
		const attemptId = reconciling ? reconciledAttempt : activeAttempt || lastCompletedAttempt;
		if (attemptId) outputAttempts.set(output.outputId, attemptId);
		if (activeAttempt && !reconciling) { activeOutputId = output.outputId; activeHasBody = true; }
		if (attemptId === lastCompletedAttempt) lastCompletedAttempt = undefined;
		publish({ ...output, ...(attemptId ? { attemptId } : {}), phase: "commit" });
	};
	const onNotification = (notification) => {
		if (notification?.params?.sessionId !== sessionId) return;
		if (notification.method === "session.event") {
			const event = notification.params.event;
			publishCommitted(event);
			return;
		}
		if (notification.method !== "session.assistant-text" || typeof onAssistantText !== "function") return;
		const { attemptId, text, phase, committed, reasoning } = notification.params;
		if (typeof attemptId !== "string" || !attemptId || attemptId.length > 256 || typeof text !== "string" || text.length > 48000) return;
		if (phase === "start") {
			if (text !== "") return;
			activeAttempt = attemptId;
			activeOutputId = undefined;
			activeHasBody = false;
			lastCompletedAttempt = undefined;
		} else if (!["text", "end"].includes(phase) || attemptId !== activeAttempt) return;
		if (text.trim()) activeHasBody = true;
		publish({
			attemptId, text, phase,
			...(phase === "text" && !activeHasBody && typeof reasoning === "string" && reasoning.length <= 12000 ? { reasoning } : {}),
			...(phase === "end" ? { committed: committed === true, ...(activeOutputId ? { outputId: activeOutputId } : {}) } : {}),
		});
		if (phase === "end") {
			if (committed === true && (text.trim() || activeOutputId)) successfulAttempts.push(activeAttempt);
			lastCompletedAttempt = committed === true && !activeOutputId && text.trim() ? activeAttempt : undefined;
			activeAttempt = undefined; activeOutputId = undefined;
		}
	};
	const result = await runHarnessTurn({ harness, input, sessionId, onNotification, outputContinuation });
	// Reconcile missed notifications from the SDK's authoritative current-turn events.
	const outputs = telegramTurnOutputs(result);
	// Only align successful attempts when the complete ordered interval proves the mapping.
	const orderedAttempts = outputs.length === successfulAttempts.length
		&& outputs.every((output, index) => !outputAttempts.has(output.outputId) || outputAttempts.get(output.outputId) === successfulAttempts[index]);
	const reconciledAttempts = new Map(orderedAttempts ? outputs.map((output, index) => [output.outputId, successfulAttempts[index]]) : []);
	for (const event of result.events || []) publishCommitted(event, reconciledAttempts.get(telegramAssistantOutput(event)?.outputId), true);
	return result;
}
