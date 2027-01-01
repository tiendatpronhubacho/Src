import { isOwnBotCallback, isPrivateActor } from "./admin-auth.js";

// This stores committed claim facts, never membership or permission decisions.
// A prepared display can only render; it must never call claimDaily, even if
// midnight passes before its route runs. Real claims retain the fresh gate.
export function createDailyClaimDisplay({ now = Date.now, maxClaims = 2000 } = {}) {
	if (!Number.isSafeInteger(maxClaims) || maxClaims < 1) throw new TypeError("Invalid daily claim display capacity");
	const claims = new Map();
	const displays = new WeakMap();
	const today = () => new Date(now() + 8 * 60 * 60 * 1000).toISOString().slice(0, 10);
	const keyFor = (ctx) => isPrivateActor(ctx) && Number.isSafeInteger(ctx.botInfo?.id) && ctx.botInfo.id > 0
		? `${ctx.botInfo.id}:${ctx.from.id}` : undefined;
	function remember(ctx, account) {
		const key = keyFor(ctx), date = account?.today?.date;
		if (!key || account?.dailyClaimed !== true || date !== today()) return;
		claims.delete(key);
		claims.set(key, date);
		if (claims.size > maxClaims) claims.delete(claims.keys().next().value);
	}
	function prepare(ctx) {
		if (!isOwnBotCallback(ctx) || ctx.callbackQuery.data !== "rewards:daily") return false;
		if (displays.has(ctx)) return true;
		const key = keyFor(ctx), date = claims.get(key);
		if (date !== today()) { claims.delete(key); return false; }
		displays.set(ctx, date);
		return true;
	}
	return Object.freeze({ remember, prepare,
		isDisplay: ctx => displays.has(ctx),
		isSameDay: ctx => displays.get(ctx) === today(),
	});
}
