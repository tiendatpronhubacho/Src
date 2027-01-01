import { isOwnBotCallback } from "./admin-auth.js";
import { acknowledgePanelCallback } from "./panel-callbacks.js";

// Deliberately exclude invite-link creation, daily claims, legacy model picks,
// order/payment routes and administrator callbacks. No completed read is kept.
const READ_ONLY_REFRESH = /^(?:back:main|lang:home|mem:home|tools:(?:home|draw_tip)|mode:home|slot:home|sched:home|files:page:\d{1,3}|model:(?:home|effort|page:\d{1,4}))$/;
const CALLBACK_FIELDS = new Set(["id", "from", "message", "chat_instance", "data"]);

function botKey(ctx) {
	const id = ctx.botInfo?.id;
	return Number.isSafeInteger(id) && id > 0 ? String(id) : undefined;
}

function actorKey(bot, id) {
	return bot !== undefined && Number.isSafeInteger(id) && id > 0 ? `${bot}:${id}` : undefined;
}

function refreshSnapshot(ctx) {
	if (!isOwnBotCallback(ctx) || !READ_ONLY_REFRESH.test(ctx.callbackQuery.data)
		|| Object.keys(ctx.callbackQuery).some(key => !CALLBACK_FIELDS.has(key))) return;
	try {
		const snapshot = JSON.stringify([ctx.botInfo, ctx.callbackQuery.from,
			ctx.callbackQuery.chat_instance, ctx.callbackQuery.data, ctx.callbackQuery.message]);
		// A malformed or oversized update takes the original authorization path.
		return snapshot.length <= 65536 ? snapshot : undefined;
	} catch { return; }
}

// Only collapse same-turn arrivals before *any* authorization has begun. The
// most recent actual context traverses every gate. An operation is unshareable
// as soon as next() starts, including while its authorization is still pending.
export function createPanelRefreshCoalescer({ maxPending = 8192, isCurrent = () => true } = {}) {
	if (!Number.isSafeInteger(maxPending) || maxPending < 1 || typeof isCurrent !== "function") {
		throw new TypeError("Invalid panel refresh coalescing configuration");
	}
	const pending = new Map();
	let joined = 0, interrupted = 0, overflow = 0, cancelled = 0, closed = false;

	function start(key, entry) {
		if (pending.get(key) !== entry) return;
		// Remove synchronously, before invoking a gate or permitting re-entry.
		pending.delete(key);
		try { Promise.resolve(entry.next()).then(entry.resolve, entry.reject); }
		catch (error) { entry.reject(error); }
	}

	function flush(key) {
		const entry = pending.get(key);
		if (!entry) return false;
		interrupted++;
		start(key, entry);
		return true;
	}

	function observe(ctx, bot) {
		if (ctx.update?.my_chat_member) {
			for (const [key, entry] of pending) if (entry.bot === bot) flush(key);
		}
		const membership = ctx.update?.chat_member;
		if (membership) flush(actorKey(bot, membership.new_chat_member?.user?.id));
	}

	async function run(ctx, next) {
		if (closed) return next();
		const bot = botKey(ctx);
		observe(ctx, bot);
		const key = actorKey(bot, ctx.from?.id);
		if (!key) return next();
		const snapshot = refreshSnapshot(ctx);
		const captured = ctx.state?.conversation;
		const existing = pending.get(key);
		// Every intervening event for this actor breaks sharing, even when the
		// original panel is on another message or the event has no panel route.
		if (snapshot !== undefined && existing && existing.snapshot === snapshot
			&& existing.generation === captured?.generation && existing.ready === captured?.ready
			&& isCurrent(ctx) && isCurrent(existing.ctx)) {
			void acknowledgePanelCallback(ctx);
			// Keep the latest real Context, callback ID, authorization observation
			// and downstream chain. Earlier callbacks own only their ACK/receipt.
			existing.ctx = ctx;
			existing.next = next;
			joined++;
			return existing.promise;
		}
		// Different navigation/mutations must preserve their original ordering:
		// start the older read now, then immediately dispatch this event. Its
		// newer navigation generation can supersede the slow older read.
		if (flush(key)) return next();
		if (snapshot === undefined || !isCurrent(ctx)) return next();
		if (pending.size >= maxPending) { overflow++; return next(); }
		void acknowledgePanelCallback(ctx);
		const completion = Promise.withResolvers();
		const entry = { bot, ctx, next, snapshot, generation: captured?.generation,
			ready: captured?.ready, ...completion };
		// The leader itself observes the rejection; install a handler before any
		// synchronous downstream failure can reject this follower-only promise.
		completion.promise.catch(() => {});
		pending.set(key, entry);
		setImmediate(() => start(key, entry));
		return completion.promise;
	}

	function close() {
		closed = true;
		for (const entry of pending.values()) { cancelled++; entry.resolve(); }
		pending.clear();
	}
	function metrics() { return { pending: pending.size, joined, interrupted, overflow, cancelled }; }
	return { run, close, metrics };
}
