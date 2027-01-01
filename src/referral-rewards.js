import { completedMembershipEffects, isGroupMember } from "./membership-gate.js";
import { validBotUsername } from "./telegram-bot-identity.js";

function validUser(user) { return Number.isSafeInteger(user?.id) && user.id > 0 && user.is_bot === false; }

function rewardNotification(result, promoUpdate = null) {
	const account = result.account;
	const lines = result.bonusRewardTokens > 0 ? [
		"邀请成功，奖励已到账。",
		"本次基础奖励: " + result.baseRewardTokens.toLocaleString("en-US") + " token",
		...(result.milestoneRewards || []).map(({ threshold, rewardTokens }) =>
			"达成 " + threshold + " 人阶梯，额外奖励: " + rewardTokens.toLocaleString("en-US") + " token"),
		"本次总到账: " + result.rewardTokens.toLocaleString("en-US") + " token",
	] : ["邀请成功，已到账 " + result.rewardTokens + " token（400 万/人，不封顶）。"];
	lines.push("当前余额: " + account.balanceTokens.toLocaleString("en-US") + " token",
		"你一共邀请的人数: " + account.inviteRewards);
	if (account.referralMilestones?.active) {
		const progress = account.referralMilestones;
		lines.push("本轮有效邀请: " + progress.count + "/100 人",
			progress.capped ? "已完成 100 人阶梯；每人 400 万基础奖励继续（不封顶）。" : "下档目标: " + progress.nextThreshold + " 人");
	}
	if (promoUpdate?.justUnlocked) {
		lines.push("", `🎉 恭喜达成限时 ${promoUpdate.threshold} 人邀请目标！`,
			`你已解锁「无限使用 token」福利，即刻生效至 ${promoUpdate.endLabel}（北京时间），到期后自动恢复正常计费，原有余额不受影响！`);
	} else if (promoUpdate?.counted && !promoUpdate.unlocked) {
		lines.push(`🔥 限时无限 token 福利进度：${promoUpdate.count}/${promoUpdate.threshold} 人（还差 ${promoUpdate.remaining} 人解锁无限用，至 ${promoUpdate.endLabel}）`);
	} else if (promoUpdate?.counted && promoUpdate.unlocked) {
		lines.push(`🎉 限时无限 token 福利生效中（至 ${promoUpdate.endLabel}），每邀 1 人仍继续到账 400 万 token！`);
	}
	return lines.join("\n");
}

export function createReferralRewards({ telegram, ledger, groupId, botUsername = String(process.env.TELEGRAM_BOT_USERNAME || "your_bot").trim(), isEligible = async () => true,
	invitePromo = null,
	cacheCompletedPanelEffects = false,
	maxPendingNotifications = 16,
	onNotificationError = (metadata) => console.warn("referral reward notification failed", JSON.stringify(metadata)) }) {
	if (!telegram || !ledger || !groupId || !validBotUsername(botUsername)) throw new Error("Referral rewards require Telegram, a ledger, a group, and a bot username");
	if (!Number.isSafeInteger(maxPendingNotifications) || maxPendingNotifications < 1 || maxPendingNotifications > 64
		|| typeof onNotificationError !== "function") throw new TypeError("Invalid referral notification options");
	if (typeof cacheCompletedPanelEffects !== "boolean") throw new TypeError("Invalid panel completion cache option");
	const notifications = new Set();
	const operations = new Set();
	let waitingForSlot = 0, dispatched = 0, succeeded = 0, failed = 0;
	let notificationSequence = 0;
	let unsentOnClose = 0, unknownOnClose = 0, lateSucceeded = 0, lateFailed = 0;
	let closed = false, expired = false, closePromise;
	let changed, signalChange;
	function rotateSignal() { changed = new Promise((resolve) => { signalChange = resolve; }); }
	rotateSignal();
	function signal() { const resolve = signalChange; rotateSignal(); resolve(); }
	function diagnostic(metadata) { try { void Promise.resolve(onNotificationError(metadata)).catch(() => {}); } catch {} }
	const stopped = () => Object.assign(new Error("Referral shutdown deadline exhausted"), { code: "REFERRAL_SHUTDOWN_TIMEOUT" });
	function assertActive() { if (expired) throw stopped(); }
	async function tracked(action) {
		if (closed) throw Object.assign(new Error("Referral rewards are closed"), { code: "REFERRAL_REWARDS_CLOSED" });
		const operation = { phase: "accepted", rewardCommitted: false, noticeDispatched: false, unsentRecorded: false };
		operations.add(operation);
		try { return await action(operation); }
		finally { operations.delete(operation); signal(); }
	}
	function recordUnsent(operation) {
		if (operation.rewardCommitted && !operation.noticeDispatched && !operation.unsentRecorded) {
			operation.unsentRecorded = true; unsentOnClose++;
			return true;
		}
		return false;
	}
	async function notifyReward(result, operation, promoUpdate = null) {
		const text = rewardNotification(result, promoUpdate);
		// Keep only bounded transport work here. When full, the original caller
		// waits for capacity instead of creating a detached waiting-task queue.
		waitingForSlot++;
		operation.phase = "notification-capacity";
		try { while (!expired && notifications.size >= maxPendingNotifications) await changed; assertActive(); }
		finally { waitingForSlot--; }
		const sequence = ++notificationSequence;
		const notification = { controller: new AbortController(), unknown: false, started: false, cancelled: false, operation };
		notifications.add(notification);
		void Promise.resolve().then(() => {
			assertActive();
			notification.started = true; operation.noticeDispatched = true; dispatched++;
			return typeof telegram.callApi === "function"
				? telegram.callApi("sendMessage", { chat_id: result.inviterId, text }, { signal: notification.controller.signal })
				: telegram.sendMessage(result.inviterId, text);
		}).then(() => { if (notification.unknown) lateSucceeded++; else succeeded++; }, (error) => {
				if (notification.cancelled) return;
				if (notification.unknown) lateFailed++; else failed++;
				// The durable reward is never retried or rolled back for a notice.
				// No recipient, message body, token, or raw error enters diagnostics.
				const metadata = { sequence, code: "TELEGRAM_NOTIFICATION_FAILED" };
				try {
					const status = Number(error?.response?.error_code);
					if (["TELEGRAM_REQUEST_TIMEOUT", "ECONNRESET", "ECONNREFUSED", "ETIMEDOUT", "EPIPE", "EAI_AGAIN", "ABORT_ERR"].includes(error?.code)) metadata.code = error.code;
					if (Number.isInteger(status) && status >= 100 && status <= 599) metadata.status = status;
				} catch {}
				diagnostic(metadata);
			}).finally(() => { notifications.delete(notification); signal(); });
	}
	function notificationStats() { return { activeOperations: operations.size, waitingForSlot, inFlight: notifications.size, dispatched, succeeded, failed }; }
	function pendingReport(timedOut) {
		return { complete: !operations.size && !notifications.size, timedOut, ...notificationStats(),
			unsentOnClose, unknownOnClose, lateSucceeded, lateFailed,
			rewardCommitPending: [...operations].filter((operation) => operation.phase === "reward-commit").length,
			memberCommitPending: [...operations].filter((operation) => operation.phase === "member-commit").length,
			precommitPending: [...operations].filter((operation) => ["accepted", "completion-proof", "eligibility", "membership-read"].includes(operation.phase)).length };
	}
	function expire() {
		expired = true;
		for (const operation of operations) recordUnsent(operation);
		for (const notification of notifications) {
			if (!notification.started) { notification.cancelled = true; recordUnsent(notification.operation); }
			else if (!notification.unknown) { notification.unknown = true; unknownOnClose++; }
			notification.controller.abort(stopped());
		}
		signal();
	}
	function budget(timeoutMs) {
		if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 0 || timeoutMs > 60000) throw new TypeError("Invalid referral drain budget");
		return timeoutMs;
	}
	async function drainNotifications({ timeoutMs = 5000 } = {}) {
		const deadline = performance.now() + budget(timeoutMs);
		while (operations.size || notifications.size) {
			const remaining = Math.max(0, deadline - performance.now());
			if (!remaining || !await new Promise((resolve) => {
				const timer = setTimeout(() => resolve(false), remaining);
				changed.then(() => { clearTimeout(timer); resolve(true); });
			})) {
				if (closed) expire();
				const report = pendingReport(true);
				diagnostic({ code: closed ? "REFERRAL_SHUTDOWN_TIMEOUT" : "REFERRAL_DRAIN_TIMEOUT", timeoutMs, ...report });
				return report;
			}
		}
		return pendingReport(false);
	}
	function close({ timeoutMs = 5000 } = {}) { budget(timeoutMs); closed = true; return closePromise ||= drainNotifications({ timeoutMs }); }

	const inviteLinkCache = new Map();
	const capturedStarts = new Set();
	const MAX_REF_CACHE = 50_000;

	function getInviteLink(userId) {
		const key = String(userId);
		const hit = inviteLinkCache.get(key);
		if (hit !== undefined) return Promise.resolve(hit);
		return Promise.resolve(ledger.ensureReferralLink(key, { botUsername })).then((link) => {
			if (typeof link === "string" && link.startsWith("https://t.me/")) {
				if (inviteLinkCache.size >= MAX_REF_CACHE) inviteLinkCache.delete(inviteLinkCache.keys().next().value);
				inviteLinkCache.set(key, link);
			}
			return link;
		});
	}

	async function captureStart(ctx, next) {
		const message = ctx.update?.message;
		if (message && ctx.chat?.type === "private" && validUser(ctx.from) && String(ctx.chat.id) === String(ctx.from.id)
			&& message.from?.id === ctx.from.id && typeof message.text === "string") {
			const match = /^\/start(?:@([A-Za-z0-9_]+))?(?:\s+([^\s]+))?\s*$/.exec(message.text);
			const command = message.entities?.find((entity) => entity.type === "bot_command" && entity.offset === 0);
			if (match && command && command.length === message.text.split(/\s/)[0].length && (!match[1] || match[1].toLowerCase() === botUsername.toLowerCase())) {
				const uid = String(ctx.from.id);
				const referralToken = /^ref_([A-Za-z0-9_-]{22})$/.exec(match[2] || "")?.[1];
				if (!capturedStarts.has(uid)) {
					await ledger.captureReferralStart({ userId: uid, referralToken });
					if (capturedStarts.size >= MAX_REF_CACHE) capturedStarts.delete(capturedStarts.values().next().value);
					capturedStarts.add(uid);
				}
			}
		}
		return next?.();
	}

	async function verifyMember(userId, options = {}, operation) {
		assertActive(); operation.phase = "eligibility";
		if (!await isEligible(String(userId))) return { rewarded: false, reason: "human_verification_required" };
		// Fence a late eligibility/member continuation before any new mutation.
		assertActive(); operation.phase = "reward-commit";
		const result = await ledger.verifyReferralMember(String(userId), options);
		operation.rewardCommitted = result.rewarded === true;
		operation.phase = "reward-completed";
		let promoUpdate = null;
		if (result.rewarded && invitePromo) {
			promoUpdate = await invitePromo.recordQualifiedInvite({
				inviterId: result.inviterId,
				inviteeId: result.inviteeId || String(userId),
				boundAt: result.boundAt,
			}).catch(() => null);
		}
		if (expired) {
			if (recordUnsent(operation)) diagnostic({ code: "REFERRAL_LATE_COMMIT_NOTICE_UNSENT", count: 1 });
			throw stopped();
		}
		if (result.rewarded) {
			await notifyReward(result, operation, promoUpdate);
		}
		return result;
	}

	async function handleMembership(update, operation) {
		if (String(update?.chat?.id) !== String(groupId)) return { rewarded: false };
		const previous = update.old_chat_member;
		const member = update.new_chat_member;
		if (!validUser(member?.user) || previous?.user?.id !== member.user.id || !Number.isSafeInteger(update.date) || update.date < 0 || !isGroupMember(member)) return { rewarded: false };
		// Group links and stale event status cannot award tokens; verify the user's current membership.
		assertActive(); operation.phase = "membership-read";
		const current = await telegram.getChatMember(groupId, member.user.id);
		assertActive();
		if (!isGroupMember(current) || current.user?.is_bot === true) return { rewarded: false };
		return verifyMember(String(member.user.id), {}, operation);
	}

	async function ensureMemberEffects(userId, operation) {
		const id = String(userId);
		// The caller has already checked current membership/access. This proof
		// skips only side effects that are permanently complete in durable state.
		assertActive(); operation.phase = "completion-proof";
		// The worker checks the supplied timestamp. Retain that exact lower
		// bound when another pending panel uses this completed observation.
		const checkedAt = cacheCompletedPanelEffects && typeof ledger.available === "function" ? Date.now() : undefined;
		if (await ledger.membershipEffectsComplete(id, checkedAt) === true) {
			if (checkedAt === undefined) return { rewarded: false };
			if (Date.now() >= checkedAt) return completedMembershipEffects(() => !closed && !expired && Date.now() >= checkedAt && ledger.available?.() === true);
			// A clock step during the worker request can require an earlier
			// member observation. Retry with the ledger's current clock.
			if (await ledger.membershipEffectsComplete(id) === true) return { rewarded: false };
		}
		const result = await verifyMember(id, {}, operation);
		if (result.reason === "human_verification_required") return result;
		assertActive(); operation.phase = "member-commit";
		await ledger.markMember(id);
		return result;
	}

	return { getInviteLink, captureStart,
		verifyMember: (userId, options) => tracked((operation) => verifyMember(userId, options, operation)),
		ensureMemberEffects: (userId) => tracked((operation) => ensureMemberEffects(userId, operation)),
		handleMembership: (update) => tracked((operation) => handleMembership(update, operation)),
		drainNotifications, notificationStats, close };
}
