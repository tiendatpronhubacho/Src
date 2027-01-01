import { runHarnessTurn } from "./harness-turn.js";
import { extractTurnUsage } from "./turn-usage.js";
import { domesticTargetError, domesticTargetEvent, domesticTargetResult } from "./target-input.js";
import { selfTargetProbeError, selfTargetProbeEvent, selfTargetProbeResult } from "./self-target-guard.js";
import { telegramAssistantOutput, telegramTurnOutputs } from "./core.js";

import { createToolProgress } from "./tool-progress.js";

const BILLING_EVENTS = new Set(["assistant/message", "assistant/attempt", "turn/start", "turn/end"]);

/** Keep already reported usage billable even when the SDK cannot finish observing a turn. */
export async function runBilledTurn({ harness, sessionId, input, ledger, userId, admin = false, onAssistantText, onTargetPolicyStop, onSelfTargetProbe, settleUsage = true, outputContinuation }) {
	const observed = [];
	let policyStop;
	const stopForTarget = () => {
		if (policyStop) return;
		policyStop = domesticTargetError();
		try { Promise.resolve(onTargetPolicyStop?.()).catch(() => {}); } catch {}
	};
	const stopForSelfProbe = () => {
		if (policyStop?.code === "SELF_TARGET_PROBE") return;
		policyStop = selfTargetProbeError();
		try { Promise.resolve(onSelfTargetProbe?.()).catch(() => {}); } catch {}
	};
	let activeAttempt;
	let activeOutputId;
	let activeHasBody = false;
	let lastCompletedAttempt;
	const successfulAttempts = [];
	const outputAttempts = new Map();
	const publishedOutputs = new Set();
	const publish = (snapshot) => {
		if (policyStop || typeof onAssistantText !== "function") return;
		try {
			const result = onAssistantText({ sessionId, ...snapshot });
			if (result?.then) void Promise.resolve(result).catch(() => {});
		} catch {}
	};
	const publishCommitted = (event, reconciledAttempt, reconciling = false) => {
		if (policyStop) return;
		const output = telegramAssistantOutput(event);
		if (!output || publishedOutputs.has(output.outputId)) return;
		publishedOutputs.add(output.outputId);
		const attemptId = reconciling ? reconciledAttempt : activeAttempt || lastCompletedAttempt;
		if (attemptId) outputAttempts.set(output.outputId, attemptId);
		if (activeAttempt && !reconciling) { activeOutputId = output.outputId; activeHasBody = true; }
		if (attemptId === lastCompletedAttempt) lastCompletedAttempt = undefined;
		publish({ ...output, ...(attemptId ? { attemptId } : {}), phase: "commit" });
	};
	const progress = createToolProgress((value) => publish({ phase: "progress", text: "", progress: value }));
	const onNotification = (notification) => {
		if (notification?.params?.sessionId !== sessionId) return;
		if (notification.method === "session.event") {
			const event = notification.params.event;
			if (selfTargetProbeEvent(event)) stopForSelfProbe();
			else if (domesticTargetEvent(event)) stopForTarget();
			progress.event(event);
			if (BILLING_EVENTS.has(event?.type)) observed.push(event);
			publishCommitted(event);
			return;
		}
		if (notification.method !== "session.assistant-text" || typeof onAssistantText !== "function") return;
		const { attemptId, text, phase, committed, reasoning } = notification.params;
		if (typeof attemptId !== "string" || !attemptId || attemptId.length > 256 || typeof text !== "string" || text.length > 48000) return;
		if (phase === "start") {
			if (text !== "") return;
			progress.model();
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
	async function settle(result, complete = true) {
		// 容器运行时的用量事件不可信；执行模式由宿主代理独立结算真实上游用量。
		if (!settleUsage) return;
		const usage = extractTurnUsage(result, { complete });
		if (usage.missingUsage) {
			await ledger.recordUsage(userId, usage.reportedTokens ?? 0, { admin, incomplete: true });
		} else if (usage.attempts > 0) {
			await ledger.recordUsage(userId, usage.upstreamTokens, { admin });
		}
	}
	let result;
	try {
		result = await runHarnessTurn({ harness, input, sessionId, onNotification, outputContinuation });
	} catch (error) {
		if (observed.length) await settle({ events: observed }, false);
		throw policyStop || error;
	}
	if (selfTargetProbeResult(result)) stopForSelfProbe();
	else if (domesticTargetResult(result)) stopForTarget();
	if (policyStop) {
		// Keep genuine reported usage; never retry or deliver the blocked turn.
		await settle(result);
		throw policyStop;
	}
	// Reconcile missed notifications from the SDK's authoritative current-turn events.
	const outputs = telegramTurnOutputs(result);
	// Only align successful attempts when the complete ordered interval proves the mapping.
	const orderedAttempts = outputs.length === successfulAttempts.length
		&& outputs.every((output, index) => !outputAttempts.has(output.outputId) || outputAttempts.get(output.outputId) === successfulAttempts[index]);
	const reconciledAttempts = new Map(orderedAttempts ? outputs.map((output, index) => [output.outputId, successfulAttempts[index]]) : []);
	for (const event of result.events || []) publishCommitted(event, reconciledAttempts.get(telegramAssistantOutput(event)?.outputId), true);
	// Ledger failures occur outside the SDK catch, so a failed write cannot settle twice.
	await settle(result);
	return result;
}
