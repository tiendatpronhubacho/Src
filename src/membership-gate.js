import { randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename, unlink } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { topupCallbackPolicy } from "./panel-callbacks.js";
import { isOwnBotCallback, isPrivateActor, synchronousAdminRole } from "./admin-auth.js";
import { isPanelNavigationCurrent } from "./panel-navigation-guard.js";

const RECHECK = "membership:recheck";
const PANEL_TEXT = "加入群聊后，即可免费使用机器人。";
const RETRY_TEXT = "暂未检测到你加入群聊，请加入后再试。";
const UNAVAILABLE_TEXT = "暂时无法确认入群状态，请稍后再试。如果你已入群，无需重新加入或连续点击。";
const ADMIN_TEXT = "管理员正在配置入群检测，请稍后重试。";
const MEMBER_STATUSES = new Set(["creator", "administrator", "member", "restricted", "left", "kicked"]);
// Opening a reset confirmation cannot clear data. Its one-time confirm action
// remains fresh below, immediately before the destructive operation.
const READ_ONLY_PANEL_CALLBACKS = new Set(["back:main", "balance:claim", "rewards:invite", "conversation:clear", "conversation:new", "tools:home", "tools:draw_tip", "mode:home", "slot:home", "sched:home", "qa:export", "lang:home"]);
const READ_ONLY_EXTRA_PANEL_CALLBACK = /^(?:mode:pick:(?:default|fast|research|writer|coder)|lang:set:[a-z]{2}(?:-[A-Z]{2})?|files:(?:page|refresh):\d{1,3})$/;
const FAST_PANEL_CALLBACKS = new Set(["rewards:daily", "media:redraw"]);
const FAST_EXTRA_PANEL_CALLBACK = /^(?:slot:switch:[1-5]|model:pick:[a-f0-9]{20}|conversation:reset:confirm:[A-Za-z0-9_-]{16}|qa:(?:retry|continue|switch_retry|fast_retry|tts|export(?::(?:md|html|txt))?)|files:(?:get|del|delok):[a-f0-9]{14}|sched:del:[a-f0-9]{10}|mem:(?:home|clear|del:[a-f0-9]{8})|topup:(?:pay:(?:usdt|okpay):(?:5|10|20|30|40|50|80|unl10|unl13)|cancel:[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}))$/;
// Legacy effort picks now only reopen the model menu, exactly like effort/home.
const READ_ONLY_MODEL_CALLBACK = /^model:(?:home|status(?::refresh)?|effort(?::pick:[a-z][a-z0-9_-]{0,31})?|page:\d{1,4})$/;
// Cancel only consumes the caller's pending confirmation and closes that UI.
// The route still checks private ownership, nonce, message, expiry and revision;
// it cannot clear data. Confirm keeps its fresh membership read below.
const READ_ONLY_RESET_CANCEL = /^conversation:reset:cancel:[A-Za-z0-9_-]{16}$/;
const READ_ONLY_ADMIN_CALLBACK = /^admin:(?:home|page:\d+|user:[1-9]\d*|balances(?::[a-f0-9]{16}:\d+)?|results:[a-f0-9]{16}:\d+)$/;
const FRESH_PANEL_CALLBACKS = new Set(["rewards:daily", "topup:cny:redeem", RECHECK]);
const FRESH_MODEL_CALLBACK = /^model:pick:[a-f0-9]{20}$/;
const FRESH_ADMIN_CALLBACK = /^admin:(?:search|cancel|broadcast(?::(?:start|status|pause|resume|cancel):[a-f0-9]{16})?|confirm:[a-f0-9]{32}|(?:add|deduct|message|ban|unban):[1-9]\d*)$/;
const FRESH_RESET_CALLBACK = /^conversation:reset:confirm:[A-Za-z0-9_-]{16}$/;
const PREFLIGHT_TTL_MS = 2000;
// This capability is never exported: public check() cannot opt into the longer
// navigation proof, even when another caller supplies allowCached: true.
const NAVIGATION = Symbol("read-only navigation proof");
const MODEL_PREFERENCE = Symbol("model preference standard proof");
const ACCESS_OBSERVATION = Symbol("current access observation");
const ACCESS_LOCK = Symbol("membership read lock");
const TEXT_MESSAGE = Symbol("ordinary private message");
const completedEffectsAvailability = new WeakMap();

// Only the referral service's durable completion branch issues this result.
// Other successful checks can still have an unbound start or pending reward.
export function completedMembershipEffects(available) {
	const result = Object.freeze({ rewarded: false });
	completedEffectsAvailability.set(result, available);
	return result;
}

function isOrdinaryReadOnlyPanel(ctx) {
	if (ctx.chat?.type !== "private" || String(ctx.chat.id) !== String(ctx.from?.id)) return false;
	if (ctx.callbackQuery) return READ_ONLY_PANEL_CALLBACKS.has(ctx.callbackQuery.data)
		|| typeof ctx.callbackQuery.data === "string" && (topupCallbackPolicy(ctx.callbackQuery.data)?.allowCached === true
			|| READ_ONLY_ADMIN_CALLBACK.test(ctx.callbackQuery.data) || READ_ONLY_MODEL_CALLBACK.test(ctx.callbackQuery.data)
			|| READ_ONLY_EXTRA_PANEL_CALLBACK.test(ctx.callbackQuery.data)
			|| READ_ONLY_RESET_CANCEL.test(ctx.callbackQuery.data));
	const message = ctx.message || ctx.update?.message;
	const text = message?.text;
	if (typeof text !== "string") return false;
	const match = /^\/(?:start|clear|new|admin|help|whoami|model|status|thinking|think|mode|chat|sessions|files|balance|ctx|talkshow|bg|mod|export|lang|language)(?:@([A-Za-z0-9_]+))?(?:\s|$)/.exec(text);
	if (!match || match[1] && match[1].toLowerCase() !== ctx.botInfo?.username?.toLowerCase()) return false;
	const command = message.entities?.find((entity) => entity.type === "bot_command" && entity.offset === 0);
	return command?.length === text.split(/\s/, 1)[0].length;
}

function canPreflightPanel(ctx) {
	if (isOrdinaryReadOnlyPanel(ctx)) return true;
	if (ctx.chat?.type !== "private" || String(ctx.chat.id) !== String(ctx.from?.id)) return false;
	const data = ctx.callbackQuery?.data;
	if (ctx.callbackQuery) return typeof data === "string" && (FRESH_PANEL_CALLBACKS.has(data)
		|| FRESH_MODEL_CALLBACK.test(data) || topupCallbackPolicy(data)
		|| FRESH_ADMIN_CALLBACK.test(data) || FRESH_RESET_CALLBACK.test(data));
	const message = ctx.message || ctx.update?.message;
	const text = message?.text;
	if (typeof text !== "string") return false;
	const match = /^\/(?:admin|clear|new|help|whoami|cancel)(?:@([A-Za-z0-9_]+))?(?:\s|$)/.exec(text);
	if (!match || match[1] && match[1].toLowerCase() !== ctx.botInfo?.username?.toLowerCase()) return false;
	const command = message.entities?.find((entity) => entity.type === "bot_command" && entity.offset === 0);
	return command?.length === text.split(/\s/, 1)[0].length;
}

export function isGroupMember(member) {
	return ["member", "administrator", "creator"].includes(member?.status)
		|| (member?.status === "restricted" && member.is_member === true);
}

function hasMembershipStatus(member) {
	return MEMBER_STATUSES.has(member?.status)
		&& (member.status !== "restricted" || typeof member.is_member === "boolean");
}

function retryDelay(error) {
	const seconds = Number(error?.response?.parameters?.retry_after);
	if (Number.isFinite(seconds) && seconds > 0) return Math.ceil(seconds * 1000);
	// A timed-out read has not confirmed membership. Retry that read promptly;
	// only Telegram's explicit flood-control delay requires a longer backoff.
	return error?.code === "TELEGRAM_REQUEST_TIMEOUT" ? 1000 : 10000;
}

export function createMembershipGate(telegram, options) {
	const isAdmin = typeof options.isAdmin === "function" ? options.isAdmin : undefined;
	const fastPanelCallbacks = options.fastPanelCallbacks === true;
	function isAdminBypass(userId) {
		return Boolean(isAdmin) && userId !== undefined && userId !== null
			&& synchronousAdminRole(isAdmin, String(userId)) === true;
	}
	function isFastCachedPanelCallback(ctx) {
		if (!fastPanelCallbacks || !ctx.callbackQuery || ctx.chat?.type !== "private"
			|| String(ctx.chat.id) !== String(ctx.from?.id)) return false;
		const data = ctx.callbackQuery.data;
		return typeof data === "string" && (FAST_PANEL_CALLBACKS.has(data) || FAST_EXTRA_PANEL_CALLBACK.test(data));
	}
	function isReadOnlyPanel(ctx) {
		return isOrdinaryReadOnlyPanel(ctx) || isFastCachedPanelCallback(ctx) || options.dailyClaimDisplay?.prepare(ctx) === true;
	}
	const { groupId, joinUrl } = options;
	if (!groupId || !joinUrl) throw new Error("A required group ID and join URL are needed");
	const url = new URL(joinUrl);
	if (url.protocol !== "https:" || url.hostname !== "t.me") throw new Error("The group join URL must use https://t.me");
	const now = options.now || Date.now;
	const setTimer = options.setTimer || setTimeout;
	const clearTimer = options.clearTimer || clearTimeout;
	const interval = options.pollIntervalMs || 5000;
	const maxIdlePollDelay = Math.max(interval, Number.isSafeInteger(options.maxIdlePollDelayMs) && options.maxIdlePollDelayMs > 0 ? options.maxIdlePollDelayMs : 30000);
	const lifetime = options.panelLifetimeMs || 15 * 60000;
	const maxPanels = options.maxPanels || 2000;
	const maxAdminTtl = fastPanelCallbacks ? 1800000 : 10000;
	const adminTtl = Math.min(options.readinessTtlMs || maxAdminTtl, maxAdminTtl);
	const configuredPanelTtl = options.panelMembershipTtlMs ?? 0;
	if (!Number.isSafeInteger(configuredPanelTtl) || configuredPanelTtl < 0) throw new Error("Panel membership cache lifetime must be nonnegative");
	const maxPanelTtl = fastPanelCallbacks ? 6 * 3600000 : 30000;
	const maxNavigationTtl = fastPanelCallbacks ? 14 * 24 * 3600000 : 300000;
	const panelTtl = Math.min(configuredPanelTtl, maxPanelTtl);
	const navigationTtl = options.panelNavigationTtlMs ?? 0;
	if (!Number.isSafeInteger(navigationTtl) || navigationTtl < 0 || navigationTtl > maxNavigationTtl
		|| navigationTtl > 0 && (navigationTtl < 30000 || !panelTtl)) throw new Error("Navigation proof lifetime must be zero or between 30000 and " + maxNavigationTtl + " milliseconds with panel caching enabled");
	const navigationSoftTtl = Number.isSafeInteger(options.panelNavigationSoftTtlMs) && options.panelNavigationSoftTtlMs >= 30000
		? Math.min(options.panelNavigationSoftTtlMs, navigationTtl || maxNavigationTtl)
		: (fastPanelCallbacks ? 300000 : 30000);
	const proofCacheFile = typeof options.proofCacheFile === "string" && options.proofCacheFile.trim() ? resolve(options.proofCacheFile) : undefined;
	let proofCacheDirty = false;
	let proofCacheTimer;
	let proofCacheWrite = Promise.resolve();
	const cacheModelPreferenceChanges = options.cacheModelPreferenceChanges ?? false;
	const cacheTextMembership = options.cacheTextMembership === true;
	if (typeof cacheModelPreferenceChanges !== "boolean") throw new Error("Model preference caching must be boolean");
	const navigationProofs = new Map();
	const completedPanelEffects = new Map();
	const completedTextEffects = new WeakMap();
	const navigationRefreshQueue = new Map();
	const warmWindow = options.panelWarmWindowMs ?? (panelTtl ? 90000 : 0);
	if (!Number.isSafeInteger(warmWindow) || warmWindow < 0 || warmWindow > 90000) throw new Error("Panel warming lifetime must be between zero and 90000 milliseconds");
	// User navigation renews interest. Background work never renews interest.
	const warmUsers = new Map();
	const warmRequests = new Set();
	const warmInterval = 1000, maxWarmUsers = 128, maxWarmRequests = 4;
	let warmTimer, warmRetryAt = 0;
	const warmCounters = { requests: 0, memberRequests: 0, readinessRequests: 0,
		succeeded: 0, failed: 0, superseded: 0, navigationHits: 0, navigationMisses: 0,
		navigationFreshHits: 0, navigationExtendedHits: 0, navigationProofMisses: 0,
		modelPreferenceHits: 0, modelPreferenceMisses: 0 };
	Object.assign(warmCounters, { accountPanelEffectHits: 0, navigationLockBypassAttempts: 0, navigationLockBypasses: 0,
		navigationLockFallbacks: 0, navigationLockRevoked: 0 });
	const verifiedPanels = new Map();
	const pendingPanelReads = new Map();
	// Observations live only while a check or access decision is in flight.
	const observations = new Map();
	const preparations = new WeakMap();
	const eventPreparations = new WeakMap();
	const handledMembershipEvents = new WeakSet();
	let botVersion = {};
	let readinessVersion = {};
	const panels = new Map();
	const userPanels = new Map();
	let latestPanelKey;
	let latestPanelTouch = -Infinity;
	let latestTouchDirty = false;
	// A failed send may already have been delivered. Bound reminders while its
	// outcome is unknown; this state never grants membership or bypasses checks.
	const uncertainNotices = new Map();
	const removedPanels = new Set();
	const locks = new Map();
	const activeLocks = new Map();
	const navigationAdmissions = new WeakMap();
	const markup = { inline_keyboard: [
		[{ text: "点击进入群聊", url: joinUrl }],
		[{ text: "我已经进入", callback_data: RECHECK }],
	] };
	let botId = options.botId;
	let identityPromise;
	let adminState;
	let adminPromise;
	let timer;
	let polling = false;
	let closed = false;
	let retryAt = 0;

	function cachedModelPreference(ctx) {
		return cacheModelPreferenceChanges && ctx.chat?.type === "private" && String(ctx.chat.id) === String(ctx.from?.id)
			&& typeof ctx.callbackQuery?.data === "string" && FRESH_MODEL_CALLBACK.test(ctx.callbackQuery.data);
	}

	function cachedOrdinaryText(ctx) {
		if (!cacheTextMembership || ctx.callbackQuery || !isPrivateActor(ctx)) return false;
		const message = ctx.message || ctx.update?.message;
		return message?.from?.id === ctx.from?.id
			&& Number.isSafeInteger(message.message_id) && message.message_id > 0
			&& typeof message.text === "string" && /^[^\s/]/u.test(message.text.trimStart());
	}

	function observeUser(userId) {
		const key = String(userId);
		const observation = { key, botVersion, readinessVersion, invalidated: false };
		let pending = observations.get(key);
		if (!pending) observations.set(key, pending = new Set());
		pending.add(observation);
		return observation;
	}

	function releaseObservation(observation) {
		const pending = observations.get(observation.key);
		pending?.delete(observation);
		if (pending?.size === 0) observations.delete(observation.key);
	}

	function revoked(observation) {
		return closed || observation.invalidated || observation.botVersion !== botVersion;
	}

	function interrupted(observation) {
		return revoked(observation) || observation.readinessVersion !== readinessVersion;
	}

	function scheduleProofCacheFlush() {
		if (!proofCacheFile || closed) return;
		proofCacheDirty = true;
		if (proofCacheTimer !== undefined) return;
		proofCacheTimer = setTimer(() => {
			proofCacheTimer = undefined;
			void flushProofCache().catch(() => {});
		}, 300000);
		proofCacheTimer?.unref?.();
	}

	function exportProofs() {
		const time = now();
		const out = [];
		for (const [k, p] of navigationProofs) {
			if (p.botVersion !== botVersion) continue;
			const age = time - p.checkedAt;
			if (age >= 0 && age < navigationTtl) out.push([k, p.checkedAt]);
		}
		return out;
	}

	function importProofs(entries) {
		if (!navigationTtl || closed || !Array.isArray(entries)) return 0;
		const time = now();
		const swrClampOffset = Math.min(navigationSoftTtl, Math.max(0, navigationTtl - 1000));
		let count = 0;
		for (const item of entries) {
			if (!Array.isArray(item) || item.length < 2) continue;
			const key = String(item[0]);
			const ts = Number(item[1]);
			if (!/^[1-9]\d*$/.test(key) || !Number.isSafeInteger(ts) || ts <= 0) continue;
			const age = time - ts;
			if (age < 0 || age >= navigationTtl) continue;
			if (navigationProofs.has(key)) continue;
			// Force first post-restart click to trigger non-blocking background SWR verification
			const seededAt = Math.min(ts, time - swrClampOffset);
			navigationProofs.set(key, { checkedAt: seededAt, botVersion });
			if (navigationProofs.size > maxPanels) navigationProofs.delete(navigationProofs.keys().next().value);
			if (panelTtl && age < panelTtl && !verifiedPanels.has(key)) {
				verifiedPanels.set(key, { checkedAt: ts });
				if (verifiedPanels.size > maxPanels) verifiedPanels.delete(verifiedPanels.keys().next().value);
			}
			count++;
		}
		return count;
	}

	async function flushProofCache() {
		if (!proofCacheFile) return 0;
		proofCacheWrite = proofCacheWrite.catch(() => {}).then(async () => {
			if (!proofCacheDirty) return 0;
			proofCacheDirty = false;
			const proofs = exportProofs();
			const payload = JSON.stringify({ version: 1, groupId: String(groupId), savedAt: now(), proofs }) + "\n";
			await mkdir(dirname(proofCacheFile), { recursive: true, mode: 0o700 });
			const tmp = proofCacheFile + "." + randomUUID() + ".tmp";
			let handle;
			try {
				handle = await open(tmp, "wx", 0o600);
				await handle.writeFile(payload, "utf8");
				await handle.sync();
				await handle.close(); handle = undefined;
				await rename(tmp, proofCacheFile);
			} finally {
				await handle?.close().catch(() => {});
				await unlink(tmp).catch(() => {});
			}
			return proofs.length;
		});
		return proofCacheWrite;
	}

	async function loadProofCache() {
		if (!proofCacheFile || !navigationTtl || closed) return 0;
		try {
			const parsed = JSON.parse(await readFile(proofCacheFile, "utf8"));
			if (parsed?.version !== 1 || String(parsed.groupId) !== String(groupId)) return 0;
			return importProofs(parsed.proofs);
		} catch { return 0; }
	}

	function invalidateMember(userId, currentObservations = []) {
		const key = String(userId);
		completedPanelEffects.delete(key);
		verifiedPanels.delete(key);
		if (navigationProofs.delete(key)) scheduleProofCacheFlush();
		navigationRefreshQueue.delete(key);
		warmUsers.delete(key);
		if (!warmUsers.size && !navigationRefreshQueue.size) stopWarmTimer();
		pendingPanelReads.delete(key);
		for (const observation of observations.get(key) || []) if (!currentObservations.includes(observation)) observation.invalidated = true;
	}

	function rememberVerified(key, checkedAt) {
		if (!panelTtl) return;
		verifiedPanels.delete(key);
		verifiedPanels.set(key, { checkedAt });
		if (verifiedPanels.size > maxPanels) verifiedPanels.delete(verifiedPanels.keys().next().value);
	}

	function rememberNavigationProof(key, checkedAt) {
		if (!navigationTtl || closed) return;
		navigationProofs.delete(key);
		navigationProofs.set(key, { checkedAt, botVersion });
		if (navigationProofs.size > maxPanels) {
			const oldest = navigationProofs.keys().next().value;
			navigationProofs.delete(oldest);
			navigationRefreshQueue.delete(oldest);
		}
		scheduleProofCacheFlush();
	}

	function navigationReadiness() {
		const age = adminState && now() - adminState.checkedAt;
		return navigationTtl && adminState?.result.ready && age >= 0 && age < navigationTtl ? adminState.result : undefined;
	}

	function navigationProof(key) {
		const proof = navigationProofs.get(key);
		const age = proof && now() - proof.checkedAt;
		if (!proof || proof.botVersion !== botVersion || age < 0 || age >= navigationTtl) {
			navigationProofs.delete(key);
			navigationRefreshQueue.delete(key);
			return;
		}
		return navigationReadiness() ? proof : undefined;
	}

	function clearNavigationProofs() {
		completedPanelEffects.clear();
		if (navigationProofs.size) scheduleProofCacheFlush();
		navigationProofs.clear();
		navigationRefreshQueue.clear();
		if (!warmUsers.size) stopWarmTimer();
	}

	function queueNavigationRefresh(key, proof) {
		if (proof.refreshing || navigationRefreshQueue.has(key)) return;
		if (now() - proof.checkedAt < navigationSoftTtl && now() - adminState.checkedAt < navigationSoftTtl) return;
		navigationRefreshQueue.set(key, proof);
		scheduleWarming();
	}

	function refreshNavigationProof(key, proof) {
		const observation = observeUser(key);
		proof.refreshing = requestPanelMember(Number(key), observation).then((fresh) => {
			if (interrupted(observation) || navigationProofs.get(key) !== proof) return;
			if (fresh.unavailable || !isGroupMember(fresh.member) || !navigationReadiness()) {
				invalidateMember(key);
				return false;
			}
			// Only an actual successful member RPC advances either proof. This
			// refresh cannot award money or repeat durable membership effects.
			rememberVerified(key, fresh.checkedAt);
			rememberNavigationProof(key, fresh.checkedAt);
			return true;
		}).finally(() => { releaseObservation(observation); delete proof.refreshing; });
		return proof.refreshing;
	}

	function unavailable() {
		return { member: false, unavailable: true, reason: "temporarily_unavailable", retryAfterMs: interval };
	}

	function withUser(userId, action) {
		const key = String(userId);
		const previous = locks.get(key) || Promise.resolve();
		const lock = { key, waitingRead: false };
		const next = previous.catch(() => {}).then(async () => {
			activeLocks.set(key, lock);
			try { return await action(lock); }
			finally { if (activeLocks.get(key) === lock) activeLocks.delete(key); }
		});
		lock.tail = next;
		locks.set(key, next);
		return next.finally(() => { if (locks.get(key) === next) locks.delete(key); });
	}

	function canBypassReadLock(key, lock) {
		return lock?.waitingRead === true && lock.borrowable === true && activeLocks.get(key) === lock && locks.get(key) === lock.tail
			&& ![...observations.get(key) || []].some(observation => observation.memberReadFailed)
			&& !userPanels.has(key);
	}

	function trackMemberRead(observation, request) {
		if (!request) return request;
		return request.then(result => {
			// A preflight may finish while its final gate is still queued. Its
			// negative observation must block borrowed navigation immediately.
			if (result.unavailable || !isGroupMember(result.member)) observation.memberReadFailed = true;
			return result;
		});
	}

	function cachedReadiness() {
		const readinessTtl = adminState?.result.reason === "temporarily_unavailable"
			? Math.min(adminTtl, adminState.result.retryAfterMs) : adminTtl;
		const age = adminState && now() - adminState.checkedAt;
		return adminState && age >= 0 && age < readinessTtl ? { state: adminState, age } : undefined;
	}

	function refreshReadiness() {
		if (adminPromise) return adminPromise;
		adminPromise = (async () => {
			const previousState = adminState;
			let result;
			try {
				if (!botId) {
					identityPromise ||= telegram.getMe().then((identity) => identity.id).catch((error) => {
						identityPromise = undefined;
						throw error;
					});
					botId = await identityPromise;
				}
				const member = await telegram.getChatMember(groupId, botId);
				result = ["administrator", "creator"].includes(member?.status)
					? { ready: true, reason: undefined, retryAfterMs: 0 }
					: { ready: false, reason: hasMembershipStatus(member) ? "bot_not_admin" : "invalid_membership_response", retryAfterMs: adminTtl };
			} catch (error) {
				result = { ready: false, reason: "temporarily_unavailable", retryAfterMs: retryDelay(error) };
				const floodSeconds = Number(error?.response?.parameters?.retry_after);
				if (Number.isFinite(floodSeconds) && floodSeconds > 0) warmRetryAt = Math.max(warmRetryAt, now() + result.retryAfterMs);
			}
			if (closed) return { ready: false, reason: "temporarily_unavailable", retryAfterMs: interval };
			// A membership event received during the request is newer than its response.
			// A late response cannot revive that event's already expired positive cache.
			if (adminState !== previousState) return cachedReadiness()?.state.result
				?? { ready: false, reason: "temporarily_unavailable", retryAfterMs: interval };
			adminState = { result, checkedAt: now() };
			if (!result.ready) {
				clearWarming();
				if (result.reason !== "temporarily_unavailable") {
					clearNavigationProofs();
					if (navigationTtl) { readinessVersion = {}; verifiedPanels.clear(); pendingPanelReads.clear(); }
				}
			}
			return result;
		})().finally(() => { adminPromise = undefined; });
		return adminPromise;
	}

	async function readiness() {
		if (closed) return { ready: false, reason: "temporarily_unavailable", retryAfterMs: interval };
		const cached = cachedReadiness();
		if (cached) {
			// Refresh only a still-valid positive observation, sharing one request.
			// Hits never move checkedAt: once the original TTL ends, callers must
			// await this request. A failed refresh replaces the positive cache.
			if (cached.state.result.ready && cached.age >= adminTtl / 2) void refreshReadiness().catch(() => {});
			return cached.state.result;
		}
		return refreshReadiness();
	}

	// One shared bot-readiness RPC serves multiple callers. Only detach this
	// wait on cancellation; never abort the transport used by the other callers.
	async function observeReadiness(promise, signal) {
		if (!signal) return promise;
		if (signal.aborted) return undefined;
		let cancel;
		const stopped = new Promise(resolve => { cancel = () => resolve(undefined); });
		signal.addEventListener("abort", cancel, { once: true });
		try { return await Promise.race([promise, stopped]); }
		finally { signal.removeEventListener("abort", cancel); }
	}

	async function requestMember(userId, signal) {
		try {
			signal?.throwIfAborted();
			const member = signal && typeof telegram.callApi === "function"
				? await telegram.callApi("getChatMember", { chat_id: groupId, user_id: userId }, { signal })
				: await telegram.getChatMember(groupId, userId);
			return { member, checkedAt: now() };
		}
		catch (error) {
			const retryAfterMs = retryDelay(error);
			const floodSeconds = Number(error?.response?.parameters?.retry_after);
			if (Number.isFinite(floodSeconds) && floodSeconds > 0) warmRetryAt = Math.max(warmRetryAt, now() + retryAfterMs);
			return { unavailable: true, retryAfterMs };
		}
	}


	function requestPanelMember(userId, observation) {
		const existing = pendingPanelReads.get(observation.key);
		if (existing && !interrupted(existing.observation)) return existing.promise;
		const entry = { observation, promise: undefined };
		entry.promise = requestMember(userId).finally(() => {
			if (pendingPanelReads.get(observation.key) === entry) pendingPanelReads.delete(observation.key);
		});
		pendingPanelReads.set(observation.key, entry);
		return entry.promise;
	}

	function refreshVerifiedPanel(userId, cached) {
		if (cached.refreshing) return cached.refreshing;
		const key = String(userId), refreshObservation = observeUser(userId);
		cached.refreshing = requestPanelMember(userId, refreshObservation).then((fresh) => {
			// A newer foreground result, membership event, or shutdown wins.
			if (interrupted(refreshObservation) || verifiedPanels.get(key) !== cached) return;
			if (fresh.unavailable || !isGroupMember(fresh.member) || adminState && !adminState.result.ready) {
				invalidateMember(userId);
				return false;
			}
			rememberVerified(key, fresh.checkedAt);
			return true;
		}).finally(() => {
			releaseObservation(refreshObservation);
			delete cached.refreshing;
		});
		return cached.refreshing;
	}

	function stopWarmTimer() {
		if (warmTimer !== undefined) clearTimer(warmTimer);
		warmTimer = undefined;
	}

	function clearWarming() {
		warmUsers.clear();
		stopWarmTimer();
	}

	function scheduleWarming() {
		if (closed || !panelTtl || (!warmWindow || !warmUsers.size) && !navigationRefreshQueue.size || warmTimer !== undefined) return;
		warmTimer = setTimer(() => {
			warmTimer = undefined;
			try { warmNavigation(); }
			finally { scheduleWarming(); }
		}, warmInterval);
		warmTimer?.unref?.();
	}

	function rememberNavigation(userId) {
		// The opt-in navigation policy refreshes only on navigation demand.
		// It never generates periodic traffic for users merely sitting idle.
		if (navigationTtl) return;
		if (closed || !panelTtl || !warmWindow) return;
		const key = String(userId), cached = verifiedPanels.get(key), time = now();
		if (!cached || time < cached.checkedAt || time - cached.checkedAt >= panelTtl) return;
		warmUsers.delete(key);
		warmUsers.set(key, { touchedAt: time });
		if (warmUsers.size > maxWarmUsers) warmUsers.delete(warmUsers.keys().next().value);
		scheduleWarming();
	}

	function warmNavigation() {
		if (closed) return;
		const time = now();
		if (navigationTtl) {
			for (const [key, proof] of navigationRefreshQueue) {
				if (navigationProof(key) !== proof) navigationRefreshQueue.delete(key);
			}
			if (!navigationRefreshQueue.size || time < warmRetryAt) return;
			let started = 0;
			if (time - adminState.checkedAt >= navigationSoftTtl && !adminPromise && warmRequests.size < maxWarmRequests) {
				trackWarmRequest(refreshReadiness(), true);
				started++;
			}
			for (const [key, proof] of navigationRefreshQueue) {
				if (started >= maxWarmRequests || warmRequests.size >= maxWarmRequests || pendingPanelReads.size >= Math.min(maxPanels, 8)) break;
				navigationRefreshQueue.delete(key);
				if (navigationProof(key) !== proof || proof.refreshing || time - proof.checkedAt < navigationSoftTtl) continue;
				trackWarmRequest(refreshNavigationProof(key, proof), false);
				started++;
			}
			return;
		}
		for (const [key, interest] of warmUsers) {
			const cached = verifiedPanels.get(key);
			if (time < interest.touchedAt || time - interest.touchedAt >= warmWindow
				|| !cached || time < cached.checkedAt || time - cached.checkedAt >= panelTtl) warmUsers.delete(key);
		}
		if (!warmUsers.size || time < warmRetryAt) return;
		// Readiness has a shorter TTL than member proofs. Keep both warm;
		// every successful RPC retains its original authorization lifetime.
		let started = 0;
		const readinessCache = cachedReadiness();
		if ((!readinessCache || readinessCache.state.result.ready && readinessCache.age >= adminTtl / 2)
			&& !adminPromise && warmRequests.size < maxWarmRequests) {
			trackWarmRequest(refreshReadiness(), true);
			started++;
		}
		if (!cachedReadiness()?.state.result.ready) return;
		const due = [...warmUsers.keys()].map((key) => ({ key, cached: verifiedPanels.get(key) }))
			.filter(({ cached }) => cached && !cached.refreshing && time - cached.checkedAt >= panelTtl / 2)
			.sort((a, b) => a.cached.checkedAt - b.cached.checkedAt);
		for (const { key, cached } of due) {
			if (started >= maxWarmRequests || warmRequests.size >= maxWarmRequests || pendingPanelReads.size >= Math.min(maxPanels, 8)) break;
			const request = refreshVerifiedPanel(Number(key), cached);
			trackWarmRequest(request, false);
			started++;
		}
	}

	function trackWarmRequest(request, isReadiness) {
		warmRequests.add(request);
		warmCounters.requests++;
		warmCounters[isReadiness ? "readinessRequests" : "memberRequests"]++;
		void request.then((result) => {
			const ok = isReadiness ? result.ready : result;
			warmCounters[ok === true ? "succeeded" : ok === false ? "failed" : "superseded"]++;
		}, () => { warmCounters.failed++; clearWarming(); }).finally(() => { warmRequests.delete(request); });
	}

	function metrics() {
		return { ...warmCounters, activeUsers: warmUsers.size, inFlight: warmRequests.size,
			pausedForMs: Math.max(0, warmRetryAt - now()), enabled: panelTtl > 0 && warmWindow > 0 && !navigationTtl ? 1 : 0,
			navigationProofTtlMs: navigationTtl, navigationProofs: navigationProofs.size, navigationQueued: navigationRefreshQueue.size };
	}

	function prepareCheck(userId, allowCached, allowNavigation = false, signal) {
		const observation = observeUser(userId);
		try {
			if (allowNavigation && navigationProof(observation.key)) {
				return { observation, startedAt: now(), navigation: true };
			}
			let cached = allowCached && panelTtl ? verifiedPanels.get(observation.key) : undefined;
			if (cached && (now() < cached.checkedAt || now() - cached.checkedAt >= panelTtl)) {
				verifiedPanels.delete(observation.key);
				cached = undefined;
			}
			const startedAt = now();
			const readinessRequest = readiness();
			// Preflight may be discarded by an earlier authorization middleware.
			// Observe rejection even when the final gate is never reached.
			void readinessRequest.catch(() => {});
			// Only policy-approved cached navigation can share an unfinished read.
			// Mutations and explicit rechecks still start their own fresh request.
			// An expired negative readiness result is no longer a denial proof.
			// Recheck both identities together; the final gate still requires the
			// new positive readiness result before using the member response.
			const readinessDenied = cachedReadiness()?.state.result.ready === false
				|| adminState?.result.ready === false && now() < warmRetryAt;
			const memberRequest = trackMemberRead(observation, !cached && !readinessDenied
				? allowCached && panelTtl ? requestPanelMember(userId, observation) : requestMember(userId, signal)
				: undefined);
			return { observation, startedAt, cached, readinessRequest, memberRequest };
		} catch (error) {
			releaseObservation(observation);
			throw error;
		}
	}

	function prepareMembershipEvent(ctx) {
		if (closed || handledMembershipEvents.has(ctx)) return;
		const existing = eventPreparations.get(ctx);
		if (existing) return existing;
		const update = ctx.update || {};
		const selfUpdate = update.my_chat_member;
		let event;
		if (selfUpdate && String(selfUpdate.chat?.id) === String(groupId)
			&& MEMBER_STATUSES.has(selfUpdate.new_chat_member?.status)) {
			const observedAt = now();
			const ready = ["administrator", "creator"].includes(selfUpdate.new_chat_member.status);
			// Every bot event revokes old observations immediately. Even promotion
			// stays closed here; only the original final middleware can apply it.
			botVersion = {};
			clearWarming();
			clearNavigationProofs();
			verifiedPanels.clear();
			pendingPanelReads.clear();
			adminState = { checkedAt: observedAt, result: { ready: false,
				reason: ready ? "temporarily_unavailable" : "bot_not_admin", retryAfterMs: ready ? interval : adminTtl } };
			event = { kind: "bot", version: botVersion, blockedState: adminState, observedAt, ready };
		} else {
			const membership = update.chat_member;
			const member = membership?.new_chat_member;
			if (!membership || String(membership.chat?.id) !== String(groupId)
				|| !MEMBER_STATUSES.has(member?.status) || !Number.isSafeInteger(member.user?.id) || member.user.id <= 0) return;
			invalidateMember(member.user.id);
			// Preserve the arrival observation across earlier durable middleware.
			// A later leave/demotion must still supersede this event's UI work.
			event = { kind: "member", membership, member, observation: observeUser(member.user.id) };
		}
		eventPreparations.set(ctx, event);
		return event;
	}

	function releaseMembershipEvent(ctx, event) {
		// A custom middleware may return while its downstream handler is still
		// running. Let that handler's finally own cleanup in that case.
		if (!event || event.processing || event.released) return;
		event.released = true;
		if (eventPreparations.get(ctx) === event) eventPreparations.delete(ctx);
		if (event.observation) releaseObservation(event.observation);
	}

	async function preflightMiddleware(ctx, next) {
		const event = prepareMembershipEvent(ctx);
		if (event) {
			try { return await next(); }
			finally { releaseMembershipEvent(ctx, event); }
		}
		if (closed || !ctx.from || isAdminBypass(ctx.from.id) || !(canPreflightPanel(ctx) || isFastCachedPanelCallback(ctx)) || preparations.has(ctx)) return next();
		// Only start read-only Telegram requests. Authorization, durable rewards,
		// and positive membership caching remain in the original final gate.
		const prepared = prepareCheck(ctx.from.id, isReadOnlyPanel(ctx) || cachedModelPreference(ctx) || cachedOrdinaryText(ctx), navigationTtl > 0 && isReadOnlyPanel(ctx));
		const data = ctx.callbackQuery?.data;
		prepared.accountPanel = data === "balance:claim" || data === "back:main"
			|| topupCallbackPolicy(data)?.allowCached === true;
		preparations.set(ctx, prepared);
		try { return await next(); }
		finally {
			if (preparations.get(ctx) === prepared) preparations.delete(ctx);
			navigationAdmissions.delete(ctx);
			releaseObservation(prepared.observation);
		}
	}

	async function check(userId, { allowCached = false, signal, [NAVIGATION]: allowNavigation = false,
		[MODEL_PREFERENCE]: modelPreference = false, [ACCESS_OBSERVATION]: accessObservation,
		[ACCESS_LOCK]: accessLock, [TEXT_MESSAGE]: textMessage } = {}, prepared) {
		if (closed || signal?.aborted) return unavailable();
		// This runs after the per-user lock is acquired. A queued update cannot
		// reuse an old read, or lose a leave/demotion event by observing anew.
		if (prepared && interrupted(prepared.observation)) return unavailable();
		if (prepared && (prepared.observation.key !== String(userId)
			|| now() < prepared.startedAt || now() - prepared.startedAt >= PREFLIGHT_TTL_MS)) {
			releaseObservation(prepared.observation);
			prepared = undefined;
		}
		let pending = prepared || prepareCheck(userId, allowCached, allowNavigation, signal);
		// The final gate owns admission. A preflight hit may expire or be
		// revoked while local human/ban checks are pending.
		if (pending.navigation && (!allowNavigation || !navigationProof(String(userId)))) {
			releaseObservation(pending.observation);
			pending = prepareCheck(userId, allowCached, allowNavigation, signal);
		}
		const { observation, readinessRequest, memberRequest } = pending;
		let ownedRead = signal && !(allowCached && panelTtl) && memberRequest;
		const key = observation.key;
		const revokeCurrentProof = () => invalidateMember(userId, [observation, accessObservation]);
		try {
			if (allowNavigation && pending.navigation) {
				const proof = navigationProof(key);
				if (interrupted(observation) || !proof) return unavailable();
				warmCounters.navigationHits++;
				warmCounters[now() - proof.checkedAt < panelTtl ? "navigationFreshHits" : "navigationExtendedHits"]++;
				queueNavigationRefresh(key, proof);
				return { member: true, unavailable: false, reason: undefined, retryAfterMs: 0 };
			}
			if (allowNavigation) warmCounters.navigationProofMisses++;
			// Revalidate bot-cache lifetime at the final gate, while an unfinished
			// preflight readiness lookup is still shared by readiness().
			let observedReady;
			if (accessLock) accessLock.waitingRead = true;
			const readyRequest = prepared ? readiness() : readinessRequest;
			try { observedReady = await (signal ? observeReadiness(readyRequest, signal) : readyRequest); }
			finally { if (accessLock) accessLock.waitingRead = false; }
			if (signal?.aborted) return unavailable();
			// A background refresh may fail while a cached-read continuation waits
			// for the event loop. Never admit with the superseded positive result.
			const ready = adminState && !adminState.result.ready ? adminState.result : observedReady;
			if (interrupted(observation)) return unavailable();
			if (!ready.ready) {
				if (ready.reason !== "temporarily_unavailable") {
					verifiedPanels.delete(key);
					if (navigationTtl) revokeCurrentProof();
				}
				return { member: false, unavailable: true, reason: ready.reason, retryAfterMs: ready.retryAfterMs };
			}
			// A verified background/foreground result may replace the preflight's
			// cache object while earlier middleware or readiness is pending. Read
			// the current proof only after the observation/revocation checks above.
			// A cache miss must still await its own already-started member read.
			const cached = allowCached && pending.cached ? verifiedPanels.get(key) : undefined;
			if (cached && verifiedPanels.get(key) === cached && now() >= cached.checkedAt && now() - cached.checkedAt < panelTtl) {
				warmCounters.navigationHits++;
				if (allowNavigation) { rememberNavigationProof(key, cached.checkedAt); warmCounters.navigationFreshHits++; }
				if (modelPreference) warmCounters.modelPreferenceHits++;
				// Refresh only active, still-valid navigation proofs. The original
				// checkedAt is never moved until a new Telegram result succeeds.
				// Expired callers join this read and wait; mutations still read afresh.
				if (!allowNavigation && !modelPreference && now() - cached.checkedAt >= panelTtl / 2 && !cached.refreshing
					&& (pendingPanelReads.size < Math.min(maxPanels, 8) || pendingPanelReads.has(key))) {
					void refreshVerifiedPanel(userId, cached).catch(() => {});
				}
				return { member: true, unavailable: false, reason: undefined, retryAfterMs: 0 };
			}
			if (allowCached) warmCounters.navigationMisses++;
			if (modelPreference) warmCounters.modelPreferenceMisses++;
			let result;
			if (accessLock) accessLock.waitingRead = true;
			try {
				result = await (memberRequest || trackMemberRead(observation, requestMember(userId, signal)));
				ownedRead = undefined;
			}
			finally { if (accessLock) accessLock.waitingRead = false; }
			if (signal?.aborted || interrupted(observation)) return unavailable();
			// A readiness refresh can itself take time. Do not use a prefetched
			// positive response that became old while that lookup was pending.
			if (prepared && !result.unavailable && (now() < result.checkedAt || now() - result.checkedAt >= PREFLIGHT_TTL_MS)) {
				if (accessLock) accessLock.waitingRead = true;
				try { result = await trackMemberRead(observation, requestMember(userId, signal)); }
				finally { if (accessLock) accessLock.waitingRead = false; }
			}
			if (signal?.aborted || interrupted(observation)) return unavailable();
			if (result.unavailable) {
				verifiedPanels.delete(key);
				if (navigationTtl) revokeCurrentProof();
				return { member: false, unavailable: true, reason: "temporarily_unavailable", retryAfterMs: result.retryAfterMs };
			}
			if (adminState && !adminState.result.ready) {
				verifiedPanels.delete(key);
				return { member: false, unavailable: true, reason: adminState.result.reason, retryAfterMs: adminTtl };
			}
			const verified = isGroupMember(result.member);
			const checkedAt = result.checkedAt;
			// The current member read and revocation checks above still run.
			// Only the worker's permanently committed account effects are reused.
			const accountPanel = verified && allowNavigation && accessLock?.borrowable && prepared?.accountPanel && pending === prepared;
			const verifyEffects = options.onMemberVerified;
			// The queued handler receives the same Telegram message and checks live
			// membership again. Only the immutable worker's durable-effects receipt
			// may cover a second read, once, within this message.
			const textProof = textMessage && completedTextEffects.get(textMessage);
			if (textMessage) completedTextEffects.delete(textMessage);
			const completed = accountPanel ? completedPanelEffects.get(key)
				: verified && textProof?.key === key && now() - textProof.checkedAt < PREFLIGHT_TTL_MS ? textProof : undefined;
			let memberEffects;
			if (completed && completed.verifiedBy === verifyEffects && now() >= completed.checkedAt && completed.available() === true) {
				memberEffects = completed.result;
				if (accountPanel) warmCounters.accountPanelEffectHits++;
			} else if (verified) {
				completedPanelEffects.delete(key);
				memberEffects = await verifyEffects?.call(options, userId);
			}
			else { verifiedPanels.delete(key); if (navigationTtl) revokeCurrentProof(); }
			if (signal?.aborted || interrupted(observation)) return unavailable();
			if (adminState && !adminState.result.ready) {
				verifiedPanels.delete(key);
				return { member: false, unavailable: true, reason: adminState.result.reason, retryAfterMs: adminTtl };
			}
			if (verified) {
				rememberVerified(key, checkedAt);
				// A fresh successful read has the same evidence regardless of what
				// triggered it. Effects and revocation fences above have completed;
				// retain the RPC timestamp and the existing navigation-only lifetime.
				// Preserve existing navigation behavior, but do not promote a fresh
				// non-navigation check whose durable effects explicitly did not run.
				if (allowNavigation || memberEffects?.reason !== "human_verification_required") rememberNavigationProof(key, checkedAt);
				const available = (accountPanel || textMessage) && completedEffectsAvailability.get(memberEffects);
				if (available) {
					const proof = { key, result: memberEffects, available, verifiedBy: verifyEffects, checkedAt: now() };
					if (accountPanel) {
						completedPanelEffects.delete(key);
						completedPanelEffects.set(key, proof);
						if (completedPanelEffects.size > maxPanels) completedPanelEffects.delete(completedPanelEffects.keys().next().value);
					} else if (!textProof) completedTextEffects.set(textMessage, proof);
				}
			}
			if (!verified && !hasMembershipStatus(result.member)) {
				return { member: false, unavailable: true, reason: "invalid_membership_response", retryAfterMs: interval };
			}
			return { member: verified, unavailable: false, reason: undefined, retryAfterMs: 0 };
		} catch (error) {
			verifiedPanels.delete(key);
			if (navigationTtl) revokeCurrentProof();
			throw error;
		} finally {
			releaseObservation(observation);
			// Readiness or revocation can finish before the private member RPC.
			// Keep its owner's reservation until that transport really settles.
			if (ownedRead) await ownedRead;
		}
	}

	function panelText(result, rechecking = false) {
		if (result.reason === "bot_not_admin") return ADMIN_TEXT;
		if (result.unavailable) return UNAVAILABLE_TEXT;
		return PANEL_TEXT + (rechecking ? "\n\n" + RETRY_TEXT : "");
	}

	function panelKey(chatId, userId, messageId) { return String(chatId) + ":" + String(userId) + ":" + String(messageId); }

	function findLatestTouch() {
		latestPanelKey = undefined;
		latestPanelTouch = -Infinity;
		latestTouchDirty = false;
		for (const [key, panel] of panels) {
			if (panel.touchedAt >= latestPanelTouch) {
				latestPanelKey = key;
				latestPanelTouch = panel.touchedAt;
			}
		}
	}

	function trackPanel(key, panel, moveToEnd = false) {
		const user = String(panel.userId);
		let group = userPanels.get(user);
		if (!group) userPanels.set(user, group = new Map());
		if (moveToEnd) {
			panels.delete(key);
			group.delete(key);
		}
		panels.set(key, panel);
		group.set(key, panel);
		if (panel.touchedAt >= latestPanelTouch) {
			latestPanelKey = key;
			latestPanelTouch = panel.touchedAt;
			latestTouchDirty = false;
		} else if (key === latestPanelKey) latestTouchDirty = true;
	}

	function forgetPanel(key) {
		const panel = panels.get(key);
		if (!panel) return;
		panels.delete(key);
		const user = String(panel.userId);
		const group = userPanels.get(user);
		group.delete(key);
		if (!group.size) userPanels.delete(user);
		if (!panels.size) {
			latestPanelKey = undefined;
			latestPanelTouch = -Infinity;
			latestTouchDirty = false;
		} else if (key === latestPanelKey) latestTouchDirty = true;
	}

	function rememberRemoval(key) {
		removedPanels.delete(key);
		removedPanels.add(key);
		if (removedPanels.size > maxPanels) removedPanels.delete(removedPanels.values().next().value);
	}

	function schedulePolling() {
		if (closed || polling || timer !== undefined || !panels.size) return;
		const time = now();
		// When the latest notice disappears, its time is still an upper bound.
		// Defer scanning through bulk removals until a poll actually needs it.
		if (time - latestPanelTouch >= lifetime) return;
		if (latestTouchDirty) {
			findLatestTouch();
			if (time - latestPanelTouch >= lifetime) return;
		}
		timer = setTimer(async () => {
			timer = undefined;
			polling = true;
			try { await poll(); } catch { /* Telegram failures keep access closed. */ }
			finally { polling = false; schedulePolling(); }
		}, Math.max(interval, retryAt - now()));
		timer?.unref?.();
	}

	async function removePanel(panel) {
		if (closed) return;
		const key = panelKey(panel.chatId, panel.userId, panel.messageId);
		let removed = panel.removed === true || removedPanels.has(key);
		try {
			if (!removed) await telegram.deleteMessage(panel.chatId, panel.messageId);
			removed = true;
		} catch (error) {
			removed = /message to delete not found/i.test(error?.description || error?.response?.description || "");
			if (!removed && !closed) {
				try {
					await telegram.editMessageText(panel.chatId, panel.messageId, undefined, "已确认入群，可以开始使用机器人了。", { reply_markup: { inline_keyboard: [] } });
					removed = true;
				} catch (editError) {
					removed = /message is not modified/i.test(editError?.description || editError?.response?.description || "");
				}
			}
		}
		if (removed) {
			panel.removed = true;
			rememberRemoval(key);
			if (panels.get(key) === panel) forgetPanel(key);
		}
		else if (!closed && (!panels.has(key) || panels.get(key) === panel)) {
			panel.touchedAt ??= now();
			panel.nextCheckAt = now() + interval;
			trackPanel(key, panel);
		}
	}

	async function clearUserPanels(userId, clicked) {
		uncertainNotices.delete(String(userId));
		const matching = Array.from(userPanels.get(String(userId))?.values() ?? []);
		if (clicked && !removedPanels.has(panelKey(clicked.chatId, clicked.userId, clicked.messageId))
			&& !matching.some((panel) => panel.chatId === clicked.chatId && panel.messageId === clicked.messageId)) matching.push(clicked);
		let mainPanelShown = false;
		// The normal case has one join prompt. Replace it in place so access
		// restoration needs one visible Telegram request instead of delete+send.
		// Multiple prompts and removed retry markers retain the existing cleanup
		// path; they cannot produce duplicate main menus through this fast path.
		if (!closed && matching.length === 1 && options.onReplacePanel) {
			const panel = matching[0];
			const key = panelKey(panel.chatId, panel.userId, panel.messageId);
			if (!panel.removed && !removedPanels.has(key)) {
				const observation = observeUser(userId);
				try {
					const replaced = await options.onReplacePanel({ userId, chatId: panel.chatId, messageId: panel.messageId,
						isCurrent: () => !interrupted(observation) });
					if (replaced === true) {
						panel.removed = true;
						rememberRemoval(key);
						if (panels.get(key) === panel) forgetPanel(key);
						mainPanelShown = true;
					}
					if (interrupted(observation)) return mainPanelShown;
				} catch {
					// A leave/demotion received while replacement was pending must
					// not fall through to a fresh, unguarded main-menu send.
					if (interrupted(observation)) return false;
					// Otherwise retain the original delete/edit/send fallback.
				}
				finally { releaseObservation(observation); }
			}
		}
		await Promise.allSettled(matching.map(removePanel));
		if (!mainPanelShown && !closed && matching.length && !userPanels.has(String(userId)) && options.onAccessRestored) {
			const panel = matching[0];
			try {
				await options.onAccessRestored({ userId, chatId: panel.chatId });
				mainPanelShown = !closed;
			} catch (error) {
				// Keep a retry marker if the join panel was removed but the main panel could not be sent.
				if (!closed) {
					panel.removed = true;
					panel.touchedAt = now();
					panel.nextCheckAt = now() + interval;
					trackPanel(panelKey(panel.chatId, panel.userId, panel.messageId), panel);
					schedulePolling();
				}
				throw error;
			}
		}
		if (!panels.size && timer !== undefined) { clearTimer(timer); timer = undefined; }
		else schedulePolling();
		return mainPanelShown;
	}

	async function showPanel(ctx, result, rechecking = false) {
		if (closed) return;
		const message = ctx.callbackQuery?.message;
		const clicked = message && !removedPanels.has(panelKey(ctx.chat.id, ctx.from.id, message.message_id)) ? message : undefined;
		let panel = clicked && panels.get(panelKey(ctx.chat.id, ctx.from.id, clicked.message_id));
		if (!clicked && result.unavailable) {
			panel = Array.from(userPanels.get(String(ctx.from.id))?.values() ?? []).reverse().find(entry => !entry.removed
				&& entry.chatId === ctx.chat.id && entry.userId === ctx.from.id
				&& !removedPanels.has(panelKey(entry.chatId, entry.userId, entry.messageId)));
		}
		const text = panelText(result, rechecking);
		if (!panel && clicked) {
			panel = { chatId: ctx.chat.id, userId: ctx.from.id, messageId: clicked.message_id, text: undefined };
		}
		if (panel) {
			if (panel.text !== text && !(result.unavailable && now() < (panel.retryVisibleAt || 0))) {
				try {
					await telegram.editMessageText(panel.chatId, panel.messageId, undefined, text, { reply_markup: markup });
					panel.text = text;
					delete panel.retryVisibleAt;
				} catch (error) {
					if (/message is not modified/i.test(error?.description || error?.response?.description || "")) {
						// Telegram has confirmed that the requested text and keyboard are already visible.
						panel.text = text;
						delete panel.retryVisibleAt;
					} else if (result.unavailable && ["TELEGRAM_REQUEST_TIMEOUT", "ETIMEDOUT", "ECONNRESET", "EPIPE"].includes(error?.code)) {
						// Keep the existing anchor when delivery is uncertain.
						panel.retryVisibleAt = now() + 60000;
					} else panel = undefined;
				}
			}
		}
		if (!panel) {
			const key = String(ctx.from.id);
			const attemptedAt = uncertainNotices.get(key);
			if (result.unavailable && attemptedAt !== undefined && now() >= attemptedAt && now() - attemptedAt < 60000) return;
			let message;
			try { message = await ctx.reply(text, { reply_markup: markup }); }
			catch (error) {
				if (result.unavailable && ["TELEGRAM_REQUEST_TIMEOUT", "ETIMEDOUT", "ECONNRESET", "EPIPE"].includes(error?.code)) {
					uncertainNotices.delete(key);
					uncertainNotices.set(key, now());
					if (uncertainNotices.size > maxPanels) uncertainNotices.delete(uncertainNotices.keys().next().value);
				}
				throw error;
			}
			uncertainNotices.delete(key);
			panel = { chatId: ctx.chat.id, userId: ctx.from.id, messageId: message.message_id, text };
		}
		panel.touchedAt = now();
		panel.nextCheckAt = now() + Math.max(interval, result.retryAfterMs);
		// The next passive check after a user action always uses the usual interval.
		panel.idlePollDelay = !result.unavailable && panel.text === text ? interval : undefined;
		const key = panelKey(panel.chatId, panel.userId, panel.messageId);
		removedPanels.delete(key);
		trackPanel(key, panel, true);
		if (!clicked) {
			const previous = Array.from(userPanels.get(String(panel.userId)).values()).filter((entry) => entry !== panel && entry.chatId === panel.chatId && entry.userId === panel.userId);
			for (const old of previous) {
				try {
					if (!old.removed) await telegram.deleteMessage(old.chatId, old.messageId);
					const oldKey = panelKey(old.chatId, old.userId, old.messageId);
					rememberRemoval(oldKey);
					forgetPanel(oldKey);
				} catch { /* Failed deletions remain tracked until membership is confirmed. */ }
			}
		}
		if (panels.size > maxPanels) forgetPanel(panels.keys().next().value);
		schedulePolling();
	}

	async function ensureAccess(ctx, { beforeVisible, onDeniedPanel, onInterrupted } = {}, forceSerial = false) {
		if (!ctx.from || ctx.chat?.type !== "private" || closed) return false;
		if (isAdminBypass(ctx.from.id)) {
			if (beforeVisible) await beforeVisible;
			return true;
		}
		navigationAdmissions.delete(ctx);
		const key = String(ctx.from.id);
		if (!forceSerial && navigationTtl && isReadOnlyPanel(ctx) && locks.has(key)) {
			const prepared = preparations.get(ctx);
			const proof = navigationProof(key);
			const lock = activeLocks.get(key);
			// An established read-only panel need not queue behind another request's
			// Telegram read. Never bypass durable effects, notices, join-panel UI,
			// first membership, fresh mutations, or an observed revocation.
			if (!beforeVisible && canBypassReadLock(key, lock) && prepared?.navigation
				&& prepared.observation.key === key && !interrupted(prepared.observation)
				&& now() >= prepared.startedAt && now() - prepared.startedAt < PREFLIGHT_TTL_MS && proof) {
				navigationAdmissions.set(ctx, { observation: prepared.observation, lock });
				warmCounters.navigationLockBypassAttempts++;
				warmCounters.navigationHits++;
				warmCounters[now() - proof.checkedAt < panelTtl ? "navigationFreshHits" : "navigationExtendedHits"]++;
				queueNavigationRefresh(key, proof);
				return true;
			}
			warmCounters.navigationLockFallbacks++;
		}
		return withUser(ctx.from.id, async (accessLock) => {
			accessLock.borrowable = !beforeVisible;
			const observation = observeUser(ctx.from.id);
			try {
				const prepared = preparations.get(ctx);
				preparations.delete(ctx);
				const message = ctx.message;
				const ordinaryText = !ctx.callbackQuery && isPrivateActor(ctx) && message?.from?.id === ctx.from.id
					&& Number.isSafeInteger(message.message_id) && message.message_id > 0
					&& typeof message.text === "string" && /^[^\s/]/u.test(message.text.trimStart());
				let result = await check(ctx.from.id, { allowCached: isReadOnlyPanel(ctx) || cachedModelPreference(ctx) || cachedOrdinaryText(ctx),
					[NAVIGATION]: navigationTtl > 0 && isReadOnlyPanel(ctx), [MODEL_PREFERENCE]: cachedModelPreference(ctx),
					[ACCESS_OBSERVATION]: observation, [ACCESS_LOCK]: accessLock, [TEXT_MESSAGE]: ordinaryText ? message : undefined }, prepared);
				const checkedAt = now();
				// A completed human-verification notice must precede its menu, but
				// the membership request above can overlap that notice's transport.
				if (beforeVisible) await beforeVisible;
				// A readiness query failure revokes admission, including late member
				// reads after readiness recovers. It may still render this request's
				// denial notice; leave/demotion/shutdown keep suppressing stale UI.
				if (interrupted(observation) && (result.member || revoked(observation))) {
					if (!beforeVisible) onInterrupted?.();
					return false;
				}
				// An unusually slow notice must not turn this fresh decision into
				// an old permission proof. Normal parallel RTTs need no extra read.
				if (beforeVisible && (now() < checkedAt || now() - checkedAt >= PREFLIGHT_TTL_MS)) result = await check(ctx.from.id, { [ACCESS_OBSERVATION]: observation, [ACCESS_LOCK]: accessLock });
				if (interrupted(observation) && (result.member || revoked(observation))) return false;
				if (result.member) {
					const shown = await clearUserPanels(ctx.from.id);
					if (interrupted(observation)) return false;
					if (shown) { ctx.state ||= {}; ctx.state.membershipMainPanelShown = true; }
					if (isReadOnlyPanel(ctx)) rememberNavigation(ctx.from.id);
					return true;
				}
				onDeniedPanel?.(result);
				await showPanel(ctx, result);
				return false;
			} finally { releaseObservation(observation); }
		});
	}

	async function poll() {
		if (closed || now() < retryAt) return;
		// One bounded batch shares a timer for all users; Telegram's retry_after pauses it.
		const due = [...panels.values()].filter((panel) => now() - panel.touchedAt < lifetime && panel.nextCheckAt <= now())
			.sort((a, b) => a.nextCheckAt - b.nextCheckAt).slice(0, 8);
		const checkedUsers = new Set();
		for (const panel of due) {
			if (closed) break;
			const userKey = String(panel.userId);
			if (checkedUsers.has(userKey)) continue;
			await withUser(panel.userId, async () => {
				if (panels.get(panelKey(panel.chatId, panel.userId, panel.messageId)) !== panel
					|| panel.nextCheckAt > now() || now() - panel.touchedAt >= lifetime) return;
				checkedUsers.add(userKey);
				const result = await check(panel.userId);
				if (closed) return;
				if (result.member) await clearUserPanels(panel.userId);
				else {
					// One current membership result covers this user's join notices.
					// Rechecking each old message only repeats the same Telegram RPC.
					const checkedAt = now();
					for (const notice of userPanels.get(userKey)?.values() ?? []) {
						let delay = Math.max(interval, result.retryAfterMs);
						if (!notice.removed && notice.idlePollDelay !== undefined) {
							if (result.unavailable) notice.idlePollDelay = 0;
							else if (notice.nextCheckAt <= checkedAt) {
								delay = Math.min(maxIdlePollDelay, Math.max(interval, notice.idlePollDelay * 2));
								notice.idlePollDelay = delay;
							} else continue;
						}
						notice.nextCheckAt = Math.max(notice.nextCheckAt, checkedAt + delay);
					}
				}
				if (result.unavailable) retryAt = Math.max(retryAt, now() + result.retryAfterMs);
			});
			if (now() < retryAt) break;
		}
	}

	async function middleware(ctx, next) {
		if (handledMembershipEvents.has(ctx)) return;
		const event = prepareMembershipEvent(ctx);
		if (event) {
			handledMembershipEvents.add(ctx);
			event.processing = true;
			try {
				if (event.kind === "bot") {
					// Neither a later event nor a newer readiness response may be
					// replaced by this delayed event. Its TTL starts at arrival.
					if (!closed && event.version === botVersion && adminState === event.blockedState
						&& now() >= event.observedAt && now() - event.observedAt < adminTtl) {
						adminState = { checkedAt: event.observedAt, result: { ready: event.ready,
							reason: event.ready ? undefined : "bot_not_admin", retryAfterMs: event.ready ? 0 : adminTtl } };
						retryAt = 0;
						schedulePolling();
					}
					return;
				}
				const { membership, member, observation } = event;
				await withUser(member.user.id, async () => {
					if (closed) return;
					// Durable event effects retain their original ordering, including
					// leave callbacks. Only stale UI restoration is suppressed.
					try { await options.onMembershipUpdate?.(membership); }
					finally {
						if (!interrupted(observation) && isGroupMember(member)) {
							if (adminState?.result.ready) {
								const verifiedAt = now();
								const memberKey = String(member.user.id);
								rememberVerified(memberKey, verifiedAt);
								rememberNavigationProof(memberKey, verifiedAt);
							}
							await clearUserPanels(member.user.id);
						}
					}
				});
				return;
			} finally {
				event.processing = false;
				releaseMembershipEvent(ctx, event);
			}
		}
		if (ctx.callbackQuery?.data === RECHECK) {
			const acknowledgement = ctx.state?.panelCallbackAcknowledgement || ctx.answerCbQuery().catch(() => {});
			if (!ctx.from || ctx.chat?.type !== "private" || String(ctx.chat.id) !== String(ctx.from.id) || closed) {
				await acknowledgement;
				return;
			}
			await Promise.all([acknowledgement, withUser(ctx.from.id, async () => {
				const prepared = preparations.get(ctx);
				preparations.delete(ctx);
				const result = await check(ctx.from.id, {}, prepared);
				if (result.member) {
					const message = ctx.callbackQuery.message;
					await clearUserPanels(ctx.from.id, message && { chatId: ctx.chat.id, userId: ctx.from.id, messageId: message.message_id });
				} else await showPanel(ctx, result, true);
			})]);
			return;
		}
		if (!ctx.from || ctx.chat?.type !== "private") return next();
		if (isAdminBypass(ctx.from.id)) return next();
		let acknowledgement = ctx.state?.panelCallbackAcknowledgement;
		const answerDenied = (result) => {
			if (acknowledgement) return acknowledgement;
			const text = result?.member === false && !result.unavailable
				? "请先加入交流群，再使用机器人。" : panelText(result ?? { unavailable: true });
			return acknowledgement = ctx.answerCbQuery(text, { show_alert: true }).catch(() => {});
		};
		const onDeniedPanel = ctx.callbackQuery && !acknowledgement ? answerDenied : undefined;
		let interruptedClick = false;
		const accessOptions = { onDeniedPanel, onInterrupted: () => { interruptedClick = true; } };
		async function finishDenied() {
			if (!ctx.callbackQuery) return;
			if (interruptedClick) {
				if (closed || !isOwnBotCallback(ctx) || !isPanelNavigationCurrent(ctx)) return;
				// An initial empty ACK cannot be upgraded to an alert. Keep the
				// original panel intact; the user can retry after the change.
				if (acknowledgement) {
					try { await ctx.reply("本次未能确认入群状态，操作未执行。请稍后重试。"); } catch {}
					return;
				}
			}
			await answerDenied();
		}
		if (await ensureAccess(ctx, accessOptions)) {
			const admission = navigationAdmissions.get(ctx);
			if (admission) {
				navigationAdmissions.delete(ctx);
				// A leave, demotion, or completed negative read can arrive between
				// ensureAccess resolving and this continuation. Fence next() too.
				const { observation, lock } = admission;
				if (interrupted(observation) || !navigationProof(observation.key)) {
					warmCounters.navigationLockRevoked++;
					interruptedClick = true;
					await finishDenied();
					return;
				}
				if (!canBypassReadLock(observation.key, lock)) {
					warmCounters.navigationLockFallbacks++;
					if (await ensureAccess(ctx, accessOptions, true)) return next();
					await finishDenied();
					return;
				}
				preparations.delete(ctx);
				warmCounters.navigationLockBypasses++;
			}
			return next();
		}
		await finishDenied();
	}

	function close() {
		closed = true;
		if (proofCacheTimer !== undefined) { clearTimer(proofCacheTimer); proofCacheTimer = undefined; }
		clearWarming();
		clearNavigationProofs();
		verifiedPanels.clear();
		pendingPanelReads.clear();
		observations.clear();
		if (timer !== undefined) clearTimer(timer);
		timer = undefined;
		panels.clear();
		userPanels.clear();
		latestPanelKey = undefined;
		latestPanelTouch = -Infinity;
		latestTouchDirty = false;
		uncertainNotices.clear();
		removedPanels.clear();
	}

	return { middleware, preflightMiddleware, ensureAccess, check, readiness, close, metrics, loadProofCache, flushProofCache, exportProofs, importProofs };
}
