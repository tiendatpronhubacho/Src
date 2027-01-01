import { isOwnBotCallback, isPrivateActor, synchronousAdminRole } from "./admin-auth.js";
import { isPanelNavigationCurrent } from "./panel-navigation-guard.js";
import { formatTimedBanMessage } from "./timed-ban-store.js";

const BANNED_TEXT = "你的账号已被封禁，请联系管理员。";

function identity(user) {
	return {
		...user,
		...(typeof user.first_name === "string" ? { last_name: user.last_name || "", username: user.username || "" } : {}),
	};
}

export function createUserAccessControl({ registry, isAdmin, groupId, timedBans }) {
	function privateOrigin(ctx) {
		return ctx.callbackQuery ? isOwnBotCallback(ctx) : isPrivateActor(ctx);
	}

	async function isAllowed(userId) {
		const uid = String(userId);
		if (synchronousAdminRole(isAdmin, uid) === true) return true;
		if (timedBans?.isBanned?.(uid)) return false;
		return (await registry.isBanned(uid)) === false;
	}

	async function denyAccess(ctx) {
		const uid = String(ctx?.from?.id || "");
		const activeTimed = uid ? timedBans?.getActiveBan?.(uid) : null;
		const text = activeTimed ? formatTimedBanMessage(activeTimed) : BANNED_TEXT;
		await Promise.all([
			ctx.callbackQuery && ctx.answerCbQuery(text.slice(0, 195), { show_alert: true }).catch(() => {}),
			ctx.reply(text).catch(() => {}),
		]);
		return false;
	}

	async function ensureAccess(ctx) {
		if (!privateOrigin(ctx)) return false;
		const actorId = ctx.from.id;
		if (await isAllowed(actorId)) return privateOrigin(ctx) && ctx.from.id === actorId;
		return denyAccess(ctx);
	}

	async function middleware(ctx, next) {
		const membership = ctx.update?.chat_member;
		const target = membership?.new_chat_member?.user;
		if (groupId && String(membership?.chat?.id) === String(groupId) && target && !target.is_bot
			&& typeof target.id === "number" && Number.isSafeInteger(target.id) && target.id > 0) {
			await registry.recordUser(identity(target));
		}
		if (ctx.chat?.type === "private" || ctx.callbackQuery) {
			if (!privateOrigin(ctx)) return;
			// Record identities before checking membership or bans, including first-time denied users.
			const userId = String(ctx.from.id);
			try {
				if (typeof registry.recordUserAndCheckBanned === "function") {
					const isAdminActor = synchronousAdminRole(isAdmin, userId) === true;
					const banned = await registry.recordUserAndCheckBanned(identity(ctx.from), { privateChat: true });
					if (!privateOrigin(ctx) || String(ctx.from.id) !== userId) return;
					if (!isAdminActor && (banned !== false || timedBans?.isBanned?.(userId)) && synchronousAdminRole(isAdmin, userId) !== true) { await denyAccess(ctx); return; }
				} else {
					// Administrators retain their ban bypass; in-process registries and
					// older clients retain the same two-step durable access check.
					await registry.recordUser(identity(ctx.from), { privateChat: true });
					if (!privateOrigin(ctx) || String(ctx.from.id) !== userId) return;
					if (!await ensureAccess(ctx)) return;
				}
			} catch (error) {
				if (isOwnBotCallback(ctx) && String(ctx.from.id) === userId && isPanelNavigationCurrent(ctx)) {
					try { await ctx.reply("暂时无法核验账号权限，本次操作未执行。请稍后重试。"); } catch {}
				}
				throw error;
			}
		}
		return next();
	}

	return { middleware, ensureAccess, isAllowed };
}
