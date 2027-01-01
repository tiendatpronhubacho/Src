import { entityRejection, formatTelegramReply } from "./telegram-format.js";
import { graphemeTail } from "./grapheme-tail.js";
import { getChatEditFloodRemainingMs, getChatSendFloodRemainingMs, observeTelegram429 } from "./telegram-chat-flood.js";

const GENERATING = "⏳ 生成中…";
const THINKING = "思考中...\n";
const DEFAULT_INTERVAL_MS = 1500;
const FINAL_EDIT_429_FALLBACK_THRESHOLD_MS = 15_000;
const MAX_TRACKED_CHAT_STATES = 4096;
const chatEditStates = new Map();

function sharedChatEditState(chatId) {
	if (chatId === undefined || chatId === null) return { editBlockedUntil: 0 };
	const key = String(chatId);
	let state = chatEditStates.get(key);
	if (state) {
		chatEditStates.delete(key);
		chatEditStates.set(key, state);
		return state;
	}
	state = { editBlockedUntil: 0 };
	chatEditStates.set(key, state);
	while (chatEditStates.size > MAX_TRACKED_CHAT_STATES) {
		chatEditStates.delete(chatEditStates.keys().next().value);
	}
	return state;
}

function reasoningPreview(source, maxChars, heading = THINKING) {
	const label = maxChars >= heading.length ? heading : "";
	const limit = maxChars - label.length;
	const tail = graphemeTail(source, limit);
	return { text: label + tail || GENERATING.slice(0, maxChars), entities: [] };
}

function retryAfter(error) {
	const seconds = Number(error?.response?.parameters?.retry_after);
	return error?.response?.error_code === 429 && Number.isFinite(seconds) && seconds > 0 ? Math.ceil(seconds * 1000) : 0;
}

function transientEditFailure(error) {
	const codes = ["TELEGRAM_REQUEST_TIMEOUT", "ECONNRESET", "ECONNREFUSED", "ETIMEDOUT", "EAI_AGAIN", "EPIPE",
		"UND_ERR_CONNECT_TIMEOUT", "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT", "UND_ERR_SOCKET"];
	const status = error?.response?.error_code;
	return codes.includes(error?.code) || codes.includes(error?.cause?.code)
		|| Number.isInteger(status) && status >= 500 && status <= 599;
}

/** Each committed assistant output owns its messages; later attempts only edit their own preview. */
export function createTelegramStreamDisplay(ctx, status, options = {}) {
	const isCurrent = options.isCurrent || (() => true);
	const sanitizeOutput = options.sanitizeOutput || ((text) => text);
	if (typeof sanitizeOutput !== "function") throw new TypeError("Invalid output sanitizer");
	const isForeground = options.isForeground || (() => true);
	const waitForTurn = options.waitForTurn;
	const stopButtonMarkup = options.stopButtonMarkup || null;
	const maxChars = options.maxChars || 3800;
	const intervalMs = options.intervalMs ?? DEFAULT_INTERVAL_MS;
	const bodyIntervalMs = options.bodyIntervalMs ?? intervalMs;
	const reasoningIntervalMs = options.reasoningIntervalMs ?? intervalMs;
	// Default false: once real body text arrives, render body immediately instead of
	// blocking +220-450ms behind a throwaway "思考中..." flash edit.
	const flushReasoningBeforeBody = options.flushReasoningBeforeBody === true;
	const heartbeatMs = options.heartbeatMs ?? 8_000;
	const longTaskHeartbeatMs = options.longTaskHeartbeatMs ?? 7_000;
	const longTaskElapsedMs = options.longTaskElapsedMs ?? 180_000;
	const longTaskEditThreshold = options.longTaskEditThreshold ?? 30;
	const useSharedFlood = !options.now;
	const now = options.now || Date.now;
	const chatEditState = options.chatEditState
		|| (options.now ? { editBlockedUntil: 0 } : sharedChatEditState(ctx?.chat?.id));
	const setTimer = options.setTimer || setTimeout;
	const clearTimer = options.clearTimer || clearTimeout;
	const sleep = options.sleep || ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
	const attempts = new Map();
	const outputs = new Map();
	const completed = [];
	const retired = new Set();
	const removals = new Map();
	let current = makeGroup(undefined, status ? [{ id: status.message_id, hasStopButton: Boolean(options.initialHasStopButton) }] : []);
	let progressTransitionPending = false;
	let lastProgressStageRenderAt = -Infinity;
	let stopped = false;
	let canceled = false;
	let timer;
	let timerDueAt = Infinity;
	let heartbeatTimer;
	let active = Promise.resolve();
	let rendering = false;
	let lastRenderAt = -Infinity;
	let nextAt = 0;
	let backoffUntil = 0;
	let previewDeferUntil = 0;
	let firstBodyDeferUntil = 0;
	let firstBodyRequested = false;
	let firstBodyPending = false;
	let firstBodyRendered = false;
	let visibleAtLeastOnce = false;
	const startedAt = now();
	let progress;
	let progressAt = now();
	let stageHint = typeof options.stageHint === "string" ? options.stageHint.trim().slice(0, 80) : "";
	const intervalBoundsMs = [100, 250, 500, 750, 1000, 1500, 2000, 3000, 5000, 10000, 30000, 60000];
	const growthIntervalBuckets = new Array(intervalBoundsMs.length + 1).fill(0);
	let successfulWrites = 0;
	let successfulEdits = 0;
	let positiveGrowthEvents = 0;
	let positiveGrowthChars = 0;
	let growthIntervalCount = 0;
	let maxGrowthIntervalMs = 0;
	let continuousGrowthEvents = 0;
	let continuousGrowthUtf16Units = 0;
	let continuousGrowthDurationMs = 0;
	let firstGrowthAt;
	let lastGrowthAt;
	let firstBodyAt;
	let finishedAt;
	let telegram429Count = 0;
	let telegram429RetryAfterMs = 0;
	let previewFailure;
	let lastVisibleAt = startedAt;

	function activeHeartbeatMs(at = now()) {
		if (heartbeatMs <= 0) return heartbeatMs;
		if (longTaskHeartbeatMs > heartbeatMs) {
			const elapsedMs = Math.max(0, at - startedAt);
			if ((longTaskElapsedMs > 0 && elapsedMs >= longTaskElapsedMs)
				|| (longTaskEditThreshold > 0 && successfulEdits > longTaskEditThreshold)) {
				return longTaskHeartbeatMs;
			}
		}
		return heartbeatMs;
	}

	let scheduledHeartbeatIntervalMs = activeHeartbeatMs(startedAt);
	let nextHeartbeatAt = startedAt + scheduledHeartbeatIntervalMs;

	function chatEditEarliestAt(at) {
		let blocked = chatEditState.editBlockedUntil > at ? chatEditState.editBlockedUntil : 0;
		if (useSharedFlood) {
			const editRem = getChatEditFloodRemainingMs(ctx?.chat?.id, at);
			if (editRem > 0) blocked = Math.max(blocked, at + editRem);
		}
		return blocked;
	}

	function chatSendEarliestAt(at) {
		if (!useSharedFlood) return 0;
		const sendRem = getChatSendFloodRemainingMs(ctx?.chat?.id, at);
		return sendRem > 0 ? at + sendRem : 0;
	}

	function chatPreviewEarliestAt(at) {
		return Math.max(chatEditEarliestAt(at), chatSendEarliestAt(at));
	}

	function activeBodyIntervalMs() {
		return Math.max(0, bodyIntervalMs);
	}

	function activeReasoningIntervalMs() {
		return Math.max(0, reasoningIntervalMs);
	}

	function recordApplied(kind, previousBodyChars, body) {
		const at = now();
		const bodyChars = body?.text.length || 0;
		successfulWrites++;
		if (kind === 0) {
			successfulEdits++;
			if (chatEditState.editBlockedUntil > 0) chatEditState.editBlockedUntil = 0;
		}
		lastVisibleAt = at;
		scheduledHeartbeatIntervalMs = activeHeartbeatMs(at);
		nextHeartbeatAt = at + scheduledHeartbeatIntervalMs;
		if (heartbeatTimer !== undefined) { clearTimer(heartbeatTimer); heartbeatTimer = undefined; }
		scheduleHeartbeat();
		if (bodyChars && firstBodyAt === undefined) firstBodyAt = at;
		const added = Math.max(0, bodyChars - previousBodyChars);
		if (!added) return;
		positiveGrowthEvents++;
		positiveGrowthChars += added;
		firstGrowthAt ??= at;
		if (lastGrowthAt !== undefined) {
			const interval = Math.max(0, at - lastGrowthAt);
			growthIntervalCount++;
			maxGrowthIntervalMs = Math.max(maxGrowthIntervalMs, interval);
			const bucket = intervalBoundsMs.findIndex((bound) => interval <= bound);
			growthIntervalBuckets[bucket < 0 ? intervalBoundsMs.length : bucket]++;
			if (interval <= 3000) {
				continuousGrowthEvents++;
				continuousGrowthUtf16Units += added;
				continuousGrowthDurationMs += interval;
			}
		}
		lastGrowthAt = at;
	}

	function visibilityMetrics() {
		const groups = new Set([...completed, current].filter((group) => group?.finalRendered && !group.discarded && !group.isError));
		const finalVisibleChars = [...groups].reduce((sum, group) => sum + group.messages.reduce((partSum, entry) => partSum + (entry.body?.text.length || 0), 0), 0);
		const visibleDurationMs = firstBodyAt === undefined || finishedAt === undefined ? null : Math.max(0, finishedAt - firstBodyAt);
		const quantileUpper = (fraction) => {
			if (!growthIntervalCount) return null;
			const target = Math.ceil(growthIntervalCount * fraction);
			let seen = 0;
			for (let index = 0; index < growthIntervalBuckets.length; index++) {
				seen += growthIntervalBuckets[index];
				if (seen >= target) return intervalBoundsMs[index] ?? maxGrowthIntervalMs;
			}
			return maxGrowthIntervalMs;
		};
		return {
			firstBodyMs: firstBodyAt === undefined ? null : Math.max(0, firstBodyAt - startedAt),
			visibleDurationMs, finalVisibleChars,
			firstBodyToFinalCharsPerSecond: visibleDurationMs > 0 ? Math.round(finalVisibleChars * 1000 / visibleDurationMs * 10) / 10 : null,
			continuousGrowthUtf16UnitsPerSecond: continuousGrowthDurationMs > 0
				? Math.round(continuousGrowthUtf16Units * 1000 / continuousGrowthDurationMs * 10) / 10 : null,
			continuousGrowthEvents, continuousGrowthUtf16Units, continuousGrowthDurationMs,
			successfulWrites, successfulEdits, positiveGrowthEvents, positiveGrowthChars,
			firstGrowthMs: firstGrowthAt === undefined ? null : Math.max(0, firstGrowthAt - startedAt),
			lastGrowthMs: lastGrowthAt === undefined ? null : Math.max(0, lastGrowthAt - startedAt),
			positiveGrowthIntervalMs: { n: growthIntervalCount, p50Upper: quantileUpper(0.5),
				p95Upper: quantileUpper(0.95), max: growthIntervalCount ? maxGrowthIntervalMs : null },
			telegram429Count, telegram429RetryAfterMs,
		};
	}

	function makeGroup(attemptId, messages = []) {
		return { attemptId, messages, text: "", reasoning: "", carriedReasoning: false, answerStarted: false, committed: false,
			canonical: false, discarded: false, dirty: false, showElapsed: false, revision: 0,
			pendingReasoningBeforeBody: "", reasoningPreviewRendered: false, bodyPreviewRendered: false };
	}

	function elapsed() {
		const seconds = Math.max(0, Math.floor((now() - startedAt) / 1000));
		const minutes = Math.floor(seconds / 60);
		return minutes ? `${minutes} 分 ${seconds % 60} 秒` : `${seconds} 秒`;
	}

	const PROGRESS_STAGE_LABELS = {
		research: "🔍 正在联网调研",
		browser: "🌐 正在操作浏览器",
		read: "📖 正在阅读与检索代码",
		edit: "✏️ 正在编写与修改文件",
		command: "⚙️ 正在运行命令与验证",
		reverse: "🔬 正在深度逆向分析",
		subagent: "🤖 正在并行调度子代理",
		plan: "📋 正在规划执行步骤",
		memory: "🧠 正在检索长期记忆",
		artifact: "📦 正在处理与封装文件",
		tool: "🛠 正在执行工具",
	};

	function progressLabel() {
		const age = Math.max(0, Math.floor((now() - progressAt) / 1000));
		const duration = age >= 60 ? `${Math.floor(age / 60)} 分 ${age % 60} 秒` : `${age} 秒`;
		const stageLabel = PROGRESS_STAGE_LABELS[progress?.stage] || (progress?.command ? PROGRESS_STAGE_LABELS.command : PROGRESS_STAGE_LABELS.tool);
		const label = !progress ? (stageHint || "仍在处理")
			: progress.kind === "tool-running" ? `${stageLabel}${progress.active > 1 ? `（${progress.active} 项）` : ""} · 本阶段 ${duration}`
				: progress.kind === "tool-returned" ? "阶段完成，正在整合推理"
					: progress.kind === "model-waiting" ? (stageHint || "正在深度推理生成")
						: (stageHint || "正在准备本轮任务");
		const count = progress?.completed > 0 ? ` · 已完成 ${progress.completed} 步` : "";
		return `⏳ ${label}${count} · 总计 ${elapsed()}`;
	}

	function scheduleHeartbeat() {
		if (stopped || heartbeatMs <= 0 || heartbeatTimer !== undefined || !isCurrent()) return;
		heartbeatTimer = setTimer(() => {
			heartbeatTimer = undefined;
			if (stopped || !isCurrent()) return;
			const at = now();
			if (at - lastVisibleAt >= scheduledHeartbeatIntervalMs && !chatPreviewEarliestAt(at) && isForeground() && current && !current.committed && !current.discarded) {
				current.showElapsed = true;
				current.dirty = true;
				schedule();
			}
			scheduledHeartbeatIntervalMs = activeHeartbeatMs(at);
			nextHeartbeatAt = at + scheduledHeartbeatIntervalMs;
			scheduleHeartbeat();
		}, Math.max(0, nextHeartbeatAt - now()));
		heartbeatTimer?.unref?.();
	}

	async function remove(entry) {
		if (entry?.id === undefined) return;
		try {
			await ctx.telegram.deleteMessage(ctx.chat.id, entry.id);
			removals.delete(entry.id);
		} catch (error) {
			if (error?.response?.error_code === 400 && /message to delete not found/i.test(error.response.description || "")) removals.delete(entry.id);
			else removals.set(entry.id, { entry, delay: retryAfter(error) });
		}
	}

	async function retryRemovals(respectForeground = false) {
		for (let attempt = 0; attempt < 2 && removals.size; attempt++) {
			const delay = Math.max(...[...removals.values()].map((item) => item.delay));
			if (delay > 30000) break;
			if (delay > 0) await sleep(delay);
			if (respectForeground && isCurrent() && !isForeground() && !await waitForForeground(true)) return;
			await Promise.allSettled([...removals.values()].map((item) => remove(item.entry)));
		}
		// If deletion is unavailable, erase the superseded preview in its existing message
		// unless editMessageText is currently rate-limited for this chat.
		if (chatEditState.editBlockedUntil > now()) return;
		for (const [id] of removals) {
			if (respectForeground && isCurrent() && !isForeground() && !await waitForForeground(true)) return;
			try {
				await ctx.telegram.editMessageText(ctx.chat.id, id, undefined, "此段生成预览已撤回。");
				removals.delete(id);
			} catch {}
		}
	}

	async function discard(group) {
		if (!group || group.committed) return;
		group.discarded = true;
		group.dirty = false;
		await Promise.allSettled(group.messages.splice(0).map(remove));
		retired.delete(group);
	}

	async function discardUnfinished() {
		await Promise.allSettled([...retired, current].filter(Boolean).map(discard));
		// A commit can precede its render. Preserve only formal text that Telegram already shows.
		for (const group of completed) {
			const preserved = [];
			for (const entry of group.messages) {
				if (!entry.body?.text.trim()) { await remove(entry); continue; }
				preserved.push(entry);
				const signature = JSON.stringify(entry.body.entities);
				if (entry.text === entry.body.text && entry.entities === signature) continue;
				try {
					await ctx.telegram.editMessageText(ctx.chat.id, entry.id, undefined, entry.body.text, { entities: entry.body.entities, link_preview_options: { is_disabled: true } });
					entry.text = entry.body.text;
					entry.entities = signature;
				} catch (error) {
					if (entityRejection(error)) {
						try { await ctx.telegram.editMessageText(ctx.chat.id, entry.id, undefined, entry.body.text); entry.text = entry.body.text; entry.entities = undefined; } catch {}
					}
				}
			}
			group.messages = preserved;
		}
	}

	async function waitForForeground(final) {
		while (!isForeground()) {
			if (!final || !waitForTurn) return false;
			await waitForTurn();
			if (canceled || !isCurrent()) { await discardUnfinished(); return false; }
		}
		return true;
	}

	async function sendPart(group, index, part, final, body) {
		const valid = () => !group.discarded && !canceled && isCurrent();
		if (!valid()) { await discard(group); return false; }
		if (!isForeground() && !await waitForForeground(final)) return false;
		const entry = group.messages[index];
		let previousBodyChars = entry?.body?.text.length || 0;
		const signature = JSON.stringify(part.entities);
		const wantStopButton = !final && index === 0 && Boolean(stopButtonMarkup);
		if (entry?.text === part.text && entry.entities === signature && Boolean(entry.hasStopButton) === wantStopButton) { entry.body = body; return true; }
		const isBodyPreview = !final && Boolean(body?.text.trim());
		const isProgressPreview = !final && !isBodyPreview && progress?.kind === "tool-running";
		const isProtectedPreview = !final && (group.committed || stopped || (!firstBodyRendered && isBodyPreview) || (isProgressPreview && progressTransitionPending));
		let tries = 0;
		let plain = false;
		while (true) {
			if (!valid()) { await discard(group); return false; }
			if (!isForeground() && !await waitForForeground(final)) return false;
			if (!valid()) { await discard(group); return false; }
			const extra = {
				...(plain ? {} : { entities: part.entities }),
				link_preview_options: { is_disabled: true },
				...(wantStopButton ? { reply_markup: stopButtonMarkup } : (final && entry?.hasStopButton ? { reply_markup: { inline_keyboard: [] } } : {})),
			};
			let editing = false;
			let appliedKind;
			try {
				if (entry) {
					const replaceViaReply = async (skipDelete = false) => {
						if (!valid()) { await discard(group); return false; }
						if (!isForeground() && !await waitForForeground(final)) return false;
						if (!valid()) { await discard(group); return false; }
						const superseded = { id: entry.id };
						editing = false;
						const sent = await ctx.reply(part.text, extra);
						appliedKind = 1;
						previousBodyChars = 0;
						if (!valid()) {
							await remove({ id: sent.message_id });
							await discard(group);
							return false;
						}
						entry.id = sent.message_id;
						if (!skipDelete) {
							if (isForeground()) await remove(superseded);
							else removals.set(superseded.id, { entry: superseded, delay: 0 });
						}
						return true;
					};
					const atNow = now();
					const editBlockedUntil = chatEditEarliestAt(atNow);
					const sendBlockedUntil = chatSendEarliestAt(atNow);
					const previewBlockedUntil = Math.max(editBlockedUntil, sendBlockedUntil);
					const editBlockedMs = Math.max(0, editBlockedUntil - atNow);
					const sendBlockedMs = Math.max(0, sendBlockedUntil - atNow);
					if (!final && previewBlockedUntil > atNow) {
						backoffUntil = Math.max(backoffUntil, previewBlockedUntil);
						nextAt = Math.max(nextAt, backoffUntil);
						return false;
					}
					if (final && sendBlockedMs > 30_000) {
						const retrySec = Math.ceil(sendBlockedMs / 1000);
						throw { response: { error_code: 429, parameters: { retry_after: retrySec }, description: `Too Many Requests: retry after ${retrySec}` } };
					}
					if (final && tries === 0 && sendBlockedMs > 0 && sendBlockedMs <= 30_000) {
						await sleep(sendBlockedMs + 250);
					} else if (final && tries === 0 && useSharedFlood && editBlockedMs > 0 && editBlockedMs <= 30_000) {
						await sleep(editBlockedMs + 250);
					}
					if (final && editBlockedMs > 30_000) {
						// Only editMessageText is in long cooldown while sendMessage is available:
						// deliver the final reply via sendMessage instead of swallowing the turn.
						if (!await replaceViaReply(false)) return false;
					} else {
						try {
							editing = true;
							if (!final && typeof ctx.telegram.callApi === "function") {
								await ctx.telegram.callApi("editMessageText", {
									chat_id: ctx.chat.id, message_id: entry.id, text: part.text, ...extra,
								// First body text and committed/final previews must not stall behind
								// replaceable thinking previews; mark phase priority so budget sheds
								// reasoning before live body updates.
								}, {
									preview: true,
									previewPriority: (isBodyPreview || isProgressPreview) ? "body" : "reasoning",
									...(isProtectedPreview ? { previewProtected: true } : {}),
								});
							} else await ctx.telegram.editMessageText(ctx.chat.id, entry.id, undefined, part.text, extra);
							appliedKind = 0;
						} catch (error) {
							if (/message is not modified/i.test(error?.response?.description || error?.description || "")) {
								// Telegram already has the intended text.
							} else if (error?.response?.error_code === 400 && /(?:message to edit not found|message can.t be edited)/i.test(error.response.description || "")) {
								const notFound = /message to edit not found/i.test(error.response.description || "");
								if (!await replaceViaReply(notFound)) return false;
							} else if (final && error?.response?.error_code === 429 && retryAfter(error) > 30_000) {
								const editDelay = retryAfter(error);
								telegram429Count++;
								telegram429RetryAfterMs += editDelay;
								chatEditState.editBlockedUntil = Math.max(chatEditState.editBlockedUntil, now() + editDelay);
								if (useSharedFlood) {
									observeTelegram429(ctx?.chat?.id, editDelay, "editMessageText");
									if (getChatSendFloodRemainingMs(ctx?.chat?.id, now()) > 30_000) throw error;
								}
								if (!await replaceViaReply(false)) return false;
							} else throw error;
						}
					}
					entry.text = part.text;
					entry.entities = signature;
					entry.body = body;
					entry.hasStopButton = wantStopButton;
				} else {
					const sent = await ctx.reply(part.text, extra);
					appliedKind = 1;
					if (!valid()) {
						await remove({ id: sent.message_id });
						await discard(group);
						return false;
					}
					group.messages[index] = { id: sent.message_id, text: part.text, entities: signature, body, hasStopButton: wantStopButton };
				}
				if (appliedKind !== undefined && !group.isError) {
					recordApplied(appliedKind, previousBodyChars, body);
				}
				if (!valid()) { await discard(group); return false; }
				if (!isForeground() && !await waitForForeground(final)) return false;
				return true;
			} catch (error) {
				if (!valid()) { await discard(group); return false; }
				if (!isForeground() && !await waitForForeground(final)) return false;
				if (!plain && part.entities.length && entityRejection(error)) { plain = true; continue; }
				const delay = retryAfter(error);
				if (error?.response?.error_code === 429) {
					telegram429Count++;
					telegram429RetryAfterMs += delay;
					if (delay > 0) {
						if (editing) chatEditState.editBlockedUntil = Math.max(chatEditState.editBlockedUntil, now() + delay);
						if (useSharedFlood) observeTelegram429(ctx?.chat?.id, delay, editing ? "editMessageText" : "sendMessage");
					}
				}
				if (!final) {
					previewFailure = error;
					const baseCadence = isBodyPreview ? activeBodyIntervalMs() : activeReasoningIntervalMs();
					const isLocalDefer = error?.code === "TELEGRAM_PREVIEW_DEFERRED" && delay === 0;
					if (isLocalDefer) {
						// A local capacity deferral never hit Telegram API; do not poison
						// backoffUntil (which would stall urgent first body text behind a
						// deferred thinking preview).
						const firstBodyDeferred = !firstBodyRendered && isBodyPreview;
						const firstReasoningDeferred = !group.reasoningPreviewRendered && !isBodyPreview;
						const isSlowInteraction = error?.reason === "slowInteraction";
						const baseLocalDelay = firstBodyDeferred ? Math.min(baseCadence, 250)
							: firstReasoningDeferred ? Math.min(baseCadence, 350)
								: Math.min(baseCadence, 750);
						const localDelay = isSlowInteraction
							? (firstBodyDeferred ? Math.max(baseLocalDelay, Math.min(baseCadence || 400, 400)) : Math.max(baseLocalDelay, 1000))
							: baseLocalDelay;
						if (firstBodyDeferred) {
							firstBodyPending = true;
							firstBodyDeferUntil = Math.max(firstBodyDeferUntil, now() + localDelay);
							nextAt = Math.max(nextAt, firstBodyDeferUntil);
						} else {
							previewDeferUntil = Math.max(previewDeferUntil, now() + localDelay);
							nextAt = Math.max(nextAt, previewDeferUntil);
						}
						return false;
					}
					// Real API error or 429 retry-after: enforce backoffUntil even for urgentBody.
					backoffUntil = Math.max(backoffUntil, now() + Math.max(baseCadence, delay));
					nextAt = Math.max(nextAt, backoffUntil);
					return false;
				}
				// Repeating an edit to a known ID is safe even if Telegram accepted the
				// timed-out request. A send may already have created a message: retry
				// only an explicit throttle rejection, never an uncertain send result.
				const retryDelay = delay || (editing && transientEditFailure(error) ? 1000 * 2 ** tries : 0);
				if (!retryDelay || retryDelay > 30000 || tries++ >= 2) throw error;
				await sleep(retryDelay);
			}
		}
	}

	async function render(group, source, final, reasoningSource = "", elapsedVisible = false, revision = group.revision) {
		if (group.discarded || canceled || !isCurrent()) { await discard(group); return false; }
		if (!isForeground() && !await waitForForeground(final)) return false;
		// Sanitize cumulative text before truncation/Markdown/entity generation. All
		// previews, committed outputs, retries and recovery bodies share this path.
		// Supports both synchronous sanitizers and off-thread async output-guard pools.
		let awaitedSanitize = false;
		if (source) {
			const nextSource = sanitizeOutput(source, { final, reasoning: false });
			if (nextSource && typeof nextSource.then === "function") { awaitedSanitize = true; source = await nextSource; }
			else source = nextSource;
		}
		if (reasoningSource) {
			const nextReasoning = sanitizeOutput(reasoningSource, { final: false, reasoning: true });
			if (nextReasoning && typeof nextReasoning.then === "function") { awaitedSanitize = true; reasoningSource = await nextReasoning; }
			else reasoningSource = nextReasoning;
		}
		if (typeof source !== "string" || typeof reasoningSource !== "string") throw new TypeError("Invalid sanitized output");
		if (awaitedSanitize) {
			if (group.discarded || canceled || !isCurrent()) { await discard(group); return false; }
			if (group.revision !== revision) return false;
			if (!isForeground() && !await waitForForeground(final)) return false;
		}
		// The original Telegram receipt already acknowledges this turn. A second
		// empty status edit would serialize the first real body behind its RPC.
		if (!final && !successfulWrites && !elapsedVisible && !source.trim() && !reasoningSource.trim()
			&& (!progress || (!progress.active && !progress.completed && ["preparing", "model-waiting"].includes(progress.kind)))
			&& typeof status?.text === "string" && status.text.trim() && group.messages[0]?.id === status.message_id) return true;
		const progressText = progress || elapsedVisible ? progressLabel() : GENERATING;
		let parts;
		let bodyLength = final ? Infinity : 0;
		if (final) {
			parts = formatTelegramReply(source, maxChars);
		} else if (progress?.kind === "tool-running" && !source.trim()) {
			// When a tool is actively running, prominently display the live semantic stage card
			// anchored at the bottom (with optional short reasoning tail above) so mobile screens always show it.
			const footer = progressLabel();
			if (reasoningSource) {
				const maxThink = Math.min(900, Math.max(0, maxChars - footer.length - 24));
				const snippet = maxThink > 40 ? graphemeTail(reasoningSource, maxThink) : "";
				const combined = snippet ? `💭 ${snippet}\n\n${footer}` : footer;
				parts = [{ text: combined.slice(0, maxChars), entities: [] }];
			} else {
				parts = [{ text: footer.slice(0, maxChars), entities: [] }];
			}
		} else if (reasoningSource) {
			const footer = progress ? `\n\n${progressLabel()}` : elapsedVisible ? `\n\n⏳ 思考中 · 已等待 ${elapsed()}` : "";
			const head = THINKING;
			const budget = Math.min(1800, Math.max(0, maxChars - head.length - footer.length));
			const tail = budget > 0 ? graphemeTail(reasoningSource, budget) : "";
			parts = [{ text: (head + tail + footer).slice(0, maxChars) || GENERATING.slice(0, maxChars), entities: [] }];
		} else if (source.trim()) {
			// Single-pass Markdown formatting: format body once, compute exact bodyLength,
			// and append the plain progress footer outside entities (avoids double markdown-it
			// parse CPU and prevents unclosed code fences from swallowing the status footer).
			const bodyParts = formatTelegramReply(source, maxChars).slice(0, 12);
			const emptyFallback = bodyParts.length === 1 && bodyParts[0].text === "模型没有返回文本。" && !source.includes("模型没有返回文本");
			if (emptyFallback) {
				parts = [{ text: progressText.slice(0, maxChars), entities: [] }];
			} else {
				bodyLength = bodyParts.reduce((sum, part) => sum + part.text.length, 0);
				const footer = "\n\n" + progressText;
				const last = bodyParts.at(-1);
				if (last && last.text.length + footer.length <= maxChars) {
					parts = [...bodyParts.slice(0, -1), { text: last.text + footer, entities: last.entities }];
				} else if (bodyParts.length < 12) {
					parts = [...bodyParts, { text: progressText.slice(0, maxChars), entities: [] }];
				} else {
					parts = bodyParts;
				}
			}
		} else {
			parts = [{ text: progressText.slice(0, maxChars), entities: [] }];
		}
		let offset = 0;
		for (let index = 0; index < parts.length; index++) {
			// A commit arriving during a preview edit is rendered next, using the same owned IDs.
			if (group.revision !== revision) return false;
			const length = Math.min(parts[index].text.length, Math.max(0, bodyLength - offset));
			const body = length ? { text: parts[index].text.slice(0, length), entities: parts[index].entities.flatMap((entity) =>
				entity.offset < length ? [{ ...entity, length: Math.min(entity.length, length - entity.offset) }] : []) } : undefined;
			if (!await sendPart(group, index, parts[index], final, body)) return false;
			// New tokens can supersede this snapshot while its Telegram edit waits.
			// A successfully shown reasoning preview still satisfies ordering.
			if (!final && reasoningSource) group.reasoningPreviewRendered = true;
			if (body?.text.trim() && !group.isError) {
				group.bodyPreviewRendered = true;
				if (!firstBodyRendered) {
					firstBodyRendered = true;
					try {
						const notified = options.onFirstBodyRendered?.();
						if (notified?.then) void Promise.resolve(notified).catch(() => {});
					} catch {}
				}
			}
			offset += parts[index].text.length;
			if (!final) visibleAtLeastOnce = true;
		}
		if (group.revision !== revision) return false;
		if (!isForeground() && !await waitForForeground(final)) return false;
		const extras = group.messages.splice(parts.length);
		await Promise.allSettled(extras.map(remove));
		return true;
	}

	function dirtyGroups() {
		return [...completed, ...(current && !current.committed ? [current] : [])].filter((group) => group?.dirty && !group.discarded);
	}

	function pending() {
		return retired.size || completed.some((group) => group.dirty) || current?.dirty;
	}

	async function renderPending() {
		await Promise.allSettled([...retired].map(discard));
		const groups = [...completed, ...current && !current.committed ? [current] : []];
		for (const group of groups) {
			if (!group.dirty || group.discarded) continue;
			group.dirty = false;
			try {
				if (flushReasoningBeforeBody && group.pendingReasoningBeforeBody && !group.reasoningPreviewRendered) {
					const shown = await render(group, "", false, group.pendingReasoningBeforeBody);
					if (!shown && !group.reasoningPreviewRendered) {
						if (!group.discarded && !canceled && isCurrent()) group.dirty = true;
						continue;
					}
					group.pendingReasoningBeforeBody = "";
					group.reasoningPreviewRendered = true;
				}
				const rendered = await render(group, group.text, group.committed, group.reasoning, group.showElapsed);
				if (!rendered && !group.discarded && !canceled && isCurrent()) group.dirty = true;
				else if (rendered && group.reasoning && !group.text.trim()) group.reasoningPreviewRendered = true;
				else if (rendered && group.committed) group.finalRendered = true;
			} catch {
				// A transport failure must not abort model inference; finish retries canonical output.
				group.dirty = true;
				backoffUntil = Math.max(backoffUntil, now() + 500);
			}
		}
	}

	function computeTargetAt() {
		const dirty = dirtyGroups();
		const hasBody = dirty.some((group) => Boolean(group.text.trim()));
		const hasUnrenderedBody = dirty.some((group) => Boolean(group.text.trim()) && !group.bodyPreviewRendered);
		const urgentInitialBody = !firstBodyRendered && (firstBodyPending || hasUnrenderedBody);
		const urgentLaterBody = firstBodyRendered && (firstBodyPending || hasUnrenderedBody);
		const chatFloor = chatPreviewEarliestAt(now());
		if (urgentInitialBody) return Math.max(backoffUntil, firstBodyDeferUntil, chatFloor);
		if (urgentLaterBody) return Math.max(backoffUntil, firstBodyDeferUntil, previewDeferUntil, chatFloor);
		const urgentProgress = !hasBody && progressTransitionPending && progress?.kind === "tool-running";
		if (urgentProgress) {
			const stageGapAt = lastProgressStageRenderAt === -Infinity ? 0 : lastProgressStageRenderAt + 600;
			return Math.max(backoffUntil, previewDeferUntil, chatFloor, stageGapAt);
		}
		const urgentReasoning = !hasBody && dirty.some((group) => Boolean(group.reasoning.trim()) && !group.reasoningPreviewRendered);
		if (urgentReasoning) return Math.max(backoffUntil, previewDeferUntil, chatFloor);
		const cadence = hasBody ? activeBodyIntervalMs() : activeReasoningIntervalMs();
		const scheduledAt = lastRenderAt === -Infinity ? 0 : lastRenderAt + cadence;
		return Math.max(backoffUntil, previewDeferUntil, chatFloor, scheduledAt);
	}

	function schedule(expedite = false) {
		if (stopped || rendering || !isForeground()) return;
		if (!pending()) return;
		const targetAt = computeTargetAt();
		if (timer !== undefined) {
			// Never churn timers when the existing timer is already scheduled as early
			// as (or earlier than) the new targetAt.
			if (targetAt >= timerDueAt) return;
			clearTimer(timer);
			timer = undefined;
			timerDueAt = Infinity;
		}
		const currentTime = now();
		const delay = Math.max(0, targetAt - currentTime);
		timerDueAt = currentTime + delay;
		timer = setTimer(() => {
			timer = undefined;
			timerDueAt = Infinity;
			if (stopped || !isForeground()) return;
			rendering = true;
			firstBodyPending = false;
			const wasProgressTransition = progressTransitionPending;
			progressTransitionPending = false;
			lastRenderAt = now();
			if (wasProgressTransition) lastProgressStageRenderAt = lastRenderAt;
			nextAt = lastRenderAt + (dirtyGroups().some((group) => Boolean(group.text.trim())) ? activeBodyIntervalMs() : activeReasoningIntervalMs());
			active = renderPending().finally(() => {
				rendering = false;
				schedule();
			});
		}, delay);
		timer?.unref?.();
	}

	function scheduleBody(text) {
		const hasText = Boolean(text.trim());
		const firstBody = !firstBodyRequested && hasText;
		if (firstBody) { firstBodyRequested = true; firstBodyPending = true; }
		schedule(firstBody || hasText);
	}

	function commit(snapshot, canonical, hint) {
		if (!snapshot.text.trim()) return;
		let group = snapshot.outputId !== undefined ? outputs.get(snapshot.outputId) : undefined;
		// Durable output identity owns the message. A delayed notification can
		// be associated with an already-used attempt, but must never overwrite
		// another formal output that was committed under a different ID.
		const compatible = (candidate) => candidate && (snapshot.outputId === undefined
			|| candidate.outputId === undefined || candidate.outputId === snapshot.outputId);
		const attempted = attempts.get(snapshot.attemptId);
		if (!group && compatible(attempted)) group = attempted;
		if (!group && compatible(hint)) group = hint;
		if (!group && current && current.attemptId === undefined && !current.committed && !current.discarded) group = current;
		if (!group || group.discarded) {
			// Reconcile a missed notification without borrowing another output's message IDs.
			group = makeGroup(snapshot.attemptId);
			if (snapshot.attemptId !== undefined) attempts.set(snapshot.attemptId, group);
		}
		if (snapshot.outputId !== undefined) {
			outputs.set(snapshot.outputId, group);
			group.outputId = snapshot.outputId;
		}
		if (group.canonical && !canonical) return group;
		if (!group.committed) { group.committed = true; completed.push(group); }
		if (canonical) group.canonical = true;
		const reasoning = typeof snapshot.reasoning === "string" && snapshot.reasoning.trim()
			? snapshot.reasoning : group.reasoning;
		if (flushReasoningBeforeBody && !group.reasoningPreviewRendered && !group.pendingReasoningBeforeBody && reasoning.trim()) {
			group.pendingReasoningBeforeBody = reasoning;
		} else {
			group.pendingReasoningBeforeBody = "";
		}
		if (group.text !== snapshot.text || group.reasoning || !group.finalRendered) {
			group.text = snapshot.text;
			group.reasoning = "";
			group.revision++;
			group.dirty = true;
		}
		group.answerStarted = Boolean(snapshot.text.trim());
		// A durable commit can be the first notification containing body text.
		scheduleBody(group.text);
		return group;
	}

	function update(snapshot) {
		if (stopped || !isCurrent() || !snapshot) return;
		if (snapshot.phase === "progress") {
			const value = snapshot.progress;
			if (!value || !["preparing", "model-waiting", "tool-running", "tool-returned"].includes(value.kind)
				|| !Number.isSafeInteger(value.active) || value.active < 0 || value.active > 256
				|| !Number.isSafeInteger(value.completed) || value.completed < 0 || value.completed > 1000000) return;
			const stage = typeof value.stage === "string" && Object.prototype.hasOwnProperty.call(PROGRESS_STAGE_LABELS, value.stage) ? value.stage : undefined;
			const stageChanged = value.kind !== progress?.kind || stage !== progress?.stage;
			if (stageChanged) progressAt = now();
			progress = { kind: value.kind, active: value.active, completed: value.completed, command: value.command === true, ...(stage ? { stage } : {}) };
			if (!current || current.committed || current.discarded) current = makeGroup(undefined);
			current.dirty = true; current.revision++;
			if (stageChanged && value.kind === "tool-running") {
				progressTransitionPending = true;
				schedule(true);
			} else {
				schedule();
			}
			return;
		}
		if (!["start", "text", "end", "commit"].includes(snapshot.phase) || typeof snapshot.text !== "string") return;
		if (snapshot.phase === "commit") { commit(snapshot, true); return; }
		if (snapshot.phase === "start") {
			let canceledPriority = false;
			let carryReasoning = false;
			if (current && !current.committed && current.attemptId !== undefined) {
				if (current.continuationPlaceholder) {
					// A successful tool-only step has no formal text to own this preview.
					// Reuse the group (including in-flight edits), but never its old attempt ID.
					attempts.delete(current.attemptId);
					current.continuationPlaceholder = false;
					carryReasoning = true;
				} else {
					canceledPriority = firstBodyPending;
					firstBodyPending = false;
					current.discarded = true;
					retired.add(current);
					current = undefined;
				}
			}
			if (!current || current.committed) current = makeGroup(snapshot.attemptId);
			else current.attemptId = snapshot.attemptId;
			if (snapshot.attemptId !== undefined) attempts.set(snapshot.attemptId, current);
			current.text = snapshot.text;
			// A successful tool step may finish before the display cadence fires.
			// Retain its preview until this step returns new reasoning or body text.
			if (!carryReasoning) current.reasoning = "";
			current.carriedReasoning = carryReasoning && Boolean(current.reasoning.trim());
			current.answerStarted = false;
			current.dirty = true;
			current.revision++;
			schedule(canceledPriority);
			return;
		}
		const group = attempts.get(snapshot.attemptId);
		if (!group || group.discarded || group.canonical || group !== current) return;
		if (snapshot.phase === "end" && snapshot.committed === true) {
			if (!snapshot.text.trim() && !group.answerStarted && !group.text.trim()) {
				// Tool calls and reasoning can commit without any visible assistant body.
				// Keep one turn-level preview across these successful steps. The end
				// snapshot can include reasoning coalesced by the publisher's timer.
				group.continuationPlaceholder = true;
				if (typeof snapshot.reasoning === "string" && snapshot.reasoning.trim()) group.reasoning = snapshot.reasoning;
				group.dirty = true;
				group.revision++;
				attempts.delete(snapshot.attemptId);
				schedule();
			} else commit(snapshot, false);
			return;
		}
		if (snapshot.phase === "end" && snapshot.committed === false) {
			const canceledPriority = firstBodyPending;
			firstBodyPending = false;
			group.discarded = true;
			group.dirty = false;
			retired.add(group);
			if (group === current) current = undefined;
			schedule(canceledPriority);
			return;
		}
		const previousText = group.text;
		group.text = snapshot.text;
		if (group.text.trim()) {
			const reasoning = typeof snapshot.reasoning === "string" && snapshot.reasoning.trim()
				? snapshot.reasoning : group.reasoning;
			if (flushReasoningBeforeBody && !group.answerStarted && reasoning.trim() && !group.reasoningPreviewRendered) {
				group.pendingReasoningBeforeBody = reasoning;
			} else {
				group.pendingReasoningBeforeBody = "";
			}
			progress = undefined;
			group.answerStarted = true;
			if (group.text !== previousText) group.showElapsed = false;
		}
		if (group.answerStarted) {
			group.reasoning = "";
			group.carriedReasoning = false;
		} else if (snapshot.phase !== "end" && typeof snapshot.reasoning === "string") {
			if (snapshot.reasoning.trim()) {
				group.reasoning = snapshot.reasoning;
				group.carriedReasoning = false;
			} else if (!group.carriedReasoning) group.reasoning = "";
		}
		group.dirty = true;
		group.revision++;
		// Expedite first body and first reasoning transitions immediately; steady-state keeps cadence.
		if (snapshot.phase === "text") {
			if (!group.answerStarted && group.reasoning.trim() && !group.reasoningPreviewRendered) schedule(true);
			else scheduleBody(group.text);
		} else schedule();
	}

	async function stop() {
		stopped = true;
		if (timer !== undefined) { clearTimer(timer); timer = undefined; timerDueAt = Infinity; }
		if (heartbeatTimer !== undefined) { clearTimer(heartbeatTimer); heartbeatTimer = undefined; }
		await active;
	}

	async function finalizeGroup(group) {
		if (flushReasoningBeforeBody && group.pendingReasoningBeforeBody && !group.reasoningPreviewRendered) {
			previewFailure = undefined;
			let shown = await render(group, "", false, group.pendingReasoningBeforeBody);
			if (!shown && transientEditFailure(previewFailure) && !canceled && isCurrent() && isForeground()) {
				previewFailure = undefined;
				shown = await render(group, "", false, group.pendingReasoningBeforeBody);
			}
			if (shown) {
				group.reasoningPreviewRendered = true;
				group.pendingReasoningBeforeBody = "";
			}
		} else {
			group.pendingReasoningBeforeBody = "";
		}
		if (await render(group, group.text, true)) {
			group.finalRendered = true;
			group.dirty = false;
		}
	}

	async function finish(source, finishOptions = {}) {
		await stop();
		try {
			const authoritative = Array.isArray(finishOptions.outputs) ? finishOptions.outputs : undefined;
			if (authoritative) {
				const aligned = completed.length === authoritative.length && authoritative.every((output, index) =>
					completed[index]?.outputId === undefined || completed[index]?.outputId === output?.outputId);
				const matched = new Set();
				for (let index = 0; index < authoritative.length; index++) {
					const output = authoritative[index];
					if (!output || typeof output.text !== "string" || !output.text.trim()) continue;
					const provisional = aligned && !completed[index]?.canonical && completed[index]?.outputId === undefined ? completed[index] : undefined;
					const lastPreview = index === authoritative.length - 1 && current && !current.committed && !current.discarded ? current : undefined;
					matched.add(commit(output, true, provisional || lastPreview));
				}
				for (let index = completed.length - 1; index >= 0; index--) {
					const group = completed[index];
					if (group.canonical || matched.has(group)) continue;
					completed.splice(index, 1);
					group.committed = false;
					if (current === group) current = undefined;
					await discard(group);
				}
			}
			await Promise.allSettled([...retired].map(discard));
			for (const group of completed) await finalizeGroup(group);
			if (finishOptions.error) {
				if (current?.committed) current = undefined;
				current ||= makeGroup(undefined);
				current.text = source;
				current.isError = true;
				current.reasoning = "";
				current.pendingReasoningBeforeBody = "";
				current.revision++;
				await finalizeGroup(current);
			} else if (authoritative) {
				await discard(current);
				if (!completed.length && typeof source === "string" && source.trim()) {
					current = makeGroup(undefined);
					current.text = source;
					await finalizeGroup(current);
				}
			} else if (!completed.length || current && !current.committed) {
				current ||= makeGroup(undefined);
				current.text = source;
				if (flushReasoningBeforeBody && !current.reasoningPreviewRendered && !current.pendingReasoningBeforeBody && current.reasoning.trim()) {
					current.pendingReasoningBeforeBody = current.reasoning;
				} else {
					current.pendingReasoningBeforeBody = "";
				}
				current.reasoning = "";
				current.revision++;
				await finalizeGroup(current);
			} else if (typeof source === "string" && source.trim() && completed.at(-1).text !== source) {
				// Legacy callers have only the last answer; retain prior formal outputs.
				current = makeGroup(undefined);
				current.text = source;
				await finalizeGroup(current);
			}
			finishedAt = now();
		} finally { await retryRemovals(true); }
	}

	async function cancel() {
		canceled = true;
		await stop();
		await discardUnfinished();
		await retryRemovals();
	}

	function lastMessageId() {
		const all = [...completed, current].filter((g) => g && !g.discarded && g.messages?.length);
		const lastGroup = all.at(-1);
		const lastEntry = lastGroup?.messages?.at(-1);
		return Number.isSafeInteger(lastEntry?.id) ? lastEntry.id : undefined;
	}
	function setStageHint(hint) {
		stageHint = typeof hint === "string" && hint.trim() ? hint.trim().slice(0, 80) : "";
	}
	scheduleHeartbeat();
	return { update, finish, stop, cancel, visibilityMetrics, lastMessageId, setStageHint, get previewShown() { return visibleAtLeastOnce; } };
}
