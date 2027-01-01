import { reconcileCustomPromptPlugins } from "./dsh-custom-prompt-owner.js";
import { apply as managedCustomPromptApply } from "./dsh-prompt-custom.js";
import Schema from "@deepseek-ai/schemastery";
import { JsonRpcLineTransport } from "@deepseek-ai/dsh-sdk-protocol";
import { HarnessSdkJsonRpcServer } from "@deepseek-ai/dsh-sdk-jsonrpc-server";
import { isImageAdmissionError } from "@deepseek-ai/dsh-attachment";
import { brandString } from "@deepseek-ai/dsh-brand";
import { buildForkSeed, SessionLogOffset, SessionSeq } from "@deepseek-ai/dsh-session";
import { createTaskPriority } from "./task-priority.js";
import { createConversationMemory, conversationMemoryError } from "./conversation-memory.js";
import { waitForGoalQuiescence } from "./goal-wait.js";
import { createOutputContinuationGate } from "./output-continuation.js";

export const name = "telegram-stream-jsonrpc-server";
export const inject = ["agents", "sessions", "sessionPersistence", "workingDirectory"];
export const Config = Schema.object({
	maxTokensAsSuccess: Schema.boolean().default(false),
	minIntervalMs: Schema.number().min(50).max(5000).default(500),
	maxTextChars: Schema.number().min(2).max(48000).default(48000),
	maxUpdates: Schema.number().min(1).max(128).default(128),
});

const STREAM_METHOD = "session.assistant-text";
const MAX_BLOCKS = 64;
const MAX_SESSIONS = 16;
const MAX_REASONING_CHARS = 12000;
const FAST_REASONING_UPDATES = 32;
const LONG_REASONING_INTERVAL_MS = 5000;
const BODY_PREVIEW_WINDOW_MS = 60000;

function boundedInteger(value, fallback, minimum, maximum) {
	return Number.isSafeInteger(value) ? Math.min(maximum, Math.max(minimum, value)) : fallback;
}

function identifier(value) {
	return typeof value === "string" && value.length > 0 && value.length <= 256;
}

function prefix(text, limit) {
	let end = Math.min(text.length, limit);
	const previous = text.charCodeAt(end - 1);
	const next = text.charCodeAt(end);
	if (previous >= 0xD800 && previous <= 0xDBFF && next >= 0xDC00 && next <= 0xDFFF) end--;
	return text.slice(0, end);
}

function suffix(text, limit) {
	let start = Math.max(0, text.length - limit);
	const previous = text.charCodeAt(start - 1);
	const next = text.charCodeAt(start);
	if (previous >= 0xD800 && previous <= 0xDBFF && next >= 0xDC00 && next <= 0xDFFF) start++;
	return text.slice(start);
}

/** Transient, bounded previews. Durable assistant events remain the source for billing. */
export function createAssistantTextPublisher({
	notify,
	now = Date.now,
	setTimer = setTimeout,
	clearTimer = clearTimeout,
	minIntervalMs = 500,
	maxTextChars = 48000,
	maxUpdates = 128,
}) {
	const interval = boundedInteger(minIntervalMs, 500, 1, 5000);
	const limit = boundedInteger(maxTextChars, 48000, 2, 48000);
	const updateLimit = boundedInteger(maxUpdates, 128, 1, 128);
	// maxUpdates bounds sustained previews per minute, rather than ending live
	// previews permanently after the first 128 snapshots of a long tool turn.
	const bodyInterval = Math.max(interval, Math.ceil(BODY_PREVIEW_WINDOW_MS / updateLimit));
	const states = new Map();
	let closed = false;
	const cancelTimer = (state) => {
		if (state.timer !== undefined) clearTimer(state.timer);
		state.timer = undefined;
		state.timerKind = undefined;
	};
	const reasoningInterval = (state) => state.reasoningUpdates >= FAST_REASONING_UPDATES
		? Math.max(interval, LONG_REASONING_INTERVAL_MS) : interval;
	const publish = (sessionId, state, phase, committed) => {
		const liveReasoning = phase === "text" && !state.answerStarted && state.hasReasoning;
		if (liveReasoning) {
			state.lastReasoningAt = now();
		}
		state.lastPublished = state.text;
		state.lastReasoningPublished = state.reasoning;
		state.lastAt = now();
		try {
			const result = notify(STREAM_METHOD, {
				sessionId, attemptId: state.attemptId, text: state.text, phase,
				...(liveReasoning ? { reasoning: state.reasoning } : {}),
				...(phase === "end" ? { committed } : {}),
			});
			// Observers must never interrupt inference, including accidental async observers.
			if (result?.then) void Promise.resolve(result).catch(() => {});
		} catch {}
	};
	const pendingKind = (state) => {
		if (!state.answerStarted && state.reasoning !== state.lastReasoningPublished) return "reasoning";
		if (state.text !== state.lastPublished) return "text";
	};
	const flush = (sessionId, state) => {
		state.timer = undefined;
		state.timerKind = undefined;
		if (closed || states.get(sessionId) !== state || state.ended) return;
		const kind = pendingKind(state);
		if (!kind) return;
		if (kind === "text") {
			state.bodyPreviewPublished ||= state.answerStarted;
		}
		else state.reasoningUpdates++;
		publish(sessionId, state, "text");
	};
	const queue = (sessionId, state) => {
		const kind = pendingKind(state);
		if (!kind) return;
		// Forward the first body immediately; Telegram owns visible rate limits.
		// Pending reasoning was published before this queue call and stays ordered.
		if (kind === "text" && state.answerStarted && !state.bodyPreviewPublished) {
			cancelTimer(state);
			flush(sessionId, state);
			return;
		}
		if (state.timer !== undefined) {
			if (kind !== "text" || state.timerKind === "text") return;
			cancelTimer(state);
		}
		// Long reasoning continues at a lower rate, while answer text retains its normal cadence.
		const requiredInterval = kind === "reasoning" ? reasoningInterval(state)
			: state.bodyPreviewPublished ? bodyInterval : interval;
		// Starts and empty step endings must not postpone the reasoning clock.
		const lastAt = kind === "reasoning" ? state.lastReasoningAt ?? state.reasoningStartedAt : state.lastAt;
		const delay = Math.max(0, requiredInterval - (now() - lastAt));
		if (delay === 0) flush(sessionId, state);
		else {
			state.timerKind = kind;
			state.timer = setTimer(() => flush(sessionId, state), delay);
			state.timer?.unref?.();
		}
	};
	const body = (state) => {
		let text = "";
		for (const block of state.blocks.values()) {
			if (block.type !== "text") continue;
			const addition = prefix(block.text, limit - text.length);
			text += addition;
			if (text.length >= limit || addition.length < block.text.length || block.saturated) break;
		}
		return text;
	};
	const reasoningBody = (state) => {
		let text = "";
		for (const block of state.blocks.values()) {
			if (block.type === "reasoning") text = suffix(text + block.text, MAX_REASONING_CHARS);
		}
		return text;
	};
	const blockFor = (state, index, type) => {
		let block = state.blocks.get(index);
		if (!block && state.blocks.size < MAX_BLOCKS) {
			block = { type, text: "", saturated: false };
			state.blocks.set(index, block);
		}
		return block;
	};
	return {
		accept(sessionId, frame) {
			if (closed || !identifier(sessionId) || !identifier(frame?.attemptId) || !Number.isSafeInteger(frame.revision) || frame.revision < 1) return;
			let state = states.get(sessionId);
			if (state && frame.revision <= state.revision) return;
			if (frame.type === "start") {
				if (state?.attemptId === frame.attemptId || (!state && states.size >= MAX_SESSIONS)) return;
				if (state) cancelTimer(state);
				state = {
					attemptId: frame.attemptId, revision: frame.revision, blocks: new Map(),
					text: "", lastPublished: "", lastAt: now(), timer: undefined,
					reasoning: "", lastReasoningPublished: "", hasReasoning: false, answerStarted: false, bodyPreviewPublished: false,
					// Reasoning retains its lower long-turn rate across tool steps and retries.
					reasoningUpdates: state?.reasoningUpdates || 0,
					lastReasoningAt: state?.lastReasoningAt,
					reasoningStartedAt: state?.reasoningStartedAt ?? now(), ended: false,
				};
				states.set(sessionId, state);
				publish(sessionId, state, "start");
				return;
			}
			if (!state || state.ended || frame.attemptId !== state.attemptId) return;
			state.revision = frame.revision;
			if (frame.type === "end") {
				cancelTimer(state);
				const committed = frame.outcome?.kind === "committed" && frame.outcome.eventType === "assistant/message";
				// The host forwards reasoning only on text snapshots. Flush a short
				// successful tool step before its end, using the same cross-step clock.
				if (committed && !state.answerStarted && !state.text.trim() && state.hasReasoning
					&& state.reasoning.trim() && state.reasoning !== state.lastReasoningPublished
					&& (state.reasoningUpdates < FAST_REASONING_UPDATES
						|| state.lastReasoningAt === undefined || now() - state.lastReasoningAt >= reasoningInterval(state))) {
					state.reasoningUpdates++;
					publish(sessionId, state, "text");
				}
				state.ended = true;
				publish(sessionId, state, "end", committed);
				state.reasoning = "";
				state.blocks.clear();
				return;
			}
			if (frame.type !== "chunk") return;
			const chunk = frame.chunk;
			if (!Number.isSafeInteger(chunk?.index) || chunk.index < 0) return;
			if (chunk.type === "block-start") {
				blockFor(state, chunk.index, ["text", "reasoning"].includes(chunk.blockType) ? chunk.blockType : "hidden");
				return;
			}
			if (chunk.type === "text-delta" && typeof chunk.text === "string") {
				const block = blockFor(state, chunk.index, "text");
				if (!block || block.type !== "text") return;
				// Trim each block while accumulating; tool chunks never enter previews.
				if (!block.saturated) {
					const originalLength = block.text.length + chunk.text.length;
					block.text = prefix(block.text + prefix(chunk.text, limit), limit);
					block.saturated = originalLength > block.text.length;
				}
			} else if (chunk.type === "block-end" && chunk.block?.type === "text" && typeof chunk.block.text === "string") {
				const block = blockFor(state, chunk.index, "text");
				if (!block || block.type !== "text") return;
				// Canonical block text replaces the deltas; appending it would duplicate the body.
				block.text = prefix(chunk.block.text, limit);
				block.saturated = chunk.block.text.length > block.text.length;
			} else if (chunk.type === "reasoning-delta" && typeof chunk.text === "string") {
				if (state.answerStarted) return;
				const block = blockFor(state, chunk.index, "reasoning");
				if (!block || block.type !== "reasoning") return;
				block.text = suffix(block.text + suffix(chunk.text, MAX_REASONING_CHARS), MAX_REASONING_CHARS);
				state.hasReasoning = true;
			} else if (chunk.type === "block-end" && chunk.block?.type === "reasoning" && typeof chunk.block.text === "string") {
				if (state.answerStarted) return;
				const block = blockFor(state, chunk.index, "reasoning");
				if (!block || block.type !== "reasoning") return;
				block.text = suffix(chunk.block.text, MAX_REASONING_CHARS);
				state.hasReasoning = true;
			} else return;
			const nextText = body(state);
			// Preserve a pending reasoning preview before the first body snapshot
			// clears it, even when the model emits both within one cadence window.
			if (nextText.trim() && !state.answerStarted && state.reasoning.trim()
				&& state.reasoning !== state.lastReasoningPublished) {
				cancelTimer(state);
				state.reasoningUpdates++;
				publish(sessionId, state, "text");
			}
			state.text = nextText;
			if (state.text.trim()) {
				state.answerStarted = true;
				state.reasoning = "";
				for (const block of state.blocks.values()) if (block.type === "reasoning") block.text = "";
			} else if (!state.answerStarted) state.reasoning = reasoningBody(state);
			queue(sessionId, state);
		},
		remove(sessionId) {
			const state = states.get(sessionId);
			if (state) cancelTimer(state);
			states.delete(sessionId);
		},
		close() {
			closed = true;
			for (const state of states.values()) cancelTimer(state);
			states.clear();
		},
	};
}

/** Add independent inherited sessions and cooperative priority to the SDK server. */
export class PriorityHarnessSdkJsonRpcServer extends HarnessSdkJsonRpcServer {
	constructor(ctx, transport, options) {
		super(ctx, transport, options);
		this.priority = createTaskPriority();
		this.preparations = new Map();
		this.goalWaitAbort = new AbortController();
		this.outputContinuation = createOutputContinuationGate({ ctx });
		this.lastPriority = 0;
		this.conversationHome = options?.conversationHome ?? process.env.DSH_HOME;
		this.conversationMemory = options?.conversationMemory;
		this.disposers.push(
			ctx.on("agent/pre-step", async ({ agent, signal }, next) => {
				const decision = await next();
				const root = this.taskRoot(agent);
				if (root) await this.priority.wait(root.session.id, signal);
				return decision;
			}, { global: true }),
			ctx.on("agent/status", ({ agent, status }) => {
				const state = this.preparations.get(agent.session.id);
				if (!state || this.ctx.agents.get(agent.id) !== agent) return;
				state.running = status === "running";
				if (status === "idle" && state.prompted && !state.waits) {
					this.priority.finish(agent.session.id);
					void this.cleanupSession(agent.session.id).catch(() => {});
				}
			}, { global: true }),
			ctx.on("agent/disposed", ({ agent }) => {
				if (this.sessions.get(agent.session.id)?.handle.agent !== agent) return;
				this.priority.finish(agent.session.id);
			}, { global: true }),
		);
	}

	taskRoot(agent) {
		if (this.ctx.agents.get(agent?.id) !== agent) return;
		const agents = this.ctx.agents.list?.() ?? [];
		const visited = new Set();
		while (agent && !visited.has(agent)) {
			if (this.preparations.has(agent.session.id)) return agent;
			visited.add(agent);
			agent = agents.find((owner) => this.ctx.agents.isOwnedBy?.(agent.id, owner));
		}
	}

	async prepare(params) {
		if (!this.initialized) throw new Error("SDK server is not initialized");
		if (this.shuttingDown) throw new Error("SDK server is shutting down");
		const { sessionId, parentSessionId, priority } = params ?? {};
		if (!identifier(sessionId) || (parentSessionId !== undefined && (!identifier(parentSessionId) || parentSessionId === sessionId))) throw new TypeError("session/prepare requires valid distinct session ids");
		if (!Number.isSafeInteger(priority) || priority < 0) throw new TypeError("session/prepare priority must be a non-negative safe integer");
		let state = this.preparations.get(sessionId);
		if (state) {
			if (state.parentSessionId !== parentSessionId || state.priority !== priority) throw new Error("session/prepare cannot change an existing session");
		} else {
			if (this.sessions.has(sessionId)) throw new Error("session already exists outside priority scheduling");
			const parent = parentSessionId === undefined ? undefined : this.preparations.get(parentSessionId);
			if (parentSessionId !== undefined && !parent) throw new Error(`unknown parent session: ${parentSessionId}`);
			state = { parentSessionId, priority, parent, holds: 0, waits: 0, running: false, prompted: false, prompts: 0, released: false };
			if (parent) parent.holds++;
			this.preparations.set(sessionId, state);
			this.lastPriority = Math.max(this.lastPriority, priority);
			// Selection happens before asynchronous creation, including inherited parent setup.
			this.priority.select(sessionId, priority);
		}
		try {
			await this.getOrCreateSession(sessionId);
			for (const id of this.preparations.keys()) void this.cleanupSession(id).catch(() => {});
			return { sessionId };
		} catch (error) {
			this.priority.forget(sessionId);
			this.preparations.delete(sessionId);
			throw error;
		} finally {
			if (state.parent) {
				state.parent.holds--;
				state.parent = undefined;
				void this.cleanupSession(state.parentSessionId).catch(() => {});
			}
		}
	}

	async createSession(sessionId, resume = false) {
		await reconcileCustomPromptPlugins(this.ctx.get("loader"), managedCustomPromptApply);
		const state = this.preparations.get(sessionId);
		if (state?.resume || resume) {
			const rec = { handle: await this.ctx.agents.resume({
				resumeSessionId: brandString(sessionId),
				agentOptions: this.conversationAgentOptions(),
				// A restart restores context, but must never replay an interrupted user's task.
				setup: (_ctx, agent) => agent.inbox.clear(),
			}) };
			this.sessions.set(sessionId, rec);
			return rec;
		}
		let seed;
		let inheritedEventCount;
		if (state?.parentSessionId !== undefined) {
			const parent = await this.getOrCreateSession(state.parentSessionId);
			this.assertLiveAgent(parent, state.parentSessionId);
			const events = parent.handle.agent.session.snapshotEvents();
			inheritedEventCount = SessionLogOffset(events.length);
			seed = events.length ? buildForkSeed(events, SessionSeq(events.length - 1)) : [];
		}
		const rec = { handle: await this.ctx.agents.create({
			sessionId: brandString(sessionId),
			meta: { cwd: this.cwd, ...(seed === undefined ? {} : { isSeeded: true }) },
			...(seed === undefined ? {} : { seed, inheritedEventCount, setup: (_ctx, agent) => agent.inbox.clear() }),
			agentOptions: {
				provider: this.provider, model: this.model,
				...(this.reasoningEffort === undefined ? {} : { reasoningEffort: this.reasoningEffort }),
				...(this.maxTokens === undefined ? {} : { maxTokens: this.maxTokens }),
			},
		}) };
		this.sessions.set(sessionId, rec);
		return rec;
	}

	async resume(params) {
		// rc.5's public resume route must restore the exact persisted identity,
		// then enroll it in the existing scheduler before the first prompt.
		const result = await super.resume(params);
		this.preparations.set(params.sessionId, {
			priority: ++this.lastPriority, holds: 0, waits: 0,
			running: false, prompted: false, prompts: 0, released: false,
		});
		return result;
	}

	async wait(params) {
		const state = this.preparations.get(params?.sessionId);
		if (state) {
			state.waits = (state.waits ?? 0) + 1;
			if (state.prompted && !state.released) this.priority.select(params.sessionId, state.priority);
		}
		try {
			return await waitForGoalQuiescence({
				ctx: this.ctx, agent: this.sessions.get(params?.sessionId)?.handle.agent,
				waitForIdle: () => super.wait(params), signal: this.goalWaitAbort.signal,
			});
		}
		finally {
			if (state) {
				state.waits--;
				if (!state.waits && !state.running && state.prompted) this.priority.finish(params.sessionId);
				void this.cleanupSession(params.sessionId).catch(() => {});
			}
		}
	}

	async prompt(params) {
		const previousAgent = this.sessions.get(params?.sessionId)?.handle.agent;
		if (previousAgent) this.outputContinuation.invalidate(previousAgent);
		if (!this.preparations.has(params?.sessionId)) await this.prepare({ sessionId: params?.sessionId, priority: ++this.lastPriority });
		const state = this.preparations.get(params.sessionId);
		if (state.released) throw new Error("session was released");
		this.priority.select(params.sessionId, state.priority);
		state.prompted = true;
		state.prompts++;
		try { return await super.prompt(params); }
		catch (error) {
			// JSON-RPC drops string error codes; retain only the safe image-admission code.
			if (isImageAdmissionError(error)) throw new Error("TELEGRAM_IMAGE_INPUT:" + error.code);
			throw error;
		}
		finally {
			state.prompts--;
			void this.cleanupSession(params.sessionId).catch(() => {});
		}
	}

	async continueOutput(params) {
		if (!params || typeof params !== "object" || Array.isArray(params)
			|| Object.keys(params).sort().join(",") !== "sessionId,terminalSeq"
			|| !identifier(params.sessionId) || !Number.isSafeInteger(params.terminalSeq) || params.terminalSeq < 0) {
			throw new TypeError("session/continue-output requires only sessionId and a non-negative terminalSeq");
		}
		if (!this.initialized) throw new Error("SDK server is not initialized");
		if (this.shuttingDown) throw new Error("SDK server is shutting down");
		const rec = this.sessions.get(params.sessionId);
		const state = this.preparations.get(params.sessionId);
		if (!rec || !state) throw new Error(`unknown SDK session for output continuation: ${params.sessionId}`);
		if (state.released || state.cleanup) throw new Error("session was released");
		this.assertLiveAgent(rec, params.sessionId);
		this.priority.select(params.sessionId, state.priority);
		state.prompted = true;
		state.prompts++;
		try { return await this.outputContinuation.continue(rec.handle.agent, { terminalSeq: params.terminalSeq }); }
		finally {
			state.prompts--;
			if (!state.running && !state.waits) this.priority.finish(params.sessionId);
			void this.cleanupSession(params.sessionId).catch(() => {});
		}
	}

	async cleanupSession(sessionId) {
		const state = this.preparations.get(sessionId);
		const rec = this.sessions.get(sessionId);
		if (state?.conversation) return;
		if (!state || !rec || !state.released || state.running || state.prompts || state.holds || state.waits || this.priority.latestSessionId === sessionId) return;
		if (!state.cleanup) {
			state.cleanup = Promise.resolve().then(() => rec.handle.dispose()).then(() => {
				this.priority.forget(sessionId);
				if (this.sessions.get(sessionId) === rec) this.sessions.delete(sessionId);
				if (this.preparations.get(sessionId) === state) this.preparations.delete(sessionId);
			}, (error) => { state.cleanup = undefined; throw error; });
		}
		await state.cleanup;
	}

	async release(params) {
		if (!identifier(params?.sessionId)) throw new TypeError("session/release requires a session id");
		const agent = this.sessions.get(params.sessionId)?.handle.agent;
		if (agent) this.outputContinuation.invalidate(agent);
		const state = this.preparations.get(params.sessionId);
		if (!state) return {};
		if (state.conversation) await this.flushConversation(params.sessionId);
		state.released = true;
		if (!state.running && !state.waits) this.priority.finish(params.sessionId);
		await this.cleanupSession(params.sessionId);
		return {};
	}

	conversationAgentOptions() {
		return {
			provider: this.provider, model: this.model,
			...(this.reasoningEffort === undefined ? {} : { reasoningEffort: this.reasoningEffort }),
			...(this.maxTokens === undefined ? {} : { maxTokens: this.maxTokens }),
		};
	}

	async flushConversation(sessionId) {
		try {
			const rec = this.sessions.get(sessionId);
			this.assertLiveAgent(rec, sessionId);
			await this.ctx.sessions.flush(rec.handle.agent.session);
		} catch (error) { throw conversationMemoryError("session-flush", error); }
	}

	async prepareConversation(params) {
		if (!this.initialized || this.shuttingDown) throw conversationMemoryError();
		if (!/^tg-[a-f0-9]{32}$/.test(params?.sessionId) || !Number.isSafeInteger(params?.priority) || params.priority < 0) {
			throw new TypeError("session/conversation-prepare requires a Telegram session id and non-negative priority");
		}
		if (this.preparingConversation) throw new Error("CONVERSATION_BUSY: previous request has not finished");
		this.preparingConversation = true;
		try {
			if (this.conversationSessionId) {
				const sessionId = this.conversationSessionId;
				const state = this.preparations.get(sessionId);
				if (!state || state.running || state.prompts || state.waits || !state.released) throw new Error("CONVERSATION_BUSY: previous request has not finished");
				this.assertLiveAgent(this.sessions.get(sessionId), sessionId);
				this.priority.forget(sessionId);
				state.priority = params.priority;
				state.released = false;
				this.priority.select(sessionId, params.priority);
				return { sessionId, restored: false };
			}
			this.conversationMemory ??= createConversationMemory({
				home: this.conversationHome, cwd: this.cwd, persistence: this.ctx.get("sessionPersistence"),
			});
			const previous = await this.conversationMemory.load();
			const sessionId = previous ?? params.sessionId;
			if (this.preparations.has(sessionId) || this.sessions.has(sessionId)) throw conversationMemoryError();
			const state = { conversation: true, resume: previous !== undefined, priority: params.priority,
				holds: 0, waits: 0, running: false, prompted: false, prompts: 0, released: false };
			this.preparations.set(sessionId, state);
			this.priority.select(sessionId, params.priority);
			let stage = previous === undefined ? "session-create" : "session-resume";
			try {
				await this.getOrCreateSession(sessionId);
				stage = "session-flush";
				await this.flushConversation(sessionId);
				stage = "checkpoint-save";
				await this.conversationMemory.save(sessionId);
				this.conversationSessionId = sessionId;
				return { sessionId, restored: previous !== undefined };
			} catch (error) {
				const rec = this.sessions.get(sessionId);
				await rec?.handle.dispose().catch(() => {});
				this.sessions.delete(sessionId);
				this.preparations.delete(sessionId);
				this.priority.forget(sessionId);
				const failure = conversationMemoryError(stage, error);
				throw failure.memoryStage !== "storage-full" && error?.code === "CONVERSATION_MEMORY_UNAVAILABLE" ? error : failure;
			}
		} finally { this.preparingConversation = false; }
	}

	shutdown() {
		this.outputContinuation.dispose();
		this.goalWaitAbort.abort(new Error("SDK server is shutting down"));
		this.priority.close();
		return super.shutdown();
	}

	handleRequest(method, params) {
		if (method === "session/continue-output") return this.continueOutput(params);
		if (method === "session/cancel") {
			const agent = this.sessions.get(params?.sessionId)?.handle.agent;
			if (agent) this.outputContinuation.invalidate(agent);
		}
		if (method === "session/conversation-prepare") return this.prepareConversation(params);
		if (method === "session/prepare") return this.prepare(params);
		if (method === "session/release") return this.release(params);
		return super.handleRequest(method, params);
	}
}

/** Own the same stdio/shutdown lifecycle as the SDK plugin, adding transient previews. */
export function apply(ctx, config = {}) {
	const input = config.input ?? process.stdin;
	const output = config.output ?? process.stdout;
	const exit = config.exit ?? ((code) => process.exit(code));
	const rootFiber = ctx.root.fiber;
	const transport = new JsonRpcLineTransport(input, output);
	const server = new PriorityHarnessSdkJsonRpcServer(ctx, transport, { maxTokensAsSuccess: config.maxTokensAsSuccess });
	const publisher = createAssistantTextPublisher({
		notify: (method, params) => transport.notify(method, params),
		minIntervalMs: config.minIntervalMs, maxTextChars: config.maxTextChars, maxUpdates: config.maxUpdates,
		now: config.now, setTimer: config.setTimer, clearTimer: config.clearTimer,
	});
	const roots = new Set();
	const listeners = [
		ctx.on("agent/assistant-stream", ({ agent, frame }) => {
			const sessionId = agent?.session?.id;
			if (!roots.has(sessionId) || agent.session.header?.parentSession !== undefined || ctx.agents.get(agent.id) !== agent) return;
			publisher.accept(sessionId, frame);
		}, { global: true }),
		ctx.on("agent/status", ({ agent, status }) => {
			if (status !== "idle" || server.preparations.get(agent.session.id)?.waits) return;
			roots.delete(agent.session.id);
			publisher.remove(agent.session.id);
		}, { global: true }),
		ctx.on("agent/disposed", ({ agent }) => {
			roots.delete(agent.session.id);
			publisher.remove(agent.session.id);
		}, { global: true }),
	];
	let previewsClosed = false;
	const closePreviews = () => {
		if (previewsClosed) return;
		previewsClosed = true;
		publisher.close();
		roots.clear();
		for (const dispose of listeners.splice(0)) {
			try { dispose(); } catch {}
		}
	};
	let exitTask;
	const disposeAndExit = () => {
		exitTask ??= (async () => {
			await Promise.allSettled([Promise.resolve().then(() => transport.flush())]);
			await Promise.allSettled([Promise.resolve().then(() => rootFiber.dispose())]);
			exit(0);
		})();
		return exitTask;
	};
	transport.onRequest(async (method, params) => {
		if (method === "initialize") {
			await ctx.get("loader")?.await();
			await reconcileCustomPromptPlugins(ctx.get("loader"), managedCustomPromptApply);
		}
		const admitted = ["session/prompt", "session/continue-output", "session/wait"].includes(method) && !previewsClosed && identifier(params?.sessionId) && (roots.has(params.sessionId) || roots.size < MAX_SESSIONS);
		if (admitted) roots.add(params.sessionId);
		if (method === "shutdown") closePreviews();
		let result;
		try { result = await server.handleRequest(method, params); }
		catch (error) {
			if (admitted) { roots.delete(params.sessionId); publisher.remove(params.sessionId); }
			throw error;
		}
		if (method === "session/wait" && !server.preparations.get(params?.sessionId)?.waits) {
			roots.delete(params.sessionId);
			publisher.remove(params.sessionId);
		}
		if (method === "shutdown") setImmediate(disposeAndExit);
		return result;
	});
	ctx.effect(() => {
		transport.start();
		return async () => {
			closePreviews();
			try { await server.shutdown(); }
			finally { transport.close(); }
		};
	}, "telegram-jsonrpc.serve");
}
