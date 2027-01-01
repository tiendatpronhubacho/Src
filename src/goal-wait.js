/** Keep the host turn open while the native same-session goal driver owns work. */
export async function waitForGoalQuiescence({ ctx, agent, waitForIdle, signal }) {
	const goals = ctx.get("goals");
	if (!agent || !goals) return waitForIdle();
	let version = 0;
	let wake;
	let rejectFailure;
	const failure = new Promise((_resolve, reject) => { rejectFailure = reject; });
	// A lifecycle failure may arrive before the first race is installed.
	void failure.catch(() => {});
	const changed = () => { version++; wake?.(); wake = undefined; };
	const disposed = () => {
		rejectFailure(new Error(`session agent was disposed outside the server: ${agent.session.id}`));
		changed();
	};
	const aborted = () => {
		rejectFailure(signal.reason ?? new Error("SDK goal wait was aborted"));
		changed();
	};
	const listeners = [
		ctx.on("agent/status", (event) => { if (event.agent === agent) changed(); }, { global: true }),
		ctx.on("agent/error", (event) => { if (event.agent === agent) changed(); }, { global: true }),
		ctx.on("agent/disposed", (event) => { if (event.agent === agent) disposed(); }, { global: true }),
		ctx.on("goal/changed", (event) => { if (event.agent === agent) changed(); }, { global: true }),
		ctx.on("goal/activation-changed", (event) => { if (event.sessionId === agent.session.id) changed(); }, { global: true }),
	];
	signal?.addEventListener("abort", aborted, { once: true });
	try {
		while (true) {
			signal?.throwIfAborted();
			const result = await Promise.race([waitForIdle(), failure]);
			signal?.throwIfAborted();
			if (ctx.agents.get(agent.id) !== agent) throw new Error(`session agent was disposed outside the server: ${agent.session.id}`);
			const observed = version;
			const goal = goals.get(agent);
			// The native wait joins root/children, but not the goal driver's async
			// history checkpoint before it queues the next round.
			if (agent.status !== "idle") continue;
			if (goal?.phase !== "active" || goal.activation !== "armed") return result;
			await Promise.race([
				new Promise((resolve) => {
					wake = resolve;
					if (version !== observed) { wake = undefined; resolve(); }
				}),
				failure,
			]);
		}
	} finally {
		wake = undefined;
		signal?.removeEventListener("abort", aborted);
		for (const dispose of listeners) dispose();
	}
}
