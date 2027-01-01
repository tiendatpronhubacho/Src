import { formatBeijingBanUntil } from "./timed-ban-store.js";

export const ADMIN_PAGE_SIZE = 8;

function count(value) {
	if (!Number.isSafeInteger(value) || value < 0) throw new RangeError("Invalid admin panel count");
	return value;
}

export function adminUserName(user) {
	const name = user.name || [user.firstName, user.lastName].filter(Boolean).join(" ") || "未设置姓名";
	return Array.from(String(name).replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, " ").replace(/\s+/g, " ")).slice(0, 60).join("");
}

function username(user) {
	return /^[a-zA-Z0-9_]+$/.test(user.username || "") ? "@" + user.username : "无用户名";
}

export function buildAdminPanel({ total = 0, bannedCount = 0, page = 0, users = [], superAdmin = false, search, broadcastEnabled = false, upstreamEnabled = false, adminTestEnabled = false } = {}) {
	count(total); count(bannedCount); count(page);
	const pages = Math.max(1, Math.ceil(total / ADMIN_PAGE_SIZE));
	const keyboard = new Array(users.length);
	const rows = users.map((user, index) => {
		const name = adminUserName(user);
		keyboard[index] = [{ text: `${user.id} ${name}`, callback_data: "admin:user:" + user.id }];
		return `${user.id} · ${name} · ${username(user)}${user.banned ? " · 已封禁" : user.timedBan ? " · 临时封禁24h" : ""}`;
	});
	const navigation = [];
	const pagePrefix = search ? `admin:results:${search.id}:` : "admin:page:";
	if (page > 0) navigation.push({ text: "上一页", callback_data: pagePrefix + (page - 1) });
	if (page + 1 < pages) navigation.push({ text: "下一页", callback_data: pagePrefix + (page + 1) });
	if (navigation.length) keyboard.push(navigation);
	keyboard.push([{ text: search ? "重新搜索" : "搜索用户", callback_data: "admin:search" }]);
	keyboard.push([{ text: "余额排行榜", callback_data: "admin:balances" }]);
	if (broadcastEnabled) keyboard.push([{ text: "群发通知", callback_data: "admin:broadcast" }]);
	if (upstreamEnabled) keyboard.push([{ text: "上游切换", callback_data: "admin:upstream" }]);
	if (adminTestEnabled) keyboard.push([{ text: "API 独立测试", callback_data: "admin:test-upstream" }]);
	keyboard.push([{ text: search ? "全部用户" : "刷新后台", callback_data: "admin:home" }, { text: "返回主面板", callback_data: "back:main" }]);
	const heading = search ? `搜索结果\n关键词：${adminUserName({ name: search.query })}\n匹配用户：${total}` : `👑 管理员后台${superAdmin ? "（主管）" : ""}\n用户总数：${total}`;
	return {
		text: `${heading}\n已封禁：${bannedCount}\n第 ${page + 1}/${pages} 页\n\n${rows.length ? rows.join("\n") : search ? "未找到匹配用户。" : "暂无用户。"}`,
		reply_markup: { inline_keyboard: keyboard },
	};
}

export function buildAdminTestUpstreamPanel(summary, { note = "" } = {}) {
	if (typeof summary?.enabled !== "boolean" || !Number.isSafeInteger(summary.revision) || summary.revision < 0)
		throw new TypeError("Invalid admin test upstream summary");
	if (summary.providers !== undefined) {
		const { providers, activeId, revision, enabled } = summary;
		if (!Array.isArray(providers) || !providers.length || providers.length > 8
			|| new Set(providers.map((item) => item?.id)).size !== providers.length
			|| providers.some((item) => !/^[a-z][a-z0-9_-]{0,19}$/.test(item?.id || "") || typeof item.label !== "string" || !item.label.trim())
			|| enabled && !providers.some((item) => item.id === activeId)
			|| !enabled && activeId != null) throw new TypeError("Invalid admin test upstream summary");
		const active = providers.find((item) => item.id === activeId);
		const label = (item) => adminUserName({ name: item.label });
		const rows = providers.map((item) => [{
			text: `${item.id === activeId ? "✓ " : "测试 "}${label(item)}`,
			callback_data: `admin:test-upstream:pick:${item.id}:${revision}`,
		}]);
		if (enabled) rows.push([{ text: "退出测试，恢复全局上游", callback_data: `admin:test-upstream:exit:${revision}` }]);
		rows.push([{ text: "刷新状态", callback_data: "admin:test-upstream" }, { text: "返回管理员后台", callback_data: "admin:home" }]);
		return {
			text: `🧪 API 独立测试\n当前状态：${enabled ? "已开启，测试 API：" + label(active) : "未开启，使用全局上游"}\n\n选择 API 后，仅你自己的下一次模型请求使用该 API。返回主面板选择模型并发送消息即可测试。可随时选择其他 API，退出测试后恢复全局上游。${note ? "\n\n" + note : ""}`,
			reply_markup: { inline_keyboard: rows },
		};
	}
	return {
		text: `🧪 旧版 WorkBuddy 测试\n当前状态：${summary.enabled ? "已开启，你的机器人会话使用旧版 API" : "未开启，使用正常上游"}\n\n开启后，仅你自己的下一次模型请求使用旧版 WorkBuddy。可返回主面板选择模型并发送消息测试。关闭后恢复正常上游。${note ? "\n\n" + note : ""}`,
		reply_markup: { inline_keyboard: [
			[{ text: summary.enabled ? "关闭测试，恢复正常上游" : "开启旧版 API 测试", callback_data: `admin:test-upstream:set:${summary.enabled ? "off" : "on"}:${summary.revision}` }],
			[{ text: "刷新状态", callback_data: "admin:test-upstream" }, { text: "返回管理员后台", callback_data: "admin:home" }],
		] },
	};
}

export function buildAdminUpstreamPanel(summary, { note = "" } = {}) {
	const { activeId, revision, providers } = summary || {};
	if (!Number.isSafeInteger(revision) || revision < 0 || !Array.isArray(providers) || !providers.length
		|| providers.length > 8 || new Set(providers.map((item) => item?.id)).size !== providers.length
		|| providers.some((item) => !/^[a-z][a-z0-9_-]{0,19}$/.test(item?.id || "") || typeof item.label !== "string" || !item.label.trim())
		|| !providers.some((item) => item.id === activeId)) throw new TypeError("Invalid upstream panel summary");
	const label = (item) => adminUserName({ name: item.label });
	const active = providers.find((item) => item.id === activeId);
	const rows = providers.map((item) => [{
		text: `${item.id === activeId ? "✓ " : "切换到 "}${label(item)}`,
		callback_data: `admin:upstream:pick:${item.id}:${revision}`,
	}]);
	rows.push([{ text: "刷新状态", callback_data: "admin:upstream" }, { text: "返回管理员后台", callback_data: "admin:home" }]);
	return {
		text: `🔀 全体用户上游切换\n当前上游：${label(active)}\n\n点击下方按钮，为全体用户统一切换上游。下一次模型请求开始使用新上游，已发出的请求继续完成。\n保留用户已选模型；新上游不支持时提示更换模型。${note ? "\n\n" + note : ""}`,
		reply_markup: { inline_keyboard: rows },
	};
}

export function buildAdminBroadcastPanel(summary, { actorId, confirm = false, composing = false } = {}) {
	const statuses = { draft: "待确认", running: "发送中", paused: "已暂停", completed: "已完成", cancelled: "已取消" };
	const keyboard = [];
	let text = "📢 群发通知";
	if (summary) {
		if (!/^[a-f0-9]{16}$/.test(summary.id) || !statuses[summary.status]) throw new RangeError("Invalid broadcast summary");
		text += `\n状态：${statuses[summary.status]}\n收件人数：${count(summary.total)}\n已发送：${count(summary.sent)}\n失败：${count(summary.failed)}\n结果待确认：${count(summary.unknown)}\n待发送：${count(summary.pending)}\n已排除：${count(summary.excluded)}`;
		if (String(summary.actorId) === String(actorId)) {
			if (summary.status === "draft" && confirm) keyboard.push([{ text: "确认群发", callback_data: `admin:broadcast:start:${summary.id}` }]);
			if (summary.status === "paused") keyboard.push([{ text: "继续发送", callback_data: `admin:broadcast:resume:${summary.id}` }]);
		}
		if (summary.status === "running") keyboard.push([{ text: "暂停发送", callback_data: `admin:broadcast:pause:${summary.id}` }]);
		if (["draft", "running", "paused"].includes(summary.status)) keyboard.push([{ text: "取消此群发", callback_data: `admin:broadcast:cancel:${summary.id}` }]);
		keyboard.push([{ text: "刷新进度", callback_data: `admin:broadcast:status:${summary.id}` }]);
		if (summary.status === "draft" && confirm) text += "\n\n将向上述收件人发送上面预览的完整文案，点击“确认群发”后开始。";
	}
	if (composing) text += "\n\n请发送要群发的文字通知（最多 4096 字，保留文字格式）。输入后会先预览，确认后才发送。\n发送“取消”或 /cancel 可退出。";
	keyboard.push([{ text: "返回管理员后台", callback_data: "admin:home" }]);
	return { text, reply_markup: { inline_keyboard: keyboard } };
}

export function buildAdminBalancePanel({ users = [], total = 0, page = 0, sessionId } = {}) {
	count(total); count(page);
	if (!/^[a-f0-9]{16}$/.test(sessionId || "")) throw new RangeError("Invalid balance leaderboard session");
	const pages = Math.max(1, Math.ceil(total / ADMIN_PAGE_SIZE));
	const keyboard = new Array(users.length);
	const rows = users.map((user, index) => {
		const name = adminUserName(user);
		keyboard[index] = [{ text: `${page * ADMIN_PAGE_SIZE + index + 1}. ${user.id} ${name}`, callback_data: "admin:user:" + user.id }];
		return `${page * ADMIN_PAGE_SIZE + index + 1}. ${name} · ${username(user)}\nID：${user.id} · 余额：${count(user.balanceTokens)} token`;
	});
	const navigation = [];
	if (page > 0) navigation.push({ text: "上一页", callback_data: `admin:balances:${sessionId}:${page - 1}` });
	if (page + 1 < pages) navigation.push({ text: "下一页", callback_data: `admin:balances:${sessionId}:${page + 1}` });
	if (navigation.length) keyboard.push(navigation);
	keyboard.push([{ text: "刷新排行榜", callback_data: "admin:balances" }, { text: "返回管理员后台", callback_data: "admin:home" }]);
	return {
		text: `🏆 用户 token 余额排行榜\n按可用余额从高到低排列（仅管理员可见）\n用户总数：${total}\n第 ${page + 1}/${pages} 页\n\n${rows.length ? rows.join("\n\n") : "暂无用户。"}\n\n余额为打开或刷新时的数值。`,
		reply_markup: { inline_keyboard: keyboard },
	};
}

export function buildAdminUserPanel({ user, account, protectedAdmin = false, timedBan = null, backCallback = "admin:home", backText = "返回用户列表" }) {
	const balance = count(account.balanceTokens);
	const lifetime = account.lifetime || { upstreamTokens: 0, chargedTokens: 0, messages: 0 };
	const effectivelyBanned = Boolean(user.banned || timedBan);
	const rows = [
		[{ text: "增加 token", callback_data: "admin:add:" + user.id }, { text: "扣除 token", callback_data: "admin:deduct:" + user.id }],
		[{ text: "发送私信", callback_data: "admin:message:" + user.id }],
	];
	if (!protectedAdmin) rows.push([{ text: effectivelyBanned ? "解除封禁" : "封禁用户", callback_data: `admin:${effectivelyBanned ? "unban" : "ban"}:${user.id}` }]);
	rows.push([{ text: backText, callback_data: backCallback }]);
	const statusText = protectedAdmin
		? "管理员（不可封禁）"
		: user.banned && timedBan
			? `已封禁（含 24h 探测封禁至 ${formatBeijingBanUntil(timedBan.expiresAt)}）`
			: user.banned
				? "已封禁"
				: timedBan
					? `临时封禁 24h（至 ${formatBeijingBanUntil(timedBan.expiresAt)}）`
					: "正常";
	return {
		text: `👤 用户详情\nID：${user.id}\n姓名：${adminUserName(user)}\n用户名：${username(user)}\n余额：${balance} token\n状态：${statusText}\n可私信：${user.privateChat ? "是" : "否"}\n\n累计上游用量：${count(lifetime.upstreamTokens)} token\n累计扣费：${count(lifetime.chargedTokens)} token\n累计消息：${count(lifetime.messages)} 条`,
		reply_markup: { inline_keyboard: rows },
	};
}
