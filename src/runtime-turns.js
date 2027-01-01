export function createRuntimeTurns({ beginTurn, endTurn }) {
	if (typeof beginTurn !== "function" || typeof endTurn !== "function") throw new TypeError("Turn callbacks are required");
	const states = new WeakMap();

	function end(state, options = state.endOptions ?? { drain: true }) {
		if (state.ending) return state.ending;
		state.endOptions = options;
		state.endFailed = false;
		state.ending = Promise.resolve().then(() => endTurn(state.scopeId, options)).then(() => {
			state.ending = null;
		}, (error) => {
			state.ending = null;
			state.endFailed = true;
			throw error;
		});
		return state.ending;
	}

	async function acquire(runtime, selection, route) {
		const scopeId = runtime.scopeId;
		if (!scopeId) {
			const done = Promise.resolve();
			return () => done;
		}
		let state = states.get(runtime);
		if (!state || state.scopeId !== scopeId) {
			state = { scopeId, cycle: null, ending: null, endFailed: false };
			states.set(runtime, state);
		}
		while (state.ending || state.endFailed) await (state.ending ?? end(state));
		let cycle = state.cycle;
		if (!cycle) {
			cycle = { references: 0, beginning: null, drain: true };
			state.cycle = cycle;
			cycle.beginning = Promise.resolve().then(() => beginTurn(scopeId, selection, route)).catch((error) => {
				if (state.cycle === cycle) state.cycle = null;
				throw error;
			});
		}
		// Pending acquires hold a reference before the shared begin callback settles.
		cycle.references++;
		try { await cycle.beginning; }
		catch (error) { cycle.references--; throw error; }
		let released;
		return ({ drain = true } = {}) => {
			if (released) return released;
			if (typeof drain !== "boolean") throw new TypeError("Drain must be a boolean");
			if (!drain) cycle.drain = false;
			cycle.references--;
			if (cycle.references > 0) released = Promise.resolve();
			else {
				if (state.cycle === cycle) state.cycle = null;
				released = end(state, { drain: cycle.drain });
			}
			return released;
		};
	}

	return { acquire };
}
