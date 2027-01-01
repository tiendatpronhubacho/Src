function failure(code) {
	return Object.assign(new Error(code), { code });
}

/** Capacities are host-owned metadata, never inferred from private prompt text. */
export function validateModelCapacity(value) {
	if (value === undefined) return undefined;
	if (!value || typeof value !== "object" || Array.isArray(value)
		|| Object.keys(value).some((key) => !["contextWindow", "maxTokens", "inputReserveTokens"].includes(key))
		|| !Number.isSafeInteger(value.contextWindow) || value.contextWindow < 2
		|| !Number.isSafeInteger(value.maxTokens) || value.maxTokens < 1 || value.maxTokens >= value.contextWindow
		|| (value.inputReserveTokens !== undefined && (!Number.isSafeInteger(value.inputReserveTokens) || value.inputReserveTokens < 0))) {
		throw failure("INVALID_MODEL_CAPACITY");
	}
	return Object.freeze({ contextWindow: value.contextWindow, maxTokens: value.maxTokens,
		...(value.inputReserveTokens === undefined ? {} : { inputReserveTokens: value.inputReserveTokens }) });
}

/** Idle preparation changes only options. Durable request records require an open turn. */
export function syncAgentModelCapacity(agent, capacity, { provider, model }) {
	if (!capacity || !agent) return;
	if (agent.status === "running" || (agent.phase && agent.phase.kind !== "idle")) throw failure("MODEL_CAPACITY_BUSY");
	const header = agent.session.requestHeader();
	if (header && (header.config?.provider !== provider || header.config?.model !== model)) {
		throw failure("MODEL_CAPACITY_ROUTE_MISMATCH");
	}
	agent.options = { ...agent.options, maxTokens: capacity.maxTokens };
}

/** Run before native pre-step compaction, after the native loop has opened its real turn. */
export function syncAgentModelCapacityHeader(agent, capacity, { provider, model }, turn) {
	if (!capacity || !agent) return;
	if (agent.phase?.kind !== "running" || !Number.isSafeInteger(turn) || turn < 1 || agent.phase.turn !== turn) {
		throw failure("MODEL_CAPACITY_TURN_REQUIRED");
	}
	const header = agent.session.requestHeader();
	if (header && (header.config?.provider !== provider || header.config?.model !== model)) {
		throw failure("MODEL_CAPACITY_ROUTE_MISMATCH");
	}
	if (header && (header.config.maxTokens !== capacity.maxTokens || header.adapterDefaults?.maxTokens === true)) {
		const { adapterDefaults, ...rest } = header;
		const nextDefaults = { ...adapterDefaults };
		delete nextDefaults.maxTokens;
		agent.session.append("request/header", { reason: "change", header: {
			...rest, config: { ...header.config, maxTokens: capacity.maxTokens },
			...(Object.keys(nextDefaults).length ? { adapterDefaults: nextDefaults } : {}),
		} });
	}
	agent.options = { ...agent.options, maxTokens: capacity.maxTokens };
}

/** Use the adapter's supported volatile configuration path, without writing loader trees. */
export function createRuntimeModelCapacity({ ctx, route, assertIdle }) {
	let current;
	const metadataMatches = (info, capacity) => info?.context?.contextWindow === capacity.contextWindow
		&& info?.defaultMaxTokens === capacity.maxTokens;
	return {
		get current() { return current; },
		async update(value) {
			const capacity = validateModelCapacity(value);
			if (capacity === undefined) return undefined;
			assertIdle();
			const { provider, model } = route();
			if (provider !== "telegram-openai" || typeof model !== "string" || !model) throw failure("MODEL_CAPACITY_ROUTE_MISMATCH");
			const loader = ctx.get("loader"), llm = ctx.get("llm");
			const entries = loader?.entries ? [...loader.entries()] : [];
			const candidates = entries.filter((entry) => entry.options?.id === "llm-pi-ai"
				&& entry.moduleNamespace?.name === "llm-pi-ai" && !entry.disabled && entry.fiber);
			if (candidates.length !== 1 || typeof llm?.resolveModelInfo !== "function") throw failure("MODEL_CAPACITY_ADAPTER_UNAVAILABLE");
			const entry = candidates[0], fiber = entry.fiber;
			// Entry.update may restart ordinary plugins. Only the proven volatile-only path is allowed.
			if (!fiber.uid || fiber.state !== 2 || Object.getPrototypeOf(entry.ctx) !== entry.parent?.ctx
				|| typeof fiber.config?.providers?.get !== "function" || typeof entry.update !== "function") {
				throw failure("MODEL_CAPACITY_ADAPTER_NOT_READY");
			}
			const providers = fiber.config.providers.get();
			const models = providers?.[provider]?.models;
			const index = Array.isArray(models) ? models.findIndex((item) => item.id === model) : -1;
			if (index < 0 || models.filter((item) => item.id === model).length !== 1) throw failure("MODEL_CAPACITY_MODEL_UNAVAILABLE");
			const previousModel = models[index];
			if (previousModel.contextWindow === capacity.contextWindow && previousModel.maxTokens === capacity.maxTokens
				&& metadataMatches(await llm.resolveModelInfo(provider, model), capacity)) {
				current = capacity;
				return capacity;
			}
			const previousConfig = entry.options.config;
			const nextProviders = structuredClone(providers);
			nextProviders[provider].models[index] = { ...nextProviders[provider].models[index],
				contextWindow: capacity.contextWindow, maxTokens: capacity.maxTokens };
			try {
				await entry.update({ config: { ...previousConfig, providers: nextProviders } });
				if (entry.fiber !== fiber || fiber.state !== 2
					|| !metadataMatches(await llm.resolveModelInfo(provider, model), capacity)) {
					throw failure("MODEL_CAPACITY_UPDATE_REJECTED");
				}
				current = capacity;
				return capacity;
			} catch {
				try {
					await entry.update({ config: previousConfig });
					const restored = await llm.resolveModelInfo(provider, model);
					if (entry.fiber !== fiber || fiber.state !== 2
						|| !metadataMatches(restored, previousModel)) throw failure("MODEL_CAPACITY_ROLLBACK_FAILED");
				} catch { throw failure("MODEL_CAPACITY_ROLLBACK_FAILED"); }
				throw failure("MODEL_CAPACITY_UPDATE_REJECTED");
			}
		},
	};
}
