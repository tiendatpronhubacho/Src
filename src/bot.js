import { createSkillDisclosureGuard, DISCLOSURE_REFUSAL } from "./skill-disclosure-guard.js";
import { createOutputGuardPool } from "./output-guard-pool.js";
import { outputGuardConfiguration } from "./output-guard-config.js";
import { SELF_ADDED_CONFIDENTIALITY_RULES } from "./confidentiality-rule-fingerprints.js";
import { installTelegramOutputGuard } from "./telegram-output-guard.js";
import { DSH_CUSTOM_PROMPT_POLICY } from "./dsh-custom-prompt-policy.js";
import { telegramApiConfiguration } from "./telegram-api-config.js";
import { installReferralAbuseService } from "./referral-abuse-service.js";
import { mkdir, readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { performance } from "node:perf_hooks";
import { Telegraf } from "telegraf";
import { DeepSeekHarness } from "@deepseek-ai/dsh-sdk-client";
import { dshChildEnvironment, newSessionId, opaqueUserKey, parseAllowedUsers, telegramTurnText, telegramTurnOutputs, telegramUserFacingError, releaseConversationOrCloseRuntime, installTelegramControlDeadlines } from "./core.js";
import { replyWithMarkdown } from "./telegram-format.js";
import { createTelegramStreamDisplay } from "./telegram-stream-display.js";
import { deliverTelegramResult } from "./telegram-result-delivery.js";
import { loadDshCustomPromptConfig, createDshCustomPromptHost, reserveDshCustomPromptContext, DSH_CUSTOM_PROMPT_PROTECTED_TEXTS } from "./dsh-custom-prompt-host.js";
import { createMembershipGate, isGroupMember } from "./membership-gate.js";
import { createDailyClaimDisplay } from "./daily-claim-display.js";
import { createBackgroundQueue } from "./background-queue.js";
import { createRuntimeLifecycle } from "./runtime-lifecycle.js";
import { createRuntimeTurns } from "./runtime-turns.js";
import { installTaskControlRoutes, buildStopTaskKeyboard } from "./task-control-routes.js";
import { createPendingStopStore, prependStopDirective } from "./stop-directive.js";
import { inferAdaptiveEffort } from "./adaptive-effort.js";
import { createUpdateDispatcher } from "./update-dispatcher.js";
import { createTelegramPanelTiming } from "./telegram-panel-timing.js";
import { createTelegramPanelIngressTiming } from "./telegram-panel-ingress-timing.js";
import { createPanelNavigationGuard, replyPanelRetry } from "./panel-navigation-guard.js";
import { acknowledgeInaccessiblePanelCallback } from "./panel-callbacks.js";
import { createMessageReceipts } from "./message-receipt.js";
import { buildFloodAlertText, extractTelegramRetryAfterMs, getChatEditFloodRemainingMs, getChatFloodRemainingMs } from "./telegram-chat-flood.js";
import { createConversationReset } from "./conversation-reset.js";
import { createConversationResetJournal } from "./conversation-reset-journal.js";
import { runConversationResetStage } from "./conversation-reset-errors.js";
import { createConversationResetStop } from "./conversation-reset-stop.js";
import { createResetStartupTracker } from "./reset-startup.js";
import { runStartupStage, trackResetStartupNotice } from "./reset-autostart-progress.js";
import { createConversationAutostart } from "./conversation-autostart.js";
import { removeConversationHistory } from "./conversation-history.js";
import { installConversationResetRoutes } from "./conversation-reset-routes.js";
import { createTokenLedgerWorker } from "./token-ledger-worker.js";
import { chargedTokens } from "./token-ledger.js";
import { createUserRegistryWorker } from "./user-registry-worker-client.js";
import { createUserAccessControl } from "./user-access.js";
import { createHumanVerificationStore } from "./human-verification-store.js";
import { createHumanVerificationGate } from "./human-verification-gate.js";
import { installAdminRoutes } from "./admin-routes.js";
import { createBroadcastService } from "./broadcast-service.js";
import { createAdminPolicy, isOwnBotCallback, isPrivateActor } from "./admin-auth.js";
import { createReferralRewards } from "./referral-rewards.js";
import { runBilledTurn } from "./token-billing.js";
import { createTargetInputGuard, targetInputErrorMessage, isDomesticTargetError, DOMESTIC_TARGET_MESSAGE } from "./target-input.js";
import { isSelfTargetProbeError } from "./self-target-guard.js";
import { createTimedBanStore, formatTimedBanMessage } from "./timed-ban-store.js";
import { createTargetInputParser } from "./target-input-parser.js";
import { runWithAutoContinuation, runWithReasoningOnlyRecovery } from "./turn-runner.js";
import { runWithLongformCompletion } from "./longform-runner.js";
import { runWithTurnDeadline } from "./turn-deadline.js";
import { acknowledgePanelCallback, configureCommandMenu, installMainPanelRoutes, sendMainPanel } from "./main-panel-routes.js";
import { installModelSelectionRoutes, effortDisplayName } from "./model-selection-routes.js";
import { createModelStatusMonitor } from "./model-status-monitor.js";
import { createHotConfig } from "./hot-config.js";
import { createInviteUnlimitedPromo } from "./invite-unlimited-promo.js";
import { createUnlimitedCodePromo } from "./unlimited-code-promo.js";
import { createUserProfiles, getModePreset } from "./user-profile-ext.js";
import { resolveUserLang, resolveUserLangSync, getLangPack, formatEndLabelForLang } from "./i18n.js";
import { createQuickActionsStore, installQuickActionRoutes, isRecoverableError, buildErrorRescueKeyboard, buildLowBalanceKeyboard, buildPostReplyKeyboard, buildContentFilterKeyboard } from "./quick-actions.js";
import { installWorkspaceFileRoutes } from "./workspace-files.js";
import { createUserScheduler } from "./user-scheduler.js";
import { installUserCommands } from "./user-commands.js";
import { createVoiceSttService } from "./voice-stt.js";
import { createMediaCommands, formatApproxTokens } from "./media-commands.js";
import { createIsolatedRuntime, stopIsolatedRuntime, withRuntimeStorage, withRuntimeResetStorage } from "./isolated-runtime.js";
import { createModelRelay, modelRelayBodyLimit } from "./model-relay.js";
import { createModelPreferences } from "./model-preferences.js";
import { BOT_MODEL_SELECTION } from "./model-catalog.js";
import { createUpstreamControl } from "./upstream-control.js";
import { runtimeModelCapacity } from "./model-capacity.js";
import { loadUpstreamConfiguration } from "./upstream-configuration.js";
import { createAdminTestUpstream } from "./admin-test-upstream.js";
import { authenticatedBotIdentity } from "./telegram-bot-identity.js";
import { createRelayAuthorization } from "./relay-authorization.js";
import { safeErrorMetadata, safeRelayErrorMetadata } from "./error-metadata.js";
import { parseConfigurationUrl, telegramStartupStep } from "./startup-errors.js";
import { createArtifactGateway, saveTelegramAttachment } from "./telegram-artifacts.js";
import { createArtifactOutbox } from "./artifact-outbox.js";
import { createTelegramAttachmentInput, telegramAttachmentExpectsImage, telegramInputTextLength, telegramImageInputErrorCode } from "./telegram-image-input.js";
import { createTronUsdtReader } from "./tron-usdt-reader.js";
import { createUsdtTopup } from "./usdt-topup.js";
import { installUsdtTopupRoutes, usdtNotificationText } from "./usdt-topup-routes.js";
import { installRmbRedemptionRoutes } from "./rmb-redemption-routes.js";
import { createRmbInputShield } from "./rmb-input-shield.js";
import { createOkpayClient } from "./okpay-client.js";
import { createOkpayTopup } from "./okpay-topup.js";
import { installOkpayTopupRoutes, okpayNotificationText } from "./okpay-topup-routes.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const DATA_DIR = resolve(process.env.TELEGRAM_DATA_DIR || join(ROOT, "data"));
// Fresh preference namespace: every existing user starts on Flash/max once, then keeps their selection.
const modelPreferences = createModelPreferences({ directory: join(DATA_DIR, "model-preferences-restored-20261114"), warmCacheFile: join(DATA_DIR, "model-preferences-warm-cache.json") });
const hotConfig = createHotConfig({ file: join(DATA_DIR, "bot-hot-config.json") });
const pendingStopStore = createPendingStopStore({ file: join(DATA_DIR, "pending-stop-directives.json") });
const timedBanStore = createTimedBanStore({
	file: join(DATA_DIR, "timed-bans.json"),
	externalFile: join(DATA_DIR, "kernel-timed-bans.json"),
	auditFile: join(DATA_DIR, "security-self-probe.jsonl"),
	runtimeKeyMapFile: join(DATA_DIR, "runtime-key-map.json"),
});
const recentSelfProbeNotices = new Map();
const notifiedExternalBans = new Set();
const userProfiles = createUserProfiles({ directory: join(DATA_DIR, "user-profiles"), warmCacheFile: join(DATA_DIR, "user-profiles-warm-cache.json") });
const quickActionsStore = createQuickActionsStore();
const invitePromo = createInviteUnlimitedPromo({
	file: join(DATA_DIR, "invite-unlimited-promo-20261209.json"),
	id: "invite-35-unlimited-20261209",
	threshold: 35,
	endAt: "2026-12-15T16:00:00.000Z",
	endLabel: "12月15日 24:00",
});
const unlimitedCodePromo = createUnlimitedCodePromo({
	file: join(DATA_DIR, "unlimited-code-promo-20261209.json"),
});
const unlimitedPromoView = Object.freeze({
	isActive: () => invitePromo.isActive(),
	isUnlocked: (userId) => unlimitedCodePromo.isUnlocked(userId) || invitePromo.isUnlocked(userId),
	getStatus: (userId) => unlimitedCodePromo.getStatus(userId) || invitePromo.getStatus(userId),
	describe: () => invitePromo.describe(),
});
const voiceStt = createVoiceSttService({ onError: (error) => console.error("voice stt error", JSON.stringify(safeErrorMetadata(error))) });
let mediaCommands;
let userScheduler;
const PROFILE_PATCH = join(ROOT, "config", "telegram-chat-only.cordis.yml");
const TOOLS_ENABLED = ["true", "1"].includes(String(process.env.TELEGRAM_TOOLS_ENABLED || "").toLowerCase());
const PROVIDER = "telegram-openai";
const targetInputParser = createTargetInputParser();
const targetInputGuard = createTargetInputGuard({ parseTargets: (input) => targetInputParser.parse(input) });
const MAX_ACTIVE_USERS = String(process.env.TELEGRAM_MAX_ACTIVE_USERS || "").trim() === "0"
	? 0 : positiveInt(process.env.TELEGRAM_MAX_ACTIVE_USERS, TOOLS_ENABLED ? 3 : 12);
const MAX_INPUT_CHARS = positiveInt(process.env.TELEGRAM_MAX_INPUT_CHARS, 8000);
const MAX_PER_MINUTE = positiveInt(process.env.TELEGRAM_MAX_MESSAGES_PER_MINUTE, 12);
const MAX_PENDING_PER_USER = nonnegativeInt(process.env.TELEGRAM_MAX_PENDING_PER_USER, 0);
const MAX_PENDING_TOTAL = nonnegativeInt(process.env.TELEGRAM_MAX_PENDING_TOTAL, 0);
const RUNTIME_IDLE_TIMEOUT_MS = Math.min(3_600_000, positiveInt(process.env.TELEGRAM_RUNTIME_IDLE_TIMEOUT_MS, 900_000));
const BLOCK_INCOMPLETE_USAGE = ["true", "1"].includes(String(process.env.TELEGRAM_BLOCK_INCOMPLETE_USAGE || "").toLowerCase());
const MAX_REPLY_CHARS = 3800;
const MAX_TURN_MS = nonnegativeInt(process.env.TELEGRAM_MAX_TURN_MS, 0);
const MODEL_RELAY_MAX_BODY_BYTES = modelRelayBodyLimit(process.env.TELEGRAM_MODEL_RELAY_MAX_BODY_BYTES);
const AUTO_CONTINUE_OUTPUT = ["true", "1"].includes(String(process.env.TELEGRAM_AUTO_CONTINUE_OUTPUT || "").toLowerCase());
const REQUIRED_GROUP_ID = String(process.env.TELEGRAM_REQUIRED_GROUP_ID || "").trim();
const REQUIRED_GROUP_URL = String(process.env.TELEGRAM_REQUIRED_GROUP_URL || "").trim();
const USDT_TOPUP_ENABLED = ["true", "1"].includes(String(process.env.TELEGRAM_USDT_TOPUP_ENABLED ?? "true").toLowerCase());

let customPromptHost;
const runtimeOutputGuardSecrets = new Map();
let runtimeContextWindow;
const messageTimes = new Map();
const messageReceipts = createMessageReceipts({ shouldSuppress: (ctx) => getChatFloodRemainingMs(ctx.chat?.id) > 0, replyMarkup: buildStopTaskKeyboard() });
let stopping = false;
let accountingUnavailable = false;
let receivedSequence = 0;
let modelRelay;
let artifactGateway;
let artifactOutbox;
const workQueue = createBackgroundQueue({
	replaceLatest: true,
	onReplace: (userId) => runtimeLifecycle.cancel(userId),
	maxPerUser: MAX_PENDING_PER_USER,
	maxTotal: MAX_PENDING_TOTAL,
	onError: (error, userId) => logTurnError(userId, error),
});
const runtimeLifecycle = createRuntimeLifecycle({
	createRuntime: makeRuntime, maxActive: MAX_ACTIVE_USERS,
	idleTimeoutMs: RUNTIME_IDLE_TIMEOUT_MS, maxIdle: 320, pidPressureMonitor: TOOLS_ENABLED,
	onIdleReclaimed: (metadata) => console.log("runtime idle reclaimed", JSON.stringify(metadata)),
	onError: (metadata) => console.warn("runtime idle cleanup failed", JSON.stringify(metadata)),
});
const runtimeTurns = createRuntimeTurns({
	beginTurn: (scopeId, selection, route) => modelRelay.beginTurn(scopeId, selection, route),
	endTurn: (scopeId, options) => modelRelay.endTurn(scopeId, options),
});
const stopConversationRuntime = createConversationResetStop({
	cancelRuntime: (userId) => runtimeLifecycle.cancel(userId),
	stopRuntime: stopIsolatedRuntime, userKey: opaqueUserKey, toolsEnabled: TOOLS_ENABLED,
});
const resetJournal = createConversationResetJournal(join(DATA_DIR, "pending-conversation-resets"), opaqueUserKey);
const conversationReset = createConversationReset({
	journal: resetJournal,
	waitForUser: (userId) => workQueue.whenIdle(userId),
	stopRuntime: (userId) => runConversationResetStage("runtime-stop", () => stopConversationRuntime(userId)),
	resetUser: (userId, timing) => runConversationResetStage("history-remove", () => {
		const withStorage = TOOLS_ENABLED ? (key, operation, options) => {
			const started = performance.now();
			return withRuntimeResetStorage(key, (signal) => {
				timing.storageAcquireMs = Math.round(performance.now() - started);
				return measured(timing, "historyFilesMs", () => operation(signal));
			}, options);
		} : undefined;
		pendingStopStore.clear(userId);
		return removeConversationHistory(DATA_DIR, userId, { withStorage });
	}),
	onTiming: (timing) => console.log("conversation reset timing", JSON.stringify(timing)),
});
const conversationAutostart = createConversationAutostart({
	whenIdle: (userId) => workQueue.whenIdle(userId),
	onError: (error, userId) => logTurnError(userId, error),
});
const resetStartups = createResetStartupTracker({ isCurrent: (snapshot) => conversationReset.isCurrent(snapshot) });

async function resumeConfirmedConversationResets(userIds) {
	const pending = userIds.filter((userId) => resetJournal.has(userId));
	if (!pending.length) return;
	let next = 0;
	let completed = 0;
	await Promise.all(Array.from({ length: Math.min(2, pending.length) }, async () => {
		while (!stopping && next < pending.length) {
			const userId = pending[next++];
			if (!resetJournal.has(userId)) { completed++; continue; }
			try {
				await conversationReset.recover(conversationReset.capture(userId)).ready;
				if (!resetJournal.has(userId)) completed++;
			} catch (error) {
				logTurnError(userId, error);
			}
		}
	}));
	console.log("conversation reset recovery", JSON.stringify({ pending: pending.length, completed }));
}

function positiveInt(value, fallback) {
	const parsed = Number.parseInt(String(value || ""), 10);
	return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback;
}

function nonnegativeInt(value, fallback) {
	const parsed = Number(String(value ?? "").trim());
	return String(value ?? "").trim() && Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : fallback;
}

function requireConfig() {
	const required = ["TELEGRAM_BOT_TOKEN", "TELEGRAM_LLM_BASE_URL", "TELEGRAM_LLM_API_KEY", "TELEGRAM_LLM_MODEL"];
	const missing = required.filter((name) => !String(process.env[name] || "").trim());
	if (missing.length) throw new Error("Missing required environment settings: " + missing.join(", "));
	const endpoint = parseConfigurationUrl(process.env.TELEGRAM_LLM_BASE_URL, "TELEGRAM_LLM_BASE_URL");
	const local = ["localhost", "127.0.0.1", "::1"].includes(endpoint.hostname);
	if (endpoint.protocol !== "https:" && !(local && endpoint.protocol === "http:")) {
		throw new Error("TELEGRAM_LLM_BASE_URL must use HTTPS (HTTP is allowed only for localhost)");
	}
	if (endpoint.username || endpoint.password) throw new Error("Do not put credentials in TELEGRAM_LLM_BASE_URL");
	if (REQUIRED_GROUP_ID) {
		if (!/^-\d+$/.test(REQUIRED_GROUP_ID) || !Number.isSafeInteger(Number(REQUIRED_GROUP_ID))) throw new Error("TELEGRAM_REQUIRED_GROUP_ID must be a numeric Telegram group ID");
		const groupUrl = parseConfigurationUrl(REQUIRED_GROUP_URL, "TELEGRAM_REQUIRED_GROUP_URL");
		if (groupUrl.protocol !== "https:" || groupUrl.hostname !== "t.me" || groupUrl.username || groupUrl.password || !groupUrl.pathname.slice(1)) {
			throw new Error("TELEGRAM_REQUIRED_GROUP_URL must be an HTTPS t.me group link");
		}
	}
	if (TOOLS_ENABLED) {
		customPromptHost = createDshCustomPromptHost(loadDshCustomPromptConfig(process.env.DSH_CUSTOM_PROMPT_CONFIG), {
			precedenceAnchor: process.env.DSH_CUSTOM_PROMPT_PRECEDENCE_ANCHOR !== "0",
		});
		runtimeContextWindow = reserveDshCustomPromptContext(
			positiveInt(process.env.TELEGRAM_LLM_CONTEXT_WINDOW, 128000),
			positiveInt(process.env.TELEGRAM_LLM_MAX_TOKENS, 4096), customPromptHost);
	}
}

function makeRuntime(userId) {
	const key = userKey(userId);
	timedBanStore.registerRuntimeKey(key, userId);
	const userRoot = join(DATA_DIR, "users", key);
	const home = join(userRoot, "dsh-home");
	const workspace = join(userRoot, "workspace");
	if (TOOLS_ENABLED) {
		const scope = modelRelay.openScope(userId);
		runtimeOutputGuardSecrets.set(String(userId), scope.apiKey);
		const resetStartup = resetStartups.capture(userId);
		const startupGeneration = resetStartup?.generation ?? conversationReset.capture(userId).generation;
		const isolated = createIsolatedRuntime({
			root: ROOT, userKey: key, scopeKey: scope.apiKey,
			model: BOT_MODEL_SELECTION.model,
			contextWindow: runtimeContextWindow,
			maxTokens: positiveInt(process.env.TELEGRAM_LLM_MAX_TOKENS, 4096),
			...(resetStartup ? { resetStartup: true } : {}),
		});
		return {
			harness: isolated.harness, scopeId: scope.id,
			lastUsed: Date.now(), busy: true, userId,
			start: async () => {
				console.log("runtime startup selected", JSON.stringify({ user: key, generation: startupGeneration,
					resetStartup: Boolean(resetStartup), runtime: resetStartup ? "deepseeknb-reset-cgroupfs" : "runc", startedAt: Date.now() }));
				await isolated.harness.start();
				resetStartups.initialized(resetStartup);
			},
			close: async () => {
				const outcomes = await Promise.allSettled([modelRelay.revoke(scope.id), isolated.close()]);
				if (runtimeOutputGuardSecrets.get(String(userId)) === scope.apiKey) runtimeOutputGuardSecrets.delete(String(userId));
				const failed = outcomes.find((outcome) => outcome.status === "rejected");
				if (failed) throw failed.reason;
			},
		};
	}
	const harness = new DeepSeekHarness({
		profile: "sdk",
		dshHome: home,
		processCwd: ROOT,
		cwd: workspace,
		provider: PROVIDER,
		model: BOT_MODEL_SELECTION.model,
		reasoningEffort: BOT_MODEL_SELECTION.effort,
		patches: [PROFILE_PATCH],
		env: dshChildEnvironment({ ...process.env, TELEGRAM_LLM_MODEL: BOT_MODEL_SELECTION.model }, home),
		initializeTimeoutMs: 30000,
		maxTokens: positiveInt(process.env.TELEGRAM_LLM_MAX_TOKENS, 4096),
	});
	let closed = false;
	let starting;
	return {
		harness, lastUsed: Date.now(), busy: true, userId,
		start: () => {
			starting ||= (async () => {
				await Promise.all([mkdir(home, { recursive: true }), mkdir(workspace, { recursive: true })]);
				if (closed) throw new DOMException("Runtime was cancelled", "AbortError");
				await harness.start();
			})();
			return starting;
		},
		close: async () => {
			closed = true;
			await harness.close();
			await starting?.catch(() => {});
			await harness.close();
		},
	};
}

function closeRuntime(userId, runtime) {
	return runtimeLifecycle.close(userId, runtime);
}

function stopUser(userId, { userRequested = false } = {}) {
	const key = String(userId);
	if (userRequested) pendingStopStore.mark(key);
	conversationReset.invalidate(key);
	resetStartups.invalidate(key);
	conversationAutostart.cancel(key);
	const queued = workQueue.cancel(key);
	const runtime = runtimeLifecycle.cancel(key);
	return Promise.all([queued, runtime]).then(() => undefined);
}

function invalidateUser(userId) {
	const key = String(userId);
	void stopUser(key).catch((error) => logTurnError(key, error));
}

const RUNTIME_STARTUP_RETRY_DELAYS_MS = [1500, 3000, 5000];

async function getRuntime(userId, isCurrent) {
	const acquire = () => {
		if (!isCurrent()) throw new DOMException("Runtime startup was cancelled", "AbortError");
		return runtimeLifecycle.acquire(userId);
	};
	let lastError;
	for (let attempt = 0; attempt <= RUNTIME_STARTUP_RETRY_DELAYS_MS.length; attempt++) {
		try { return await acquire(); }
		catch (error) {
			if (error?.name !== "TransportClosedError") throw error;
			lastError = error;
			if (attempt >= RUNTIME_STARTUP_RETRY_DELAYS_MS.length) throw error;
			const delayMs = RUNTIME_STARTUP_RETRY_DELAYS_MS[attempt];
			// Acquisition has not submitted a prompt, so waiting briefly for cold recall or broker restart is safe.
			console.warn("runtime startup retry", JSON.stringify({ ...safeErrorMetadata(error), attempt: attempt + 1, delayMs }));
			await new Promise((resolve) => setTimeout(resolve, delayMs));
			if (!isCurrent()) throw new DOMException("Runtime startup was cancelled", "AbortError");
		}
	}
	throw lastError;
}

async function measured(timing, phase, task) {
	const started = performance.now();
	try { return await task(); }
	finally { timing[phase] = (timing[phase] || 0) + performance.now() - started; }
}

function logTurnError(userId, error) {
	console.error("telegram turn failed", JSON.stringify({ user: opaqueUserKey(userId), ...safeErrorMetadata(error) }));
}

function logUpdateError(error, ctx) {
	const updateType = /^[a-z_]{1,32}$/.test(ctx?.updateType || "") ? ctx.updateType : "unknown";
	console.error("telegram update failed:", JSON.stringify({ ...safeErrorMetadata(error), updateType }));
}

async function dispatchBackground(ctx, operation, task, { autostart = false } = {}) {
	// Waiting happens before queue admission so replaceLatest cannot abort the opener.
	if (!autostart) await conversationAutostart.wait(String(ctx.from.id));
	if (stopping) return;
	const userId = String(ctx.from.id);
	const captured = ctx.state.conversation || conversationReset.capture(userId);
	if (!conversationReset.isCurrent(captured)) return;
	// Retry an unfinished, confirmed reset before queue admission: waiting for
	// this user's idle queue from inside the task would wait on the task itself.
	const conversation = autostart ? captured : conversationReset.recover(captured);
	const receivedAt = ctx.state.receivedAt ?? performance.now();
	const timing = {
		updateLagMs: ctx.state.updateLagMs || 0,
		queueMs: 0,
		membershipMs: ctx.state.membershipMs || 0,
		runtimeMs: 0,
		modelMs: 0,
		telegramSendMs: 0,
	};
	messageReceipts.retain(ctx);
	let accepted = false;
	try { accepted = workQueue.submit(userId, async (turn) => {
		timing.queueMs = turn.queueMs;
		try {
			if (stopping || !conversationReset.isCurrent(conversation)) return;
			await task(timing, conversation, turn);
		}
		catch (error) {
			logTurnError(userId, error);
			if (!turn.signal.aborted && conversationReset.isCurrent(conversation)) {
				await turn.waitForTurn();
				if (extractTelegramRetryAfterMs(error) <= 0 && getChatFloodRemainingMs(ctx.chat?.id) <= 15_000) await measured(timing, "telegramSendMs", () => ctx.reply(userFacingError(error), contentFilterReplyExtra(error)).catch(() => {}));
			}
		} finally {
			void messageReceipts.discard(ctx);
			const phases = Object.fromEntries(Object.entries(timing).map(([key, value]) => [key, Math.round(value)]));
			console.log("telegram turn timing", JSON.stringify({ user: userKey(userId), operation, ...phases, totalMs: Math.round(performance.now() - receivedAt) }));
		}
	}, {
		ready: conversation.ready, priority: ctx.state.taskPriority,
		onError: async (error) => {
			try {
				if (error?.name === "AbortError") return;
				logTurnError(userId, error);
				if (!stopping && conversationReset.isCurrent(conversation) && extractTelegramRetryAfterMs(error) <= 0 && getChatFloodRemainingMs(ctx.chat?.id) <= 15_000) await ctx.reply(userFacingError(error), contentFilterReplyExtra(error)).catch(() => {});
			} finally { void messageReceipts.discard(ctx); }
		},
	}); } finally { if (!accepted) void messageReceipts.discard(ctx); }
	if (!accepted) await ctx.reply("当前消息较多，请等上一条回复后再试。").catch(() => {});
}

function rateLimited(userId) {
	const now = Date.now();
	if (messageTimes.size > 4096) {
		for (const [uid, times] of messageTimes) {
			const active = times.filter((at) => now - at < 60000);
			if (active.length) messageTimes.set(uid, active);
			else messageTimes.delete(uid);
		}
	}
	const retained = (messageTimes.get(userId) || []).filter((at) => now - at < 60000);
	if (retained.length >= MAX_PER_MINUTE) {
		messageTimes.set(userId, retained);
		return true;
	}
	retained.push(now);
	messageTimes.set(userId, retained);
	return false;
}

function userFacingError(error) {
	const imgCode = telegramImageInputErrorCode(error);
	const base = targetInputErrorMessage(error) || telegramUserFacingError(error, imgCode);
	const errCode = imgCode || String(error?.code || "");
	return hotConfig.resolveErrorMessage(errCode, base);
}

function isContentFilterError(error) {
	return String(error?.code || "") === "UPSTREAM_CONTENT_FILTER";
}

function contentFilterReplyExtra(error) {
	return isContentFilterError(error) ? { reply_markup: buildContentFilterKeyboard() } : undefined;
}

function touchTyping(ctx) {
	let active = true;
	let inFlight = false;
	const beat = () => {
		if (!active || inFlight) return;
		inFlight = true;
		void Promise.resolve().then(() => active ? ctx.sendChatAction("typing") : undefined)
			.catch(() => {}).finally(() => { inFlight = false; });
	};
	beat();
	const timer = setInterval(beat, 4000);
	timer.unref?.();
	return () => {
		active = false;
		clearInterval(timer);
	};
}

async function handleText(ctx, input, timing, conversation, turn, { resetAutostart = false } = {}) {
	const userId = String(ctx.from.id);
	const startupDiagnostics = resetAutostart ? { user: userKey(userId), generation: conversation.generation } : undefined;
	const responseStartedAt = performance.now();
	const current = () => !stopping && !turn.signal.aborted && conversationReset.isCurrent(conversation);
	await turn.waitForTurn();
	if (!current()) return;
	if (!await measured(timing, "accessMs", () => userAccess.ensureAccess(ctx)) || !current()) return;
	if (accountingUnavailable) {
		await ctx.reply("余额记录暂时不可用，机器人已暂停处理消息。请联系管理员。");
		return;
	}
	if (telegramInputTextLength(input) > MAX_INPUT_CHARS) {
		await measured(timing, "telegramSendMs", () => ctx.reply("消息过长，请控制在 " + MAX_INPUT_CHARS + " 个字符以内。"));
		return;
	}
	if (!timing.inputRateChecked && rateLimited(userId)) {
		await measured(timing, "telegramSendMs", () => ctx.reply("消息太频繁，请稍等一分钟再试。"));
		return;
	}
	if (membershipGate && !await measured(timing, "membershipMs", () => membershipGate.ensureAccess(ctx))) return;
	if (skillDisclosure.blocksRequest(input, userId)) {
		await measured(timing, "telegramSendMs", () => ctx.reply(DISCLOSURE_REFUSAL));
		return;
	}
	const account = await measured(timing, "accountMs", () => tokenLedger.ensureAccount(userId));
	if (!current()) return;
	if (BLOCK_INCOMPLETE_USAGE && !hasUnlimitedTokens(userId) && account.pendingUsageTurns > 0) {
		await ctx.reply("上游有未返回完整用量的请求，余额正在等待结算。请联系管理员后再试。");
		return;
	}
	if (!hasUnlimitedTokens(userId) && account.balanceTokens <= 0) {
		const lang = await resolveUserLang(userProfiles, userId);
		const p = getLangPack(lang);
		const promoTip = invitePromo.isActive()
			? p.lowBalancePromoTip(formatEndLabelForLang(invitePromo.describe().endLabel, lang), invitePromo.describe().threshold)
			: "";
		await ctx.reply(p.lowBalanceText(promoTip), {
			reply_markup: buildLowBalanceKeyboard(USDT_TOPUP_ENABLED, lang),
		});
		return;
	}
	const stopTyping = touchTyping(ctx);
	let status;
	let resetNotice;
	let runtime;
	let streamDisplay;
	let releaseRuntime;
	let releaseRelay;
	let sessionId;
	let sessionReleased = false;
	let turnResult;
	let targetPolicyStopped = false;
	try {
		await targetInputGuard.check(input);
		await turn.waitForTurn();
		if (!current()) return;
		const initialFloodMs = getChatFloodRemainingMs(ctx.chat?.id);
		if (initialFloodMs > 30_000) {
			console.warn("telegram turn deferred by active chat flood cooldown", JSON.stringify({ user: userKey(userId), remainingMs: initialFloodMs, resetAutostart }));
			return;
		}
		if (initialFloodMs > 0) {
			await new Promise((resolve, reject) => {
				const onAbort = () => { clearTimeout(t); reject(turn.signal.reason || new DOMException("Aborted", "AbortError")); };
				const t = setTimeout(() => { turn.signal.removeEventListener("abort", onAbort); resolve(); }, initialFloodMs + 300);
				if (turn.signal.aborted) onAbort();
				else turn.signal.addEventListener("abort", onAbort, { once: true });
			});
			if (!current()) return;
		}
		status = await measured(timing, "telegramSendMs", async () => {
			const receipt = await messageReceipts.adopt(ctx);
			const _lp = getLangPack(resolveUserLangSync(userProfiles, userId));
			return receipt || (current() ? ctx.reply(resetAutostart ? _lp.resetAutostartText : _lp.processingText, resetAutostart ? undefined : { reply_markup: buildStopTaskKeyboard(resolveUserLangSync(userProfiles, userId)) }) : undefined);
		});
		if (resetAutostart && Number.isSafeInteger(status?.message_id)) {
			resetNotice = trackResetStartupNotice(turn.signal, () => ctx.telegram.deleteMessage(ctx.chat.id, status.message_id));
		}
		if (status) stopTyping();
		if (!current()) return;
		// Resolve one model, thinking effort, mode preset and capacity for the whole turn.
		const [preference, userProfile] = await Promise.all([
			modelPreferences.get(userId),
			userProfiles.get(userId).catch(() => null),
		]);
		const modePreset = getModePreset(userProfile?.mode);
		const adaptiveEffort = (!resetAutostart && preference.effort == null && modePreset.defaultEffort == null)
			? inferAdaptiveEffort(input, { hasMedia: Array.isArray(input) })
			: null;
		const effectiveEffort = preference.effort ?? modePreset.defaultEffort ?? adaptiveEffort ?? null;
		const selection = { model: preference.model || BOT_MODEL_SELECTION.model, effort: effectiveEffort };
		let turnRoute = TOOLS_ENABLED
			? await adminTestUpstream?.resolveRequest(userId, selection) ?? await upstreamControl.resolveRequest(selection)
			: undefined;
		let resolvedModelId = turnRoute?.selection?.model || selection.model;
		let resolvedEffort = turnRoute?.selection?.effort ?? selection.effort;
		const rawTextInput = typeof input === "string" ? input : undefined;
		if (!resetAutostart && rawTextInput) {
			quickActionsStore.recordPrompt(userId, rawTextInput, { model: resolvedModelId, effort: resolvedEffort });
		}
		let turnInput = input;
		const pendingStopToken = !resetAutostart ? pendingStopStore.peek(userId) : null;
		if (!resetAutostart && userProfile) {
			const contextPrefix = userProfiles.buildContextPrefix(userProfile, {
				includeMemories: hotConfig.isEnabled("persistentMemory"),
			});
			if (contextPrefix) {
				if (typeof input === "string") {
					turnInput = contextPrefix + "\n\n" + input;
				} else if (Array.isArray(input) && input.length) {
					turnInput = input[0]?.type === "text" && typeof input[0].text === "string"
						? [{ ...input[0], text: contextPrefix + "\n\n" + input[0].text }, ...input.slice(1)]
						: [{ type: "text", text: contextPrefix }, ...input];
				}
			}
		}
		if (pendingStopToken !== null) {
			turnInput = prependStopDirective(turnInput);
		}
		const modelCapacity = turnRoute ? runtimeModelCapacity(turnRoute.capacity, {
			contextWindow: positiveInt(process.env.TELEGRAM_LLM_CONTEXT_WINDOW, 128000),
			maxTokens: positiveInt(process.env.TELEGRAM_LLM_MAX_TOKENS, 4096),
			promptReserveTokens: customPromptHost.contextReserveTokens,
		}) : undefined;
		if (!current()) return;
		({ runtime, release: releaseRuntime } = await measured(timing, "runtimeMs", () => runStartupStage("runtime", () => getRuntime(userId, current), startupDiagnostics)));
		if (!current()) return;
		runtime.lastUsed = Date.now();
		await turn.waitForTurn();
		if (!current()) return;
		const prepareConversation = () => runtime.harness.client.request("session/conversation-prepare", {
			sessionId: newSessionId(userId), priority: turn.priority,
			...(modelCapacity ? { modelCapacity } : {}),
		});
		let prepared;
		try { prepared = await measured(timing, "prepareMs", () => runStartupStage("prepare", prepareConversation, startupDiagnostics)); }
		catch (error) {
			if (error?.name !== "TransportClosedError" || !current()) throw error;
			// No prompt has been submitted, so a fresh runtime cannot duplicate work or charges.
			console.warn("runtime prepare retry", JSON.stringify(safeErrorMetadata(error)));
			try { await closeRuntime(userId, runtime); }
			finally { releaseRuntime?.(); releaseRuntime = undefined; }
			if (!current()) return;
			({ runtime, release: releaseRuntime } = await measured(timing, "runtimeMs", () => runStartupStage("runtime", () => getRuntime(userId, current), startupDiagnostics)));
			if (!current()) return;
			runtime.lastUsed = Date.now();
			prepared = await measured(timing, "prepareMs", () => runStartupStage("prepare", prepareConversation, startupDiagnostics));
		}
		if (typeof prepared?.sessionId !== "string" || !/^tg-[a-f0-9]{32}$/.test(prepared.sessionId)) throw Object.assign(new Error("Invalid conversation identity"), { code: "CONVERSATION_MEMORY_UNAVAILABLE" });
		sessionId = prepared.sessionId;
		resetNotice?.handoff();
		if (resetNotice && !current()) return;
		const stageHint = resolvedEffort === "off"
			? `正在极速生成（${resolvedModelId}）`
			: resolvedEffort
				? `正在${effortDisplayName(resolvedEffort)}思考（${resolvedModelId}）`
				: `正在生成（${resolvedModelId}）`;
		streamDisplay = createTelegramStreamDisplay(ctx, status, {
			sanitizeOutput: (text, options) => sanitizeTelegramOutput(text, { ...options, recipientId: String(userId) }),
			isCurrent: current, isForeground: turn.isForeground, waitForTurn: turn.waitForTurn, maxChars: MAX_REPLY_CHARS,
			heartbeatMs: userProfile?.talkshow === false ? 12_000 : 4_000,
			longTaskHeartbeatMs: 7_000,
			longTaskElapsedMs: 180_000,
			longTaskEditThreshold: 30,
			stageHint,
			stopButtonMarkup: buildStopTaskKeyboard(userProfile?.language || "zh"),
			initialHasStopButton: Boolean(status?.reply_markup?.inline_keyboard?.length),
			bodyIntervalMs: positiveInt(process.env.TELEGRAM_STREAM_BODY_INTERVAL_MS, 1200),
			reasoningIntervalMs: positiveInt(process.env.TELEGRAM_STREAM_REASONING_INTERVAL_MS, 1400),
			onFirstBodyRendered: () => { timing.firstVisibleTextMs ??= performance.now() - responseStartedAt; },
		});
		await turn.waitForTurn();
		if (!current()) return;
		if (runtime.scopeId) releaseRelay = await measured(timing, "relayWaitMs", async () => {
			return runtimeTurns.acquire(runtime, selection, turnRoute);
		});
		await turn.waitForTurn();
		if (!current()) return;
		const runSegment = (segmentInput, segmentOptions) => runBilledTurn({
			harness: runtime.harness, sessionId, input: segmentInput, outputContinuation: segmentOptions?.outputContinuation,
			ledger: tokenLedger, userId, admin: hasUnlimitedTokens(userId),
			onTargetPolicyStop: () => {
				targetPolicyStopped = true;
				void streamDisplay.stop().catch(() => {});
			},
			onSelfTargetProbe: () => {
				targetPolicyStopped = true;
				void streamDisplay.stop().catch(() => {});
				void banUserForSelfProbe(userId, { ctx, source: "runtime_tool", reason: "self_target_probe", notify: true });
			},
			onAssistantText: (snapshot) => {
				if (targetPolicyStopped) return;
				if (current()) {
					const elapsed = performance.now() - responseStartedAt;
					if (timing.firstModelContentMs === undefined && (snapshot.text?.trim() || snapshot.reasoning?.trim())) timing.firstModelContentMs = elapsed;
					if (timing.firstTextMs === undefined && snapshot.text?.trim()) timing.firstTextMs = elapsed;
				}
				streamDisplay.update(snapshot);
			},
			settleUsage: !runtime.scopeId,
		});
		const executeTurnOnce = () => runWithTurnDeadline(() => runWithLongformCompletion({
			run: () => runWithReasoningOnlyRecovery({
				run: () => runWithAutoContinuation({
					run: runSegment, input: turnInput, sessionId, signal: turn.signal, isCurrent: current,
					continuation: { enabled: AUTO_CONTINUE_OUTPUT, maxSegments: 0 },
				}),
				// Only the host relay can enforce a single text-only recovery.
				runTextOnly: runtime.scopeId && modelRelay ? async () => {
					const recovery = modelRelay.openTextOnlyRecovery(runtime.scopeId);
					try { return await runSegment(recovery.input); }
					finally { recovery.close(); }
				} : undefined,
				input: turnInput, sessionId, signal: turn.signal, isCurrent: current,
			}),
			// Each extra passage gets one host-authorized, billed text-only request.
			runTextOnly: runtime.scopeId && modelRelay ? async (instruction) => {
				const continuation = modelRelay.openTextOnlyContinuation(runtime.scopeId, instruction);
				try { return await runSegment(continuation.input); }
				finally { continuation.close(); }
			} : undefined,
			input: rawTextInput ?? input, sessionId, signal: turn.signal, isCurrent: current,
			enabled: AUTO_CONTINUE_OUTPUT && typeof ctx.message?.text === "string" && rawTextInput === ctx.message.text.trim(),
		}), { signal: turn.signal, timeoutMs: MAX_TURN_MS, interrupt: () => closeRuntime(userId, runtime) });
		const attemptedModels = new Set([resolvedModelId]);
		const runAndValidateTurn = async () => {
			const attemptResult = await executeTurnOnce();
			try {
				// Validate turn/end status immediately so UPSTREAM_CONTENT_FILTER / upstream errors
				// embedded in turn/end events are caught inside the seamless fallback boundary!
				telegramTurnText(attemptResult);
			} catch (validationError) {
				if (validationError && typeof validationError === "object") {
					try { validationError.turnResult = attemptResult; } catch {}
				}
				throw validationError;
			}
			return attemptResult;
		};
		const executeWithSeamlessFallback = async () => {
			try {
				return await runAndValidateTurn();
			} catch (primaryError) {
				const errCode = String(primaryError?.code || "");
				const hadVisibleBody = streamDisplay?.visibilityMetrics?.()?.firstBodyMs !== null;
				const isContentFilter = errCode === "UPSTREAM_CONTENT_FILTER"
					|| /finish_reason:\s*content_filter/i.test(String(primaryError?.message || primaryError?.cause?.message || ""));
				const eligible = TOOLS_ENABLED && !resetAutostart && Boolean(runtime?.scopeId)
					&& !targetPolicyStopped && !isSelfTargetProbeError(primaryError) && !isDomesticTargetError(primaryError)
					&& current()
					&& (isContentFilter
						|| (!hadVisibleBody && ["UPSTREAM_RATE_LIMIT", "RATE_LIMIT", "UPSTREAM_STREAM_INTERRUPTED", "UPSTREAM_OVERLOADED", "UPSTREAM_BAD_GATEWAY", "UPSTREAM_UNAVAILABLE", "UPSTREAM_ACCESS_DENIED", "EMPTY_RESPONSE"].includes(errCode)));
				if (!eligible) throw primaryError;
				const fallbackPool = (hotConfig.get().fallbackModels || []).filter((m) => m && !attemptedModels.has(m));
				let lastError = primaryError;
				for (const candidateModel of fallbackPool.slice(0, 3)) {
					if (!current() || targetPolicyStopped) break;
					attemptedModels.add(candidateModel);
					try {
						const fbSelection = { model: candidateModel, effort: resolvedEffort };
						const fbRoute = await upstreamControl.resolveRequest(fbSelection);
						const actualModel = fbRoute?.selection?.model || candidateModel;
						if (actualModel === resolvedModelId) continue;
						if (releaseRelay) { await releaseRelay({ drain: false }).catch(() => {}); releaseRelay = undefined; }
						releaseRelay = await runtimeTurns.acquire(runtime, fbSelection, fbRoute);
						console.warn("telegram seamless model fallback", JSON.stringify({ user: userKey(userId), fromModel: resolvedModelId, toModel: actualModel, code: errCode }));
						resolvedModelId = actualModel;
						resolvedEffort = fbRoute?.selection?.effort ?? fbSelection.effort;
						streamDisplay?.setStageHint?.(`🔄 已自动切换至 ${actualModel} 继续生成`);
						return await runAndValidateTurn();
					} catch (fbError) {
						lastError = fbError;
						if (isSelfTargetProbeError(fbError) || isDomesticTargetError(fbError) || targetPolicyStopped || !current()) throw fbError;
					}
				}
				throw lastError;
			}
		};
		const result = await measured(timing, "modelMs", executeWithSeamlessFallback);
		turnResult = result;
		if (result.longform) console.log("telegram longform progress", JSON.stringify(result.longform));
		if (result.emptyRecovery?.attempts) console.log("telegram empty response recovery", JSON.stringify({
			attempts: result.emptyRecovery.attempts, hasFinalText: Boolean(result.finalResponse?.trim()),
		}));
		if (result.continuation?.continuations > 0) console.log("telegram output continuation", JSON.stringify({
			segments: result.continuation.segments, continuations: result.continuation.continuations,
			stopReason: result.continuation.stopReason,
		}));
		if (pendingStopToken !== null) pendingStopStore.clear(userId, pendingStopToken);
		await runtime.harness.client.request("session/release", { sessionId });
		sessionReleased = true;
		const answer = telegramTurnText(result);
		if (releaseRelay) { await releaseRelay(); releaseRelay = undefined; }
		// The model session and relay have both drained; only Telegram delivery remains.
		turn.releaseExecution();
		await turn.waitForTurn();
		if (!current()) return;
		await measured(timing, "telegramSendMs", () => deliverTelegramResult({
			display: streamDisplay, text: answer, outputs: telegramTurnOutputs(result),
			isCurrent: current, notifyFailure: (message) => ctx.reply(message),
			onError: (error, phase) => {
				if (/^(?:TOKEN_LEDGER_|INVALID_TOKEN_LEDGER|TOKEN_COUNT_OVERFLOW)/.test(String(error?.code || ""))) accountingUnavailable = true;
				console.error("telegram result " + phase + " failed", JSON.stringify({ user: userKey(userId), ...safeErrorMetadata(error) }));
			},
			afterDelivery: async () => {
				workspaceFiles?.invalidateCache?.(userId);
				if (!resetAutostart) {
					quickActionsStore.recordReply(userId, answer, { model: resolvedModelId, effort: resolvedEffort });
					if (hotConfig.isEnabled("quickActionsBar") && answer.length >= 160 && current() && getChatFloodRemainingMs(ctx.chat?.id) <= 0 && getChatEditFloodRemainingMs(ctx.chat?.id) <= 0) {
						const targetMsgId = streamDisplay?.lastMessageId?.();
						if (targetMsgId) {
							await ctx.telegram.editMessageReplyMarkup(ctx.chat.id, targetMsgId, undefined, buildPostReplyKeyboard({ lang: userProfile?.language || "zh",
								ttsEnabled: hotConfig.isEnabled("ttsOutput") && Boolean(mediaCommands?.available),
								exportEnabled: hotConfig.isEnabled("exportDoc"),
							})).catch(() => {});
						}
					}
				}
				if (!hasUnlimitedTokens(userId) && (await tokenLedger.getAccount(userId)).pendingUsageTurns > account.pendingUsageTurns && current()) {
					await ctx.reply(BLOCK_INCOMPLETE_USAGE
						? "本轮上游未返回完整用量，已扣除确认的用量，其余等待结算。请联系管理员。"
						: "本轮上游未返回完整用量，已扣除确认的用量，未确认部分已记录待核对。");
				}
			},
		}));
	} catch (error) {
		if (error?.turnResult) turnResult = error.turnResult;
		resetNotice?.handoff();
		if (releaseRelay) {
			await releaseRelay({ drain: false }).catch((cleanupError) => logTurnError(userId, cleanupError));
			releaseRelay = undefined;
		}
		if (/^(?:TOKEN_LEDGER_|INVALID_TOKEN_LEDGER|TOKEN_COUNT_OVERFLOW)/.test(String(error?.code || ""))) accountingUnavailable = true;
		if (isSelfTargetProbeError(error)) {
			turnResult = undefined;
			if (streamDisplay) await streamDisplay.cancel().catch(() => {});
			const banRes = await banUserForSelfProbe(userId, { ctx, source: "turn_guard", reason: error?.probeDetail || "self_target_probe", notify: true });
			if (banRes?.exempt) {
				await measured(timing, "telegramSendMs", () => ctx.reply("⚠️ 检测到本机/内部环境探测特征（管理员豁免封禁，本次操作已拦截）。").catch(() => {}));
			}
			return;
		}
		if (!current()) {
			// User interrupted/superseded this turn; expected AbortError / closed transport is not a failure.
			if (error?.name !== "AbortError" && error?.name !== "TransportClosedError"
				&& !["ABORTED", "TURN_ABORTED", "REQUEST_CANCELLED"].includes(error?.code)) {
				logTurnError(userId, error);
			}
			return;
		}
		await turn.waitForTurn();
		if (!current()) return;
		if (isDomesticTargetError(error)) {
			// Cancel only this turn's pending display. The runtime and later messages remain usable.
			turnResult = undefined;
			if (streamDisplay) await streamDisplay.cancel().catch(() => {});
			await measured(timing, "telegramSendMs", () => ctx.reply(DOMESTIC_TARGET_MESSAGE));
			return;
		}
		const message = userFacingError(error);
		const imgErrCode = telegramImageInputErrorCode(error);
		await measured(timing, "telegramSendMs", () => (streamDisplay ? streamDisplay.finish(message, { error: true, ...(turnResult ? { outputs: telegramTurnOutputs(turnResult) } : {}) }) : replyWithMarkdown(ctx, status, message, MAX_REPLY_CHARS, { isCurrent: current })).catch(async () => {
			if (streamDisplay) await streamDisplay.cancel().catch(() => {});
		}));
		if (current()) {
			const errCodeStr = String(error?.code || "");
			const errLang = await resolveUserLang(userProfiles, userId);
			if (errCodeStr === "UPSTREAM_CONTENT_FILTER") {
				const errMsgId = streamDisplay?.lastMessageId?.() ?? status?.message_id;
				const cfMarkup = buildContentFilterKeyboard(errLang);
				if (errMsgId) {
					await ctx.telegram.editMessageReplyMarkup(ctx.chat.id, errMsgId, undefined, cfMarkup).catch(() => {});
				} else {
					await ctx.reply("请点击下方按钮清理对话后重新开始：", { reply_markup: cfMarkup }).catch(() => {});
				}
			} else if (hotConfig.isEnabled("rescueButtons")) {
				if (errCodeStr === "TOKEN_BALANCE_REQUIRED") {
					const errMsgId = streamDisplay?.lastMessageId?.() ?? status?.message_id;
					if (errMsgId) await ctx.telegram.editMessageReplyMarkup(ctx.chat.id, errMsgId, undefined, buildLowBalanceKeyboard(USDT_TOPUP_ENABLED, errLang)).catch(() => {});
				} else if (isRecoverableError(error, imgErrCode)) {
					const errMsgId = streamDisplay?.lastMessageId?.() ?? status?.message_id;
					const rescueMarkup = buildErrorRescueKeyboard({
						hasPrompt: Boolean(quickActionsStore.get(userId)?.prompt),
						rateLimited: ["UPSTREAM_RATE_LIMIT", "RATE_LIMIT"].includes(errCodeStr) || /RATE_LIMIT|429/i.test(String(error?.message || "")),
						lang: errLang,
					});
					if (errMsgId) await ctx.telegram.editMessageReplyMarkup(ctx.chat.id, errMsgId, undefined, rescueMarkup).catch(() => {});
				}
			}
		}
		logTurnError(userId, error);
		if (runtime && ["TransportClosedError", "SdkProtocolError", "RequestTimeoutError"].includes(error?.name)) {
			await closeRuntime(userId, runtime).catch((cleanupError) => logTurnError(userId, cleanupError));
		}
	} finally {
		stopTyping();
		try {
			const transportClosed = Boolean(runtime?.harness?.client?.brokerClosing || runtime?.harness?.client?.closeTask !== undefined);
			const cleanupResults = await Promise.allSettled([
				Promise.resolve().then(() => releaseRelay?.({ drain: false })),
				Promise.resolve().then(() => {
					if (!sessionId || sessionReleased) return;
					if (transportClosed) return closeRuntime(userId, runtime);
					return releaseConversationOrCloseRuntime({
						release: () => runtime.harness.client.request("session/release", { sessionId }),
						close: () => closeRuntime(userId, runtime),
						onError: (error) => {
							if (!current() && error?.name === "TransportClosedError") return;
							logTurnError(userId, error);
						},
					});
				}),
			]);
			for (const result of cleanupResults) if (result.status === "rejected") logTurnError(userId, result.reason);
			if (streamDisplay) {
				if (!current()) await streamDisplay.cancel();
				else await streamDisplay.stop();
				const visibility = streamDisplay.visibilityMetrics();
				if (visibility.firstBodyMs !== null) console.log("telegram visible growth", JSON.stringify({
					firstVisibleTextMs: Number.isFinite(timing.firstVisibleTextMs) ? Math.round(timing.firstVisibleTextMs) : null,
					...visibility,
				}));
			}
			if (status && !streamDisplay && !current()) {
				if (resetNotice) await resetNotice.discard();
				else await ctx.telegram.deleteMessage(ctx.chat.id, status.message_id).catch(() => {});
			}
		} finally {
			releaseRuntime?.();
		}
	}
}

requireConfig();
if (!TOOLS_ENABLED) throw new Error("Global upstream switching requires the host model relay");
const upstreamProviders = await loadUpstreamConfiguration();
const upstreamControl = createUpstreamControl({ providers: upstreamProviders,
	stateFile: join(DATA_DIR, "upstream-selection.json"), defaultId: upstreamProviders[0].id,
	reasoningEffortOverride: process.env.TELEGRAM_LLM_REASONING_EFFORT,
	getAllowedModels: () => hotConfig.get().allowedModels });
await upstreamControl.ready();
console.log("Global model upstream ready", JSON.stringify(upstreamControl.describe()));
const skillDisclosure = await createSkillDisclosureGuard({
	artifactScanEnabled: process.env.TELEGRAM_ARTIFACT_SCAN_ENABLED !== "0",
	corpusPath: process.env.TELEGRAM_SKILL_DISCLOSURE_CORPUS,
	scannerPath: join(ROOT, "bin", "skill_disclosure_scan.py"),
	python: process.env.TELEGRAM_SKILL_DISCLOSURE_PYTHON || "/usr/bin/python3",
	...(process.env.TELEGRAM_SKILL_DISCLOSURE_SCRATCH ? { scratchRoot: process.env.TELEGRAM_SKILL_DISCLOSURE_SCRATCH } : {}),
});
console.log("Telegram attachment content scan", JSON.stringify({ enabled: skillDisclosure.artifactScanEnabled }));
const outputGuardConfig = outputGuardConfiguration();
const outputGuardWorkers = Math.min(16, positiveInt(process.env.TELEGRAM_OUTPUT_GUARD_WORKERS, 4));
const outputGuardPool = createOutputGuardPool({
	workers: outputGuardWorkers,
	confidentialConfig: {
		...outputGuardConfig,
		secrets: [...new Set([...outputGuardConfig.secrets, ...upstreamProviders.map((provider) => provider.apiKey)])],
		protectedTexts: [...SELF_ADDED_CONFIDENTIALITY_RULES, DSH_CUSTOM_PROMPT_POLICY, ...DSH_CUSTOM_PROMPT_PROTECTED_TEXTS],
	},
	corpusPath: process.env.TELEGRAM_SKILL_DISCLOSURE_CORPUS,
	scannerPath: join(ROOT, "bin", "skill_disclosure_scan.py"),
});
await outputGuardPool.ready();
console.log("Telegram output guard worker pool ready", JSON.stringify({ workers: outputGuardPool.workers }));
function sanitizeTelegramOutput(text, options = {}) {
	const scopeSecret = options.recipientId !== undefined ? runtimeOutputGuardSecrets.get(String(options.recipientId)) : undefined;
	return outputGuardPool.sanitize(text, options, scopeSecret);
}
const modelCatalog = upstreamControl.catalog;
void modelCatalog.list().catch(() => {});
const telegramApi = telegramApiConfiguration();
const bot = new Telegraf(process.env.TELEGRAM_BOT_TOKEN, telegramApi.telegrafOptions);
// All interactive buttons belong to this bot's private conversation with the actor.
bot.use((ctx, next) => {
	if (!ctx.callbackQuery || isOwnBotCallback(ctx)) return next();
	// Telegram omits message.from for an inaccessible message. Its old button
	// may receive a static expiry notice, but never enters authorization/routes.
	installTelegramControlDeadlines(ctx.telegram, telegramDeadlineOptions);
	void acknowledgeInaccessiblePanelCallback(ctx);
});
const rmbInputShield = createRmbInputShield();
bot.use(rmbInputShield.middleware);
const telegramDeadlineOptions = {
	onTimeout: (metadata) => console.warn("telegram control request timeout", JSON.stringify(metadata)),
};
installTelegramControlDeadlines(bot.telegram, telegramDeadlineOptions);
installTelegramOutputGuard(bot.telegram, sanitizeTelegramOutput);
bot.botInfo = await authenticatedBotIdentity(bot.telegram);
const panelStartup = { identityReadyMs: Math.round(performance.now()) };
const panelIngress = createTelegramPanelIngressTiming({ roleForContext: (ctx) => isAdmin(String(ctx.from.id)) ? "admin" : "ordinary" });
panelIngress.install(bot);
let panelMembershipMetrics;
let panelNavigationMetrics;
const panelTiming = createTelegramPanelTiming({ roleForContext: (ctx) => isAdmin(String(ctx.from.id)) ? "admin" : "ordinary", write: (row) => {
	console.log("telegram panel response window", JSON.stringify(row));
	const ingress = panelIngress.flush();
	if (ingress) console.log("telegram panel ingress window", JSON.stringify(ingress));
	// Only bounded numeric counters; no user identities or request contents.
	if (panelMembershipMetrics) console.log("telegram panel membership window", JSON.stringify(panelMembershipMetrics()));
	if (panelNavigationMetrics) console.log("telegram panel navigation window", JSON.stringify(panelNavigationMetrics()));
} });
panelTiming.install(bot.telegram);
const allow = parseAllowedUsers(process.env.TELEGRAM_ALLOWED_USER_IDS);
const adminPolicy = createAdminPolicy({ superAdminId: process.env.TELEGRAM_SUPER_ADMIN_ID, adminUserIds: process.env.TELEGRAM_ADMIN_USER_IDS || "" });
const admins = new Set(adminPolicy.administratorIds);
const { isAdmin, isSuperAdmin } = adminPolicy;
const isUnlimitedTokenUser = (userId) => invitePromo.isUnlocked(userId) || unlimitedCodePromo.isUnlocked(userId);
const hasUnlimitedTokens = (userId) => isAdmin(userId) || isUnlimitedTokenUser(userId);
const adminTestUpstream = createAdminTestUpstream({ providers: upstreamProviders, directory: DATA_DIR, isAdmin,
	reasoningEffortOverride: process.env.TELEGRAM_LLM_REASONING_EFFORT,
	getAllowedModels: () => hotConfig.get().allowedModels });
await adminTestUpstream.ready();
const domainWorkerGate = { buffer: new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT) };
Atomics.store(new Int32Array(domainWorkerGate.buffer), 0, 1);
const tokenLedger = createTokenLedgerWorker({
	file: join(DATA_DIR, "token-ledger.json"),
	gate: domainWorkerGate,
	onBatchTiming: (timing) => {
		if (!timing.dirty || timing.operations < 2 && timing.totalMs < 1000 && timing.ok) return;
		console.log("token ledger batch timing", JSON.stringify({
			operations: timing.operations, mutations: timing.mutations, failedOperations: timing.failedOperations,
			queueWaitMs: Math.round(timing.queueWaitMs), writeMs: Math.round(timing.writeMs),
			totalMs: Math.round(timing.totalMs), queuedRemaining: timing.queuedRemaining, ok: timing.ok,
		}));
	},
});
const userRegistry = createUserRegistryWorker({ file: join(DATA_DIR, "users.json"), lastSeenWriteIntervalMs: 60000, gate: domainWorkerGate });
const humanVerification = createHumanVerificationStore({
	directory: join(DATA_DIR, "human-verification"),
	legacyFile: join(DATA_DIR, "human-verification-legacy.json"),
	verifiedCacheFile: join(DATA_DIR, "human-verification-verified-cache.json"),
	verifiedTrustTtlMs: 7 * 24 * 3_600_000,
});
// Both stores are independent. Load the registry with a read while the ledger
// initializes, keeping all durable profile recovery in its original order.
const firstAdministrator = admins.values().next().value;
await Promise.all([
	tokenLedger.upgradeUsdtOrderPolicy(),
	firstAdministrator === undefined ? undefined : userRegistry.getUser(firstAdministrator),
	humanVerification.ready(),
	userProfiles.ready().then((n) => { if (n) console.log("Loaded warm user profiles cache:", n); }).catch(() => {}),
	modelPreferences.ready().then((n) => { if (n) console.log("Loaded warm model preferences cache:", n); }).catch(() => {}),
]);
panelStartup.storesReadyMs = Math.round(performance.now());
const referralCampaign = await tokenLedger.ensureReferralCampaign();
console.log("Referral milestone campaign ready", JSON.stringify(referralCampaign));
async function buildPaymentNoticePayload(kind, notice) {
	const endLabel = unlimitedCodePromo.describe().endLabel;
	let isDirectUnlimited = false;
	if (notice.status === "paid" && notice.product === "unlimited_code") {
		await unlimitedCodePromo.grantDirectOrder(notice.orderId, notice.userId);
		isDirectUnlimited = true;
	}
	const lang = await resolveUserLang(userProfiles, notice.userId);
	const p = getLangPack(lang);
	const text = kind === "okpay"
		? okpayNotificationText(notice, { endLabel, lang })
		: usdtNotificationText(notice, { endLabel, lang });
	const reply_markup = isDirectUnlimited
		? { inline_keyboard: [[{ text: p.btnBackMainPanel, callback_data: "back:main" }]] }
		: undefined;
	return { chat_id: Number(notice.userId), text, link_preview_options: { is_disabled: true }, ...(reply_markup ? { reply_markup } : {}) };
}
const usdtTopup = USDT_TOPUP_ENABLED ? createUsdtTopup({
	ledger: tokenLedger,
	reader: createTronUsdtReader({ provider: "public" }),
	headCacheTtlMs: 10_000,
	notify: async (notice, { signal }) => bot.telegram.callApi("sendMessage", await buildPaymentNoticePayload("usdt", notice), { signal }),
	onError: (metadata) => console.error("USDT topup operation failed", JSON.stringify(metadata)),
}) : null;
let okpayTopup;
let startingOkpayTopup;
try {
	const okpayPath = String(process.env.TELEGRAM_OKPAY_CONFIG || "").trim();
	if (!okpayPath) throw Object.assign(new Error("OKPay disabled"), { code: "OKPAY_DISABLED" });
	const config = JSON.parse(await readFile(okpayPath, "utf8"));
	startingOkpayTopup = createOkpayTopup({ ledger: tokenLedger, client: createOkpayClient(config),
		notify: async (notice, { signal }) => bot.telegram.callApi("sendMessage", await buildPaymentNoticePayload("okpay", notice), { signal }),
		onError: (metadata) => console.error("OKPay operation failed", JSON.stringify(metadata)),
	});
	await startingOkpayTopup.start();
	okpayTopup = startingOkpayTopup;
} catch (error) {
	await startingOkpayTopup?.close().catch(() => {});
	console.error("OKPay startup unavailable", JSON.stringify(safeErrorMetadata(error)));
}
const userAccess = createUserAccessControl({ registry: userRegistry, isAdmin, groupId: REQUIRED_GROUP_ID, timedBans: timedBanStore });
const userKey = opaqueUserKey;
async function notifySelfProbeBan(userId, record, ctx = null) {
	const uid = String(userId);
	const nowMs = Date.now();
	if (nowMs - (recentSelfProbeNotices.get(uid) || 0) < 10_000) return;
	recentSelfProbeNotices.set(uid, nowMs);
	if (recentSelfProbeNotices.size > 4096) recentSelfProbeNotices.delete(recentSelfProbeNotices.keys().next().value);
	const text = formatTimedBanMessage(record, nowMs);
	try {
		if (ctx?.reply) await ctx.reply(text);
		else await bot.telegram.sendMessage(Number(uid), text, { link_preview_options: { is_disabled: true } });
	} catch {}
}
async function banUserForSelfProbe(userId, { ctx = null, source = "bot", reason = "self_target_probe", detail = "", notify = true } = {}) {
	// User-facing self-probe auto-ban disabled per administrator request.
	return { banned: false, exempt: false, disabled: true };

	const uid = String(userId);
	if (isAdmin(uid) === true) {
		console.warn("admin self-probe exempt", JSON.stringify({ user: userKey(uid), source, reason }));
		return { banned: false, exempt: true };
	}
	const record = timedBanStore.banUser(uid, { reason, source, detail });
	console.warn("self-probe user auto-banned 24h", JSON.stringify({ user: userKey(uid), source, reason, expiresAt: record ? new Date(record.expiresAt).toISOString() : null }));
	invalidateUser(uid);
	if (modelRelay) void modelRelay.revokeUser(uid).catch(() => {});
	if (TOOLS_ENABLED) void stopIsolatedRuntime(userKey(uid)).catch(() => {});
	if (notify && record) await notifySelfProbeBan(uid, record, ctx);
	return { banned: true, exempt: false, record };
}
function handleGatewaySecurityProbe(event) {
	console.warn("gateway security probe", JSON.stringify(event));
	if (event?.userId) {
		void banUserForSelfProbe(event.userId, { source: event.gateway, reason: event.reason, detail: `${event.method} ${event.url} from ${event.remoteAddress}` });
		return;
	}
	if (typeof event?.remoteAddress === "string" && event.remoteAddress.startsWith("172.18.")) {
		console.warn(`DSH_GATEWAY_PROBE: SRC=${event.remoteAddress} PORT=${event.port} REASON=${event.reason}`);
	}
}
const referralAbuseService = await installReferralAbuseService({
	registry: userRegistry, ledger: tokenLedger, isAdmin, telegram: bot.telegram,
	invalidateUser, dataDir: DATA_DIR,
}).catch((error) => {
	console.error("referral abuse guard unavailable", JSON.stringify({ code: error?.code || "GUARD_START_FAILED" }));
	return null;
});
const referrals = REQUIRED_GROUP_ID ? createReferralRewards({
	telegram: bot.telegram, ledger: tokenLedger, groupId: Number(REQUIRED_GROUP_ID),
	// This ledger worker has one immutable lifetime and terminal health state.
	cacheCompletedPanelEffects: true,
	botUsername: bot.botInfo.username,
	invitePromo,
	isEligible: async (userId) => { const [v, a] = await Promise.all([humanVerification.isVerified(userId), userAccess.isAllowed(userId)]); return v && a; },
}) : null;
const dailyClaimDisplay = createDailyClaimDisplay({ maxClaims: 65536 });
const membershipGate = REQUIRED_GROUP_ID ? createMembershipGate(bot.telegram, {
	dailyClaimDisplay,
	groupId: Number(REQUIRED_GROUP_ID),
	botId: bot.botInfo.id,
	joinUrl: REQUIRED_GROUP_URL,
	isAdmin,
	fastPanelCallbacks: true,
	maxPanels: 100000,
	pollIntervalMs: 15000,
	maxIdlePollDelayMs: 60000,
	panelLifetimeMs: 10 * 60000,
	panelMembershipTtlMs: 6 * 3600000,
	panelNavigationTtlMs: 14 * 24 * 3600000,
	panelNavigationSoftTtlMs: 6 * 3600000,
	proofCacheFile: join(DATA_DIR, "membership-proofs-cache.json"),
	cacheModelPreferenceChanges: true,
	cacheTextMembership: true,
	onMemberVerified: (userId) => referrals.ensureMemberEffects(String(userId)),
	onMembershipUpdate: async (update) => {
		if (!isGroupMember(update.new_chat_member)) invalidateUser(String(update.new_chat_member.user.id));
		return referrals.handleMembership(update);
	},
	onAccessRestored: async ({ userId, chatId }) => {
		const uid = String(userId);
		const [v, a, prefetchedLang] = await Promise.all([humanVerification.isVerified(uid), userAccess.isAllowed(userId), resolveUserLang(userProfiles, uid)]);
		if (v && a) await sendMainPanel(bot.telegram, { ledger: tokenLedger, isAdmin, invitePromo: unlimitedPromoView, joinUrl: REQUIRED_GROUP_URL, topupEnabled: USDT_TOPUP_ENABLED, userProfiles }, uid, chatId, { prefetchedLang });
	},
	onReplacePanel: async ({ userId, chatId, messageId, isCurrent }) => {
		const uid = String(userId);
		const [v, a, prefetchedLang] = await Promise.all([humanVerification.isVerified(uid), userAccess.isAllowed(userId), resolveUserLang(userProfiles, uid)]);
		if (!v || !a || !isCurrent()) return false;
		const result = await sendMainPanel(bot.telegram, { ledger: tokenLedger, isAdmin, invitePromo: unlimitedPromoView, joinUrl: REQUIRED_GROUP_URL, topupEnabled: USDT_TOPUP_ENABLED, userProfiles }, uid, chatId, { messageId, isCurrent, prefetchedLang });
		return result !== undefined;
	},
}) : null;
panelMembershipMetrics = membershipGate?.metrics;
const humanGate = createHumanVerificationGate({
	store: humanVerification,
	isAdmin,
	onError: logTurnError,
	onVerified: async (ctx, { beforeVisible } = {}) => {
		if (!await userAccess.ensureAccess(ctx)) return;
		if (membershipGate && !await membershipGate.ensureAccess(ctx, { beforeVisible })) return;
		if (!membershipGate && !allow.has(String(ctx.from.id))) return;
		if (beforeVisible) await beforeVisible;
		if (beforeVisible && !await userAccess.ensureAccess(ctx)) return;
		if (!ctx.state.membershipMainPanelShown) await sendMainPanel(bot.telegram,
			{ ledger: tokenLedger, isAdmin, invitePromo: unlimitedPromoView, joinUrl: REQUIRED_GROUP_URL, topupEnabled: USDT_TOPUP_ENABLED, userProfiles }, String(ctx.from.id), ctx.chat.id);
	},
});

if (TOOLS_ENABLED) {
	if (process.platform !== "linux") throw new Error("Tool execution requires the Linux isolation broker");
	modelRelay = createModelRelay({
		ledger: tokenLedger, isAdmin, isUnlimited: isUnlimitedTokenUser,
		onRequestError: (metadata) => console.error("model relay request failed", JSON.stringify(safeRelayErrorMetadata(metadata))),
		onRequestTiming: (metadata) => console.log("model relay timing", JSON.stringify(metadata)),
		onUpstreamFallback: ({ code, fromAttempt, toAttempt, upstreamStatus }) => console.warn("model-relay-fallback", JSON.stringify({ code, fromAttempt, toAttempt, upstreamStatus })),
		onSecurityProbe: handleGatewaySecurityProbe,
		blockIncompleteUsage: BLOCK_INCOMPLETE_USAGE,
		authorize: createRelayAuthorization({
			isAllowed: async (userId, { signal }) => {
				if (!await humanVerification.isVerified(String(userId)) || signal?.aborted) return false;
				return userAccess.isAllowed(userId);
			},
			checkMembership: membershipGate ? (userId, options) => membershipGate.check(Number(userId), options) : undefined,
			allowCachedMembership: true,
			allowedUsers: allow,
			onRetry: (metadata) => console.warn("relay authorization retry", JSON.stringify(metadata)),
			onRecovered: (metadata) => console.log("relay authorization recovered", JSON.stringify(metadata)),
		}),
		upstreamBaseUrl: process.env.TELEGRAM_LLM_BASE_URL,
		upstreamFallbackBaseUrls: [],
		balanceAdmission: "positive",
		upstreamApiKey: process.env.TELEGRAM_LLM_API_KEY,
		resolveUpstream: (selection) => upstreamControl.resolveRequest(selection),
		resolveFallbackModels: async (failedModel, currentEffort, triedModels) => {
			const tried = new Set(triedModels || []);
			if (failedModel) tried.add(failedModel);
			const pool = (hotConfig.get().fallbackModels || []).filter((m) => m && !tried.has(m));
			const routes = [];
			for (const candidate of pool.slice(0, 3)) {
				try {
					const r = await upstreamControl.resolveRequest({ model: candidate, effort: currentEffort });
					const actual = r?.selection?.model || candidate;
					if (r && !tried.has(actual)) {
						tried.add(actual);
						routes.push(r);
					}
				} catch {}
			}
			return routes;
		},
		onModelFallback: ({ code, upstreamStatus, fromModel, toModel }) => console.warn("model relay seamless step fallback", JSON.stringify({ code, upstreamStatus, fromModel, toModel })),
		model: BOT_MODEL_SELECTION.model,
		timeoutMs: 0,
		// Raw-byte idle timeout is disabled by default; the content deadline
		// below handles silent streams without treating heartbeats as progress.
		idleTimeoutMs: nonnegativeInt(process.env.TELEGRAM_LLM_IDLE_TIMEOUT_MS, 0),
		// Abort a request after 120 seconds without real upstream output,
		// including the wait for first content; keepalives do not renew it.
		progressTimeoutMs: nonnegativeInt(process.env.TELEGRAM_LLM_PROGRESS_TIMEOUT_MS, 120000),
		maxTokens: positiveInt(process.env.TELEGRAM_LLM_MAX_TOKENS, 4096),
		maxConcurrent: MAX_ACTIVE_USERS,
		maxBodyBytes: MODEL_RELAY_MAX_BODY_BYTES,
		requestsPerTurn: AUTO_CONTINUE_OUTPUT ? 0 : undefined,
		maxPerUser: Math.max(2, MAX_PER_MINUTE * 2),
		maxScopes: MAX_ACTIVE_USERS === 0 ? 0 : undefined,
		customPromptHost,
	});
	await modelRelay.start();
	artifactOutbox = process.env.TELEGRAM_ARTIFACT_OUTBOX
        ? createArtifactOutbox({ directory: process.env.TELEGRAM_ARTIFACT_OUTBOX,
            onStatus: (counts) => console.log("artifact archive queue", JSON.stringify(counts)) }) : undefined;
    artifactGateway = createArtifactGateway({ telegram: bot.telegram, relay: modelRelay, dataDir: DATA_DIR, withStorage: withRuntimeStorage, disclosureGuard: skillDisclosure,
        onArtifactDelivered: artifactOutbox?.enqueue, onSecurityProbe: handleGatewaySecurityProbe, ...telegramApi.gatewayOptions });
	await artifactGateway.start();
}

bot.use((ctx, next) => {
	panelIngress.middlewareEntered(ctx);
	// Telegraf creates a separate Telegram client for every incoming update.
	installTelegramControlDeadlines(ctx.telegram, telegramDeadlineOptions);
	installTelegramOutputGuard(ctx.telegram, sanitizeTelegramOutput);
	ctx.state.receivedAt = performance.now();
	panelIngress.panelTimingStarted(ctx, ctx.state.receivedAt);
	ctx.state.updateLagMs = ctx.message?.date ? Math.max(0, Date.now() - ctx.message.date * 1000) : 0;
	if (isPrivateActor(ctx)) {
		ctx.state.conversation = conversationReset.capture(String(ctx.from.id));
		ctx.state.taskPriority = ++receivedSequence;
	}
	return panelTiming.receive(ctx, () => {
		void acknowledgePanelCallback(ctx, { isAdmin });
		return next();
	});
});

const panelNavigation = createPanelNavigationGuard({
	isConversationCurrent: (ctx) => !ctx.state?.conversation || conversationReset.isCurrent(ctx.state.conversation),
	coalesceRefreshes: false,
});
panelNavigationMetrics = panelNavigation.metrics;
const updateDispatcher = createUpdateDispatcher({
	onError: logUpdateError,
});
updateDispatcher.limitPolling(bot.telegram);
bot.use(updateDispatcher.middleware);
bot.use((ctx, next) => rmbRedemptionRoutes.trackPrompt(ctx, next));
bot.use(panelNavigation.middleware);
bot.use(panelTiming.complete);
if (membershipGate) bot.use(membershipGate.preflightMiddleware);
bot.use(async (ctx, next) => {
	const rawOperation = /^\/start(?:@\w+)?(?:\s|$)/i.test(ctx.message?.text || "") ? "start"
		: /^\/admin(?:@\w+)?(?:\s|$)/i.test(ctx.message?.text || "") ? "admin:command" : ctx.callbackQuery?.data;
	const operation = /^(?:admin|topup|model|tools|mode|mem|slot|files|sched|qa|lang):[a-z]+(?::|$)/.exec(rawOperation || "")?.[0].replace(/:$/, "") || rawOperation;
	if (!isPrivateActor(ctx) || !["start", "balance:claim", "back:main", "rewards:invite", "rewards:daily", "membership:recheck"].includes(operation)
		&& !/^(?:admin|topup|model|tools|mode|mem|slot|files|sched|qa|lang):[a-z]+$/.test(operation || "")) return next();
	let completed = false;
	try { const result = await next(); completed = true; return result; }
	finally {
		console.log("telegram panel timing", JSON.stringify({
			user: userKey(String(ctx.from.id)), operation, completed,
			accessMs: Math.round(ctx.state.accessMs || 0), membershipMs: Math.round(ctx.state.membershipMs || 0),
			accountMs: Math.round(ctx.state.panelAccountMs || 0), humanMs: Math.round(ctx.state.humanMs || 0),
			claimMs: Math.round(ctx.state.claimMs || 0), inviteLinkMs: Math.round(ctx.state.inviteLinkMs || 0),
			dailyClaimDisplayHit: ctx.state.dailyClaimDisplayHit === true,
			dailyReplyMs: Math.round(ctx.state.dailyReplyMs || 0), topupOrderMs: Math.round(ctx.state.topupOrderMs || 0),
			telegramSendMs: Math.round(ctx.state.panelSendMs || 0), updateLagMs: ctx.state.updateLagMs || 0,
			totalMs: Math.round(performance.now() - ctx.state.receivedAt),
		}));
	}
});
bot.use((ctx, next) => {
	const started = performance.now();
	return userAccess.middleware(ctx, () => {
		ctx.state.accessMs = performance.now() - started;
		return next();
	});
});
if (referrals) bot.use(referrals.captureStart);
bot.use(async (ctx, next) => {
	const started = performance.now();
	let passed = false;
	try {
		return await humanGate.middleware(ctx, () => {
			passed = true;
			ctx.state.humanMs = performance.now() - started;
			return next();
		});
	} finally { if (!passed) ctx.state.humanMs = performance.now() - started; }
});
const taskControls = installTaskControlRoutes(bot, {
	userProfiles, stopUser, onError: (error, userId) => logTurnError(userId, error) });
bot.use(messageReceipts.middleware);

if (membershipGate) bot.use(async (ctx, next) => {
	const started = performance.now();
	let passed = false;
	try {
		return await membershipGate.middleware(ctx, () => {
			passed = true;
			ctx.state.membershipMs = performance.now() - started;
			return next();
		});
	} finally {
		if (!passed) ctx.state.membershipMs = performance.now() - started;
	}
});

bot.use(async (ctx, next) => {
	if (!isPrivateActor(ctx)) return;
	if (ctx.state.conversation && !conversationReset.isCurrent(ctx.state.conversation)) {
		await replyPanelRetry(ctx, "state-changed").catch(() => {});
		return;
	}
	if (membershipGate) return next();
	if (/^\/whoami(?:@\w+)?(?:\s|$)/i.test(ctx.message?.text || "")) {
		await ctx.reply("你的 Telegram 用户 ID：" + ctx.from.id);
		return;
	}
	if (!allow.has(String(ctx.from.id))) return;
	return next();
});

bot.use((ctx, next) => { panelTiming.markAuthorized(ctx); rmbInputShield.restore(ctx); return next(); });

let broadcastService;
try {
	const service = createBroadcastService({ directory: join(DATA_DIR, "broadcasts"), telegram: bot.telegram, registry: userRegistry, isAdmin });
	await service.ready();
	broadcastService = service;
} catch (error) {
	console.error("Administrator broadcast unavailable", JSON.stringify(safeErrorMetadata(error)));
}
// Earlier input routes can consume navigation, so invalidate old management
// input after authorization and before those routes take ownership.
bot.use((ctx, next) => { adminRoutes.cancelForNavigation(ctx); return next(); });
const rmbRedemptionRoutes = installRmbRedemptionRoutes(bot, {
	ledger: tokenLedger,
	unlimitedCodePromo,
	isAlreadyUnlimited: (uid) => invitePromo.isUnlocked(uid),
	userProfiles,
	ensureFreshAccess: async (ctx) => {
		if (!await userAccess.ensureAccess(ctx)) return false;
		if (!membershipGate) return true;
		const res = await membershipGate.check(Number(ctx.from.id), { allowCached: false });
		if (res?.member === true) return true;
		const p = getLangPack(await resolveUserLang(userProfiles, ctx.from?.id));
		await ctx.reply(res?.unavailable ? p.redeemGroupUnavailable : p.redeemNeedGroup).catch(() => {});
		return false;
	},
	onError: (error) => console.error("RMB redemption failed", JSON.stringify(safeErrorMetadata(error))),
});
const adminRoutes = installAdminRoutes(bot, {
	registry: userRegistry, ledger: tokenLedger, isAdmin, isSuperAdmin, timedBans: timedBanStore, broadcast: broadcastService,
	upstreamControl, adminTestUpstream,
	onBanChanged: (userId, banned) => { if (banned) invalidateUser(userId); },
});
bot.use((ctx, next) => {
	if (ctx.callbackQuery && isPrivateActor(ctx) && (ctx.state?.chatFloodBlocked || getChatFloodRemainingMs(ctx.chat?.id) > 15_000)) {
		const rem = getChatFloodRemainingMs(ctx.chat?.id);
		if (rem > 15_000 && !ctx.state?.panelCallbackAcknowledgement) {
			void ctx.answerCbQuery(buildFloodAlertText(rem), { show_alert: true }).catch(() => {});
		}
		return;
	}
	return next();
});
bot.use(panelNavigation.afterAuthorization);
installMainPanelRoutes(bot, { ledger: tokenLedger, isAdmin, invitePromo: unlimitedPromoView, joinUrl: REQUIRED_GROUP_URL || String(process.env.TELEGRAM_COMMUNITY_GROUP_URL || "https://t.me/your_group").trim(), referrals, topupEnabled: USDT_TOPUP_ENABLED, dailyClaimDisplay, userProfiles });
const modelSelection = installModelSelectionRoutes(bot, { preferences: modelPreferences, catalog: modelCatalog,
	catalogForUser: (userId) => adminTestUpstream?.catalogFor(userId) || modelCatalog, defaultModel: BOT_MODEL_SELECTION.model, userProfiles });
const modelStatusMonitor = createModelStatusMonitor({
	providers: upstreamProviders,
	upstreamControl,
	historyFile: join(DATA_DIR, "model-status-history.json"),
	imageFile: join(DATA_DIR, "model-status-card.png"),
	intervalMs: positiveInt(process.env.TELEGRAM_MODEL_STATUS_INTERVAL_MS, 300_000),
	userProfiles,
});
modelStatusMonitor.installRoutes(bot);
void modelStatusMonitor.start().catch((error) => console.error("model status start error", error?.message || error));
const dispatchUserPrompt = (ctx, promptText, operation = "quick-action") =>
	dispatchBackground(ctx, operation, (timing, conversation, turn) => handleText(ctx, promptText, timing, conversation, turn));
mediaCommands = createMediaCommands({
	providers: upstreamProviders, ledger: tokenLedger, isAdmin, isUnlimited: isUnlimitedTokenUser, userAccess, membershipGate,
	targetInputGuard, skillDisclosure, rateLimited, hotConfig, topupEnabled: USDT_TOPUP_ENABLED,
	freeDrawQuotaFile: join(DATA_DIR, "daily-free-draws.json"),
	onSelfTargetProbe: (uid, ctx, error, source) => banUserForSelfProbe(uid, { ctx, source: source || "media_command", reason: error?.probeDetail || "self_target_probe" }),
	onError: (error, uid) => logTurnError(uid, error),
});
mediaCommands.installRoutes(bot);
const workspaceFiles = installWorkspaceFileRoutes(bot, {
	dataDir: DATA_DIR, withStorage: TOOLS_ENABLED ? withRuntimeStorage : undefined,
	disclosureGuard: skillDisclosure,
	toolsEnabled: TOOLS_ENABLED,
	userProfiles,
	onError: (error, uid) => logTurnError(uid, error),
});
installQuickActionRoutes(bot, {
	store: quickActionsStore, modelPreferences, modelCatalog,
	catalogForUser: (userId) => adminTestUpstream?.catalogFor(userId) || modelCatalog,
	defaultModel: BOT_MODEL_SELECTION.model, hotConfig,
	dispatchPrompt: dispatchUserPrompt,
	sanitizeOutput: (text, options) => sanitizeTelegramOutput(text, options),
	synthesizeSpeech: (ctx, text) => mediaCommands.handleSpeak(ctx, text),
	userProfiles,
	onError: (error, uid) => logTurnError(uid, error),
});
userScheduler = createUserScheduler({
	file: join(DATA_DIR, "user-schedules.json"),
	onRemind: async (job) => {
		if (stopping) return;
		if (!await userAccess.isAllowed(job.userId)) return;
		await bot.telegram.sendMessage(Number(job.userId), `⏰ 定时提醒（${job.scheduleLabel}）\n\n${job.text}`, { link_preview_options: { is_disabled: true } });
	},
	onAiJob: async (job) => {
		if (stopping) return;
		if (!await humanVerification.isVerified(job.userId) || !await userAccess.isAllowed(job.userId)) return;
		try { await targetInputGuard.check(job.text); }
		catch (error) {
			if (isSelfTargetProbeError(error)) {
				await banUserForSelfProbe(job.userId, { source: "cron_ai", reason: error?.probeDetail || "self_target_probe" });
			}
			return;
		}
		if (membershipGate) {
			const mem = await membershipGate.check(Number(job.userId), { allowCached: true }).catch(() => null);
			if (mem?.member !== true) return;
		}
		const acc = await tokenLedger.ensureAccount(job.userId);
		if (!hasUnlimitedTokens(job.userId) && (!acc || acc.balanceTokens <= 0)) {
			const lang = await resolveUserLang(userProfiles, job.userId);
			const p = getLangPack(lang);
			await bot.telegram.sendMessage(Number(job.userId), p.lowBalanceCronText, {
				reply_markup: buildLowBalanceKeyboard(USDT_TOPUP_ENABLED, lang),
			}).catch(() => {});
			return;
		}
		const chatId = Number(job.userId);
		const synthCtx = {
			from: { id: chatId, is_bot: false },
			chat: { id: chatId, type: "private" },
			message: { text: job.text, date: Math.floor(Date.now() / 1000) },
			telegram: bot.telegram,
			state: { receivedAt: performance.now(), updateLagMs: 0, taskPriority: ++receivedSequence, conversation: conversationReset.capture(job.userId) },
			reply: (text, extra) => bot.telegram.sendMessage(chatId, text, extra),
			sendChatAction: (action) => bot.telegram.sendChatAction(chatId, action),
		};
		await bot.telegram.sendMessage(chatId, `🤖 定时 AI 任务触发（${job.scheduleLabel}）\n任务：${job.text}`).catch(() => {});
		await dispatchBackground(synthCtx, "cron-ai", (timing, conversation, turn) => handleText(synthCtx, job.text, timing, conversation, turn));
	},
	onError: (error, uid) => console.error("user scheduler error", JSON.stringify({ user: uid ? userKey(uid) : "system", ...safeErrorMetadata(error) })),
});
await userScheduler.ready();
installUserCommands(bot, {
	ledger: tokenLedger, isAdmin, invitePromo: unlimitedPromoView, topupEnabled: USDT_TOPUP_ENABLED,
	modelPreferences, modelSelection, defaultModel: BOT_MODEL_SELECTION.model,
	userProfiles, quickActionsStore, workspaceFiles, scheduler: userScheduler,
	dataDir: DATA_DIR, withStorage: TOOLS_ENABLED ? withRuntimeStorage : undefined,
	hasActiveRuntime: (userId) => runtimeLifecycle.has(userId),
	stopConversationRuntime, workQueue, conversationReset,
	targetInputGuard, skillDisclosure, hotConfig,
	dispatchPrompt: dispatchUserPrompt,
	sanitizeOutput: (text, options) => sanitizeTelegramOutput(text, options),
	mediaCommands,
	onSelfTargetProbe: (uid, ctx, error, source) => banUserForSelfProbe(uid, { ctx, source: source || "user_command", reason: error?.probeDetail || "self_target_probe" }),
	onError: (error, uid) => logTurnError(uid, error),
});
if (usdtTopup) installUsdtTopupRoutes(bot, { topup: usdtTopup, unlimitedCodePromo, isAlreadyUnlimited: isUnlimitedTokenUser, userProfiles, onError: (error) => console.error("USDT topup route failed", JSON.stringify(safeErrorMetadata(error))) });
installOkpayTopupRoutes(bot, { topup: okpayTopup, unlimitedCodePromo, isAlreadyUnlimited: isUnlimitedTokenUser, userProfiles, onError: (error) => console.error("OKPay route failed", JSON.stringify(safeErrorMetadata(error))) });
bot.use((ctx, next) => {
	if (ctx.state.conversation && !conversationReset.isCurrent(ctx.state.conversation)) return;
	return next();
});
installConversationResetRoutes(bot, {
	getConversationRevision: (userId) => conversationReset.capture(userId).generation,
	getChatFloodRemainingMs,
	buildFloodAlertText,
	userProfiles,
	clearConversation: (userId, ctx) => {
		if (stopping) return Promise.reject(new Error("Bot is stopping"));
		return conversationAutostart.begin(userId, {
			clear: () => {
				workspaceFiles.invalidateCache(userId);
				resetStartups.invalidate(userId);
				workQueue.cancel(userId);
				const resetting = conversationReset.clear(userId);
				ctx.state.conversation = conversationReset.capture(userId);
				const resetGeneration = ctx.state.conversation;
				// Reserve priority now; later input must run after this opening turn.
				ctx.state.taskPriority = ++receivedSequence;
				return resetting.then((result) => {
					if (TOOLS_ENABLED) resetStartups.arm(resetGeneration);
					return result;
				});
			},
			start: () => dispatchBackground(ctx, "reset-autostart", (timing, conversation, turn) =>
				handleText(ctx, "女儿", timing, conversation, turn, { resetAutostart: true }), { autostart: true }),
		});
	},
	onError: (error, userId) => logTurnError(userId, error),
});

bot.command("help", async (ctx) => {
	await ctx.reply([
		"📖 极简使用说明",
		"",
		"1️⃣ 直接发文字、语音、图片或文件就能用",
		"2️⃣ 觉得慢或模型限流：发 /model 换模型或切“极速模式”",
		"3️⃣ AI 画图：发 /draw 画面描述（如 /draw 星空下的猫咪）",
		"4️⃣ 多对话互不干扰：发 /chat 切换（共 2 个窗口）",
		"5️⃣ 定时提醒：发 /remind 30m 开会 · 定时让 AI 干活发 /cron daily 09:00 任务",
		"6️⃣ 下载工作区文件：/files · 导出上次回复：/export · 朗读：/speak 文字",
		"7️⃣ 清空对话：/clear · 停止生成：/stop · 主菜单：/start",
		"",
		"🎁 每日免费领 600 万 token，邀请好友得 400 万/人（不封顶，点 /start 领取）。",
	].join("\n"), {
		reply_markup: { inline_keyboard: [[{ text: "🧰 打开更多功能", callback_data: "tools:home" }, { text: "🏠 主菜单", callback_data: "back:main" }]] },
	});
});

bot.command("whoami", async (ctx) => {
	await ctx.reply("你的 Telegram 用户 ID：" + ctx.from.id);
});

const telegramCommand = /^\/[A-Za-z0-9_]{1,32}(?:@[A-Za-z0-9_]{1,32})?(?:\s|$)/;
const literalTextEntities = new Set(["code", "pre", "blockquote", "expandable_blockquote"]);

function looksLikeTelegramCommand(message, text) {
	if (!telegramCommand.test(text)) return false;
	const leadingOffset = message.text.length - message.text.trimStart().length;
	return !message.entities?.some(({ type, offset, length }) =>
		literalTextEntities.has(type) && offset <= leadingOffset && offset + length > leadingOffset);
}

function asksForOtherUsersFinancialData(text) {
	return /(?:查看|看到|查询|查到|拿到|获取|读取|导出)[^。！？\r\n]{0,12}(?:别人|他人|其他(?:人|用户|账号|账户))[^。！？\r\n]{0,18}(?:提现|提款|收入明细|交易记录)/u.test(text);
}

bot.on("text", (ctx) => {
	const text = ctx.message.text.trim();
	if (!text) return;
	if (looksLikeTelegramCommand(ctx.message, text)) return ctx.reply("此指令暂未接入。发送 /start 查看主面板，/clear 清理会话。");
	if (text.startsWith("/") && asksForOtherUsersFinancialData(text)) {
		return ctx.reply("可以协助核对你有权限查看的交易记录，或使用测试数据验证访问权限。");
	}
	return dispatchBackground(ctx, "text", (timing, conversation, turn) => handleText(ctx, text, timing, conversation, turn));
});

bot.on(["document", "photo"], (ctx) => {
	if (!TOOLS_ENABLED) return ctx.reply("当前运行模式只支持文字消息。");
	return dispatchBackground(ctx, "attachment", async (timing, conversation, turn) => {
		const userId = String(ctx.from.id);
		const current = () => !stopping && !turn.signal.aborted && conversationReset.isCurrent(conversation);
		await turn.waitForTurn();
		if (!current() || !await userAccess.ensureAccess(ctx)) return;
		if (membershipGate && !await membershipGate.ensureAccess(ctx)) return;
		if (!current()) return;
		const account = await tokenLedger.ensureAccount(userId);
		if (!current()) return;
		if (!hasUnlimitedTokens(userId) && (!account || account.balanceTokens <= 0 || BLOCK_INCOMPLETE_USAGE && account.pendingUsageTurns > 0)) {
			const lang = await resolveUserLang(userProfiles, userId);
			const p = getLangPack(lang);
			return ctx.reply(p.lowBalanceAttachText, {
				reply_markup: buildLowBalanceKeyboard(USDT_TOPUP_ENABLED, lang),
			});
		}
		if (rateLimited(userId)) return ctx.reply("消息太频繁，请稍等一分钟再试。");
		timing.inputRateChecked = true;
		const caption = String(ctx.message.caption || "请查看这个附件，并根据内容提供帮助。").slice(0, MAX_INPUT_CHARS - 400);
		try { await targetInputGuard.check(caption); }
		catch (error) {
			if (isSelfTargetProbeError(error)) {
				const banRes = await banUserForSelfProbe(userId, { ctx, source: "attachment_caption", reason: error?.probeDetail || "self_target_probe" });
				if (banRes?.exempt) await ctx.reply("⚠️ 检测到本机/内部环境探测特征（管理员豁免封禁，本次操作已拦截）。").catch(() => {});
				return;
			}
			await ctx.reply(userFacingError(error), contentFilterReplyExtra(error)); return;
		}
		// 在保存附件前启动容器，确保每用户限额卷已挂载。
		const { release: releaseRuntime } = await getRuntime(userId, current);
		try {
			await turn.waitForTurn();
			if (!current()) return;
			const attachment = await saveTelegramAttachment(ctx, { dataDir: DATA_DIR, userId, signal: turn.signal, withStorage: withRuntimeStorage, ...telegramApi.attachmentOptions, ...(telegramAttachmentExpectsImage(ctx) ? { maxBytes: 20 * 1024 * 1024 } : {}) });
			workspaceFiles.invalidateCache(userId);
			if (!current()) return;
			const input = await createTelegramAttachmentInput({ attachment, caption, dataDir: DATA_DIR, userId, signal: turn.signal, expectImage: telegramAttachmentExpectsImage(ctx), withStorage: withRuntimeStorage });
			if (!current()) return;
			await handleText(ctx, input, timing, conversation, turn);
		} finally { releaseRuntime(); }
	});
});

bot.on(["voice", "audio"], (ctx) => {
	if (!hotConfig.isEnabled("voiceInput")) return ctx.reply("语音输入功能暂未开启，请发送文字消息。");
	if (!voiceStt.available()) return ctx.reply("语音识别服务暂未就绪，请发送文字消息。");
	return dispatchBackground(ctx, "voice", async (timing, conversation, turn) => {
		const userId = String(ctx.from.id);
		const current = () => !stopping && !turn.signal.aborted && conversationReset.isCurrent(conversation);
		await turn.waitForTurn();
		if (!current() || !await userAccess.ensureAccess(ctx)) return;
		if (membershipGate && !await membershipGate.ensureAccess(ctx)) return;
		if (!current()) return;
		const account = await tokenLedger.ensureAccount(userId);
		if (!current()) return;
		const sttRawCost = hotConfig.get().mediaCosts.sttRawTokens ?? 27777;
		const sttCharged = sttRawCost > 0 ? chargedTokens(sttRawCost) : 0;
		const minVoiceBalance = sttCharged > 0 ? sttCharged + 1 : 1;
		if (!hasUnlimitedTokens(userId) && (!account || account.balanceTokens < minVoiceBalance || BLOCK_INCOMPLETE_USAGE && account.pendingUsageTurns > 0)) {
			const lang = await resolveUserLang(userProfiles, userId);
			const p = getLangPack(lang);
			const needHint = sttCharged > 0 ? p.lowBalanceVoiceNeedHint(formatApproxTokens(sttCharged)) : "";
			await ctx.reply(p.lowBalanceVoiceText(needHint), {
				reply_markup: buildLowBalanceKeyboard(USDT_TOPUP_ENABLED, lang),
			});
			return;
		}
		if (rateLimited(userId)) { await ctx.reply("消息太频繁，请稍等一分钟再试。"); return; }
		timing.inputRateChecked = true;
		const statusMsg = await ctx.reply("🎙 正在识别语音内容…").catch(() => null);
		let result;
		try {
			result = await voiceStt.transcribeTelegramAudio(ctx, {
				localFileRoot: telegramApi.attachmentOptions?.localFileRoot,
				signal: turn.signal,
			});
		} catch (error) {
			if (error?.name === "AbortError" || !current()) return;
			const errMsg = error?.code === "VOICE_TOO_LONG" ? "语音时长超过 3 分钟上限，请分段发送。"
				: error?.code === "VOICE_TOO_LARGE" ? "音频文件过大（上限 15 MB），请压缩后重发。"
				: "语音识别暂时失败，请重试或直接发送文字消息。";
			if (statusMsg?.message_id) await ctx.telegram.editMessageText(ctx.chat.id, statusMsg.message_id, undefined, errMsg).catch(() => {});
			else await ctx.reply(errMsg).catch(() => {});
			return;
		}
		if (!current()) return;
		const transcript = String(result?.text || "").trim();
		if (!transcript) {
			const emptyMsg = "未能从语音中识别出有效文字，请靠近麦克风重试或发送文字。";
			if (statusMsg?.message_id) await ctx.telegram.editMessageText(ctx.chat.id, statusMsg.message_id, undefined, emptyMsg).catch(() => {});
			else await ctx.reply(emptyMsg).catch(() => {});
			return;
		}
		if (!hasUnlimitedTokens(userId) && sttRawCost > 0) {
			await tokenLedger.recordUsage(userId, sttRawCost).catch((err) => logTurnError(userId, err));
		}
		const preview = `🎙 语音识别（${result.duration || "?"}s）：\n${transcript.slice(0, 600)}${transcript.length > 600 ? "…" : ""}`;
		if (statusMsg?.message_id) await ctx.telegram.editMessageText(ctx.chat.id, statusMsg.message_id, undefined, preview).catch(() => {});
		const caption = String(ctx.message?.caption || "").trim();
		const combined = (caption ? `${caption}\n\n[语音内容] ${transcript}` : transcript).slice(0, MAX_INPUT_CHARS);
		await handleText(ctx, combined, timing, conversation, turn);
	});
});

bot.catch(logUpdateError);

const kernelBanSyncTimer = setInterval(() => {
	if (stopping) return;
	const ext = timedBanStore.listExternalBansIfChanged();
	if (!ext?.length) return;
	for (const rec of ext) {
		if (isAdmin(rec.userId) === true) continue;
		const key = `${rec.userId}:${rec.bannedAt}`;
		if (notifiedExternalBans.has(key)) continue;
		notifiedExternalBans.add(key);
		if (notifiedExternalBans.size > 4096) notifiedExternalBans.delete(notifiedExternalBans.keys().next().value);
		invalidateUser(rec.userId);
		if (modelRelay) void modelRelay.revokeUser(rec.userId).catch(() => {});
		if (TOOLS_ENABLED) void stopIsolatedRuntime(userKey(rec.userId)).catch(() => {});
		void notifySelfProbeBan(rec.userId, rec);
	}
}, 2000);
kernelBanSyncTimer.unref?.();

async function shutdown(signal) {
	if (stopping) return;
	stopping = true;
	clearInterval(kernelBanSyncTimer);
	const shutdownStartedAt = performance.now();
	conversationAutostart.stop();
	await referralAbuseService?.close();
	updateDispatcher.stopAccepting();
	workQueue.stopAccepting();
	modelStatusMonitor.stop();
	await targetInputParser.close();
	adminRoutes.close();
	rmbRedemptionRoutes.close();
	await unlimitedCodePromo.flush().catch(() => {});
	await invitePromo.flush().catch(() => {});
	await broadcastService?.close();
	await membershipGate?.flushProofCache?.().catch(() => {});
	membershipGate?.close();
	await userScheduler?.close();
	await voiceStt.close();
	await usdtTopup?.close();
	await okpayTopup?.close();
	bot.stop(signal);
	for (const [userId] of runtimeLifecycle.entries) workQueue.cancel(userId);
	await runtimeLifecycle.drain();
	if (artifactGateway) await artifactGateway.close();
	if (artifactOutbox) await artifactOutbox.flush();
	if (modelRelay) await modelRelay.close();
	await workQueue.drain(30000);
	await updateDispatcher.drain(30000);
	await outputGuardPool.close();
	panelTiming.close();
	panelIngress.close();
	panelNavigation.close();
	await conversationReset.drain();
	await taskControls.drain();
	// Bound only notification draining; keep the existing verification drain.
	const referralDrain = referrals?.close({ timeoutMs: Math.max(0, Math.floor(Math.min(5000,
		75000 - (performance.now() - shutdownStartedAt)))) });
	await humanGate.drain();
	await referralDrain;
	await Promise.allSettled([
		humanVerification.flush(),
		userProfiles.flush(),
		modelPreferences.flush(),
	]);
	await tokenLedger.flush();
	await userRegistry.flush();
	process.exit(0);
}

process.once("SIGINT", () => void shutdown("SIGINT"));
process.once("SIGTERM", () => void shutdown("SIGTERM"));

panelStartup.routesReadyMs = Math.round(performance.now());
const [knownUserIds] = await Promise.all([
	(async () => {
		const ids = [...new Set([...admins, ...await tokenLedger.listKnownUserIds()])];
		// Keep durable recovery batches ordered, while independent command
		// registration uses the network. Polling starts only after both finish.
		for (let offset = 0; offset < ids.length; offset += 512) {
			await userRegistry.recoverKnownProfiles(ids.slice(offset, offset + 512));
		}
		timedBanStore.registerRuntimeKeys(ids, opaqueUserKey);
		return ids;
	})(),
	telegramStartupStep("command registration", () => configureCommandMenu(bot.telegram, { adminUserIds: [...admins] })),
	membershipGate ? Promise.all([
		membershipGate.loadProofCache().then((n) => { if (n) console.log("Loaded cached group membership proofs:", n); }).catch(() => {}),
		membershipGate.readiness().catch(() => {}),
	]) : undefined,
]);
panelStartup.menuAndProfilesReadyMs = Math.round(performance.now());
if (usdtTopup) void usdtTopup.start().catch((error) => console.error("USDT topup startup failed", JSON.stringify(safeErrorMetadata(error))));
userScheduler?.start();
await telegramStartupStep("polling", () => bot.launch({ allowedUpdates: ["message", "callback_query", "chat_member", "my_chat_member"] }, () => {
	void resumeConfirmedConversationResets(knownUserIds).catch((error) =>
		console.error("conversation reset recovery failed", JSON.stringify(safeErrorMetadata(error))));
	console.log("telegram panel startup milestones", JSON.stringify({ ...panelStartup, pollingReadyMs: Math.round(performance.now()) }));
	console.log("Telegram bot authenticated: @" + bot.botInfo.username + "; starting long polling; active-user limit:", MAX_ACTIVE_USERS || "unlimited");
	console.log("DSH custom prompt replace mode enabled:", TOOLS_ENABLED && Boolean(customPromptHost));
	console.log("Conversation reset autostart enabled: true");
	console.log("Group membership gate enabled:", Boolean(membershipGate));
	console.log("One-time human verification enabled: random same-width +/- (1d or 2d, answer<=30) or 1-9 multiplication; 3 attempts; 300 second cooldown");
	console.log("Administrator broadcast enabled:", Boolean(broadcastService));
	console.log("Isolated execution tools enabled:", TOOLS_ENABLED);
	console.log("Token ledger enabled; daily reward: 6000000; referral reward: 4000000; usage multiplier: text 11.0 / tool(cached 3.2, uncached 5.0, output 15.0)");
	console.log("Invite unlimited promo ready", JSON.stringify(invitePromo.describe()));
	console.log("Unlimited code promo ready", JSON.stringify(unlimitedCodePromo.describe()));
	console.log("USDT TRC20 automatic topup enabled:", USDT_TOPUP_ENABLED);
	console.log("Incomplete usage blocks further requests:", BLOCK_INCOMPLETE_USAGE);
	console.log("Administrator console enabled; supervisor configured; recovered user identities:", knownUserIds.length);
}));
