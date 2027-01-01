import { randomBytes } from "node:crypto";
import { setImmediate as yieldToEventLoop } from "node:timers/promises";
import { ADMIN_PAGE_SIZE, adminUserName, buildAdminBalancePanel, buildAdminBroadcastPanel, buildAdminPanel, buildAdminTestUpstreamPanel, buildAdminUpstreamPanel, buildAdminUserPanel } from "./admin-panel.js";
import { isOwnBotCallback, isPrivateActor, synchronousAdminRole } from "./admin-auth.js";
import { panelEditProof } from "./panel-edit-proof.js";
import { isPanelNavigationCurrent, orderedPanelDisplay } from "./panel-navigation-guard.js";

const FLOW_TTL_MS = 10 * 60000;
const BALANCE_BATCH_SIZE = 1024;
const EMPTY_MARKUP = { inline_keyboard: [] };
const NON_MUTATING_CALLBACK = /^admin:(?:home|search|upstream|test-upstream|page:\d+|(?:user|add|deduct|message|ban|unban):[1-9]\d*|balances(?::[a-f0-9]{16}:\d+)?|results:[a-f0-9]{16}:\d+|broadcast(?::status:[a-f0-9]{16})?)$/;

function adminError(code) { return Object.assign(new Error("Admin operation failed"), { code }); }

function userId(value) {
	const id = String(value);
	if (!/^[1-9]\d*$/.test(id) || !Number.isSafeInteger(Number(id))) throw adminError("INVALID_TELEGRAM_USER");
	return id;
}

function safeErrorText(error) {
	if (error?.code === "BROADCAST_BUSY") return "已有群发任务，请先查看当前进度或取消旧任务。";
	if (["BROADCAST_INVALID_CONTENT", "BROADCAST_INVALID_ENTITIES"].includes(error?.code)) return "通知文字或格式无效，请重新发送 1 到 4096 字的文字通知。";
	if (["BROADCAST_NOT_FOUND", "BROADCAST_INVALID_STATE", "BROADCAST_INVALID_TRANSITION"].includes(error?.code)) return "该群发操作已失效，请重新打开群发通知。";
	if (error?.code === "BROADCAST_DRAINING") return "正在等待已发出的请求结束，请稍后刷新进度再继续。";
	if (error?.code === "BROADCAST_FORBIDDEN") return "管理员权限已失效，群发操作未提交。";
	if (error?.code === "ADMIN_ACCESS_DENIED") return "管理员权限已失效，操作未提交。";
	if (error?.code === "ADMIN_OPERATION_EXPIRED") return "管理操作已超时，操作未提交。";
	if (["ADMIN_OPERATION_CANCELLED", "ADMIN_CLOSED"].includes(error?.code)) return "管理操作已取消，操作未提交。";
	if (error?.code === "ADMIN_TARGET_NOT_FOUND") return "该用户不存在，请刷新用户列表。";
	if (error?.code === "ADMIN_PROTECTED_USER") return "不能封禁或解除封禁管理员。";
	if (error?.code === "ADMIN_PROTECTED_BALANCE") return "非超级管理员不能给自己或管理员调整余额。";
	if (error?.code === "ADMIN_SUPER_REQUIRED") return "该高危操作仅限超级管理员执行。";
	if (error?.code === "ADMIN_PRIVATE_CHAT_REQUIRED") return "该用户尚未与机器人私聊，请先让对方启动机器人。";
	if (error?.code === "INSUFFICIENT_TOKEN_BALANCE") return "余额不足，无法扣除该数量。";
	if (["INVALID_ADMIN_ADJUSTMENT", "TOKEN_COUNT_OVERFLOW"].includes(error?.code)) return "数量超出可调整范围，请输入较小的正整数。";
	if (error?.code === "ADMIN_ADJUSTMENT_CONFLICT") return "该操作已失效，请重新发起余额调整。";
	if (error?.code === "ADMIN_MESSAGE_FAILED") return "私信未发送，用户可能已屏蔽机器人或无法接收消息。";
	if (error?.code === "UPSTREAM_REVISION_CONFLICT") return "上游状态已改变，旧按钮已失效，请按最新状态重新选择。";
	if (error?.code === "UPSTREAM_SWITCH_BUSY") return "已有管理员正在切换上游，请稍后刷新状态。";
	if (error?.code === "UPSTREAM_UNAVAILABLE") return "目标上游暂不可用，未切换，请稍后再试。";
	if (error?.code === "UPSTREAM_WRITE_FAILED") return "上游设置保存失败，未切换，请稍后再试。";
	if (error?.code === "UPSTREAM_INVALID_SELECTION") return "该上游选项已失效，请刷新后重新选择。";
	return "管理操作未完成，请稍后重试或刷新用户状态。";
}

function confirmMarkup(operationId) {
	return { inline_keyboard: [[{ text: "确认操作", callback_data: "admin:confirm:" + operationId }, { text: "取消", callback_data: "admin:cancel" }]] };
}

export function installAdminRoutes(bot, { registry, ledger, isAdmin, isSuperAdmin = () => false, timedBans, onBanChanged = () => {}, broadcast, upstreamControl, adminTestUpstream, now = Date.now }) {
	if (upstreamControl && (typeof upstreamControl.describe !== "function" || typeof upstreamControl.switchTo !== "function")) throw new TypeError("Invalid upstream control");
	if (adminTestUpstream && (typeof adminTestUpstream.describe !== "function"
		|| typeof adminTestUpstream.setEnabled !== "function" && typeof adminTestUpstream.setProvider !== "function")) throw new TypeError("Invalid admin test upstream");
	const pending = new Map();
	const running = new Map();
	const generations = new Map();
	const searches = new Map();
	const leaderboards = new Map();
	const navigationCancellations = new WeakSet();
	let closed = false;

	function allowed(ctx) {
		return !closed && isPrivateActor(ctx) && (!ctx.callbackQuery || isOwnBotCallback(ctx)) && synchronousAdminRole(isAdmin, String(ctx.from.id)) === true;
	}

	function protectedTarget(userId) {
		return synchronousAdminRole(isAdmin, userId) !== false;
	}

	function isSuper(ctx) {
		return allowed(ctx) && synchronousAdminRole(isSuperAdmin, String(ctx.from.id)) === true;
	}

	function invalidate(actorId) {
		pending.delete(actorId);
		const generation = (generations.get(actorId) || 0) + 1;
		generations.set(actorId, generation);
		return generation;
	}

	function current(ctx, generation) {
		return allowed(ctx) && generations.get(String(ctx.from.id)) === generation;
	}

	function assertOperation(ctx, flow) {
		if (closed) throw adminError("ADMIN_CLOSED");
		if (!allowed(ctx)) throw adminError("ADMIN_ACCESS_DENIED");
		const actorId = String(ctx.from.id);
		if (running.get(actorId) !== flow || generations.get(actorId) !== flow.generation) throw adminError("ADMIN_OPERATION_CANCELLED");
		if (now() >= flow.expiresAt) throw adminError("ADMIN_OPERATION_EXPIRED");
		if (["ban", "unban"].includes(flow.kind) && protectedTarget(flow.targetId)) throw adminError("ADMIN_PROTECTED_USER");
		if (["add", "deduct"].includes(flow.kind) && !isSuper(ctx) && (flow.targetId === actorId || protectedTarget(flow.targetId))) throw adminError("ADMIN_PROTECTED_BALANCE");
		if (["upstream", "broadcast"].includes(flow.kind) && !isSuper(ctx)) throw adminError("ADMIN_SUPER_REQUIRED");
	}

	function broadcastCommit(ctx, flow) {
		return () => { assertOperation(ctx, flow); flow.submitted = true; };
	}

	function cancel(actorId) {
		if (running.get(actorId)?.submitted) return false;
		invalidate(actorId);
		return true;
	}

	// Also run at the authorized entry, before an earlier input route can
	// consume a navigation callback. Repeated wiring of this update is harmless.
	function cancelForNavigation(ctx) {
		if (!ctx.callbackQuery || !allowed(ctx) || ctx.callbackQuery.data?.startsWith("admin:")) return false;
		if (isPanelNavigationCurrent(ctx) && !navigationCancellations.has(ctx)) {
			navigationCancellations.add(ctx);
			cancel(String(ctx.from.id));
		}
		return true;
	}

	async function cancelManagement(ctx) {
		const actorId = String(ctx.from.id), flow = pending.get(actorId) || running.get(actorId);
		const cancelled = cancel(actorId);
		if (cancelled && broadcast && flow?.kind === "broadcast" && flow.campaignId && ["preview", "confirm"].includes(flow.phase)) {
			const generation = generations.get(actorId);
			const summary = await broadcast.getStatus({ actorId, id: flow.campaignId });
			if (current(ctx, generation) && summary?.status === "draft") await broadcast.cancel({ actorId, id: flow.campaignId,
				assertAuthorized: () => String(ctx.from.id) === actorId && current(ctx, generation) });
		}
		return { cancelled, broadcastContinues: cancelled && flow?.kind === "broadcast" && flow.phase === "status" };
	}

	async function acknowledge(ctx, text, alert = false) {
		if (!ctx.callbackQuery) return;
		if (!text && !alert && ctx.state?.panelCallbackAcknowledgement) {
			await ctx.state.panelCallbackAcknowledgement;
			return;
		}
		await ctx.answerCbQuery(text, alert ? { show_alert: true } : undefined).catch(() => {});
	}

	async function deny(ctx) {
		const text = closed ? "管理员后台暂不可用。" : ctx.chat?.type !== "private" ? "请在与机器人的私聊中使用管理员后台。" : "你没有管理员权限。";
		if (ctx.callbackQuery) return acknowledge(ctx, text, true);
		return ctx.reply(text);
	}

	async function fail(ctx, error) { await ctx.reply(safeErrorText(error)).catch(() => {}); }

	function activeFlow(actorId) {
		const flow = pending.get(actorId);
		if (flow && now() >= flow.expiresAt) { pending.delete(actorId); return { expired: true }; }
		return flow;
	}

	function live(actorId, flow) {
		return !closed && pending.get(actorId) === flow && generations.get(actorId) === flow.generation && now() < flow.expiresAt;
	}

	async function getTarget(id) {
		const normalized = userId(id);
		const target = await registry.getUser(normalized);
		if (!target || String(target.id) !== normalized) throw adminError("ADMIN_TARGET_NOT_FOUND");
		return target;
	}

	async function getAccount(id) {
		return await ledger.getAccount(id) || { balanceTokens: 0, debtTokens: 0, grantedTokens: 0, lifetime: { upstreamTokens: 0, chargedTokens: 0, messages: 0 } };
	}

	async function show(ctx, panel, stillCurrent, verifyDisplayed = false) {
		if (!allowed(ctx) || !stillCurrent()) return;
		const { text, ...extra } = panel;
		const client = verifyDisplayed && ctx.telegram;
		if (!ctx.callbackQuery?.message) {
			if (!client) return ctx.reply(text, extra);
			return panelEditProof.observeSend(client, ctx.from.id, ctx.botInfo?.id, () => ctx.reply(text, extra));
		}
		return orderedPanelDisplay(ctx, async (latest) => {
			if (!allowed(ctx) || !stillCurrent()) return;
			if (client) panelEditProof.authorize(client, ctx.callbackQuery.message, false, ctx.from.id);
			try { return await ctx.editMessageText(text, extra); }
			catch (error) {
				if (/message is not modified/i.test(error?.description || error?.response?.description || "")) return;
				if (!latest() || !allowed(ctx) || !stillCurrent()) return;
				return ctx.reply(text, extra);
			} finally { if (client) panelEditProof.revoke(client); }
		});
	}

	async function home(ctx, page = 0, generation) {
		searches.delete(String(ctx.from.id));
		leaderboards.delete(String(ctx.from.id));
		if (!Number.isSafeInteger(page) || page < 0 || !Number.isSafeInteger(page * ADMIN_PAGE_SIZE)) throw adminError("INVALID_ADMIN_PAGE");
		let listing = await registry.listUsers({ offset: page * ADMIN_PAGE_SIZE, limit: ADMIN_PAGE_SIZE });
		const lastPage = Math.max(0, Math.ceil(listing.total / ADMIN_PAGE_SIZE) - 1);
		if (page > lastPage) {
			page = lastPage;
			listing = await registry.listUsers({ offset: page * ADMIN_PAGE_SIZE, limit: ADMIN_PAGE_SIZE });
		}
		if (!allowed(ctx)) return deny(ctx);
		if (!current(ctx, generation)) return;
		const annotatedUsers = (listing.users || []).map((u) => ({ ...u, timedBan: timedBans?.getActiveBan?.(u.id) || null }));
		return show(ctx, buildAdminPanel({ ...listing, users: annotatedUsers, page, superAdmin: synchronousAdminRole(isSuperAdmin, String(ctx.from.id)) === true, broadcastEnabled: Boolean(broadcast), upstreamEnabled: Boolean(upstreamControl), adminTestEnabled: Boolean(adminTestUpstream) }), () => current(ctx, generation), true);
	}

	async function showTestUpstream(ctx, generation, note = "") {
		if (!current(ctx, generation)) return;
		if (!adminTestUpstream) return ctx.reply("API 独立测试暂不可用。");
		return show(ctx, buildAdminTestUpstreamPanel(adminTestUpstream.describe(String(ctx.from.id)), { note }), () => current(ctx, generation));
	}

	async function setTestUpstream(ctx, selection, revision, generation, legacy = false) {
		if (!adminTestUpstream) return ctx.reply("API 独立测试暂不可用。");
		if (!Number.isSafeInteger(revision) || revision < 0) throw adminError("UPSTREAM_INVALID_SELECTION");
		const actorId = String(ctx.from.id);
		const flow = { kind: "test-upstream", generation, expiresAt: now() + FLOW_TTL_MS };
		running.set(actorId, flow);
		try {
			assertOperation(ctx, flow);
			const options = { expectedRevision: revision,
				assertAuthorized: () => { assertOperation(ctx, flow); flow.submitted = true; } };
			if (legacy) {
				if (typeof adminTestUpstream.setEnabled !== "function") throw adminError("UPSTREAM_INVALID_SELECTION");
				await adminTestUpstream.setEnabled(actorId, selection, options);
			} else {
				if (typeof adminTestUpstream.setProvider !== "function") throw adminError("UPSTREAM_INVALID_SELECTION");
				await adminTestUpstream.setProvider(actorId, selection, options);
			}
			return await showTestUpstream(ctx, generation, selection ? "已开启。现在返回主面板选择模型并发送消息即可测试。" : "已关闭独立测试，下一次请求恢复全局上游。");
		} catch (error) {
			return await showTestUpstream(ctx, generation, safeErrorText(error));
		} finally { if (running.get(actorId) === flow) running.delete(actorId); }
	}

	async function showUpstream(ctx, generation, note = "") {
		if (!current(ctx, generation)) return;
		if (!upstreamControl) return ctx.reply("上游切换暂不可用。");
		return show(ctx, buildAdminUpstreamPanel(upstreamControl.describe(), { note }), () => current(ctx, generation));
	}

	async function switchUpstream(ctx, id, revision, generation) {
		if (!isSuper(ctx)) throw adminError("ADMIN_SUPER_REQUIRED");
		if (!upstreamControl) return ctx.reply("上游切换暂不可用。");
		if (!Number.isSafeInteger(revision) || revision < 0) throw adminError("UPSTREAM_INVALID_SELECTION");
		const actorId = String(ctx.from.id);
		const flow = { kind: "upstream", generation, expiresAt: now() + FLOW_TTL_MS };
		running.set(actorId, flow);
		try {
			assertOperation(ctx, flow);
			await upstreamControl.switchTo(id, {
				expectedRevision: revision, actorId,
				// The controller invokes this immediately before its durable commit.
				// Once submission begins, /cancel must not claim to undo the switch.
				assertAuthorized: () => { assertOperation(ctx, flow); flow.submitted = true; },
			});
			if (!current(ctx, generation)) return;
			return await showUpstream(ctx, generation, "设置已生效，全体用户统一使用当前上游。");
		} catch (error) {
			if (!current(ctx, generation)) return;
			return await showUpstream(ctx, generation, safeErrorText(error));
		} finally { if (running.get(actorId) === flow) running.delete(actorId); }
	}

	function activeSearch(actorId) {
		const search = searches.get(actorId);
		if (search && now() >= search.expiresAt) { searches.delete(actorId); return; }
		return search;
	}

	function activeLeaderboard(actorId) {
		const leaderboard = leaderboards.get(actorId);
		if (leaderboard && now() >= leaderboard.expiresAt) { leaderboards.delete(actorId); return; }
		return leaderboard;
	}

	async function balanceResults(ctx, leaderboard, page, generation, verifyDisplayed = false) {
		if (!Number.isSafeInteger(page) || page < 0 || !Number.isSafeInteger(page * ADMIN_PAGE_SIZE)) throw adminError("INVALID_ADMIN_PAGE");
		const actorId = String(ctx.from.id);
		const stillCurrent = () => current(ctx, generation) && activeLeaderboard(actorId) === leaderboard;
		if (!stillCurrent()) return;
		page = Math.min(page, Math.max(0, Math.ceil(leaderboard.users.length / ADMIN_PAGE_SIZE) - 1));
		leaderboard.page = page;
		return show(ctx, buildAdminBalancePanel({
			users: leaderboard.users.slice(page * ADMIN_PAGE_SIZE, (page + 1) * ADMIN_PAGE_SIZE),
			total: leaderboard.users.length, page, sessionId: leaderboard.id,
		}), stillCurrent, verifyDisplayed);
	}

	async function openBalanceLeaderboard(ctx, generation) {
		const actorId = String(ctx.from.id);
		searches.delete(actorId);
		leaderboards.delete(actorId);
		// Capture the complete registry at once, so incoming profile updates cannot skip users between pages.
		const profiles = await registry.listAllUsers();
		if (!current(ctx, generation)) return;
		const users = [];
		for (let offset = 0; offset < profiles.length; offset += BALANCE_BATCH_SIZE) {
			if (offset > 0) {
				await yieldToEventLoop();
				if (!current(ctx, generation)) return;
			}
			const chunk = profiles.slice(offset, offset + BALANCE_BATCH_SIZE);
			const balances = typeof ledger.getAccountBalances === "function"
				? await ledger.getAccountBalances(chunk.map(profile => profile.id))
				: await Promise.all(chunk.map(async profile => (await getAccount(profile.id)).balanceTokens));
			if (!Array.isArray(balances) || balances.length !== chunk.length) throw adminError("INVALID_BALANCE_BATCH");
			for (const [index, profile] of chunk.entries()) {
				const balanceTokens = balances[index];
				if (!Number.isSafeInteger(balanceTokens) || balanceTokens < 0) throw adminError("INVALID_BALANCE_BATCH");
				users.push({ ...profile, balanceTokens });
			}
		}
		if (!current(ctx, generation)) return;
		users.sort((left, right) => right.balanceTokens - left.balanceTokens || Number(left.id) - Number(right.id));
		const leaderboard = { id: randomBytes(8).toString("hex"), users, page: 0, expiresAt: now() + FLOW_TTL_MS };
		leaderboards.set(actorId, leaderboard);
		return balanceResults(ctx, leaderboard, 0, generation);
	}

	async function searchResults(ctx, search, page, generation) {
		if (!Number.isSafeInteger(page) || page < 0 || !Number.isSafeInteger(page * ADMIN_PAGE_SIZE)) throw adminError("INVALID_ADMIN_PAGE");
		const actorId = String(ctx.from.id);
		const stillCurrent = () => current(ctx, generation) && activeSearch(actorId) === search;
		let listing = await registry.listUsers({ query: search.query, offset: page * ADMIN_PAGE_SIZE, limit: ADMIN_PAGE_SIZE });
		if (!stillCurrent()) return;
		const lastPage = Math.max(0, Math.ceil(listing.total / ADMIN_PAGE_SIZE) - 1);
		if (page > lastPage) {
			page = lastPage;
			listing = await registry.listUsers({ query: search.query, offset: page * ADMIN_PAGE_SIZE, limit: ADMIN_PAGE_SIZE });
		}
		if (!stillCurrent()) return;
		search.page = page;
		const annotatedUsers = (listing.users || []).map((u) => ({ ...u, timedBan: timedBans?.getActiveBan?.(u.id) || null }));
		return show(ctx, buildAdminPanel({ ...listing, users: annotatedUsers, page, search, broadcastEnabled: Boolean(broadcast), upstreamEnabled: Boolean(upstreamControl), adminTestEnabled: Boolean(adminTestUpstream) }), stillCurrent, true);
	}

	async function startSearch(ctx, generation) {
		const actorId = String(ctx.from.id);
		searches.delete(actorId);
		leaderboards.delete(actorId);
		const flow = { kind: "search", phase: "input", generation, expiresAt: now() + FLOW_TTL_MS };
		pending.set(actorId, flow);
		return show(ctx, { text: "请输入 Telegram ID、@用户名或昵称（最多 256 字）。", reply_markup: { inline_keyboard: [[{ text: "取消", callback_data: "admin:cancel" }]] } }, () => live(actorId, flow));
	}

	async function details(ctx, id, generation) {
		const normalized = userId(id);
		// Both workers provide read-only snapshots; validate the target and await
		// the account together, then retain all role/generation checks before display.
		const [target, account] = await Promise.all([getTarget(normalized), getAccount(normalized)]);
		if (!allowed(ctx)) return deny(ctx);
		if (!current(ctx, generation)) return;
		const search = activeSearch(String(ctx.from.id));
		const leaderboard = activeLeaderboard(String(ctx.from.id));
		const backCallback = leaderboard ? `admin:balances:${leaderboard.id}:${leaderboard.page}` : search ? `admin:results:${search.id}:${search.page}` : "admin:home";
		const backText = leaderboard ? "返回余额排行榜" : "返回用户列表";
		const timedBan = timedBans?.getActiveBan?.(normalized, { forceReload: true }) || null;
		return show(ctx, buildAdminUserPanel({ user: target, account, protectedAdmin: protectedTarget(String(target.id)), timedBan, backCallback, backText }), () => current(ctx, generation));
	}

	function forecast(account, kind, amount) {
		if (!Number.isSafeInteger(account.balanceTokens) || !Number.isSafeInteger(account.debtTokens || 0)) throw adminError("INVALID_ADMIN_ADJUSTMENT");
		const balance = BigInt(account.balanceTokens) - BigInt(account.debtTokens || 0);
		const delta = kind === "deduct" ? -BigInt(amount) : BigInt(amount);
		if (delta < 0n && balance < -delta) throw adminError("INSUFFICIENT_TOKEN_BALANCE");
		const after = balance + delta;
		if (after > BigInt(Number.MAX_SAFE_INTEGER) || after < BigInt(Number.MIN_SAFE_INTEGER)
			|| (delta > 0n && BigInt(account.grantedTokens || 0) + delta > BigInt(Number.MAX_SAFE_INTEGER))) throw adminError("TOKEN_COUNT_OVERFLOW");
		return { delta: Number(delta), balance: Number(after < 0n ? 0n : after), debt: Number(after < 0n ? -after : 0n) };
	}

	async function startFlow(ctx, kind, id, generation) {
		const actorId = String(ctx.from.id);
		if (!current(ctx, generation)) return;
		const flow = { kind, targetId: userId(id), phase: "validating", generation, operationId: randomBytes(16).toString("hex"), expiresAt: now() + FLOW_TTL_MS };
		pending.set(actorId, flow);
		try {
			const target = await getTarget(flow.targetId);
			if (!allowed(ctx) || !live(actorId, flow)) return;
			if (["ban", "unban"].includes(kind) && protectedTarget(flow.targetId)) throw adminError("ADMIN_PROTECTED_USER");
			if (["add", "deduct"].includes(kind) && !isSuper(ctx) && (flow.targetId === actorId || protectedTarget(flow.targetId))) throw adminError("ADMIN_PROTECTED_BALANCE");
			if (kind === "message" && !target.privateChat) throw adminError("ADMIN_PRIVATE_CHAT_REQUIRED");
			if (kind === "ban" || kind === "unban") {
				flow.phase = "confirm";
				return await show(ctx, { text: `${kind === "ban" ? "确认封禁" : "确认解除封禁"}\n目标：${target.id} · ${adminUserName(target)}\n此操作只调整机器人使用权限。`, reply_markup: confirmMarkup(flow.operationId) }, () => live(actorId, flow));
			}
			flow.phase = "input";
			await ctx.reply(`目标：${target.id} · ${adminUserName(target)}\n${kind === "message" ? "请输入要发送的私信（最多 4096 字）。" : "请输入要" + (kind === "add" ? "增加" : "扣除") + "的 token 数量（正整数）。"}\n输入后还需确认；发送 /cancel 可取消。`, { reply_markup: { inline_keyboard: [[{ text: "取消", callback_data: "admin:cancel" }]] } });
		} catch (error) {
			if (pending.get(actorId) === flow) pending.delete(actorId);
			throw error;
		}
	}

	async function receiveInput(ctx, actorId, flow) {
		if (flow.phase !== "input") return ctx.reply(flow.kind === "search" ? "正在搜索，请稍候。" : "请点击确认或取消；也可以发送 /cancel 取消操作。");
		const text = ctx.message.text;
		if (flow.kind === "broadcast") return receiveBroadcastInput(ctx, actorId, flow, text);
		if (flow.kind === "search") {
			const query = text.trim();
			if (!query || query.length > 256) return ctx.reply("请输入 1 到 256 字的搜索关键词。");
			flow.phase = "validating";
			const search = { id: randomBytes(8).toString("hex"), query, page: 0, expiresAt: now() + FLOW_TTL_MS };
			searches.set(actorId, search);
			try {
				await searchResults(ctx, search, 0, flow.generation);
				if (pending.get(actorId) === flow) pending.delete(actorId);
			} catch (error) {
				if (searches.get(actorId) === search) searches.delete(actorId);
				if (live(actorId, flow)) flow.phase = "input";
				throw error;
			}
			return;
		}
		if (flow.kind === "message") {
			if (!text.trim() || text.length > 4096) return ctx.reply("私信不能为空，且最多 4096 字，请重新输入。");
		} else if (!/^\d+$/.test(text.trim()) || !Number.isSafeInteger(Number(text.trim())) || Number(text.trim()) <= 0) {
			return ctx.reply("请输入有效的正整数 token 数量。");
		}
		flow.phase = "validating";
		try {
			const target = await getTarget(flow.targetId);
			if (!allowed(ctx) || !live(actorId, flow)) return;
			if (flow.kind === "message") {
				if (!target.privateChat) throw adminError("ADMIN_PRIVATE_CHAT_REQUIRED");
				flow.message = text;
				flow.operationId = randomBytes(16).toString("hex");
				flow.phase = "confirm";
				flow.expiresAt = now() + FLOW_TTL_MS;
				await ctx.reply(text, { link_preview_options: { is_disabled: true } });
				if (!allowed(ctx) || !live(actorId, flow)) return;
				return await ctx.reply(`确认发送私信\n目标：${target.id} · ${adminUserName(target)}\n将发送上面这条完整文案。`, { reply_markup: confirmMarkup(flow.operationId) });
			}
			const amount = Number(text.trim());
			const account = await getAccount(flow.targetId);
			if (!allowed(ctx) || !live(actorId, flow)) return;
			const projected = forecast(account, flow.kind, amount);
			flow.amount = amount;
			flow.delta = projected.delta;
			flow.operationId = randomBytes(16).toString("hex");
			flow.phase = "confirm";
			flow.expiresAt = now() + FLOW_TTL_MS;
			return await ctx.reply(`确认${flow.kind === "add" ? "增加" : "扣除"} token\n目标：${target.id} · ${adminUserName(target)}\n数量：${amount} token\n当前余额：${account.balanceTokens} token\n预计余额：${projected.balance} token${projected.debt ? "（欠费 " + projected.debt + " token）" : ""}\n确认时将按最新余额处理。`, { reply_markup: confirmMarkup(flow.operationId) });
		} catch (error) {
			if (live(actorId, flow)) flow.phase = "input";
			throw error;
		}
	}

	async function previewBroadcast(ctx, actorId, flow, summary) {
		if (!allowed(ctx) || !live(actorId, flow)) return;
		if (summary.status !== "draft" || String(summary.actorId) !== actorId) throw adminError("BROADCAST_INVALID_STATE");
		flow.phase = "preview";
		flow.campaignId = summary.id;
		await ctx.reply(summary.text, { entities: summary.entities || [], link_preview_options: { is_disabled: true } });
		if (!allowed(ctx) || !live(actorId, flow)) return;
		const panel = buildAdminBroadcastPanel(summary, { actorId, confirm: true });
		await ctx.reply(panel.text, { reply_markup: panel.reply_markup });
		if (!allowed(ctx) || !live(actorId, flow)) return;
		flow.phase = "confirm";
		flow.expiresAt = now() + FLOW_TTL_MS;
	}

	async function openBroadcast(ctx, generation, id) {
		if (!isSuper(ctx)) throw adminError("ADMIN_SUPER_REQUIRED");
		if (!broadcast) return ctx.reply("群发通知暂不可用。");
		const actorId = String(ctx.from.id);
		// Capture pending input before I/O, so rapid notification text never enters AI.
		const flow = { kind: "broadcast", phase: "loading", generation, expiresAt: now() + FLOW_TTL_MS };
		pending.set(actorId, flow);
		await broadcast.ready();
		if (!allowed(ctx) || !live(actorId, flow)) return;
		const summary = await broadcast.getStatus({ actorId, ...(id ? { id } : {}) });
		if (!allowed(ctx) || !live(actorId, flow)) return;
		if (id && !summary) throw adminError("BROADCAST_NOT_FOUND");
		if (summary?.status === "draft" && String(summary.actorId) === actorId) return previewBroadcast(ctx, actorId, flow, summary);
		const composing = !summary || ["completed", "cancelled"].includes(summary.status);
		flow.phase = composing ? "input" : "status";
		return show(ctx, buildAdminBroadcastPanel(summary, { actorId, composing }), () => live(actorId, flow));
	}

	async function receiveBroadcastInput(ctx, actorId, flow, text) {
		if (!text.trim() || text.length > 4096) return ctx.reply("通知不能为空，且最多 4096 字，请重新输入。");
		flow.phase = "validating";
		try {
			if (!allowed(ctx) || !live(actorId, flow)) return;
			const summary = await broadcast.createDraft({ actorId, text, entities: structuredClone(ctx.message.entities || []),
				assertAuthorized: () => allowed(ctx) && String(ctx.from.id) === actorId && live(actorId, flow) });
			if (!allowed(ctx) || !live(actorId, flow)) {
				if (allowed(ctx) && summary?.status === "draft") await broadcast.cancel({ actorId, id: summary.id,
					assertAuthorized: () => allowed(ctx) && String(ctx.from.id) === actorId });
				return;
			}
			await previewBroadcast(ctx, actorId, flow, summary);
		} catch (error) {
			if (live(actorId, flow)) flow.phase = "input";
			throw error;
		}
	}

	async function startBroadcast(ctx, id) {
		if (!isSuper(ctx)) return acknowledge(ctx, "该高危操作仅限超级管理员执行。", true);
		const actorId = String(ctx.from.id), flow = activeFlow(actorId);
		if (!broadcast || !flow || flow.expired || flow.kind !== "broadcast" || flow.phase !== "confirm"
			|| flow.campaignId !== id || running.has(actorId)) return acknowledge(ctx, "该群发确认已失效，请重新打开群发通知。", true);
		pending.delete(actorId);
		running.set(actorId, flow);
		try {
			await acknowledge(ctx, "正在提交群发…");
			assertOperation(ctx, flow);
			const status = await broadcast.getStatus({ actorId, id });
			assertOperation(ctx, flow);
			if (!status || status.status !== "draft" || String(status.actorId) !== actorId) throw adminError("BROADCAST_INVALID_STATE");
			const summary = await broadcast.start({ actorId, id, assertAuthorized: broadcastCommit(ctx, flow) });
			if (!allowed(ctx) || !current(ctx, flow.generation)) return;
			flow.phase = "status";
			pending.set(actorId, flow);
			await show(ctx, buildAdminBroadcastPanel(summary, { actorId }), () => live(actorId, flow));
		} catch (error) { if (allowed(ctx)) await fail(ctx, error); }
		finally { if (running.get(actorId) === flow) running.delete(actorId); }
	}

	async function controlBroadcast(ctx, action, id, generation) {
		if (!isSuper(ctx)) throw adminError("ADMIN_SUPER_REQUIRED");
		const actorId = String(ctx.from.id);
		if (!broadcast) return ctx.reply("群发通知暂不可用。");
		const flow = { kind: "broadcast", phase: "status", generation, expiresAt: now() + FLOW_TTL_MS };
		running.set(actorId, flow);
		try {
			const status = await broadcast.getStatus({ actorId, id });
			assertOperation(ctx, flow);
			const required = { pause: ["running"], resume: ["paused"], cancel: ["draft", "running", "paused"] };
			if (!status || action === "resume" && String(status.actorId) !== actorId || !required[action]?.includes(status.status)) throw adminError("BROADCAST_INVALID_STATE");
			const summary = await broadcast[action]({ actorId, id, assertAuthorized: broadcastCommit(ctx, flow) });
			if (!allowed(ctx) || !current(ctx, generation)) return;
			if (action === "cancel") pending.delete(actorId);
			else pending.set(actorId, flow);
			return show(ctx, buildAdminBroadcastPanel(summary, { actorId }), () => current(ctx, generation));
		} finally { if (running.get(actorId) === flow) running.delete(actorId); }
	}

	async function confirm(ctx, operationId) {
		const actorId = String(ctx.from.id);
		const flow = activeFlow(actorId);
		if (running.has(actorId)) return acknowledge(ctx, "操作正在处理，请稍后再试。", true);
		if (!flow || flow.expired || flow.phase !== "confirm" || flow.operationId !== operationId) return acknowledge(ctx, "该操作已失效，请重新打开后台。", true);
		// Consume before the first await so double clicks cannot send twice.
		pending.delete(actorId);
		running.set(actorId, flow);
		const assertAuthorized = () => assertOperation(ctx, flow);
		const onCommit = () => { assertAuthorized(); flow.submitted = true; };
		const acknowledgement = acknowledge(ctx, "正在处理…");
		try {
			// Revalidate before lookup and at each commit. The callback response
			// is cosmetic and must not delay an already-confirmed operation.
			assertAuthorized();
			const target = await getTarget(flow.targetId);
			assertAuthorized();
			let receipt;
			if (flow.kind === "add" || flow.kind === "deduct") {
				const account = await ledger.adminAdjustTokens(flow.targetId, flow.delta, { actorId, operationId: flow.operationId, assertAuthorized, onCommit });
				receipt = `余额调整已完成。\n目标：${target.id}\n当前余额：${account.balanceTokens} token`;
			} else if (flow.kind === "message") {
				if (!target.privateChat) throw adminError("ADMIN_PRIVATE_CHAT_REQUIRED");
				onCommit();
				try { await ctx.telegram.sendMessage(flow.targetId, flow.message, { link_preview_options: { is_disabled: true } }); }
				catch { throw adminError("ADMIN_MESSAGE_FAILED"); }
				receipt = "私信已发送。\n目标：" + target.id;
			} else {
				if (protectedTarget(flow.targetId)) throw adminError("ADMIN_PROTECTED_USER");
				const banned = flow.kind === "ban";
				await registry.setBanned(flow.targetId, banned, { actorId, assertAuthorized, onCommit });
				if (!banned) timedBans?.clearBan?.(flow.targetId, { actorId });
				await onBanChanged(flow.targetId, banned);
				receipt = (banned ? "已封禁该用户。" : "已解除该用户封禁。") + "\n目标：" + target.id;
			}
			if (current(ctx, flow.generation) && String(ctx.from.id) === actorId) await ctx.reply(receipt);
		} catch (error) { await fail(ctx, error); }
		finally {
			if (running.get(actorId) === flow) running.delete(actorId);
			await acknowledgement;
		}
	}

	bot.use(async (ctx, next) => {
		if (cancelForNavigation(ctx)) return next();
		if (ctx.from && ctx.message && !ctx.message.text && pending.get(String(ctx.from.id))?.kind === "broadcast") {
			if (!allowed(ctx)) return deny(ctx);
			return ctx.reply("群发通知目前支持文字，请发送文字内容，或发送 /cancel 退出。");
		}
		if (!ctx.from || !ctx.message?.text) return next();
		const actorId = String(ctx.from.id);
		const command = /^\/([a-zA-Z0-9_]+)(?:@\w+)?(?:\s|$)/.exec(ctx.message.text)?.[1]?.toLowerCase();
		if (command) {
			// Invalidate pending flows and asynchronous callbacks before their next guarded step.
			if (command !== "cancel" && allowed(ctx)) cancel(actorId);
			return next();
		}
		const flow = activeFlow(actorId);
		if (!flow && !running.has(actorId)) return next();
		if (!allowed(ctx)) { cancel(actorId); return deny(ctx); }
		if (flow?.kind === "broadcast" && ctx.message.text.trim() === "取消") {
			try {
				const { cancelled, broadcastContinues } = await cancelManagement(ctx);
				return ctx.reply(broadcastContinues ? "已退出群发操作。已开始的群发仍会继续，可重新打开群发通知暂停或取消。" : cancelled ? "已取消群发草稿，不会发送。" : "群发已提交，请使用“暂停发送”或“取消此群发”。");
			} catch (error) { return fail(ctx, error); }
		}
		if (running.has(actorId)) return ctx.reply("管理操作正在处理，请稍后再试。");
		if (flow.expired) return ctx.reply("管理操作已超时，请重新打开后台。");
		try { return await receiveInput(ctx, actorId, flow); }
		catch (error) { return fail(ctx, error); }
	});

	bot.command("admin", async (ctx) => {
		if (!allowed(ctx)) return deny(ctx);
		const actorId = String(ctx.from.id);
		if (running.has(actorId)) return ctx.reply("管理操作正在处理，请稍后再试。");
		const generation = invalidate(actorId);
		try { await home(ctx, 0, generation); } catch (error) { await fail(ctx, error); }
	});

	bot.command("cancel", async (ctx, next) => {
		if (synchronousAdminRole(isAdmin, String(ctx.from?.id || "")) !== true && !pending.has(String(ctx.from?.id || ""))) return next();
		if (!allowed(ctx)) return deny(ctx);
		try {
			const { cancelled, broadcastContinues } = await cancelManagement(ctx);
			await ctx.reply(broadcastContinues ? "已退出管理操作，已开始的群发仍会继续，请在群发通知中暂停或取消。" : cancelled ? "已取消管理操作。" : "该管理操作已提交，无法取消，请等待结果。");
		} catch (error) { await fail(ctx, error); }
	});

	bot.action(/^admin:/, async (ctx) => {
		if (!allowed(ctx)) return deny(ctx);
		const actorId = String(ctx.from.id);
		const data = ctx.callbackQuery.data;
		if (NON_MUTATING_CALLBACK.test(data) && !isPanelNavigationCurrent(ctx)) return acknowledge(ctx);
		const broadcastStart = /^admin:broadcast:start:([a-f0-9]{16})$/.exec(data);
		if (broadcastStart) return startBroadcast(ctx, broadcastStart[1]);
		const confirmation = /^admin:confirm:([a-f0-9]{32})$/.exec(data);
		if (confirmation) return confirm(ctx, confirmation[1]);
		if (data === "admin:cancel") {
			const cancellation = cancelManagement(ctx);
			const acknowledgement = acknowledge(ctx);
			return cancellation.then(async ({ cancelled, broadcastContinues }) => {
				// The status reply and spinner acknowledgement are independent.
				if (!allowed(ctx)) return;
				return ctx.reply(broadcastContinues ? "已退出管理操作，已开始的群发仍会继续，请在群发通知中暂停或取消。" : cancelled ? "已取消管理操作。" : "该管理操作已提交，无法取消，请等待结果。", { reply_markup: EMPTY_MARKUP });
			}, error => {
				if (allowed(ctx)) return fail(ctx, error);
			}).finally(() => acknowledgement);
		}
		if (running.has(actorId)) return acknowledge(ctx, "操作正在处理，请稍后再试。", true);
		const generation = invalidate(actorId);
		if (broadcast && /^admin:broadcast(?::(?:status|pause|resume|cancel):[a-f0-9]{16})?$/.test(data))
			pending.set(actorId, { kind: "broadcast", phase: "loading", generation, expiresAt: now() + FLOW_TTL_MS });
		const acknowledgement = acknowledge(ctx);
		try {
			// Panels and input/confirmation staging can run while Telegram
			// dismisses the spinner. Each flow keeps its generation checks.
			// Broadcast mutations retain their acknowledgement boundary.
			if (!NON_MUTATING_CALLBACK.test(data)) await acknowledgement;
			if (!current(ctx, generation)) return;
			if (data === "admin:test-upstream") return await showTestUpstream(ctx, generation);
			const testProviderPick = /^admin:test-upstream:pick:([a-z][a-z0-9_-]{0,19}):(0|[1-9]\d{0,15})$/.exec(data);
			if (testProviderPick) return await setTestUpstream(ctx, testProviderPick[1], Number(testProviderPick[2]), generation);
			const testProviderExit = /^admin:test-upstream:exit:(0|[1-9]\d{0,15})$/.exec(data);
			if (testProviderExit) return await setTestUpstream(ctx, null, Number(testProviderExit[1]), generation);
			const testUpstreamPick = /^admin:test-upstream:set:(on|off):(0|[1-9]\d{0,15})$/.exec(data);
			if (testUpstreamPick) return await setTestUpstream(ctx, testUpstreamPick[1] === "on", Number(testUpstreamPick[2]), generation, true);
			if (data === "admin:upstream") return await showUpstream(ctx, generation);
			const upstreamPick = /^admin:upstream:pick:([a-z][a-z0-9_-]{0,19}):(0|[1-9]\d{0,15})$/.exec(data);
			if (upstreamPick) return await switchUpstream(ctx, upstreamPick[1], Number(upstreamPick[2]), generation);
			if (data === "admin:broadcast") return await openBroadcast(ctx, generation);
			const broadcastAction = /^admin:broadcast:(status|pause|resume|cancel):([a-f0-9]{16})$/.exec(data);
			if (broadcastAction) return broadcastAction[1] === "status"
				? await openBroadcast(ctx, generation, broadcastAction[2])
				: await controlBroadcast(ctx, broadcastAction[1], broadcastAction[2], generation);
			if (data === "admin:home") return await home(ctx, 0, generation);
			if (data === "admin:balances") return await openBalanceLeaderboard(ctx, generation);
			const balancePage = /^admin:balances:([a-f0-9]{16}):(\d+)$/.exec(data);
			if (balancePage) {
				const leaderboard = activeLeaderboard(actorId);
				if (!leaderboard || leaderboard.id !== balancePage[1]) return ctx.reply("排行榜已失效，请重新打开余额排行榜。");
				return await balanceResults(ctx, leaderboard, Number(balancePage[2]), generation, true);
			}
			if (data === "admin:search") return await startSearch(ctx, generation);
			const results = /^admin:results:([a-f0-9]{16}):(\d+)$/.exec(data);
			if (results) {
				const search = activeSearch(actorId);
				if (!search || search.id !== results[1]) return ctx.reply("搜索已失效，请重新搜索。");
				return await searchResults(ctx, search, Number(results[2]), generation);
			}
			const page = /^admin:page:(\d+)$/.exec(data);
			if (page) return await home(ctx, Number(page[1]), generation);
			const action = /^admin:(user|add|deduct|message|ban|unban):([1-9]\d*)$/.exec(data);
			if (!action) return ctx.reply("该操作已失效，请重新打开后台。");
			if (action[1] === "user") return await details(ctx, action[2], generation);
			return await startFlow(ctx, action[1], action[2], generation);
		} catch (error) { await fail(ctx, error); }
		finally { await acknowledgement; }
	});

	return { cancelForNavigation, close() { closed = true; pending.clear(); generations.clear(); searches.clear(); leaderboards.clear(); } };
}
