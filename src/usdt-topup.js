import { USDT_RECEIVER } from "./usdt-config.js";

const OVERLAP_MS = 10 * 60_000;
const WINDOW_MS = 10 * 60_000;
const INDEX_LAG_MS = 60_000;
const RECENT_WINDOW_MS = 30 * 60_000;

function paymentError(code) {
	return Object.assign(new Error("USDT topup unavailable (" + code + ")"), { code });
}

// Ledger checkpoints can advance while a fresh head waits for its write slot.
// Retry only this precise rejection, once, by performing a fresh read/admission.
// Never alter the ledger's anti-replay checks or substitute a cached head.
export async function retryUsdtHeadOnce(operation) {
	try { return await operation(); }
	catch (error) {
		if (error?.code !== "INVALID_USDT_HEAD") throw error;
		return operation();
	}
}

export function formatUsdtMicros(value) {
	if (typeof value !== "string" || !/^[1-9]\d*$/.test(value) || value.length > 78) throw paymentError("INVALID_USDT_AMOUNT");
	const amount = BigInt(value);
	return (amount / 1_000_000n).toString() + "." + (amount % 1_000_000n).toString().padStart(6, "0");
}

// The scanner and Telegram handler share the host's sole ledger instance.
// No payment callback or wallet signing key is exposed to model tools.
export function createUsdtTopup({ ledger, reader, notify, onError = () => {}, now = Date.now, intervalMs = 25_000, headCacheTtlMs = 0 } = {}) {
	if (!ledger || !reader || typeof notify !== "function" || !Number.isSafeInteger(intervalMs) || intervalMs < 1000
		|| !Number.isSafeInteger(headCacheTtlMs) || headCacheTtlMs < 0 || headCacheTtlMs > 30_000) throw paymentError("INVALID_USDT_OPTIONS");
	let closed = false;
	let timer;
	let active;
	const controller = new AbortController();
	let consecutiveFailures = 0;
	let lastScanAt = null;
	let cachedHead = null;
	let headInFlight = null;
	const creating = new Map();
	const userCreateTails = new Map();

	function rememberConfirmedHead(head) {
		if (!headCacheTtlMs || !head || typeof head.blockTimestamp !== "number") return;
		const time = now();
		if (head.blockTimestamp > time + 30_000 || time - head.blockTimestamp > 5 * 60_000) return;
		if (!cachedHead || head.blockNumber >= cachedHead.head.blockNumber && head.blockTimestamp >= cachedHead.head.blockTimestamp) {
			cachedHead = { head, fetchedAt: time };
		}
	}

	async function getConfirmedHeadCached({ force = false } = {}) {
		const time = now();
		if (!force && headCacheTtlMs > 0 && cachedHead && time >= cachedHead.fetchedAt && time - cachedHead.fetchedAt < headCacheTtlMs
			&& cachedHead.head.blockTimestamp <= time + 30_000 && time - cachedHead.head.blockTimestamp <= 5 * 60_000) {
			return cachedHead.head;
		}
		if (!force && headInFlight) return headInFlight;
		const req = Promise.resolve().then(() => reader.getConfirmedHead({ signal: controller.signal })).then((head) => {
			rememberConfirmedHead(head);
			return head;
		}).finally(() => { if (headInFlight === req) headInFlight = null; });
		if (!force) headInFlight = req;
		return req;
	}

	function prefetchHead() {
		if (closed || !headCacheTtlMs) return;
		const time = now();
		if (cachedHead && time >= cachedHead.fetchedAt && time - cachedHead.fetchedAt < Math.floor(headCacheTtlMs / 2)) return;
		void getConfirmedHeadCached({ force: false }).catch(() => {});
	}

	function report(error) {
		try { onError({ code: /^TRON_[A-Z_]+$|^USDT_[A-Z_]+$|^TOKEN_[A-Z_]+$/.test(error?.code || "") ? error.code : "USDT_OPERATION_FAILED" }); }
		catch { /* Monitoring must not prevent the next scan. */ }
	}

	async function createOrder(userId, baseUsdt, { product } = {}) {
		if (closed) throw paymentError("USDT_STOPPING");
		const uid = String(userId);
		const key = uid + ":" + String(baseUsdt) + ":" + String(product || "tokens");
		let operation = creating.get(key);
		if (!operation) {
			const prev = userCreateTails.get(uid) || Promise.resolve();
			let attempt = 0;
			operation = prev.catch(() => {}).then(() => retryUsdtHeadOnce(async () => {
				const forceFreshHead = attempt++ > 0;
				if (forceFreshHead) cachedHead = null;
				if (closed) throw paymentError("USDT_STOPPING");
				const existing = await ledger.checkUsdtOrderAdmission(userId, baseUsdt, product ? { product } : undefined);
				if (closed) throw paymentError("USDT_STOPPING");
				if (existing) return existing;
				const head = await getConfirmedHeadCached({ force: forceFreshHead });
				// A stale endpoint must not advertise new payable orders.
				if (head.blockTimestamp > now() + 30_000 || now() - head.blockTimestamp > 5 * 60_000) throw paymentError("USDT_CHAIN_STALE");
				if (closed) throw paymentError("USDT_STOPPING");
				return ledger.createUsdtOrder(userId, baseUsdt, { head, ...(product ? { product } : {}) });
			})).finally(() => {
				if (creating.get(key) === operation) creating.delete(key);
				if (userCreateTails.get(uid) === operation) userCreateTails.delete(uid);
			});
			creating.set(key, operation);
			userCreateTails.set(uid, operation);
		}
		// Each caller receives its own snapshot even when the creation is shared.
		return structuredClone(await operation);
	}

	async function deliverNotifications() {
		const notices = await ledger.listUsdtNotifications({ limit: 5 });
		await Promise.allSettled(notices.map(async (notice) => {
			if (closed) return;
			try {
				await notify(notice, { signal: AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)]) });
				await ledger.markUsdtNotified(notice.orderId);
			} catch (error) {
				if (closed) return;
				report(error);
				const retryAfterMs = error?.code === 403 || error?.response?.error_code === 403
					? 86_400_000 : Math.min(3_600_000, 25_000 * 2 ** Math.min(notice.attempts ?? 0, 8));
				await ledger.deferUsdtNotification(notice.orderId, { retryAfterMs }).catch(report);
			}
		}));
	}

	async function scanWindow(state, minTimestamp, maxTimestamp) {
		const receivers = [...new Set(state.receivers ?? [USDT_RECEIVER])];
		if (!receivers.length || receivers.some((receiver) => typeof receiver !== "string" || !receiver)) throw paymentError("USDT_INVALID_SCAN_RECEIVERS");
		// One cursor covers every order destination. Never advance it after only
		// one address succeeds, otherwise a temporary outage could skip payments.
		const results = await Promise.allSettled(receivers.map((receiver) => reader.scanConfirmedTransfers({
			receiver, minTimestamp, maxTimestamp, signal: controller.signal,
		})));
		const failed = results.find((result) => result.status === "rejected");
		if (failed) throw failed.reason;
		return results.flatMap((result) => result.value);
	}

	async function scan() {
		const state = await ledger.getUsdtScanState();
		if (!state.earliestOrderHead) { lastScanAt = now(); return; }
		const head = await reader.getConfirmedHead({ signal: controller.signal });
		rememberConfirmedHead(head);
		if (head.blockTimestamp > now() + 30_000 || now() - head.blockTimestamp > 5 * 60_000) throw paymentError("USDT_CHAIN_STALE");
		const cursor = state.cursor;
		const progress = cursor?.blockTimestamp ?? state.earliestOrderHead.blockTimestamp;
		const minTimestamp = Math.max(state.earliestOrderHead.blockTimestamp, progress - OVERLAP_MS);
		const maxTimestamp = Math.min(head.blockTimestamp - INDEX_LAG_MS, progress + WINDOW_MS);
		if (maxTimestamp < minTimestamp) { lastScanAt = now(); return; }
		const events = await scanWindow(state, minTimestamp, maxTimestamp);
		for (const event of events) {
			if (closed) return;
			await ledger.applyUsdtTransfer(event);
		}
		if (!closed && maxTimestamp > progress) {
			await ledger.advanceUsdtScanCursor(cursor, { blockNumber: head.blockNumber, blockTimestamp: maxTimestamp });
		}
		lastScanAt = now();
	}

	async function scanRecent() {
		const state = await ledger.getUsdtScanState();
		if (!state.earliestPendingOrderHead) return;
		const head = await reader.getConfirmedHead({ signal: controller.signal });
		rememberConfirmedHead(head);
		if (head.blockTimestamp > now() + 30_000 || now() - head.blockTimestamp > 5 * 60_000) throw paymentError("USDT_CHAIN_STALE");
		const maxTimestamp = head.blockTimestamp - INDEX_LAG_MS;
		const minTimestamp = Math.max(state.earliestPendingOrderHead.blockTimestamp, maxTimestamp - RECENT_WINDOW_MS);
		if (maxTimestamp < minTimestamp) return;
		const receivers = [...new Set(state.receivers ?? [USDT_RECEIVER])];
		if (!receivers.length || receivers.some((receiver) => typeof receiver !== "string" || !receiver)) throw paymentError("USDT_INVALID_SCAN_RECEIVERS");
		const results = await Promise.allSettled(receivers.map((receiver) => reader.scanConfirmedTransfers({
			receiver, minTimestamp, maxTimestamp, signal: controller.signal,
		})));
		for (const result of results) {
			if (result.status !== "fulfilled") continue;
			for (const event of result.value) {
				if (closed) return;
				await ledger.applyUsdtTransfer(event);
			}
		}
		const failed = results.find((result) => result.status === "rejected");
		if (failed) throw failed.reason;
		lastScanAt = now();
	}

	async function reconcile() {
		const state = await ledger.getUsdtScanState();
		// Keep revisiting unpaid orders even after expiry: indexing can be late,
		// while eligibility uses the payment's block time, not detection time.
		if (!state.earliestPendingOrderHead || !state.cursor) return;
		const expected = state.reconcileCursor;
		const minTimestamp = Math.max(state.earliestPendingOrderHead.blockTimestamp, expected?.blockTimestamp ?? 0);
		if (minTimestamp >= state.cursor.blockTimestamp) {
			if (expected) await ledger.advanceUsdtScanCursor(expected, null, { kind: "reconcile" });
			return;
		}
		const maxTimestamp = Math.min(minTimestamp + WINDOW_MS, state.cursor.blockTimestamp);
		const events = await scanWindow(state, minTimestamp, maxTimestamp);
		for (const event of events) {
			if (closed) return;
			await ledger.applyUsdtTransfer(event);
		}
		if (!closed) {
			await ledger.advanceUsdtScanCursor(expected, maxTimestamp >= state.cursor.blockTimestamp ? null
				: { blockNumber: state.cursor.blockNumber, blockTimestamp: maxTimestamp }, { kind: "reconcile" });
		}
	}

	async function runOnce() {
		if (closed) return;
		let succeeded = false;
		for (const operation of [scanRecent, scan, reconcile]) {
			if (closed) break;
			try { await operation(); succeeded = true; }
			catch (error) { if (!closed) report(error); }
		}
		consecutiveFailures = succeeded ? 0 : consecutiveFailures + 1;
		if (!closed) await deliverNotifications().catch(report);
	}

	function tick() {
		if (closed || active) return active;
		active = runOnce().finally(() => {
			active = undefined;
			if (!closed) {
				const delay = Math.min(60_000, intervalMs * 2 ** Math.min(consecutiveFailures, 2));
				timer = setTimeout(tick, delay);
				timer.unref?.();
			}
		});
		return active;
	}

	return {
		createOrder,
		prefetchHead,
		getOrder: (userId, id) => ledger.getUsdtOrder(userId, id),
		cancelOrder: (userId, id) => ledger.cancelUsdtOrder(userId, id),
		getActiveOrders: (userId) => ledger.getActiveUsdtOrders(userId),
		getRecentOrders: (userId) => ledger.getLatestUsdtOrders(userId, { limit: 5 }),
		getOrderHistory: typeof ledger.getUsdtOrderHistory === "function" ? userId => ledger.getUsdtOrderHistory(userId) : undefined,
		get health() { return { lastScanAt, consecutiveFailures }; },
		start() { clearTimeout(timer); return tick(); },
		async close() {
			closed = true;
			clearTimeout(timer);
			controller.abort();
			await active;
		},
	};
}
