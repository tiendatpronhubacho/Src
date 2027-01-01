import { createUserMessage } from "@deepseek-ai/dsh-llm";

// A host continuation is never a new human request or a native goal round.
export const OUTPUT_CONTINUATION_INPUT = "Continue only the unfinished answer from exactly where it was cut off. Do not repeat previous text, restart the task, or repeat completed tool calls. Keep the original request and all primary system instructions (language, persona, and formatting). If the answer is already complete, finish without adding more.";

function unavailable() {
	return Object.assign(new Error("The exact output cutoff is no longer eligible for continuation"), { code: "OUTPUT_CONTINUATION_UNAVAILABLE" });
}

function goalIdentity(goal) {
	return goal === undefined ? undefined : { id: goal.id, revision: goal.revision, roundsStarted: goal.roundsStarted };
}

function sameGoal(goal, expected) {
	return goal === undefined ? expected === undefined : expected !== undefined
		&& goal.id === expected.id && goal.revision === expected.revision && goal.roundsStarted === expected.roundsStarted;
}

/** One-use authority to continue one observed native output cutoff. */
export function createOutputContinuationGate({ ctx }) {
	const tickets = new Map();
	let disposed = false;
	const invalidate = (agent) => { tickets.delete(agent); };
	const goalService = () => ctx.get("goals");
	const listeners = [
		ctx.on("session/event", (session, event) => {
			const agent = ctx.agents.get(session.id);
			if (!agent || agent.session !== session) return;
			if (event.type === "turn/end") {
				invalidate(agent);
				if (event.data?.reason?.kind !== "max-tokens" || !Number.isSafeInteger(event.seq) || event.seq < 0) return;
				try {
					const goal = goalService()?.get(agent);
					if (goal !== undefined && goal.phase !== "active") return;
					tickets.set(agent, { terminalSeq: event.seq, goal: goalIdentity(goal) });
				} catch { /* Failed goal projection cannot grant continuation. */ }
			} else if (event.type === "turn/start" || event.type === "user/message"
				|| event.type === "goal/change" || event.type === "session/start") invalidate(agent);
		}, { global: true }),
		ctx.on("agent/inbox/inserted", ({ agent }) => invalidate(agent), { global: true }),
		ctx.on("agent/status", ({ agent, status }) => { if (status === "running") invalidate(agent); }, { global: true }),
		ctx.on("agent/error", ({ agent }) => invalidate(agent), { global: true }),
		ctx.on("agent/disposed", ({ agent }) => invalidate(agent), { global: true }),
		ctx.on("goal/changed", ({ agent }) => invalidate(agent), { global: true }),
		ctx.on("goal/activation-changed", ({ sessionId, goal }) => {
			// The native max-tokens handler itself disarms this goal. Any later
			// arming edge supersedes that exact cutoff's one-use authority.
			if (goal?.activation !== "armed") return;
			for (const agent of tickets.keys()) if (agent.session.id === sessionId) invalidate(agent);
		}, { global: true }),
	];

	return {
		invalidate,
		continue(agent, { terminalSeq } = {}) {
			const ticket = tickets.get(agent);
			if (disposed || !agent || ctx.agents.get(agent.id) !== agent || agent.status !== "idle"
				|| !ticket || !Number.isSafeInteger(terminalSeq) || terminalSeq !== ticket.terminalSeq) throw unavailable();
			const events = agent.session.snapshotEvents();
			const terminal = events.at(-1);
			if (terminal?.seq !== terminalSeq || terminal.type !== "turn/end" || terminal.data?.reason?.kind !== "max-tokens") {
				invalidate(agent);
				throw unavailable();
			}
			const goals = goalService();
			const goal = goals?.get(agent);
			if (!sameGoal(goal, ticket.goal) || goal !== undefined && (goal.phase !== "active" || goal.activation !== "disarmed"
				|| !Number.isSafeInteger(goal.roundsStarted) || !Number.isSafeInteger(goal.maxGoalRounds)
				|| goal.roundsStarted >= goal.maxGoalRounds)) {
				invalidate(agent);
				throw unavailable();
			}
			// Consume first. Neither event reentrancy nor a retry can queue twice.
			invalidate(agent);
			const message = createUserMessage({
				content: [{ type: "text", text: OUTPUT_CONTINUATION_INPUT }],
				source: { kind: "telegram-output-continuation" },
			});
			// Maintenance reserves the driver before insertion. A normal followup
			// can synchronously claim its message before resume throws, at which
			// point inbox.remove cannot revoke it. Here followup only latches a
			// wake, so failure can still remove the unclaimed automatic message.
			return agent.runMaintenance((signal) => {
				try {
					signal.throwIfAborted();
					agent.followup(message);
					signal.throwIfAborted();
					// The insertion synchronously publishes competing input before
					// resume; the native goal driver cannot overtake this output.
					if (goal !== undefined) goals.resume(agent, { id: goal.id, revision: goal.revision });
				} catch (error) {
					try { agent.inbox.remove(message.id); } catch {}
					throw error;
				}
			}).then(() => ({ messageId: message.id }));
		},
		dispose() {
			if (disposed) return;
			disposed = true;
			tickets.clear();
			for (const dispose of listeners) dispose();
		},
	};
}
