import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename, unlink } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { requireAdminAssertion, runSyncAdminCallback } from "./admin-auth.js";
import { validOkpayUrl as isOkpayCheckout } from "./okpay-client.js";
import { validBotUsername } from "./telegram-bot-identity.js";
import { writeLedgerSnapshot, readLedgerSnapshot, snapshotWriterAvailable, canWriteAccountEntries, writeAccountEntries, writeLedgerEntries } from "./ledger-worker-writer.js";
import { REFERRAL_CAMPAIGN_ID, REFERRAL_MILESTONE_TIERS, REFERRAL_MILESTONE_TIER_HISTORY } from "./referral-milestone-policy.js";
import { RMB_TIERS, RMB_TIER_TOKEN_HISTORY } from "./rmb-topup-config.js";
import { USDT_NETWORK, USDT_CONTRACT, USDT_RECEIVER, USDT_RECEIVERS, usdtOrderReceiver, USDT_TIERS, USDT_UNLIMITED_BASE, USDT_UNLIMITED_HISTORY_BASES, USDT_ORDER_TTL_MS, USDT_LEGACY_ORDER_TTL_MS,
	USDT_MAX_AMOUNT_OFFSET, USDT_MAX_MILLI_OFFSET, USDT_AMOUNT_STEP_MICROS, USDT_MAX_ACTIVE_ORDERS } from "./usdt-config.js";

const VERSION = 1;
const INITIAL_TOKENS = 0;
const DAILY_TOKENS = 6000000;
const INVITE_TOKENS = 4000000;
const REFERRAL_MILESTONE_CAP = REFERRAL_MILESTONE_TIERS.at(-1).threshold;
const RMB_CODE_PATTERN = /^RMB-(?:[A-F0-9]{4}-){7}[A-F0-9]{4}$/;
const RMB_TIER_BY_YUAN = new Map(RMB_TIERS.map((tier) => [tier.yuan, tier]));

function ledgerError(code) {
	return Object.assign(new Error("Token ledger operation failed (" + code + ")"), { code });
}

function validCount(value) { return Number.isSafeInteger(value) && value >= 0; }

function validAdjustment(value) { return Number.isSafeInteger(value) && value !== 0; }

function validOperationId(value) {
	return typeof value === "string" && value.length > 0 && value.length <= 100
		&& value.trim() === value && !/[\u0000-\u001f\u007f]/.test(value);
}

function normalizedRmbCode(value) {
	if (typeof value !== "string") throw ledgerError("INVALID_RMB_CODE");
	const code = value.trim().toUpperCase();
	if (!RMB_CODE_PATTERN.test(code)) throw ledgerError("INVALID_RMB_CODE");
	return code;
}

function rmbCodeDigest(code) { return createHash("sha256").update(code).digest("hex"); }

function addCount(left, right) {
	const total = left + right;
	if (!validCount(total)) throw ledgerError("TOKEN_COUNT_OVERFLOW");
	return total;
}

export function chargedTokens(upstreamTokens, usageBreakdown) {
	if (!validCount(upstreamTokens)) throw ledgerError("INVALID_TOKEN_USAGE");
	if (usageBreakdown !== undefined) {
		if (!plainObject(usageBreakdown)
			|| !validCount(usageBreakdown.promptTokens)
			|| !validCount(usageBreakdown.cachedTokens)
			|| !validCount(usageBreakdown.completionTokens)) {
			throw ledgerError("INVALID_TOKEN_USAGE");
		}
		const prompt = Math.min(usageBreakdown.promptTokens, upstreamTokens);
		const cached = Math.min(usageBreakdown.cachedTokens, prompt);
		const uncached = prompt - cached;
		const completion = Math.min(usageBreakdown.completionTokens, upstreamTokens - prompt);
		const extra = upstreamTokens - prompt - completion;
		// Tool-call cache-aware billing: cached 3.2x, uncached 5.0x, completion 15.0x, extra 5.0x (1/5-step ceil)
		const count = (BigInt(cached) * 16n + BigInt(uncached) * 25n + BigInt(completion) * 75n + BigInt(extra) * 25n + 4n) / 5n;
		if (count > BigInt(Number.MAX_SAFE_INTEGER)) throw ledgerError("TOKEN_COUNT_OVERFLOW");
		return Number(count);
	}
	// Flat text/media billing: 11.0x
	const count = BigInt(upstreamTokens) * 11n;
	if (count > BigInt(Number.MAX_SAFE_INTEGER)) throw ledgerError("TOKEN_COUNT_OVERFLOW");
	return Number(count);
}

function userKey(userId) {
	const value = String(userId);
	if (!/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(Number(value))) throw ledgerError("INVALID_TELEGRAM_USER");
	return createHash("sha256").update(value).digest("hex").slice(0, 24);
}

function copyAccountMap(accounts) {
	// Loaded keys are validated 24-character hashes; new keys come from userKey.
	// Keep a complete private plain-object copy without the spread overhead on
	// large account dictionaries. Entries stay shared until their own COW step.
	// Build without a prototype so inherited setters cannot intercept a key.
	const copied = Object.create(null);
	for (const key of Object.keys(accounts)) copied[key] = accounts[key];
	return Object.setPrototypeOf(copied, Object.prototype);
}

function validInviteLink(value) {
	try {
		const url = new URL(value);
		return typeof value === "string" && url.protocol === "https:" && url.hostname === "t.me" && !url.username && !url.password && /^\/(?:\+[^/]+|joinchat\/[^/]+)$/.test(url.pathname) && !url.search && !url.hash;
	} catch { return false; }
}

function validReferralToken(value) { return typeof value === "string" && /^[A-Za-z0-9_-]{22}$/.test(value); }

function emptyUsage() { return { upstreamTokens: 0, chargedTokens: 0, messages: 0 }; }

function isUsage(value) {
	return value && typeof value === "object" && !Array.isArray(value)
		&& [value.upstreamTokens, value.chargedTokens, value.messages].every(validCount);
}

function plainObject(value) { return !!value && typeof value === "object" && !Array.isArray(value); }
function validHead(value) {
	return plainObject(value) && validCount(value.blockNumber) && validCount(value.blockTimestamp) && value.blockTimestamp > 0;
}
function sameHead(left, right) {
	return left === null && right === null || !!left && !!right && left.blockNumber === right.blockNumber && left.blockTimestamp === right.blockTimestamp;
}
function validOrderId(value) { return typeof value === "string" && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value); }
function validMicros(value) {
	return typeof value === "string" && /^[1-9]\d{0,77}$/.test(value) && BigInt(value) < 2n ** 256n;
}
function validTronAddress(value) {
	if (typeof value !== "string" || value.length !== 34) return false;
	const alphabet = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
	let decoded = 0n;
	for (const char of value) {
		const digit = alphabet.indexOf(char);
		if (digit < 0) return false;
		decoded = decoded * 58n + BigInt(digit);
	}
	let hex = decoded.toString(16);
	if (hex.length % 2) hex = "0" + hex;
	const bytes = Buffer.from(hex, "hex");
	if (bytes.length !== 25 || bytes[0] !== 0x41) return false;
	const payload = bytes.subarray(0, 21);
	const checksum = createHash("sha256").update(createHash("sha256").update(payload).digest()).digest().subarray(0, 4);
	return bytes.subarray(21).equals(checksum);
}
function validTransfer(event) {
	return plainObject(event) && event.network === USDT_NETWORK && event.contract === USDT_CONTRACT
		&& typeof event.txid === "string" && /^[a-f0-9]{64}$/.test(event.txid)
		&& validCount(event.logIndex) && validTronAddress(event.from) && USDT_RECEIVERS.includes(event.to) && validTronAddress(event.to)
		&& validMicros(event.amountMicros) && validHead(event);
}
function transferKey(event) { return event.network + ":" + event.contract + ":" + event.txid + ":" + event.logIndex; }
function transferSnapshot(event) {
	return Object.fromEntries(["network", "contract", "txid", "logIndex", "from", "to", "amountMicros", "blockNumber", "blockTimestamp"].map((key) => [key, event[key]]));
}
function emptyOkpayState() { return { version: 1, orders: {}, processed: {}, notifications: {} }; }
function validOkpayIdentifier(value) {
	return typeof value === "string" && value.length > 0 && value.length <= 200 && value.trim() === value && !/[\u0000-\u001f\u007f]/.test(value);
}
function validOkpayUrl(value) {
	if (typeof value !== "string" || value.length > 4096 || /[\u0000-\u0020\u007f]/.test(value)) return false;
	try { const url = new URL(value); return url.protocol === "https:" && !!url.hostname && !url.username && !url.password; }
	catch { return false; }
}
function validOkpayEvent(event) {
	return plainObject(event) && validOrderId(event.orderId) && validOkpayIdentifier(event.merchantId)
		&& validOkpayIdentifier(event.providerOrderId) && validOkpayIdentifier(event.transactionId)
		&& event.currency === "USDT" && validMicros(event.amountMicros) && validCount(event.paidAt) && event.paidAt > 0;
}
function okpayEventSnapshot(event) {
	return Object.fromEntries(["orderId", "merchantId", "providerOrderId", "transactionId", "currency", "amountMicros", "paidAt"].map(key => [key, event[key]]));
}
function okpayEventKey(event) { return createHash("sha256").update(JSON.stringify([event.merchantId, event.transactionId])).digest("hex"); }
function okpayOrderView(order, timestamp = Date.now()) {
	const { userKey: _userKey, ...view } = order;
	return { ...view, expired: ["creating", "pending"].includes(order.status) && order.expiresAt <= timestamp };
}
function validateOkpayState(payment, accounts) {
	if (!plainObject(payment) || payment.version !== 1 || !plainObject(payment.orders)
		|| !plainObject(payment.processed) || !plainObject(payment.notifications)) throw ledgerError("INVALID_TOKEN_LEDGER");
	const providerOrders = new Set();
	for (const [id, order] of Object.entries(payment.orders)) {
		const tier = USDT_TIERS.find(item => item.baseUsdt === order?.baseUsdt);
		const isUnlimitedProduct = order?.product === "unlimited_code";
		const validProduct = order?.product === undefined || isUnlimitedProduct && USDT_UNLIMITED_HISTORY_BASES.includes(order?.baseUsdt);
		const validBase = isUnlimitedProduct ? USDT_UNLIMITED_HISTORY_BASES.includes(order?.baseUsdt) : Boolean(tier);
		const validOrderTokens = isUnlimitedProduct ? order?.tokens === 0 : validCount(order?.tokens) && order?.tokens > 0;
		if (!validOrderId(id) || !plainObject(order) || order.id !== id || !validBase || !validProduct || !validOrderTokens
			|| order.currency !== "USDT" || order.amountMicros !== String(BigInt(order.baseUsdt) * 1000000n)
			|| !validOkpayIdentifier(order.merchantId) || typeof order.userId !== "string" || order.userKey !== userKey(order.userId)
			|| !accounts[order.userKey] || !validCount(order.createdAt) || order.createdAt === 0
			|| !validCount(order.expiresAt) || order.expiresAt !== order.createdAt + USDT_ORDER_TTL_MS
			|| !["creating", "pending", "paid", "review"].includes(order.status)
			|| order.providerOrderId !== undefined && !validOkpayIdentifier(order.providerOrderId)
			|| order.payUrl !== undefined && !validOkpayUrl(order.payUrl)
			|| order.status === "creating" && (order.providerOrderId !== undefined || order.payUrl !== undefined)
			|| order.status === "pending" && (order.providerOrderId === undefined || order.payUrl === undefined)) throw ledgerError("INVALID_TOKEN_LEDGER");
		if (order.providerOrderId !== undefined) {
			const binding = JSON.stringify([order.merchantId, order.providerOrderId]);
			if (providerOrders.has(binding)) throw ledgerError("INVALID_TOKEN_LEDGER");
			providerOrders.add(binding);
		}
		if (["creating", "pending"].includes(order.status)) {
			if (["eventKey", "settledAt", "paidAt", "reason"].some(key => order[key] !== undefined)
				|| Object.hasOwn(payment.notifications, id)) throw ledgerError("INVALID_TOKEN_LEDGER");
		} else {
			const event = payment.processed[order.eventKey];
			if (order.providerOrderId === undefined || typeof order.eventKey !== "string" || !/^[a-f0-9]{64}$/.test(order.eventKey)
				|| !event || event.event?.orderId !== id || event.status !== order.status || event.processedAt !== order.settledAt
				|| !validCount(order.settledAt) || order.settledAt < order.createdAt || order.paidAt !== event.event.paidAt
				|| order.status === "paid" && order.reason !== undefined
				|| order.status === "review" && order.reason !== "token_overflow"
				|| !Object.hasOwn(payment.notifications, id)) throw ledgerError("INVALID_TOKEN_LEDGER");
		}
	}
	for (const [key, record] of Object.entries(payment.processed)) {
		const event = record?.event, order = payment.orders[event?.orderId];
		if (!plainObject(record) || !validOkpayEvent(event) || okpayEventKey(event) !== key || !order || order.eventKey !== key
			|| order.status !== record.status || order.settledAt !== record.processedAt || order.reason !== record.reason
			|| order.merchantId !== event.merchantId || order.providerOrderId !== event.providerOrderId
			|| order.currency !== event.currency || order.amountMicros !== event.amountMicros || event.paidAt < order.createdAt) throw ledgerError("INVALID_TOKEN_LEDGER");
	}
	for (const [id, notice] of Object.entries(payment.notifications)) {
		const order = payment.orders[id], event = payment.processed[order?.eventKey]?.event;
		if (!plainObject(notice) || !order || !event || notice.orderId !== id || notice.userId !== order.userId
			|| notice.tokens !== order.tokens || (notice.product ?? undefined) !== (order.product ?? undefined) || notice.status !== order.status || notice.reason !== order.reason
			|| notice.currency !== order.currency || notice.amountMicros !== order.amountMicros
			|| notice.providerOrderId !== order.providerOrderId || notice.transactionId !== event.transactionId
			|| !validCount(notice.attempts) || !validCount(notice.retryAt)
			|| notice.notifiedAt !== null && (!validCount(notice.notifiedAt) || notice.notifiedAt < order.settledAt)) throw ledgerError("INVALID_TOKEN_LEDGER");
	}
	return { ...payment };
}
function usdtPaymentWindowEnd(order) {
	return Math.min(order.expiresAt, order.cancelledAt ?? Infinity, order.amountReleasedAt ?? Infinity);
}
// Versions 1-3 retain their original ownership and binding history. Version 4
// adds one explicit successor per amount lease, including same-millisecond
// cancellations, so iteration order can never choose a payment's beneficiary.
function usdtAmountHistory(group) {
	const legacy = group.filter((order) => (order.policyVersion ?? 1) < 4)
		.sort((left, right) => left.createdAt - right.createdAt || usdtPaymentWindowEnd(left) - usdtPaymentWindowEnd(right)
			|| (left.policyVersion ?? 1) - (right.policyVersion ?? 1) || left.id.localeCompare(right.id));
	const successors = new Map();
	for (const order of group.filter((item) => item.policyVersion === 4)) {
		const previous = order.amountPreviousOrderId;
		if (previous !== null && !validOrderId(previous) || successors.has(previous)) throw ledgerError("INVALID_TOKEN_LEDGER");
		successors.set(previous, order);
	}
	const result = [...legacy];
	let previous = legacy.at(-1)?.id ?? null;
	while (successors.has(previous)) {
		const order = successors.get(previous);
		successors.delete(previous);
		result.push(order);
		previous = order.id;
	}
	if (result.length !== group.length || successors.size) throw ledgerError("INVALID_TOKEN_LEDGER");
	return result;
}
function emptyUsdtState() {
	return { version: 1, network: USDT_NETWORK, contract: USDT_CONTRACT, receiver: USDT_RECEIVER,
		amountSequence: Object.fromEntries(USDT_TIERS.map(({ baseUsdt }) => [String(baseUsdt), 0])),
		milliSequence: Object.fromEntries(USDT_TIERS.map(({ baseUsdt }) => [String(baseUsdt), 0])),
		orders: {}, processed: {}, notifications: {}, cursor: null, reconcileCursor: null };
}
function validateUsdtState(payment, accounts) {
	if (!plainObject(payment) || payment.version !== 1 || payment.network !== USDT_NETWORK || payment.contract !== USDT_CONTRACT
		|| !USDT_RECEIVERS.includes(payment.receiver) || !plainObject(payment.amountSequence) || !plainObject(payment.orders)
		|| !plainObject(payment.processed) || !plainObject(payment.notifications) || payment.cursor !== null && !validHead(payment.cursor)
		|| payment.reconcileCursor !== undefined && payment.reconcileCursor !== null && !validHead(payment.reconcileCursor)) throw ledgerError("INVALID_TOKEN_LEDGER");
	// Normalize legacy defaults on a private container. The reader's object is
	// also the persistence writer's exact committed base for incremental diffs.
	payment = { ...payment };
	payment.reconcileCursor ??= null;
	if (payment.milliSequence === undefined) payment.milliSequence = Object.fromEntries(USDT_TIERS.map(({ baseUsdt }) => [String(baseUsdt), 0]));
	const baseTierIds = new Set(USDT_TIERS.map(({ baseUsdt }) => String(baseUsdt)));
	const tierIds = new Set([...baseTierIds, ...USDT_UNLIMITED_HISTORY_BASES.map((baseUsdt) => String(baseUsdt))]);
	if (!plainObject(payment.milliSequence)) throw ledgerError("INVALID_TOKEN_LEDGER");
	for (const reqTier of baseTierIds) {
		if (!Object.hasOwn(payment.amountSequence, reqTier) || !Object.hasOwn(payment.milliSequence, reqTier)) throw ledgerError("INVALID_TOKEN_LEDGER");
	}
	for (const [tier, sequence] of Object.entries(payment.amountSequence)) {
		if (!tierIds.has(tier) || !validCount(sequence) || sequence > USDT_MAX_AMOUNT_OFFSET) throw ledgerError("INVALID_TOKEN_LEDGER");
	}
	for (const [tier, sequence] of Object.entries(payment.milliSequence)) {
		if (!tierIds.has(tier) || !validCount(sequence) || sequence > USDT_MAX_MILLI_OFFSET) throw ledgerError("INVALID_TOKEN_LEDGER");
	}
	const amounts = new Set();
	const amountOrders = new Map();
	const sequences = new Map();
	for (const [id, order] of Object.entries(payment.orders)) {
		const policyVersion = order?.policyVersion === undefined ? 1 : order?.policyVersion;
		const ttl = policyVersion >= 2 ? USDT_ORDER_TTL_MS : USDT_LEGACY_ORDER_TTL_MS;
		const migratedLegacy = policyVersion === 1 && order?.legacyCutoverAt !== undefined;
		const expectedExpiry = migratedLegacy ? Math.min(order.legacyOriginalExpiresAt, order.legacyCutoverAt + USDT_ORDER_TTL_MS) : order?.createdAt + ttl;
		if (!validOrderId(id) || !plainObject(order) || order.id !== id || !tierIds.has(String(order.baseUsdt))
			|| !USDT_RECEIVERS.includes(usdtOrderReceiver(order))
			|| ![1, 2, 3, 4].includes(policyVersion) || policyVersion >= 2 && order.precision !== 3
			|| policyVersion === 1 && order.precision !== undefined && order.precision !== 6
			|| !Number.isSafeInteger(order.baseUsdt)
			|| !(order.product === undefined ? baseTierIds.has(String(order.baseUsdt)) : order.product === "unlimited_code" && USDT_UNLIMITED_HISTORY_BASES.includes(order.baseUsdt))
			|| !(order.product === "unlimited_code" ? order.tokens === 0 : validCount(order.tokens) && order.tokens > 0)
			|| !validMicros(order.amountMicros)
			|| !validHead(order.head) || !validCount(order.createdAt) || order.createdAt === 0
			|| !validCount(order.expiresAt) || order.expiresAt !== expectedExpiry
			|| migratedLegacy && (!validCount(order.legacyCutoverAt) || order.legacyCutoverAt < order.createdAt
				|| !validCount(order.legacyCutoverAt + USDT_ORDER_TTL_MS) || order.legacyOriginalExpiresAt !== order.createdAt + USDT_LEGACY_ORDER_TTL_MS
				|| order.legacyCutoverAt >= order.legacyOriginalExpiresAt)
			|| !migratedLegacy && (order.legacyCutoverAt !== undefined || order.legacyOriginalExpiresAt !== undefined)
			|| !["pending", "cancelled", "paid", "review"].includes(order.status) || typeof order.userId !== "string" || order.userKey !== userKey(order.userId)
			|| !accounts[order.userKey]) throw ledgerError("INVALID_TOKEN_LEDGER");
		const offset = BigInt(order.amountMicros) - BigInt(order.baseUsdt) * 1000000n;
		if (policyVersion === 1) {
			if (offset < 1n || offset > BigInt(payment.amountSequence[String(order.baseUsdt)])) throw ledgerError("INVALID_TOKEN_LEDGER");
			sequences.set(String(order.baseUsdt), (sequences.get(String(order.baseUsdt)) || 0) + 1);
		} else if (offset < 1000n || offset % 1000n !== 0n || offset / 1000n > BigInt(payment.milliSequence[String(order.baseUsdt)] ?? 0)) throw ledgerError("INVALID_TOKEN_LEDGER");
		amounts.add(order.amountMicros);
		const sameAmount = amountOrders.get(order.amountMicros) || [];
		if (sameAmount.some((previous) => previous.baseUsdt !== order.baseUsdt)
			|| policyVersion < 3 && sameAmount.some((previous) => (previous.policyVersion ?? 1) < 3)) throw ledgerError("INVALID_TOKEN_LEDGER");
		sameAmount.push(order); amountOrders.set(order.amountMicros, sameAmount);
		if (order.cancelledAt !== undefined && (!validCount(order.cancelledAt) || order.cancelledAt < order.createdAt)) throw ledgerError("INVALID_TOKEN_LEDGER");
		if (order.status === "cancelled" && order.cancelledAt === undefined || order.status === "pending" && order.cancelledAt !== undefined) throw ledgerError("INVALID_TOKEN_LEDGER");
		if (["pending", "cancelled"].includes(order.status) && (order.eventKey !== undefined || order.settledAt !== undefined || order.reason !== undefined)) throw ledgerError("INVALID_TOKEN_LEDGER");
		if (["paid", "review"].includes(order.status) && (typeof order.eventKey !== "string" || !payment.processed[order.eventKey]
			|| payment.processed[order.eventKey].orderId !== id || payment.processed[order.eventKey].status !== order.status
			|| !validCount(order.settledAt) || order.settledAt < order.createdAt || order.settledAt !== payment.processed[order.eventKey].processedAt
			|| order.status === "paid" && order.reason !== undefined
			|| order.status === "review" && !["expired_order", "token_overflow", "cancelled_order"].includes(order.reason))) throw ledgerError("INVALID_TOKEN_LEDGER");
		if (order.amountReleasedAt !== undefined && (!validCount(order.amountReleasedAt)
			|| !["paid", "review"].includes(order.status) || order.amountReleasedAt < order.settledAt
			|| order.amountReleasedAt < order.createdAt || order.amountReleasedAt >= order.expiresAt
			|| order.cancelledAt !== undefined && order.amountReleasedAt >= order.cancelledAt)) throw ledgerError("INVALID_TOKEN_LEDGER");
	}
	for (const group of amountOrders.values()) {
		const legacy = group.filter((order) => (order.policyVersion ?? 1) < 4);
		if (legacy.length) {
			const origins = legacy.filter((order) => (order.policyVersion ?? 1) < 3 || order.amountBindingOrderId === order.id);
			if (origins.length !== 1) throw ledgerError("INVALID_TOKEN_LEDGER");
			const origin = origins[0];
			for (const order of legacy) {
				if (order.userKey !== origin.userKey || order.baseUsdt !== origin.baseUsdt
					|| order.policyVersion === 3 && order.amountBindingOrderId !== origin.id
					|| origin.createdAt > order.createdAt
					|| (order.policyVersion ?? 1) < 3 && order.amountBindingOrderId !== undefined
					|| order.amountPreviousOrderId !== undefined || order.amountPreviousWindowEndAt !== undefined) throw ledgerError("INVALID_TOKEN_LEDGER");
			}
		}
		const history = usdtAmountHistory(group);
		for (let index = 0; index < history.length; index++) {
			const order = history[index]; const previous = history[index - 1]; const following = history[index + 1];
			if (following && (![3, 4].includes(following.policyVersion) || usdtPaymentWindowEnd(order) > following.createdAt)
				|| order.amountReleasedAt !== undefined && (!following || order.amountReleasedAt !== following.createdAt)) throw ledgerError("INVALID_TOKEN_LEDGER");
			if (order.policyVersion === 4 && (order.amountBindingOrderId !== undefined
				|| order.amountPreviousOrderId !== (previous?.id ?? null)
				|| order.amountPreviousWindowEndAt !== (previous ? usdtPaymentWindowEnd(previous) : null)
				|| previous && (order.head.blockNumber < previous.head.blockNumber || order.head.blockTimestamp < previous.head.blockTimestamp))) throw ledgerError("INVALID_TOKEN_LEDGER");
		}
	}
	// Every allocated micro amount has a permanent order. Deleted orders could otherwise allow reuse.
	for (const tier of Object.keys(payment.amountSequence)) if ((sequences.get(tier) || 0) !== payment.amountSequence[tier]) throw ledgerError("INVALID_TOKEN_LEDGER");
	// Skipped milli slots must already belong to a permanent legacy order, never disappear.
	for (const tier of Object.keys(payment.milliSequence)) for (let slot = 1; slot <= payment.milliSequence[tier]; slot++) {
		if (!amounts.has(String(BigInt(tier) * 1000000n + BigInt(slot) * 1000n))) throw ledgerError("INVALID_TOKEN_LEDGER");
	}
	for (const [key, item] of Object.entries(payment.processed)) {
		const order = item?.orderId ? payment.orders[item.orderId] : undefined;
		if (!plainObject(item) || !validTransfer(item.event) || transferKey(item.event) !== key
			|| !["paid", "review", "unmatched"].includes(item.status) || !validCount(item.processedAt) || item.processedAt === 0
			|| item.orderId !== null && (!validOrderId(item.orderId) || !payment.orders[item.orderId])
			|| order && (order.amountMicros !== item.event.amountMicros || usdtOrderReceiver(order) !== item.event.to)
			|| item.status === "unmatched" && (item.orderId !== null || item.reason !== "unknown_amount")
			|| item.status === "review" && (!order || !["before_order", "order_already_paid", "order_already_review", "expired_order", "token_overflow", "cancelled_order", "ambiguous_order"].includes(item.reason))
			|| item.status === "paid" && (!order || order.status !== "paid" || order.eventKey !== key || item.reason !== undefined
				|| item.event.blockNumber <= order.head.blockNumber || item.event.blockTimestamp < Math.max(order.head.blockTimestamp, order.createdAt)
				|| item.event.blockTimestamp >= usdtPaymentWindowEnd(order))) throw ledgerError("INVALID_TOKEN_LEDGER");
	}
	let copiedNotifications = false;
	for (const [id, notification] of Object.entries(payment.notifications)) {
		const order = payment.orders[id];
		if (!plainObject(notification) || !order || notification.orderId !== id || notification.userId !== order.userId
			|| notification.tokens !== order.tokens || (notification.product ?? undefined) !== (order.product ?? undefined) || !["paid", "review"].includes(notification.status) || notification.status !== order.status
			|| notification.txid !== payment.processed[order.eventKey]?.event.txid
			|| notification.amountMicros !== order.amountMicros || notification.reason !== order.reason
			|| notification.attempts !== undefined && !validCount(notification.attempts)
			|| notification.retryAt !== undefined && !validCount(notification.retryAt)
			|| notification.notifiedAt !== null && (!validCount(notification.notifiedAt) || notification.notifiedAt < order.settledAt)) throw ledgerError("INVALID_TOKEN_LEDGER");
		if (notification.attempts === undefined || notification.retryAt === undefined) {
			if (!copiedNotifications) { payment.notifications = { ...payment.notifications }; copiedNotifications = true; }
			payment.notifications[id] = { ...notification, attempts: notification.attempts ?? 0, retryAt: notification.retryAt ?? 0 };
		}
	}
	for (const order of Object.values(payment.orders)) {
		if (["paid", "review"].includes(order.status) && !payment.notifications[order.id]) throw ledgerError("INVALID_TOKEN_LEDGER");
	}
	return payment;
}

function validMilestoneBonusTokens(awardedCount, bonusTokens) {
	let sums = new Set([0]);
	for (let i = 0; i < awardedCount; i++) {
		const next = new Set();
		for (const s of sums) {
			for (const schedule of REFERRAL_MILESTONE_TIER_HISTORY) {
				next.add(s + schedule[i].rewardTokens);
			}
		}
		sums = next;
	}
	return sums.has(bonusTokens);
}

function validateReferralCampaign(state) {
	const campaign = state.referralCampaign ?? null;
	if (campaign !== null) {
		if (!plainObject(campaign) || campaign.version !== 1 || campaign.id !== REFERRAL_CAMPAIGN_ID
			|| typeof campaign.startedAt !== "string" || !Number.isFinite(Date.parse(campaign.startedAt))
			|| new Date(campaign.startedAt).toISOString() !== campaign.startedAt
			|| !plainObject(campaign.qualifiedInvitees) || !plainObject(campaign.progress)) throw ledgerError("INVALID_TOKEN_LEDGER");
		const counts = new Map();
		for (const [inviteeKey, inviterKey] of Object.entries(campaign.qualifiedInvitees)) {
			const binding = state.referralBindings[inviteeKey];
			if (!/^[a-f0-9]{24}$/.test(inviteeKey) || typeof inviterKey !== "string" || !/^[a-f0-9]{24}$/.test(inviterKey)
				|| !state.accounts[inviterKey] || state.inviteRewards[inviteeKey] !== inviterKey
				|| !binding || binding.inviterKey !== inviterKey || binding.campaignId !== campaign.id) throw ledgerError("INVALID_TOKEN_LEDGER");
			counts.set(inviterKey, (counts.get(inviterKey) || 0) + 1);
		}
		for (const [inviterKey, progress] of Object.entries(campaign.progress)) {
			if (!/^[a-f0-9]{24}$/.test(inviterKey) || !state.accounts[inviterKey] || !plainObject(progress)
				|| !validCount(progress.count) || progress.count > REFERRAL_MILESTONE_CAP
				|| progress.count !== (counts.get(inviterKey) || 0) || !Array.isArray(progress.awardedThresholds)
				|| !validCount(progress.bonusTokens)) throw ledgerError("INVALID_TOKEN_LEDGER");
			const awarded = REFERRAL_MILESTONE_TIERS.filter((tier) => tier.threshold <= progress.count);
			if (progress.awardedThresholds.length !== awarded.length
				|| progress.awardedThresholds.some((threshold, index) => threshold !== awarded[index].threshold)
				|| !validMilestoneBonusTokens(awarded.length, progress.bonusTokens)) throw ledgerError("INVALID_TOKEN_LEDGER");
		}
		for (const inviterKey of counts.keys()) if (!Object.hasOwn(campaign.progress, inviterKey)) throw ledgerError("INVALID_TOKEN_LEDGER");
	}
	for (const binding of Object.values(state.referralBindings)) {
		if (binding.campaignId !== undefined && (!campaign || binding.campaignId !== campaign.id
			|| Date.parse(binding.startedAt) < Date.parse(campaign.startedAt))) throw ledgerError("INVALID_TOKEN_LEDGER");
	}
	return campaign;
}

function validateState(state, referralOwners = new Map()) {
	if (!state || state.version !== VERSION || !state.accounts || typeof state.accounts !== "object" || Array.isArray(state.accounts)) {
		throw ledgerError("INVALID_TOKEN_LEDGER");
	}
	// Keep the loaded durable snapshot immutable while adding legacy defaults;
	// large unchanged account/history maps retain their identities.
	state = { ...state };
	for (const [key, account] of Object.entries(state.accounts)) {
		if (!/^[a-f0-9]{24}$/.test(key) || !account || !validCount(account.grantedTokens)
			|| !Number.isSafeInteger(account.balanceTokens) || account.balanceTokens > account.grantedTokens || typeof account.createdAt !== "string"
			|| !Number.isFinite(Date.parse(account.createdAt)) || !isUsage(account.lifetime)
			|| (account.pendingUsageTurns !== undefined && !validCount(account.pendingUsageTurns))
			|| (account.estimatedUsageTurns !== undefined && (!validCount(account.estimatedUsageTurns) || account.estimatedUsageTurns > account.lifetime.messages))
			|| (account.estimatedUpstreamTokens !== undefined && (!validCount(account.estimatedUpstreamTokens) || account.estimatedUpstreamTokens > account.lifetime.upstreamTokens))
			|| (account.estimatedChargedTokens !== undefined && (!validCount(account.estimatedChargedTokens) || account.estimatedChargedTokens > account.lifetime.chargedTokens))
			|| (account.lastDailyClaimDate !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(account.lastDailyClaimDate))
			|| (account.inviteRewards !== undefined && !validCount(account.inviteRewards))
			|| !account.daily || typeof account.daily !== "object" || Array.isArray(account.daily)) {
			throw ledgerError("INVALID_TOKEN_LEDGER");
		}
		for (const [date, usage] of Object.entries(account.daily)) {
			if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !isUsage(usage)) throw ledgerError("INVALID_TOKEN_LEDGER");
		}
	}
	const seen = state.seenMembers ?? Object.fromEntries(Object.entries(state.accounts).map(([key, account]) => [key, account.createdAt]));
	const rewards = state.inviteRewards ?? {};
	const links = state.inviteLinks ?? {};
	const adjustments = state.adminAdjustments === undefined ? {} : state.adminAdjustments;
	const rmbCodes = state.rmbCodes === undefined ? {} : state.rmbCodes;
	const referralTokens = state.referralTokens ?? {};
	const referralStarts = state.referralStarts ?? {};
	const referralBindings = state.referralBindings ?? {};
	for (const map of [seen, rewards, links, adjustments, rmbCodes, referralTokens, referralStarts, referralBindings]) {
		if (!map || typeof map !== "object" || Array.isArray(map)) throw ledgerError("INVALID_TOKEN_LEDGER");
	}
	for (const [key, timestamp] of Object.entries(seen)) {
		if (!/^[a-f0-9]{24}$/.test(key) || typeof timestamp !== "string" || !Number.isFinite(Date.parse(timestamp))) throw ledgerError("INVALID_TOKEN_LEDGER");
	}
	for (const [key, inviter] of Object.entries(rewards)) {
		if (!/^[a-f0-9]{24}$/.test(key) || !state.accounts[inviter] || !seen[key]) throw ledgerError("INVALID_TOKEN_LEDGER");
	}
	for (const [link, owner] of Object.entries(links)) {
		if (!validInviteLink(link) || !owner || owner.key !== userKey(owner.userId) || !state.accounts[owner.key]) throw ledgerError("INVALID_TOKEN_LEDGER");
	}
	for (const [operationId, adjustment] of Object.entries(adjustments)) {
		if (!validOperationId(operationId) || !adjustment || typeof adjustment !== "object" || Array.isArray(adjustment)
			|| !validAdjustment(adjustment.delta) || typeof adjustment.timestamp !== "string"
			|| !Number.isFinite(Date.parse(adjustment.timestamp)) || !state.accounts[userKey(adjustment.userId)]) {
			throw ledgerError("INVALID_TOKEN_LEDGER");
		}
		userKey(adjustment.actorId);
	}
	for (const [digest, entry] of Object.entries(rmbCodes)) {
		const tier = RMB_TIER_BY_YUAN.get(entry?.yuan);
		if (!/^[a-f0-9]{64}$/.test(digest) || !plainObject(entry) || !tier || !RMB_TIER_TOKEN_HISTORY[entry.yuan]?.includes(entry.tokens)
			|| typeof entry.issuedAt !== "string" || !Number.isFinite(Date.parse(entry.issuedAt))
			|| typeof entry.issuedBy !== "string"
			|| (entry.redeemedAt === undefined) !== (entry.redeemedByKey === undefined)
			|| entry.redeemedAt !== undefined && (typeof entry.redeemedAt !== "string"
				|| !Number.isFinite(Date.parse(entry.redeemedAt)) || Date.parse(entry.redeemedAt) < Date.parse(entry.issuedAt)
				|| !/^[a-f0-9]{24}$/.test(entry.redeemedByKey) || !state.accounts[entry.redeemedByKey])) {
			throw ledgerError("INVALID_TOKEN_LEDGER");
		}
		userKey(entry.issuedBy);
	}
	for (const [token, owner] of Object.entries(referralTokens)) {
		if (!validReferralToken(token) || !owner || owner.key !== userKey(owner.userId) || !state.accounts[owner.key]
			|| referralOwners.has(owner.key)) throw ledgerError("INVALID_TOKEN_LEDGER");
		referralOwners.set(owner.key, token);
	}
	for (const [key, start] of Object.entries(referralStarts)) {
		if (!start || userKey(start.userId) !== key || typeof start.startedAt !== "string" || !Number.isFinite(Date.parse(start.startedAt))) throw ledgerError("INVALID_TOKEN_LEDGER");
	}
	for (const [key, binding] of Object.entries(referralBindings)) {
		const owner = referralTokens[binding?.token];
		if (!binding || !referralStarts[key] || !owner || owner.key === key || binding.inviterKey !== owner.key || binding.inviterId !== owner.userId
			|| binding.startedAt !== referralStarts[key].startedAt) throw ledgerError("INVALID_TOKEN_LEDGER");
	}
	state.seenMembers = seen;
	state.inviteRewards = rewards;
	state.inviteLinks = links;
	state.adminAdjustments = adjustments;
	state.rmbCodes = rmbCodes;
	state.referralTokens = referralTokens;
	state.referralStarts = referralStarts;
	state.referralBindings = referralBindings;
	state.referralCampaign = validateReferralCampaign(state);
	state.usdt = validateUsdtState(state.usdt === undefined ? emptyUsdtState() : state.usdt, state.accounts);
	state.okpay = validateOkpayState(state.okpay === undefined ? emptyOkpayState() : state.okpay, state.accounts);
	return state;
}

async function atomicWriteJson(file, state, delta) {
	try {
		await writeLedgerSnapshot(file, state, delta);
	} catch {
		throw ledgerError("TOKEN_LEDGER_WRITE_FAILED");
	}
}

export function createTokenLedger(options) {
	if (!options?.file) throw ledgerError("TOKEN_LEDGER_FILE_REQUIRED");
	const file = resolve(options.file);
	const initialTokens = options.initialTokens ?? INITIAL_TOKENS;
	if (!validCount(initialTokens)) throw ledgerError("INVALID_TOKEN_GRANT");
	const now = options.now || Date.now;
	const writeState = options.writeState || atomicWriteJson;
	// Custom writers historically receive each individual commit. Keep that
	// contract unless a caller explicitly opts into durable group commits.
	const batchWrites = options.batchWrites ?? writeState === atomicWriteJson;
	if (typeof batchWrites !== "boolean") throw ledgerError("INVALID_TOKEN_LEDGER_OPTIONS");
	const onBatchTiming = options.onBatchTiming;
	if (onBatchTiming !== undefined && typeof onBatchTiming !== "function") throw ledgerError("INVALID_TOKEN_LEDGER_OPTIONS");
	const dateFormatter = new Intl.DateTimeFormat("en-US", { timeZone: options.timezone || "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit" });
	let state;
	// Complete immutable ownership index, built during existing load validation.
	// Only a validated snapshot or a resolved durable write can publish entries.
	let committedReferralTokens = new Map();
	let batch;
	let scheduled = false;
	const queued = [];
	let tail = Promise.resolve();
	let allAccountsBarrier = tail;
	const accountBarriers = new Map();

	function today() {
		const timestamp = now();
		const parts = Object.fromEntries(dateFormatter.formatToParts(new Date(timestamp)).map(({ type, value }) => [type, value]));
		return { date: parts.year + "-" + parts.month + "-" + parts.day, timestamp };
	}

	function hasStagedOverlay(targetBatch = batch) {
		return Boolean(targetBatch && (targetBatch.stagedAccounts?.size || targetBatch.stagedSeenMembers?.size
			|| targetBatch.stagedReferralTokens?.size || targetBatch.stagedReferralStarts?.size
			|| targetBatch.stagedReferralBindings?.size || targetBatch.stagedInviteRewards?.size
			|| targetBatch.stagedAdminAdjustments?.size
			|| targetBatch.stagedUsdtCursors?.size
			|| targetBatch.stagedCampaignQualified?.size || targetBatch.stagedCampaignProgress?.size));
	}

	function materializeStagedAccounts() {
		if (!hasStagedOverlay()) return;
		let nextWorking = { ...batch.working };
		if (batch.stagedAccounts?.size) {
			const accounts = copyAccountMap(nextWorking.accounts);
			for (const [k, acc] of batch.stagedAccounts) accounts[k] = acc;
			nextWorking.accounts = accounts;
			batch.accountsMap = accounts;
			batch.accountsMapCopies++;
			for (const k of batch.stagedAccounts.keys()) batch.dirtyAccounts.add(k);
			batch.stagedAccounts.clear();
		}
		if (batch.stagedSeenMembers?.size) {
			const seenMembers = { ...nextWorking.seenMembers };
			for (const [k, iso] of batch.stagedSeenMembers) seenMembers[k] = iso;
			nextWorking.seenMembers = seenMembers;
			batch.stagedSeenMembers.clear();
		}
		if (batch.stagedReferralTokens?.size) {
			const referralTokens = { ...nextWorking.referralTokens };
			for (const [tok, owner] of batch.stagedReferralTokens) referralTokens[tok] = owner;
			nextWorking.referralTokens = referralTokens;
			batch.stagedReferralTokens.clear();
		}
		if (batch.stagedReferralStarts?.size) {
			const referralStarts = { ...nextWorking.referralStarts };
			for (const [k, v] of batch.stagedReferralStarts) referralStarts[k] = v;
			nextWorking.referralStarts = referralStarts;
			batch.stagedReferralStarts.clear();
		}
		if (batch.stagedReferralBindings?.size) {
			const referralBindings = { ...nextWorking.referralBindings };
			for (const [k, v] of batch.stagedReferralBindings) referralBindings[k] = v;
			nextWorking.referralBindings = referralBindings;
			batch.stagedReferralBindings.clear();
		}
		if (batch.stagedInviteRewards?.size) {
			const inviteRewards = { ...nextWorking.inviteRewards };
			for (const [k, v] of batch.stagedInviteRewards) inviteRewards[k] = v;
			nextWorking.inviteRewards = inviteRewards;
			batch.stagedInviteRewards.clear();
		}
		if (batch.stagedAdminAdjustments?.size) {
			const adminAdjustments = { ...nextWorking.adminAdjustments };
			for (const [k, v] of batch.stagedAdminAdjustments) {
				Object.defineProperty(adminAdjustments, k, { value: v, enumerable: true, writable: true, configurable: true });
			}
			nextWorking.adminAdjustments = adminAdjustments;
			batch.stagedAdminAdjustments.clear();
		}
		if (batch.stagedUsdtCursors?.size) {
			const usdt = { ...nextWorking.usdt };
			for (const [field, val] of batch.stagedUsdtCursors) usdt[field] = val;
			nextWorking.usdt = usdt;
			batch.stagedUsdtCursors.clear();
		}
		if ((batch.stagedCampaignQualified?.size || batch.stagedCampaignProgress?.size) && nextWorking.referralCampaign) {
			const qualifiedInvitees = batch.stagedCampaignQualified?.size ? { ...nextWorking.referralCampaign.qualifiedInvitees } : nextWorking.referralCampaign.qualifiedInvitees;
			const progress = batch.stagedCampaignProgress?.size ? { ...nextWorking.referralCampaign.progress } : nextWorking.referralCampaign.progress;
			if (batch.stagedCampaignQualified?.size) {
				for (const [k, v] of batch.stagedCampaignQualified) qualifiedInvitees[k] = v;
				batch.stagedCampaignQualified.clear();
			}
			if (batch.stagedCampaignProgress?.size) {
				for (const [k, v] of batch.stagedCampaignProgress) progress[k] = v;
				batch.stagedCampaignProgress.clear();
			}
			nextWorking.referralCampaign = { ...nextWorking.referralCampaign, qualifiedInvitees, progress };
		}
		batch.working = nextWorking;
	}

	async function load({ preserveOverlay = false } = {}) {
		if (writeState === atomicWriteJson && !snapshotWriterAvailable()) throw ledgerError("TOKEN_LEDGER_WRITE_FAILED");
		if (batch?.working) {
			if (!preserveOverlay && hasStagedOverlay()) materializeStagedAccounts();
			return batch.working;
		}
		if (state) return state;
		let loaded;
		try { loaded = await readLedgerSnapshot(file); }
		catch (error) {
			if (writeState === atomicWriteJson && !snapshotWriterAvailable()) throw ledgerError("TOKEN_LEDGER_WRITE_FAILED");
			if (error.code === "ENOENT") return state = { version: VERSION, accounts: {}, seenMembers: {}, inviteRewards: {}, inviteLinks: {}, adminAdjustments: {}, rmbCodes: {}, referralTokens: {}, referralStarts: {}, referralBindings: {}, referralCampaign: null, usdt: emptyUsdtState(), okpay: emptyOkpayState() };
			if (error.code === "INVALID_LEDGER_STORAGE") throw ledgerError("INVALID_TOKEN_LEDGER");
			throw ledgerError("TOKEN_LEDGER_READ_FAILED");
		}
		if (writeState === atomicWriteJson && !snapshotWriterAvailable()) throw ledgerError("TOKEN_LEDGER_WRITE_FAILED");
		try {
			const loadedReferralTokens = new Map();
			const validated = validateState(loaded, loadedReferralTokens);
			const vKeys = Object.keys(validated);
			const exactMatch = vKeys.length === Object.keys(loaded).length && vKeys.every((k) => Object.hasOwn(loaded, k) && loaded[k] === validated[k]);
			state = exactMatch ? loaded : validated;
			committedReferralTokens = loadedReferralTokens;
		}
		catch { throw ledgerError("INVALID_TOKEN_LEDGER"); }
		return state;
	}

	// Writes retain one serialized durable commit queue. Register their account
	// effects when queued (not when started), so admission cannot overtake a
	// previously queued debit. Unknown/cross-account effects block every account.
	// An explicit empty list is reserved for operations that cannot change any
	// account view; they still preserve their existing global write ordering.
	function serialized(action, accountKeys = null) {
		if (writeState === atomicWriteJson && !snapshotWriterAvailable()) throw ledgerError("TOKEN_LEDGER_WRITE_FAILED");
		let result;
		if (batchWrites) {
			result = new Promise((resolve, reject) => { queued.push({ action, resolve, reject, queuedAt: performance.now() }); });
			if (!scheduled) {
				scheduled = true;
				setImmediate(drainBatch);
			}
		} else result = tail.then(action);
		const barrier = result.catch(() => {});
		tail = barrier;
		if (accountKeys === null) allAccountsBarrier = barrier;
		else for (const key of accountKeys) {
			accountBarriers.set(key, barrier);
			void barrier.then(() => {
				if (accountBarriers.get(key) === barrier) accountBarriers.delete(key);
			});
		}
		return result;
	}

	async function drainBatch() {
		const startedAt = performance.now();
		const currentBatch = { working: state, dirty: false, mutations: 0, accountsMap: undefined, undo: undefined, accountsMapCopies: 0,
			accountsTracked: true, dirtyAccounts: new Set(), referralTokens: new Map(),
			stagedAccounts: undefined, stagedSeenMembers: undefined, stagedReferralTokens: undefined,
			stagedReferralStarts: undefined, stagedReferralBindings: undefined, stagedInviteRewards: undefined, stagedAdminAdjustments: undefined,
			stagedUsdtCursors: undefined, stagedCampaignQualified: undefined, stagedCampaignProgress: undefined };
		batch = currentBatch;
		const successful = [];
		const failed = [];
		let queueWaitMs = 0, writeMs = 0, ok = false;
		let sliceStartedAt = performance.now();
		try {
			// Bound the batch so a continuous stream cannot postpone durability
			// indefinitely. A new event-loop turn separates consecutive batches.
			for (let count = 0; count < 32 && queued.length; count++) {
				const operation = queued.shift();
				queueWaitMs = Math.max(queueWaitMs, performance.now() - operation.queuedAt);
				const previous = currentBatch.working;
				const wasDirty = currentBatch.dirty;
				const mutations = currentBatch.mutations;
				const previousAccountsMap = currentBatch.accountsMap;
				const wereAccountsTracked = currentBatch.accountsTracked;
				const previousDirtyAccounts = new Set(currentBatch.dirtyAccounts);
				const previousReferralTokens = new Map(currentBatch.referralTokens);
				const previousStagedAccounts = currentBatch.stagedAccounts ? new Map(currentBatch.stagedAccounts) : undefined;
				const previousStagedSeenMembers = currentBatch.stagedSeenMembers ? new Map(currentBatch.stagedSeenMembers) : undefined;
				const previousStagedReferralTokens = currentBatch.stagedReferralTokens ? new Map(currentBatch.stagedReferralTokens) : undefined;
				const previousStagedReferralStarts = currentBatch.stagedReferralStarts ? new Map(currentBatch.stagedReferralStarts) : undefined;
				const previousStagedReferralBindings = currentBatch.stagedReferralBindings ? new Map(currentBatch.stagedReferralBindings) : undefined;
				const previousStagedInviteRewards = currentBatch.stagedInviteRewards ? new Map(currentBatch.stagedInviteRewards) : undefined;
				const previousStagedAdminAdjustments = currentBatch.stagedAdminAdjustments ? new Map(currentBatch.stagedAdminAdjustments) : undefined;
				const previousStagedUsdtCursors = currentBatch.stagedUsdtCursors ? new Map(currentBatch.stagedUsdtCursors) : undefined;
				const previousStagedCampaignQualified = currentBatch.stagedCampaignQualified ? new Map(currentBatch.stagedCampaignQualified) : undefined;
				const previousStagedCampaignProgress = currentBatch.stagedCampaignProgress ? new Map(currentBatch.stagedCampaignProgress) : undefined;
				currentBatch.undo = undefined;
				try { successful.push({ ...operation, value: await operation.action() }); }
				catch (error) {
					currentBatch.undo?.();
					currentBatch.working = previous;
					currentBatch.dirty = wasDirty;
					currentBatch.mutations = mutations;
					currentBatch.accountsMap = previousAccountsMap;
					currentBatch.accountsTracked = wereAccountsTracked;
					currentBatch.dirtyAccounts = previousDirtyAccounts;
					currentBatch.referralTokens = previousReferralTokens;
					currentBatch.stagedAccounts = previousStagedAccounts;
					currentBatch.stagedSeenMembers = previousStagedSeenMembers;
					currentBatch.stagedReferralTokens = previousStagedReferralTokens;
					currentBatch.stagedReferralStarts = previousStagedReferralStarts;
					currentBatch.stagedReferralBindings = previousStagedReferralBindings;
					currentBatch.stagedInviteRewards = previousStagedInviteRewards;
					currentBatch.stagedAdminAdjustments = previousStagedAdminAdjustments;
					currentBatch.stagedUsdtCursors = previousStagedUsdtCursors;
					currentBatch.stagedCampaignQualified = previousStagedCampaignQualified;
					currentBatch.stagedCampaignProgress = previousStagedCampaignProgress;
					// A later failed action still acts as the barrier for earlier
					// queued writes. Do not release its readers before this batch's
					// durable boundary has settled.
					failed.push({ ...operation, error });
				}
				// Keep I/O responsive without adding an event-loop turn for every
				// inexpensive operation. Reset after resuming so scheduler delay
				// cannot consume the next CPU slice; staged balances stay private.
				if (queued.length && count + 1 < 32 && performance.now() - sliceStartedAt >= 4) {
					await new Promise((resolve) => setImmediate(resolve));
					sliceStartedAt = performance.now();
				}
			}
			if (currentBatch.dirty) {
				const writeStartedAt = performance.now();
				const overlayPatches = [];
				if (currentBatch.stagedAccounts?.size) {
					for (const [k, acc] of currentBatch.stagedAccounts) overlayPatches.push({ path: ["accounts", k], value: acc });
				}
				if (currentBatch.stagedSeenMembers?.size) {
					for (const [k, iso] of currentBatch.stagedSeenMembers) overlayPatches.push({ path: ["seenMembers", k], value: iso });
				}
				if (currentBatch.stagedReferralTokens?.size) {
					for (const [tok, owner] of currentBatch.stagedReferralTokens) overlayPatches.push({ path: ["referralTokens", tok], value: owner });
				}
				if (currentBatch.stagedReferralStarts?.size) {
					for (const [k, v] of currentBatch.stagedReferralStarts) overlayPatches.push({ path: ["referralStarts", k], value: v });
				}
				if (currentBatch.stagedReferralBindings?.size) {
					for (const [k, v] of currentBatch.stagedReferralBindings) overlayPatches.push({ path: ["referralBindings", k], value: v });
				}
				if (currentBatch.stagedInviteRewards?.size) {
					for (const [k, v] of currentBatch.stagedInviteRewards) overlayPatches.push({ path: ["inviteRewards", k], value: v });
				}
				if (currentBatch.stagedAdminAdjustments?.size) {
					for (const [k, v] of currentBatch.stagedAdminAdjustments) overlayPatches.push({ path: ["adminAdjustments", k], value: v });
				}
				if (currentBatch.stagedUsdtCursors?.size) {
					for (const [field, val] of currentBatch.stagedUsdtCursors) overlayPatches.push({ path: ["usdt", field], value: val });
				}
				if (currentBatch.stagedCampaignQualified?.size) {
					for (const [k, v] of currentBatch.stagedCampaignQualified) overlayPatches.push({ path: ["referralCampaign", "qualifiedInvitees", k], value: v });
				}
				if (currentBatch.stagedCampaignProgress?.size) {
					for (const [k, v] of currentBatch.stagedCampaignProgress) overlayPatches.push({ path: ["referralCampaign", "progress", k], value: v });
				}
				const useEntryOverlay = writeState === atomicWriteJson && currentBatch.working === state
					&& overlayPatches.length > 0 && overlayPatches.length <= 128 && canWriteAccountEntries(file, state);
				try {
					if (useEntryOverlay) {
						if (!currentBatch.stagedSeenMembers?.size && !currentBatch.stagedReferralTokens?.size
							&& !currentBatch.stagedReferralStarts?.size && !currentBatch.stagedReferralBindings?.size
							&& !currentBatch.stagedInviteRewards?.size && !currentBatch.stagedAdminAdjustments?.size
							&& !currentBatch.stagedUsdtCursors?.size && !currentBatch.stagedCampaignQualified?.size
							&& !currentBatch.stagedCampaignProgress?.size
							&& currentBatch.stagedAccounts?.size <= 32) {
							await writeAccountEntries(file, state, currentBatch.stagedAccounts);
						} else {
							await writeLedgerEntries(file, state, overlayPatches);
						}
					} else {
						if (hasStagedOverlay(currentBatch)) materializeStagedAccounts();
						await persist(currentBatch.working, currentBatch.accountsTracked ? currentBatch.dirtyAccounts : undefined);
					}
				} catch { throw ledgerError("TOKEN_LEDGER_WRITE_FAILED"); }
				finally { writeMs = performance.now() - writeStartedAt; }
				// Publish only after the one durable write has completed.
				if (useEntryOverlay) {
					if (currentBatch.stagedAccounts?.size) {
						for (const [k, acc] of currentBatch.stagedAccounts) state.accounts[k] = acc;
					}
					if (currentBatch.stagedSeenMembers?.size) {
						for (const [k, iso] of currentBatch.stagedSeenMembers) state.seenMembers[k] = iso;
					}
					if (currentBatch.stagedReferralTokens?.size) {
						for (const [tok, owner] of currentBatch.stagedReferralTokens) state.referralTokens[tok] = owner;
					}
					if (currentBatch.stagedReferralStarts?.size) {
						for (const [k, v] of currentBatch.stagedReferralStarts) state.referralStarts[k] = v;
					}
					if (currentBatch.stagedReferralBindings?.size) {
						for (const [k, v] of currentBatch.stagedReferralBindings) state.referralBindings[k] = v;
					}
					if (currentBatch.stagedInviteRewards?.size) {
						for (const [k, v] of currentBatch.stagedInviteRewards) state.inviteRewards[k] = v;
					}
					if (currentBatch.stagedAdminAdjustments?.size) {
						for (const [k, v] of currentBatch.stagedAdminAdjustments) {
							Object.defineProperty(state.adminAdjustments, k, { value: v, enumerable: true, writable: true, configurable: true });
						}
					}
					if (currentBatch.stagedUsdtCursors?.size) {
						for (const [field, val] of currentBatch.stagedUsdtCursors) state.usdt[field] = val;
					}
					if (currentBatch.stagedCampaignQualified?.size && state.referralCampaign) {
						for (const [k, v] of currentBatch.stagedCampaignQualified) state.referralCampaign.qualifiedInvitees[k] = v;
					}
					if (currentBatch.stagedCampaignProgress?.size && state.referralCampaign) {
						for (const [k, v] of currentBatch.stagedCampaignProgress) state.referralCampaign.progress[k] = v;
					}
				} else {
					state = currentBatch.working;
				}
				for (const [key, token] of currentBatch.referralTokens) committedReferralTokens.set(key, token);
			}
			ok = true;
			for (const operation of successful) operation.resolve(operation.value);
		} catch (error) {
			for (const operation of successful) operation.reject(error);
		} finally {
			for (const operation of failed) operation.reject(operation.error);
			batch = undefined;
			if (onBatchTiming) {
				// Diagnostics must never hold up durability or change an operation's
				// outcome, including callbacks that return a rejected promise.
				try {
					Promise.resolve(onBatchTiming({ operations: successful.length + failed.length,
						mutations: currentBatch.mutations, dirty: currentBatch.dirty, failedOperations: failed.length,
						accountsMapCopies: currentBatch.accountsMapCopies,
						queueWaitMs, writeMs, totalMs: performance.now() - startedAt,
						queuedRemaining: queued.length, ok })).catch(() => {});
				} catch {}
			}
			if (queued.length) setImmediate(drainBatch);
			else scheduled = false;
		}
	}

	function readAccount(key, balanceOnly = false) {
		const read = (snapshot) => {
			if (writeState === atomicWriteJson && !snapshotWriterAvailable()) throw ledgerError("TOKEN_LEDGER_WRITE_FAILED");
			const account = snapshot.accounts[key];
			if (balanceOnly) return Math.max(0, account?.balanceTokens ?? 0);
			return account ? view(account, today().date, false, key, snapshot) : null;
		};
		// Initial loading remains serialized: an independent load must never
		// overwrite state published by a concurrent commit.
		if (!state) return serialized(async () => read(await load()), []);
		return Promise.all([allAccountsBarrier, accountBarriers.get(key)]).then(() => read(state));
	}

	function referralMilestones(key, snapshot) {
		const campaign = snapshot?.referralCampaign;
		const progress = (snapshot === batch?.working && batch?.stagedCampaignProgress?.has(key))
			? batch.stagedCampaignProgress.get(key)
			: campaign?.progress[key];
		const count = progress?.count ?? 0;
		return {
			active: !!campaign, startedAt: campaign?.startedAt ?? null, count,
			awardedThresholds: [...(progress?.awardedThresholds ?? [])], bonusTokens: progress?.bonusTokens ?? 0,
			capped: count >= REFERRAL_MILESTONE_CAP,
			nextThreshold: campaign ? REFERRAL_MILESTONE_TIERS.find((tier) => tier.threshold > count)?.threshold ?? null : null,
		};
	}

	function view(account, date, grantedNow = false, key, snapshot = batch?.working ?? state) {
		return {
			grantedNow,
			grantedTokens: account.grantedTokens,
			balanceTokens: Math.max(0, account.balanceTokens),
			debtTokens: Math.max(0, -account.balanceTokens),
			pendingUsageTurns: account.pendingUsageTurns ?? 0,
			estimatedUsageTurns: account.estimatedUsageTurns ?? 0,
			estimatedUpstreamTokens: account.estimatedUpstreamTokens ?? 0,
			estimatedChargedTokens: account.estimatedChargedTokens ?? 0,
			dailyClaimed: account.lastDailyClaimDate === date,
			inviteRewards: account.inviteRewards ?? 0,
			referralMilestones: referralMilestones(key, snapshot),
			lifetime: { ...account.lifetime },
			today: { date, ...(account.daily[date] || emptyUsage()) },
		};
	}

	function persist(next, dirtyAccounts) {
		// Only the built-in writer receives hints; custom writer arguments stay unchanged.
		return writeState === atomicWriteJson && dirtyAccounts
			? writeState(file, next, { before: state, accounts: [...dirtyAccounts] })
			: writeState(file, next);
	}

	async function commit(next, usageAccount) {
		if (batch) {
			const previousAccounts = batch.working?.accounts;
			batch.working = next;
			batch.dirty = true;
			batch.mutations++;
			// An unrelated mutation can retain the complete changed-account hint.
			// Any untracked account-map replacement falls back to a full diff.
			if (usageAccount === undefined && next.accounts !== previousAccounts) batch.accountsTracked = false;
			else if (usageAccount !== undefined) batch.dirtyAccounts.add(usageAccount);
			return;
		}
		try { await persist(next, usageAccount === undefined ? undefined : new Set([usageAccount])); }
		catch { throw ledgerError("TOKEN_LEDGER_WRITE_FAILED"); }
		state = next;
	}

	function ensureAccount(userId) {
		const key = userKey(userId);
		if (state?.accounts[key]) return readAccount(key);
		return serialized(async () => {
			const current = await load({ preserveOverlay: true });
			const useOverlay = writeState === atomicWriteJson && batch && batch.working === state && canWriteAccountEntries(file, state);
			const existing = useOverlay ? (batch.stagedAccounts?.get(key) ?? current.accounts[key]) : current.accounts[key];
			const { date, timestamp } = today();
			if (existing) return view(existing, date, false, key);
			const account = {
				grantedTokens: initialTokens,
				balanceTokens: initialTokens,
				pendingUsageTurns: 0,
				createdAt: new Date(timestamp).toISOString(),
				lifetime: emptyUsage(),
				daily: {},
			};
			if (useOverlay) {
				batch.stagedAccounts ??= new Map();
				batch.stagedAccounts.set(key, account);
				batch.dirty = true;
				batch.mutations++;
				batch.dirtyAccounts.add(key);
				return view(account, date, initialTokens > 0, key);
			}
			if (hasStagedOverlay()) materializeStagedAccounts();
			const materialized = await load();
			if (materialized.accounts[key]) return view(materialized.accounts[key], date, false, key);
			const next = writeState === atomicWriteJson
				? { ...materialized, accounts: { ...materialized.accounts } }
				: structuredClone(materialized);
			next.accounts[key] = account;
			await commit(next);
			return view(account, date, initialTokens > 0, key);
		}, [key]);
	}

	function getAccount(userId) {
		return readAccount(userKey(userId));
	}

	function getAccountBalances(userIds) {
		if (!Array.isArray(userIds) || userIds.length > 2048) throw ledgerError("INVALID_BALANCE_BATCH");
		return Promise.all(Array.from(userIds, async (id) => readAccount(userKey(id), true)));
	}

	// UI only: show the last durable snapshot without waiting behind unrelated writes.
	// Admission waits for relevant queued account writes; all mutations stay serialized.
	function ensurePanelAccount(userId) {
		if (writeState === atomicWriteJson && !snapshotWriterAvailable()) throw ledgerError("TOKEN_LEDGER_WRITE_FAILED");
		const key = userKey(userId);
		const account = state?.accounts[key];
		return account ? Promise.resolve(view(account, today().date, false, key, state)) : ensureAccount(userId);
	}

	function recordUsage(userId, upstreamTokens, usageOptions = {}) {
		const key = userKey(userId);
		const charged = chargedTokens(upstreamTokens, usageOptions.usageBreakdown);
		if (usageOptions.admin !== undefined && typeof usageOptions.admin !== "boolean") throw ledgerError("INVALID_ADMIN_FLAG");
		if (usageOptions.freeUnlimited !== undefined && typeof usageOptions.freeUnlimited !== "boolean") throw ledgerError("INVALID_ADMIN_FLAG");
		if (usageOptions.incomplete !== undefined && typeof usageOptions.incomplete !== "boolean") throw ledgerError("INVALID_USAGE_COMPLETENESS");
		if (usageOptions.estimated !== undefined && typeof usageOptions.estimated !== "boolean"
			|| usageOptions.estimated === true && usageOptions.incomplete !== true) throw ledgerError("INVALID_USAGE_ESTIMATION");
		return serialized(async () => {
			const current = await load({ preserveOverlay: true });
			const useOverlay = writeState === atomicWriteJson && batch && batch.working === state && canWriteAccountEntries(file, state);
			const baseAccount = useOverlay ? (batch.stagedAccounts?.get(key) ?? current.accounts[key]) : current.accounts[key];
			if (!baseAccount) throw ledgerError("TOKEN_ACCOUNT_REQUIRED");
			const date = today().date;
			// When SQLite entry writes are available, stage only the modified account
			// in batch.stagedAccounts instead of copying the entire accounts dictionary.
			const reuseAccounts = !useOverlay && writeState === atomicWriteJson && batch?.accountsMap === current.accounts;
			const account = writeState === atomicWriteJson ? structuredClone(baseAccount) : undefined;
			const next = useOverlay
				? current
				: writeState === atomicWriteJson
					? { ...current, accounts: reuseAccounts ? current.accounts : copyAccountMap(current.accounts) }
					: structuredClone(current);
			const workingAccount = account ?? next.accounts[key];
			const daily = workingAccount.daily[date] || emptyUsage();
			for (const usage of [workingAccount.lifetime, daily]) {
				usage.upstreamTokens = addCount(usage.upstreamTokens, upstreamTokens);
				usage.chargedTokens = addCount(usage.chargedTokens, charged);
				usage.messages = addCount(usage.messages, 1);
			}
			workingAccount.daily[date] = daily;
			// An estimated settlement is charged once and kept distinct from exact upstream usage.
			// Older unresolved incomplete turns remain pending; no historical count is cleared.
			workingAccount.pendingUsageTurns = addCount(workingAccount.pendingUsageTurns ?? 0, usageOptions.incomplete && !usageOptions.estimated ? 1 : 0);
			if (usageOptions.estimated) {
				workingAccount.estimatedUsageTurns = addCount(workingAccount.estimatedUsageTurns ?? 0, 1);
				workingAccount.estimatedUpstreamTokens = addCount(workingAccount.estimatedUpstreamTokens ?? 0, upstreamTokens);
				workingAccount.estimatedChargedTokens = addCount(workingAccount.estimatedChargedTokens ?? 0, charged);
			}
			if (!usageOptions.admin && !usageOptions.freeUnlimited) {
				const remaining = BigInt(workingAccount.balanceTokens) - BigInt(charged);
				if (remaining < BigInt(Number.MIN_SAFE_INTEGER)) throw ledgerError("TOKEN_COUNT_OVERFLOW");
				workingAccount.balanceTokens = Number(remaining);
			}
			if (useOverlay) {
				batch.stagedAccounts ??= new Map();
				const hadPrevious = batch.stagedAccounts.has(key);
				const previousStaged = batch.stagedAccounts.get(key);
				batch.undo = () => {
					if (hadPrevious) batch.stagedAccounts.set(key, previousStaged);
					else batch.stagedAccounts.delete(key);
				};
				batch.stagedAccounts.set(key, workingAccount);
				batch.dirty = true;
				batch.mutations++;
				batch.dirtyAccounts.add(key);
			} else {
				if (account) {
					if (reuseAccounts) {
						const previousAccount = next.accounts[key];
						batch.undo = () => { next.accounts[key] = previousAccount; };
					} else if (batch) {
						batch.accountsMap = next.accounts;
						batch.accountsMapCopies++;
					}
					next.accounts[key] = account;
				}
				await commit(next, key);
			}
			return { ...view(workingAccount, date, false, key), lastChargedTokens: charged, admin: usageOptions.admin === true };
		}, [key]);
	}

	function credit(account, tokens) {
		account.grantedTokens = addCount(account.grantedTokens, tokens);
		const remaining = BigInt(account.balanceTokens) + BigInt(tokens);
		if (remaining > BigInt(Number.MAX_SAFE_INTEGER)) throw ledgerError("TOKEN_COUNT_OVERFLOW");
		account.balanceTokens = Number(remaining);
	}

	function adminAdjustTokens(userId, delta, adjustmentOptions = {}) {
		const key = userKey(userId);
		if (!validAdjustment(delta)) throw ledgerError("INVALID_ADMIN_ADJUSTMENT");
		const actorId = String(adjustmentOptions?.actorId);
		userKey(actorId);
		const operationId = adjustmentOptions?.operationId;
		if (!validOperationId(operationId)) throw ledgerError("INVALID_ADMIN_ADJUSTMENT_ID");
		const assertAuthorized = adjustmentOptions?.assertAuthorized;
		const onCommit = adjustmentOptions?.onCommit;
		if (typeof assertAuthorized !== "function" || (onCommit !== undefined && typeof onCommit !== "function")) {
			throw ledgerError("INVALID_ADMIN_ADJUSTMENT");
		}
		const targetId = String(userId);
		return serialized(async () => {
			const current = await load({ preserveOverlay: true });
			const useOverlay = writeState === atomicWriteJson && batch && batch.working === state && canWriteAccountEntries(file, state);
			runSyncAdminCallback(assertAuthorized, true);
			const { date, timestamp } = today();
			const existingAdj = useOverlay
				? (batch.stagedAdminAdjustments?.get(operationId) ?? (Object.hasOwn(current.adminAdjustments, operationId) ? current.adminAdjustments[operationId] : undefined))
				: (Object.hasOwn(current.adminAdjustments, operationId) ? current.adminAdjustments[operationId] : undefined);
			if (existingAdj) {
				if (String(existingAdj.userId) !== targetId || String(existingAdj.actorId) !== actorId || existingAdj.delta !== delta) {
					throw ledgerError("ADMIN_ADJUSTMENT_CONFLICT");
				}
				const existingAcc = useOverlay ? (batch.stagedAccounts?.get(key) ?? current.accounts[key]) : current.accounts[key];
				return { ...view(existingAcc, date, false, key), applied: false, delta };
			}
			if (useOverlay) {
				const baseAcc = batch.stagedAccounts?.get(key) ?? current.accounts[key];
				const account = baseAcc ? { ...baseAcc } : {
					grantedTokens: 0, balanceTokens: 0, pendingUsageTurns: 0,
					createdAt: new Date(timestamp).toISOString(), lifetime: emptyUsage(), daily: {},
				};
				if (delta > 0) credit(account, delta);
				else {
					if (account.balanceTokens < -delta) throw ledgerError("INSUFFICIENT_TOKEN_BALANCE");
					account.balanceTokens += delta;
				}
				const auditEntry = { userId: targetId, actorId, delta, timestamp: new Date(timestamp).toISOString() };
				runSyncAdminCallback(assertAuthorized, true);
				if (onCommit) runSyncAdminCallback(onCommit, false);
				batch.stagedAccounts ??= new Map();
				batch.stagedAccounts.set(key, account);
				batch.stagedAdminAdjustments ??= new Map();
				batch.stagedAdminAdjustments.set(operationId, auditEntry);
				batch.dirty = true;
				batch.mutations++;
				batch.dirtyAccounts.add(key);
				return { ...view(account, date, false, key), applied: true, delta };
			}
			if (hasStagedOverlay()) materializeStagedAccounts();
			const mat = await load();
			const next = writeState === atomicWriteJson
				? { ...mat, accounts: { ...mat.accounts, [key]: mat.accounts[key] && { ...mat.accounts[key] } }, adminAdjustments: { ...mat.adminAdjustments } }
				: structuredClone(mat);
			const account = next.accounts[key] || {
				grantedTokens: 0,
				balanceTokens: 0,
				pendingUsageTurns: 0,
				createdAt: new Date(timestamp).toISOString(),
				lifetime: emptyUsage(),
				daily: {},
			};
			next.accounts[key] = account;
			if (delta > 0) credit(account, delta);
			else {
				if (account.balanceTokens < -delta) throw ledgerError("INSUFFICIENT_TOKEN_BALANCE");
				account.balanceTokens += delta;
			}
			Object.defineProperty(next.adminAdjustments, operationId, {
				value: { userId: targetId, actorId, delta, timestamp: new Date(timestamp).toISOString() },
				enumerable: true, configurable: true, writable: true,
			});
			runSyncAdminCallback(assertAuthorized, true);
			if (onCommit) runSyncAdminCallback(onCommit, false);
			await commit(next);
			return { ...view(account, date, false, key), applied: true, delta };
		}, [key]);
	}

	function issueRmbCode(yuan, { actorId, assertAuthorized } = {}) {
		const tier = RMB_TIER_BY_YUAN.get(yuan);
		if (!tier) throw ledgerError("INVALID_RMB_TIER");
		const issuer = String(actorId);
		userKey(issuer);
		if (typeof assertAuthorized !== "function") throw ledgerError("RMB_CODE_ISSUER_REQUIRED");
		return serialized(async () => {
			const current = await load();
			requireAdminAssertion(await assertAuthorized());
			const next = writeState === atomicWriteJson
				? { ...current, rmbCodes: { ...current.rmbCodes } }
				: structuredClone(current);
			let code;
			let digest;
			for (let attempts = 0; attempts < 5; attempts++) {
				const groups = randomBytes(16).toString("hex").toUpperCase().match(/.{4}/g);
				code = "RMB-" + groups.join("-");
				digest = rmbCodeDigest(code);
				if (!Object.hasOwn(next.rmbCodes, digest)) break;
				code = undefined;
			}
			if (!code) throw ledgerError("RMB_CODE_GENERATION_FAILED");
			const issuedAt = new Date(now()).toISOString();
			next.rmbCodes[digest] = { yuan, tokens: tier.tokens, issuedAt, issuedBy: issuer };
			await commit(next);
			return { code, yuan, tokens: tier.tokens, issuedAt };
		}, []);
	}

	function redeemRmbCode(userId, rawCode) {
		const key = userKey(userId);
		const digest = rmbCodeDigest(normalizedRmbCode(rawCode));
		return serialized(async () => {
			const current = await load();
			const entry = current.rmbCodes[digest];
			if (!entry || entry.redeemedAt !== undefined) throw ledgerError("RMB_CODE_UNAVAILABLE");
			const next = writeState === atomicWriteJson
				? { ...current, accounts: { ...current.accounts, [key]: current.accounts[key] && { ...current.accounts[key] } },
					rmbCodes: { ...current.rmbCodes, [digest]: { ...entry } } }
				: structuredClone(current);
			const { date, timestamp } = today();
			const account = next.accounts[key] || {
				grantedTokens: 0, balanceTokens: 0, pendingUsageTurns: 0,
				createdAt: new Date(timestamp).toISOString(), lifetime: emptyUsage(), daily: {},
			};
			next.accounts[key] = account;
			credit(account, entry.tokens);
			const issuedTs = Date.parse(entry.issuedAt);
			const redeemedTs = Number.isFinite(issuedTs) ? Math.max(timestamp, issuedTs) : timestamp;
			next.rmbCodes[digest].redeemedAt = new Date(redeemedTs).toISOString();
			next.rmbCodes[digest].redeemedByKey = key;
			await commit(next);
			return { applied: true, yuan: entry.yuan, tokens: entry.tokens,
				account: view(account, date, false, key) };
		}, [key]);
	}

	// Internal maintenance operation. Keep deletion in the live owner's commit
	// queue so no cached snapshot or concurrent write can restore retired codes.
	// Previously redeemed credit belongs to accounts and must remain untouched.
	function retireRmbCodes() {
		return serialized(async () => {
			const current = await load();
			const entries = Object.values(current.rmbCodes);
			const deleted = entries.length;
			const redeemed = entries.filter((entry) => entry.redeemedAt !== undefined).length;
			const next = { ...current, rmbCodes: {} };
			const accountsUnchanged = next.accounts === current.accounts;
			const otherStateUnchanged = Object.keys(current).every((name) => name === "rmbCodes" || next[name] === current[name]);
			if (!accountsUnchanged || !otherStateUnchanged) throw ledgerError("RMB_RETIRE_STATE_CHANGED");
			if (deleted) await commit(next);
			return { deleted, redeemed, unused: deleted - redeemed, remaining: 0, accountsUnchanged, otherStateUnchanged };
		}, []);
	}

	function listKnownUserIds() {
		return serialized(async () => {
			const current = await load();
			const ids = new Set(Object.values(current.inviteLinks).map((owner) => String(owner.userId)));
			for (const adjustment of Object.values(current.adminAdjustments)) {
				ids.add(String(adjustment.userId));
				ids.add(String(adjustment.actorId));
			}
			for (const owner of Object.values(current.referralTokens)) ids.add(String(owner.userId));
			for (const start of Object.values(current.referralStarts)) ids.add(String(start.userId));
			for (const order of Object.values(current.usdt.orders)) ids.add(order.userId);
			for (const order of Object.values(current.okpay.orders)) ids.add(order.userId);
			return [...ids];
		}, []);
	}

	function claimDaily(userId, { initializeAccount = false } = {}) {
		const key = userKey(userId);
		if (typeof initializeAccount !== "boolean") throw ledgerError("INVALID_DAILY_CLAIM_OPTIONS");
		// The authorized panel can initialize a first-time account without an
		// extra worker round trip for every existing account. Keep the normal
		// durable initialization and strict missing-account behavior otherwise.
		if (initializeAccount && !state?.accounts[key]) return ensureAccount(userId).then(() => claimDaily(userId));
		// A durable claim cannot be granted again on the same calendar date.
		// Skip unrelated writes for this no-op, but preserve account admission
		// barriers so a queued debit or cross-account reward cannot be overtaken.
		if (state?.accounts[key]?.lastDailyClaimDate === today().date) {
			return readAccount(key).then((account) => account.dailyClaimed
				? { ...account, claimedNow: false }
				: claimDaily(userId)); // Midnight may pass while account writes settle.
		}
		return serialized(async () => {
			const current = await load({ preserveOverlay: true });
			const useOverlay = writeState === atomicWriteJson && batch && batch.working === state && canWriteAccountEntries(file, state);
			const baseAccount = useOverlay ? (batch.stagedAccounts?.get(key) ?? current.accounts[key]) : current.accounts[key];
			if (!baseAccount) throw ledgerError("TOKEN_ACCOUNT_REQUIRED");
			const { date } = today();
			if (baseAccount.lastDailyClaimDate === date) return { ...view(baseAccount, date, false, key), claimedNow: false };
			if (useOverlay) {
				const workingAccount = { ...baseAccount };
				credit(workingAccount, DAILY_TOKENS);
				workingAccount.lastDailyClaimDate = date;
				batch.stagedAccounts ??= new Map();
				const hadPrev = batch.stagedAccounts.has(key);
				const prevStaged = batch.stagedAccounts.get(key);
				batch.undo = () => {
					if (hadPrev) batch.stagedAccounts.set(key, prevStaged);
					else batch.stagedAccounts.delete(key);
				};
				batch.stagedAccounts.set(key, workingAccount);
				batch.dirty = true;
				batch.mutations++;
				batch.dirtyAccounts.add(key);
				return { ...view(workingAccount, date, false, key), claimedNow: true };
			}
			if (hasStagedOverlay()) materializeStagedAccounts();
			const mat = await load();
			if (!mat.accounts[key]) throw ledgerError("TOKEN_ACCOUNT_REQUIRED");
			if (mat.accounts[key].lastDailyClaimDate === date) return { ...view(mat.accounts[key], date, false, key), claimedNow: false };
			const reuseAccounts = writeState === atomicWriteJson && batch?.accountsMap === mat.accounts;
			const copiedAccount = writeState === atomicWriteJson ? { ...mat.accounts[key] } : undefined;
			const next = writeState === atomicWriteJson
				? { ...mat, accounts: reuseAccounts ? mat.accounts : copyAccountMap(mat.accounts) }
				: structuredClone(mat);
			const account = copiedAccount ?? next.accounts[key];
			credit(account, DAILY_TOKENS);
			account.lastDailyClaimDate = date;
			if (copiedAccount) {
				if (reuseAccounts) {
					const previousAccount = next.accounts[key];
					batch.undo = () => { next.accounts[key] = previousAccount; };
				} else if (batch) {
					batch.accountsMap = next.accounts;
					batch.accountsMapCopies++;
				}
				next.accounts[key] = copiedAccount;
			}
			await commit(next, key);
			return { ...view(account, date, false, key), claimedNow: true };
		}, [key]);
	}

	function membershipEffectsComplete(userId, timestamp = now()) {
		const key = userKey(userId);
		if (!validCount(timestamp)) throw ledgerError("INVALID_MEMBERSHIP_TIME");
		if (writeState === atomicWriteJson && !snapshotWriterAvailable()) throw ledgerError("TOKEN_LEDGER_WRITE_FAILED");
		// This is only an immutable completion proof for membership side effects,
		// never authorization. Read committed state only: a pending first start
		// may still bind an inviter, and a staged reward may fail to persist.
		// Match markMember's timestamp rule: a clock rollback can still require
		// moving a previously committed observation earlier.
		return !!(state?.seenMembers[key] && Date.parse(state.seenMembers[key]) <= timestamp && (state.inviteRewards[key]
			|| state.referralStarts[key] && !state.referralBindings[key]
			|| state.accounts[key] && !state.referralBindings[key]));
	}

	function markMember(userId, timestamp = now()) {
		const key = userKey(userId);
		if (!validCount(timestamp)) throw ledgerError("INVALID_MEMBERSHIP_TIME");
		// An already committed observation can only move earlier, never disappear.
		if (state?.seenMembers[key] && Date.parse(state.seenMembers[key]) <= timestamp) return Promise.resolve();
		return serialized(async () => {
			const current = await load({ preserveOverlay: true });
			const useOverlay = writeState === atomicWriteJson && batch && batch.working === state && canWriteAccountEntries(file, state);
			const curSeen = useOverlay ? (batch.stagedSeenMembers?.get(key) ?? current.seenMembers[key]) : current.seenMembers[key];
			if (curSeen && Date.parse(curSeen) <= timestamp) return;
			const iso = new Date(timestamp).toISOString();
			if (useOverlay) {
				batch.stagedSeenMembers ??= new Map();
				batch.stagedSeenMembers.set(key, iso);
				batch.dirty = true;
				batch.mutations++;
				return;
			}
			if (hasStagedOverlay()) materializeStagedAccounts();
			const mat = await load();
			if (mat.seenMembers[key] && Date.parse(mat.seenMembers[key]) <= timestamp) return;
			const next = writeState === atomicWriteJson
				? { ...mat, seenMembers: { ...mat.seenMembers } }
				: structuredClone(mat);
			next.seenMembers[key] = iso;
			await commit(next);
		}, []);
	}

	function getInviteLink(userId) {
		const key = userKey(userId);
		return serialized(async () => {
			const current = await load();
			return Object.entries(current.inviteLinks).find(([, owner]) => owner.key === key)?.[0] ?? null;
		}, []);
	}

	function saveInviteLink(userId, link) {
		const key = userKey(userId);
		if (!validInviteLink(link)) throw ledgerError("INVALID_INVITE_LINK");
		return serialized(async () => {
			const current = await load();
			if (!current.accounts[key]) throw ledgerError("TOKEN_ACCOUNT_REQUIRED");
			const existing = Object.entries(current.inviteLinks).find(([, owner]) => owner.key === key)?.[0];
			if (existing) return existing;
			if (current.inviteLinks[link]) throw ledgerError("INVITE_LINK_CONFLICT");
			const next = writeState === atomicWriteJson
				? { ...current, inviteLinks: { ...current.inviteLinks } }
				: structuredClone(current);
			next.inviteLinks[link] = { key, userId: String(userId) };
			await commit(next);
			return link;
		}, []);
	}

	function rewardInvite({ inviteeId, inviteLink, inviteeIsBot = false, joinedAt = now() }) {
		userKey(inviteeId);
		if (!validCount(joinedAt)) throw ledgerError("INVALID_MEMBERSHIP_TIME");
		// Historical group links remain readable, but only bot starts may establish new referrals.
		return serialized(async () => { await load(); return { rewarded: false }; }, []);
	}

	function ensureReferralLink(userId, { botUsername = String(process.env.TELEGRAM_BOT_USERNAME || "your_bot").trim() } = {}) {
		const key = userKey(userId);
		const id = String(userId);
		if (!validBotUsername(botUsername)) throw ledgerError("INVALID_REFERRAL_BOT");
		if (writeState === atomicWriteJson && !snapshotWriterAvailable()) throw ledgerError("TOKEN_LEDGER_WRITE_FAILED");
		// Referral ownership is immutable once committed.
		const committedToken = committedReferralTokens.get(key);
		if (committedToken && state?.referralTokens[committedToken]?.key === key)
			return Promise.resolve("https://t.me/" + botUsername + "?start=ref_" + committedToken);
		return serialized(async () => {
			const current = await load({ preserveOverlay: true });
			const useOverlay = writeState === atomicWriteJson && batch && batch.working === state && canWriteAccountEntries(file, state);
			const indexed = batch?.referralTokens.get(key) ?? committedReferralTokens.get(key);
			const existingOwner = indexed && (batch?.stagedReferralTokens?.get(indexed) ?? current.referralTokens[indexed]);
			const existing = existingOwner?.key === key ? indexed : undefined;
			if (existing) return existing;
			const { timestamp } = today();
			if (useOverlay) {
				let token;
				do { token = randomBytes(16).toString("base64url"); }
				while (Object.hasOwn(current.referralTokens, token) || batch.stagedReferralTokens?.has(token));
				if (!current.accounts[key] && !batch.stagedAccounts?.has(key)) {
					batch.stagedAccounts ??= new Map();
					batch.stagedAccounts.set(key, { grantedTokens: initialTokens, balanceTokens: initialTokens, pendingUsageTurns: 0, createdAt: new Date(timestamp).toISOString(), lifetime: emptyUsage(), daily: {} });
					batch.dirtyAccounts.add(key);
				}
				batch.stagedReferralTokens ??= new Map();
				batch.stagedReferralTokens.set(token, { key, userId: id });
				batch.dirty = true;
				batch.mutations++;
				batch.referralTokens.set(key, token);
				return token;
			}
			if (hasStagedOverlay()) materializeStagedAccounts();
			const mat = await load();
			const next = writeState === atomicWriteJson
				? { ...mat, accounts: mat.accounts[key] ? mat.accounts : { ...mat.accounts }, referralTokens: { ...mat.referralTokens } }
				: structuredClone(mat);
			next.accounts[key] ||= { grantedTokens: initialTokens, balanceTokens: initialTokens, pendingUsageTurns: 0, createdAt: new Date(timestamp).toISOString(), lifetime: emptyUsage(), daily: {} };
			let token;
			do { token = randomBytes(16).toString("base64url"); } while (Object.hasOwn(next.referralTokens, token));
			next.referralTokens[token] = { key, userId: id };
			await commit(next);
			if (batch) batch.referralTokens.set(key, token);
			else committedReferralTokens.set(key, token);
			return token;
		}, [key]).then((token) => {
			// commit() inside a batch only stages state. serialized resolves after
			// persistence, so a failed batch cannot leak a positive index entry.
			if (state?.referralTokens[token]?.key === key) committedReferralTokens.set(key, token);
			return "https://t.me/" + botUsername + "?start=ref_" + token;
		});
	}

	function ensureReferralCampaign() {
		return serialized(async () => {
			const current = await load();
			if (current.referralCampaign) return { activated: false, id: current.referralCampaign.id, startedAt: current.referralCampaign.startedAt };
			const timestamp = now();
			if (!validCount(timestamp)) throw ledgerError("INVALID_REFERRAL_TIME");
			const campaign = { version: 1, id: REFERRAL_CAMPAIGN_ID, startedAt: new Date(timestamp).toISOString(), qualifiedInvitees: {}, progress: {} };
			const next = writeState === atomicWriteJson ? { ...current, referralCampaign: campaign } : structuredClone(current);
			next.referralCampaign = campaign;
			await commit(next);
			return { activated: true, id: campaign.id, startedAt: campaign.startedAt };
		});
	}

	function captureReferralStart({ userId, referralToken, isBot = false }) {
		const key = userKey(userId);
		const id = String(userId);
		if (typeof isBot !== "boolean") throw ledgerError("INVALID_REFERRAL_USER");
		if (state?.referralStarts[key]) return Promise.resolve({ captured: false, bound: !!state.referralBindings[key] });
		return serialized(async () => {
			const current = await load({ preserveOverlay: true });
			const useOverlay = writeState === atomicWriteJson && batch && batch.working === state && canWriteAccountEntries(file, state);
			const existingStart = useOverlay ? (batch.stagedReferralStarts?.get(key) ?? current.referralStarts[key]) : current.referralStarts[key];
			const existingBinding = useOverlay ? (batch.stagedReferralBindings?.get(key) ?? current.referralBindings[key]) : current.referralBindings[key];
			if (isBot || existingStart) return { captured: false, bound: !!existingBinding };
			const startedAt = new Date(today().timestamp).toISOString();
			if (useOverlay) {
				const owner = validReferralToken(referralToken) ? (batch.stagedReferralTokens?.get(referralToken) ?? current.referralTokens[referralToken]) : undefined;
				const bound = !!owner && owner.key !== key
					&& !(batch.stagedAccounts?.has(key) || current.accounts[key])
					&& !(batch.stagedInviteRewards?.has(key) || current.inviteRewards[key])
					&& !(batch.stagedSeenMembers?.has(key) || current.seenMembers[key]);
				batch.stagedReferralStarts ??= new Map();
				batch.stagedReferralStarts.set(key, { userId: id, startedAt });
				if (bound) {
					batch.stagedReferralBindings ??= new Map();
					batch.stagedReferralBindings.set(key, { token: referralToken, inviterKey: owner.key, inviterId: owner.userId, startedAt,
						...(current.referralCampaign && Date.parse(startedAt) >= Date.parse(current.referralCampaign.startedAt) ? { campaignId: current.referralCampaign.id } : {}) });
				}
				batch.dirty = true;
				batch.mutations++;
				return { captured: true, bound };
			}
			if (hasStagedOverlay()) materializeStagedAccounts();
			const mat = await load();
			if (mat.referralStarts[key]) return { captured: false, bound: !!mat.referralBindings[key] };
			const next = writeState === atomicWriteJson
				? { ...mat, referralStarts: { ...mat.referralStarts }, referralBindings: { ...mat.referralBindings } }
				: structuredClone(mat);
			next.referralStarts[key] = { userId: id, startedAt };
			const owner = validReferralToken(referralToken) ? mat.referralTokens[referralToken] : undefined;
			const bound = !!owner && owner.key !== key && !mat.accounts[key] && !mat.inviteRewards[key] && !mat.seenMembers[key];
			if (bound) next.referralBindings[key] = { token: referralToken, inviterKey: owner.key, inviterId: owner.userId, startedAt,
				...(mat.referralCampaign && Date.parse(startedAt) >= Date.parse(mat.referralCampaign.startedAt) ? { campaignId: mat.referralCampaign.id } : {}) };
			await commit(next);
			return { captured: true, bound };
		}, []);
	}

	function verifyReferralMember(userId, { isBot = false } = {}) {
		const key = userKey(userId);
		if (typeof isBot !== "boolean") throw ledgerError("INVALID_REFERRAL_USER");
		// A completed reward or a committed first start without attribution is final.
		// An absent first start is NOT final: a queued start may still bind an inviter.
		// A committed account without a binding cannot acquire one later either:
		// captureReferralStart never binds an existing account and accounts are permanent.
		if (state?.inviteRewards[key] || state?.referralStarts[key] && !state.referralBindings[key]
			|| state?.accounts[key] && !state.referralBindings[key]) return Promise.resolve({ rewarded: false });
		return serialized(async () => {
			const current = await load({ preserveOverlay: true });
			const useOverlay = writeState === atomicWriteJson && batch && batch.working === state && canWriteAccountEntries(file, state);
			const binding = useOverlay ? (batch.stagedReferralBindings?.get(key) ?? current.referralBindings[key]) : current.referralBindings[key];
			const hasStart = useOverlay ? Boolean(batch.stagedReferralStarts?.has(key) || current.referralStarts[key]) : Boolean(current.referralStarts[key]);
			const hasReward = useOverlay ? Boolean(batch.stagedInviteRewards?.has(key) || current.inviteRewards[key]) : Boolean(current.inviteRewards[key]);
			if (isBot || !binding || !hasStart || hasReward) return { rewarded: false };
			const campaign = current.referralCampaign;
			const progress = useOverlay
				? (batch.stagedCampaignProgress?.get(binding.inviterKey) ?? campaign?.progress[binding.inviterKey])
				: campaign?.progress[binding.inviterKey];
			const needsCampaign = Boolean(campaign && binding.campaignId === campaign.id && (progress?.count ?? 0) < REFERRAL_MILESTONE_CAP);
			if (useOverlay) {
				const baseInviter = batch.stagedAccounts?.get(binding.inviterKey) ?? current.accounts[binding.inviterKey];
				const account = { ...baseInviter };
				let milestoneRewards = [];
				if (needsCampaign) {
					const count = addCount(progress?.count ?? 0, 1);
					milestoneRewards = REFERRAL_MILESTONE_TIERS.filter((tier) => tier.threshold === count).map((tier) => ({ ...tier }));
					const nextProgress = {
						count,
						awardedThresholds: [...(progress?.awardedThresholds ?? []), ...milestoneRewards.map((tier) => tier.threshold)],
						bonusTokens: addCount(progress?.bonusTokens ?? 0, milestoneRewards.reduce((total, tier) => total + tier.rewardTokens, 0)),
					};
					batch.stagedCampaignQualified ??= new Map();
					batch.stagedCampaignQualified.set(key, binding.inviterKey);
					batch.stagedCampaignProgress ??= new Map();
					batch.stagedCampaignProgress.set(binding.inviterKey, nextProgress);
				}
				const bonusRewardTokens = milestoneRewards.reduce((total, tier) => total + tier.rewardTokens, 0);
				const rewardTokens = addCount(INVITE_TOKENS, bonusRewardTokens);
				credit(account, rewardTokens);
				account.inviteRewards = addCount(account.inviteRewards ?? 0, 1);
				batch.stagedAccounts ??= new Map();
				batch.stagedAccounts.set(binding.inviterKey, account);
				batch.dirtyAccounts.add(binding.inviterKey);
				batch.stagedInviteRewards ??= new Map();
				batch.stagedInviteRewards.set(key, binding.inviterKey);
				if (!(batch.stagedSeenMembers?.has(key) || current.seenMembers[key])) {
					batch.stagedSeenMembers ??= new Map();
					batch.stagedSeenMembers.set(key, new Date(today().timestamp).toISOString());
				}
				batch.dirty = true;
				batch.mutations++;
				return { rewarded: true, inviterId: binding.inviterId, inviteeId: String(userId), boundAt: binding.startedAt, baseRewardTokens: INVITE_TOKENS, bonusRewardTokens,
					milestoneRewards, rewardTokens, account: view(account, today().date, false, binding.inviterKey) };
			}
			if (hasStagedOverlay()) materializeStagedAccounts();
			const mat = await load();
			const next = writeState === atomicWriteJson
				? { ...mat, accounts: { ...mat.accounts, [binding.inviterKey]: { ...mat.accounts[binding.inviterKey] } },
					inviteRewards: { ...mat.inviteRewards }, seenMembers: { ...mat.seenMembers } }
				: structuredClone(mat);
			const account = next.accounts[binding.inviterKey];
			let milestoneRewards = [];
			if (needsCampaign) {
				const count = addCount(progress?.count ?? 0, 1);
				milestoneRewards = REFERRAL_MILESTONE_TIERS.filter((tier) => tier.threshold === count).map((tier) => ({ ...tier }));
				next.referralCampaign = { ...campaign, qualifiedInvitees: { ...campaign.qualifiedInvitees, [key]: binding.inviterKey },
					progress: { ...campaign.progress, [binding.inviterKey]: {
						count, awardedThresholds: [...(progress?.awardedThresholds ?? []), ...milestoneRewards.map((tier) => tier.threshold)],
						bonusTokens: addCount(progress?.bonusTokens ?? 0, milestoneRewards.reduce((total, tier) => total + tier.rewardTokens, 0)),
					} } };
			}
			const bonusRewardTokens = milestoneRewards.reduce((total, tier) => total + tier.rewardTokens, 0);
			const rewardTokens = addCount(INVITE_TOKENS, bonusRewardTokens);
			credit(account, rewardTokens);
			account.inviteRewards = addCount(account.inviteRewards ?? 0, 1);
			next.inviteRewards[key] = binding.inviterKey;
			next.seenMembers[key] ||= new Date(today().timestamp).toISOString();
			await commit(next);
			return { rewarded: true, inviterId: binding.inviterId, inviteeId: String(userId), boundAt: binding.startedAt, baseRewardTokens: INVITE_TOKENS, bonusRewardTokens,
				milestoneRewards, rewardTokens, account: view(account, today().date, false, binding.inviterKey) };
		});
	}

	function usdtOrderView(order, timestamp = now()) {
		const result = structuredClone(order);
		delete result.userKey;
		delete result.eventKey;
		if (result.status === "pending" && result.expiresAt <= timestamp) result.status = "expired";
		return result;
	}

	function upgradeUsdtOrderPolicy() {
		return serialized(async () => {
			const current = await load();
			const timestamp = now();
			if (!validCount(timestamp) || !validCount(timestamp + USDT_ORDER_TTL_MS)) throw ledgerError("INVALID_USDT_TIME");
			const eligible = Object.values(current.usdt.orders).filter((order) => (order.policyVersion === undefined || order.policyVersion === 1)
				&& order.status === "pending" && order.expiresAt > timestamp && order.legacyCutoverAt === undefined);
			if (!eligible.length && current.usdt.receiver === USDT_RECEIVER) return { upgraded: false, upgradedOrders: 0 };
			const next = writeState === atomicWriteJson
				? { ...current, usdt: { ...current.usdt, orders: eligible.length ? { ...current.usdt.orders } : current.usdt.orders } }
				: structuredClone(current);
			next.usdt.receiver = USDT_RECEIVER;
			for (const order of eligible) {
				if (timestamp < order.createdAt) throw ledgerError("INVALID_USDT_TIME");
				const migrated = writeState === atomicWriteJson ? { ...order } : next.usdt.orders[order.id];
				migrated.legacyOriginalExpiresAt = order.expiresAt;
				migrated.legacyCutoverAt = timestamp;
				migrated.expiresAt = Math.min(order.expiresAt, timestamp + USDT_ORDER_TTL_MS);
				next.usdt.orders[order.id] = migrated;
			}
			await commit(next);
			return { upgraded: true, upgradedOrders: eligible.length };
		}, []);
	}

	function usdtOrderAdmission(current, key, baseUsdt, timestamp, product = undefined) {
		if (!validCount(timestamp) || timestamp === 0 || !validCount(timestamp + USDT_ORDER_TTL_MS)) throw ledgerError("INVALID_USDT_TIME");
		const orders = Object.values(current.usdt.orders);
		const userOrders = orders.filter((order) => order.userKey === key);
		const activeOrders = userOrders.filter((order) => order.status === "pending" && order.expiresAt > timestamp);
		const existing = activeOrders.find((order) => order.baseUsdt === baseUsdt && (order.product ?? undefined) === product && BigInt(order.amountMicros) % 1000n === 0n
			&& usdtOrderReceiver(order) === USDT_RECEIVER);
		if (existing) return { existing };
		if (activeOrders.length >= USDT_MAX_ACTIVE_ORDERS) throw Object.assign(ledgerError("USDT_TOO_MANY_ACTIVE_ORDERS"), {
			maxOrders: USDT_MAX_ACTIVE_ORDERS, availableOrders: activeOrders.slice(0, USDT_MAX_ACTIVE_ORDERS).map((order) => usdtOrderView(order, timestamp)),
		});
		if (userOrders.filter((order) => order.createdAt > timestamp - 60 * 60 * 1000).length >= 10) throw ledgerError("USDT_ORDER_RATE_LIMITED");
		const USDT_CROSS_OWNER_COOLDOWN_MS = 24 * 60 * 60 * 1000;
		const occupied = new Set();
		for (const order of orders) {
			if (order.baseUsdt !== baseUsdt) continue;
			const active = order.status === "pending" && order.expiresAt > timestamp;
			const otherOwner = usdtOrderReceiver(order) === USDT_RECEIVER && order.userKey !== key
				&& (usdtPaymentWindowEnd(order) + USDT_CROSS_OWNER_COOLDOWN_MS > timestamp || (order.policyVersion ?? 1) < 4);
			if (active || otherOwner) occupied.add(order.amountMicros);
		}
		let slot = 1;
		const slotAmount = (slot) => String(BigInt(baseUsdt) * 1000000n + BigInt(slot) * BigInt(USDT_AMOUNT_STEP_MICROS));
		while (slot <= USDT_MAX_MILLI_OFFSET && occupied.has(slotAmount(slot))) slot++;
		if (slot > USDT_MAX_MILLI_OFFSET) throw ledgerError("USDT_AMOUNT_SPACE_EXHAUSTED");
		const amountMicros = slotAmount(slot);
		const history = usdtAmountHistory(orders.filter((order) => order.amountMicros === amountMicros));
		const previous = history.at(-1);
		const releaseOrderIds = [];
		if (previous) {
			const settledEvent = previous.eventKey && current.usdt.processed[previous.eventKey]?.event;
			if (previous.createdAt > timestamp || previous.settledAt > timestamp) throw ledgerError("INVALID_USDT_TIME");
			if (usdtPaymentWindowEnd(previous) > timestamp) {
				if (!["paid", "review"].includes(previous.status) || settledEvent && settledEvent.blockTimestamp >= timestamp) throw ledgerError("INVALID_USDT_TIME");
				releaseOrderIds.push(previous.id);
			}
		}
		return { sequence: Math.max(current.usdt.milliSequence[String(baseUsdt)] ?? 0, slot), amountMicros, releaseOrderIds,
			previous, amountPreviousOrderId: previous?.id ?? null,
			amountPreviousWindowEndAt: previous ? Math.min(usdtPaymentWindowEnd(previous), timestamp) : null };
	}

	// Check cheap durable limits before the topup service spends an external RPC.
	// Creation still repeats this check in its serialized commit to prevent races.
	function normalizeOrderProduct(baseUsdt, product) {
		if (product === undefined || product === null || product === "") return undefined;
		if (product === "unlimited_code" && baseUsdt === USDT_UNLIMITED_BASE) return "unlimited_code";
		throw ledgerError("INVALID_USDT_TIER");
	}

	function checkUsdtOrderAdmission(userId, baseUsdt, { product } = {}) {
		const key = userKey(userId);
		const normalizedProduct = normalizeOrderProduct(baseUsdt, product);
		if (!normalizedProduct && !USDT_TIERS.some((item) => item.baseUsdt === baseUsdt)) throw ledgerError("INVALID_USDT_TIER");
		return serialized(async () => {
			const timestamp = now();
			const { existing } = usdtOrderAdmission(await load(), key, baseUsdt, timestamp, normalizedProduct);
			return existing ? { ...usdtOrderView(existing, timestamp), reused: true } : null;
		}, []);
	}

	function createUsdtOrder(userId, baseUsdt, { head, product } = {}) {
		const key = userKey(userId);
		const id = String(userId);
		const normalizedProduct = normalizeOrderProduct(baseUsdt, product);
		const tier = normalizedProduct ? { baseUsdt, tokens: 0 } : USDT_TIERS.find((item) => item.baseUsdt === baseUsdt);
		if (!tier) throw ledgerError("INVALID_USDT_TIER");
		if (!validHead(head)) throw ledgerError("INVALID_USDT_HEAD");
		const confirmedHead = { blockNumber: head.blockNumber, blockTimestamp: head.blockTimestamp };
		return serialized(async () => {
			const current = await load();
			const { timestamp } = today();
			const { existing, sequence, amountMicros, releaseOrderIds = [], previous, amountPreviousOrderId, amountPreviousWindowEndAt } = usdtOrderAdmission(current, key, baseUsdt, timestamp, normalizedProduct);
			if (existing) return { ...usdtOrderView(existing, timestamp), reused: true };
			// A reused amount must start from a fresh confirmed-chain checkpoint,
			// never from an endpoint behind its predecessor or observed scan head.
			for (const anchor of [previous?.head, previous?.eventKey && current.usdt.processed[previous.eventKey]?.event,
				current.usdt.cursor, current.usdt.reconcileCursor].filter(Boolean)) {
				if (confirmedHead.blockNumber < anchor.blockNumber || confirmedHead.blockTimestamp < anchor.blockTimestamp) throw ledgerError("INVALID_USDT_HEAD");
			}
			// An order changes only its own account (when first created) and a few
			// payment records. Preserve unrelated account/history snapshots so the
			// built-in writer can persist a small delta instead of cloning every user.
			// Custom writers retain their established fully isolated input contract.
			const next = writeState === atomicWriteJson
				? { ...current, accounts: current.accounts[key] ? current.accounts : { ...current.accounts },
					usdt: { ...current.usdt, amountSequence: { ...current.usdt.amountSequence },
						milliSequence: { ...current.usdt.milliSequence },
						orders: { ...current.usdt.orders } } }
				: structuredClone(current);
			next.accounts[key] ||= { grantedTokens: initialTokens, balanceTokens: initialTokens, pendingUsageTurns: 0,
				createdAt: new Date(timestamp).toISOString(), lifetime: emptyUsage(), daily: {} };
			const orderId = randomUUID();
			const order = { id: orderId, userId: id, userKey: key, baseUsdt, tokens: normalizedProduct === "unlimited_code" ? 0 : tier.tokens, ...(normalizedProduct ? { product: normalizedProduct } : {}), policyVersion: 4, precision: 3,
				receiver: USDT_RECEIVER,
				amountPreviousOrderId, amountPreviousWindowEndAt,
				amountMicros, head: confirmedHead,
				createdAt: timestamp, expiresAt: timestamp + USDT_ORDER_TTL_MS, status: "pending" };
			next.usdt.receiver = USDT_RECEIVER;
			if (!Object.hasOwn(next.usdt.amountSequence, String(baseUsdt))) next.usdt.amountSequence[String(baseUsdt)] = 0;
			next.usdt.milliSequence[String(baseUsdt)] = sequence;
			for (const releasedId of releaseOrderIds) next.usdt.orders[releasedId] = {
				...next.usdt.orders[releasedId], amountReleasedAt: timestamp,
			};
			next.usdt.orders[orderId] = order;
			await commit(next);
			return { ...usdtOrderView(order, timestamp), reused: false };
		}, [key]);
	}

	function getUsdtOrder(userId, orderId) {
		const key = userKey(userId);
		if (!validOrderId(orderId)) throw ledgerError("INVALID_USDT_ORDER_ID");
		return serialized(async () => {
			const current = await load();
			const order = current.usdt.orders[orderId];
			return order?.userKey === key ? usdtOrderView(order) : null;
		}, []);
	}

	function readOwnedUsdtOrders(key, project) {
		return serialized(async () => {
			const current = await load();
			const timestamp = now();
			const owned = Object.values(current.usdt.orders).filter(order => order.userKey === key);
			return project(owned, timestamp);
		}, []);
	}

	function latestUsdtOrders(owned, timestamp, limit) {
		return owned.sort((left, right) => right.createdAt - left.createdAt || right.id.localeCompare(left.id)).slice(0, limit)
			.map(order => usdtOrderView(order, timestamp));
	}

	function activeUsdtOrders(owned, timestamp) {
		return owned.filter(order => order.status === "pending" && order.expiresAt > timestamp)
			.sort((left, right) => left.createdAt - right.createdAt || left.id.localeCompare(right.id)).slice(0, USDT_MAX_ACTIVE_ORDERS)
			.map(order => usdtOrderView(order, timestamp));
	}

	function getLatestUsdtOrders(userId, { limit = 5 } = {}) {
		const key = userKey(userId);
		if (!Number.isInteger(limit) || limit < 1 || limit > 20) throw ledgerError("INVALID_USDT_LIMIT");
		return readOwnedUsdtOrders(key, (owned, timestamp) => latestUsdtOrders(owned, timestamp, limit));
	}

	function getActiveUsdtOrders(userId) {
		return readOwnedUsdtOrders(userKey(userId), activeUsdtOrders);
	}

	function getUsdtOrderHistory(userId) {
		return readOwnedUsdtOrders(userKey(userId), (owned, timestamp) => ({
			active: activeUsdtOrders(owned, timestamp),
			recent: latestUsdtOrders(owned, timestamp, 5),
		}));
	}

	function cancelUsdtOrder(userId, orderId) {
		const key = userKey(userId);
		if (!validOrderId(orderId)) throw ledgerError("INVALID_USDT_ORDER_ID");
		return serialized(async () => {
			const current = await load();
			const order = current.usdt.orders[orderId];
			if (!order) throw ledgerError("USDT_ORDER_NOT_FOUND");
			if (order.userKey !== key) throw ledgerError("USDT_ORDER_FORBIDDEN");
			if (order.status !== "pending") return { cancelled: false, reason: order.status === "cancelled" ? "already_cancelled" : "already_settled", order: usdtOrderView(order) };
			const cancelledAt = now();
			if (!validCount(cancelledAt) || cancelledAt < order.createdAt) throw ledgerError("INVALID_USDT_TIME");
			const next = writeState === atomicWriteJson
				? { ...current, usdt: { ...current.usdt, orders: { ...current.usdt.orders, [orderId]: { ...order } } } }
				: structuredClone(current);
			next.usdt.orders[orderId].status = "cancelled";
			next.usdt.orders[orderId].cancelledAt = cancelledAt;
			await commit(next);
			return { cancelled: true, order: usdtOrderView(next.usdt.orders[orderId], cancelledAt) };
		}, []);
	}

	// Internal worker API: only call this with receipt-verified, confirmed SUCCESS transfer logs.
	// User input, screenshots, transaction-list metadata and HTTP callbacks cannot authorize a credit.
	function applyUsdtTransfer(event) {
		if (!validTransfer(event)) throw ledgerError("INVALID_USDT_TRANSFER");
		const verified = transferSnapshot(event);
		const eventKey = transferKey(verified);
		return serialized(async () => {
			const current = await load();
			const previous = current.usdt.processed[eventKey];
			if (previous) {
				if (JSON.stringify(previous.event) !== JSON.stringify(verified)) throw ledgerError("USDT_EVENT_CONFLICT");
				const previousOrder = previous.orderId ? current.usdt.orders[previous.orderId] : undefined;
				return { applied: false, duplicate: true, status: previous.status, reason: previous.reason,
					orderId: previous.orderId, userId: previousOrder?.userId, tokens: previousOrder?.tokens };
			}
			// A verified receipt only changes its event, selected order/notice and
			// possibly one balance. Preserve unrelated durable entry identities.
			const next = writeState === atomicWriteJson
				? { ...current, usdt: { ...current.usdt, processed: { ...current.usdt.processed } } }
				: structuredClone(current);
			const sameAmount = usdtAmountHistory(Object.values(next.usdt.orders).filter((item) => item.amountMicros === verified.amountMicros))
				.filter((item) => usdtOrderReceiver(item) === verified.to);
			const windowMatches = sameAmount.filter((item) => verified.blockTimestamp >= item.createdAt
				&& verified.blockTimestamp < usdtPaymentWindowEnd(item));
			// Reused amounts can have different owners. The receipt's chain time,
			// not indexing/callback time or iteration order, selects the old lease.
			const ambiguous = windowMatches.length > 1;
			const order = windowMatches.length === 1 ? windowMatches[0]
				: sameAmount.findLast((item) => item.createdAt <= verified.blockTimestamp) ?? sameAmount[0];
			const processedAt = now();
			if (!validCount(processedAt)) throw ledgerError("INVALID_USDT_TIME");
			let status = "unmatched";
			let reason = "unknown_amount";
			let transitionOrder = false;
			if (order) {
				status = "review";
				if (ambiguous) reason = "ambiguous_order";
				else if (verified.blockNumber <= order.head.blockNumber || verified.blockTimestamp < order.head.blockTimestamp
					|| verified.blockTimestamp < order.createdAt) reason = "before_order";
				else if (order.status === "paid") reason = "order_already_paid";
				else if (order.status === "review") reason = "order_already_review";
				else if (order.cancelledAt !== undefined && verified.blockTimestamp >= order.cancelledAt) { reason = "cancelled_order"; transitionOrder = true; }
				else if (verified.blockTimestamp >= order.expiresAt) { reason = "expired_order"; transitionOrder = true; }
				else if (order.product === "unlimited_code") {
					status = "paid";
					reason = undefined;
					transitionOrder = true;
				} else {
					if (writeState === atomicWriteJson) next.accounts = { ...current.accounts, [order.userKey]: { ...current.accounts[order.userKey] } };
					try { credit(next.accounts[order.userKey], order.tokens); status = "paid"; reason = undefined; }
					catch (error) {
						if (error.code !== "TOKEN_COUNT_OVERFLOW") throw error;
						// Preserve the incoming payment for manual review instead of losing it or wrapping a balance.
						if (writeState === atomicWriteJson) next.accounts = current.accounts;
						else next.accounts[order.userKey] = structuredClone(current.accounts[order.userKey]);
						reason = "token_overflow";
					}
					transitionOrder = true;
				}
			}
			next.usdt.processed[eventKey] = { event: verified, orderId: order?.id ?? null, status, processedAt, ...(reason ? { reason } : {}) };
			if (transitionOrder) {
				const settledOrder = writeState === atomicWriteJson ? { ...order } : order;
				if (writeState === atomicWriteJson) {
					next.usdt.orders = { ...current.usdt.orders, [order.id]: settledOrder };
					next.usdt.notifications = { ...current.usdt.notifications };
				}
				settledOrder.status = status;
				settledOrder.eventKey = eventKey;
				settledOrder.settledAt = processedAt;
				if (reason) settledOrder.reason = reason;
				next.usdt.notifications[order.id] = { orderId: order.id, userId: order.userId, tokens: order.tokens,
					...(order.product ? { product: order.product } : {}),
					status, txid: verified.txid, amountMicros: verified.amountMicros, ...(reason ? { reason } : {}), notifiedAt: null, attempts: 0, retryAt: 0 };
			}
			await commit(next);
			return { applied: status === "paid", duplicate: false, status, reason, orderId: order?.id ?? null,
				userId: order?.userId, tokens: order?.tokens };
		});
	}

	function getUsdtScanState() {
		return serialized(async () => {
			const current = await load();
			const sorted = Object.values(current.usdt.orders).sort((left, right) => left.head.blockTimestamp - right.head.blockTimestamp
				|| left.head.blockNumber - right.head.blockNumber);
			const firstOrder = sorted[0];
			// Expired and cancelled unpaid orders remain eligible for delayed chain indexing/backfill.
			const firstPending = sorted.find((order) => ["pending", "cancelled"].includes(order.status));
			return { cursor: structuredClone(current.usdt.cursor), reconcileCursor: structuredClone(current.usdt.reconcileCursor),
				receivers: [...new Set([USDT_RECEIVER, ...sorted.map(usdtOrderReceiver)])],
				earliestOrderHead: firstOrder ? structuredClone(firstOrder.head) : null,
				earliestPendingOrderHead: firstPending ? structuredClone(firstPending.head) : null };
		}, []);
	}

	function advanceUsdtScanCursor(expected, nextCursor, { kind = "forward" } = {}) {
		if (!["forward", "reconcile"].includes(kind) || expected !== null && !validHead(expected)
			|| (nextCursor === null ? kind !== "reconcile" : !validHead(nextCursor))) throw ledgerError("INVALID_USDT_CURSOR");
		const cursorField = kind === "reconcile" ? "reconcileCursor" : "cursor";
		const expectation = expected === null ? null : { blockNumber: expected.blockNumber, blockTimestamp: expected.blockTimestamp };
		const proposed = nextCursor === null ? null : { blockNumber: nextCursor.blockNumber, blockTimestamp: nextCursor.blockTimestamp };
		return serialized(async () => {
			const current = await load({ preserveOverlay: true });
			const useOverlay = writeState === atomicWriteJson && batch && batch.working === state && canWriteAccountEntries(file, state);
			const existingCursor = useOverlay && batch.stagedUsdtCursors?.has(cursorField)
				? batch.stagedUsdtCursors.get(cursorField)
				: current.usdt[cursorField];
			if (!sameHead(existingCursor, expectation)) return { advanced: false, cursor: structuredClone(existingCursor) };
			if (expectation && proposed && (proposed.blockNumber < expectation.blockNumber || proposed.blockTimestamp < expectation.blockTimestamp)) throw ledgerError("USDT_CURSOR_REGRESSION");
			if (sameHead(expectation, proposed)) return { advanced: false, cursor: structuredClone(existingCursor) };
			if (useOverlay) {
				batch.stagedUsdtCursors ??= new Map();
				batch.stagedUsdtCursors.set(cursorField, proposed);
				batch.dirty = true;
				batch.mutations++;
				return { advanced: true, cursor: structuredClone(proposed) };
			}
			if (hasStagedOverlay()) materializeStagedAccounts();
			const mat = await load();
			if (!sameHead(mat.usdt[cursorField], expectation)) return { advanced: false, cursor: structuredClone(mat.usdt[cursorField]) };
			const next = writeState === atomicWriteJson
				? { ...mat, usdt: { ...mat.usdt } }
				: structuredClone(mat);
			next.usdt[cursorField] = proposed;
			await commit(next);
			return { advanced: true, cursor: structuredClone(proposed) };
		}, []);
	}

	function listUsdtNotifications({ limit = 20 } = {}) {
		if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw ledgerError("INVALID_USDT_LIMIT");
		return serialized(async () => {
			const current = await load();
			const timestamp = now();
			return Object.values(current.usdt.notifications).filter((item) => item.notifiedAt === null && item.retryAt <= timestamp)
				.sort((left, right) => left.retryAt - right.retryAt || current.usdt.orders[left.orderId].createdAt - current.usdt.orders[right.orderId].createdAt
					|| left.orderId.localeCompare(right.orderId)).slice(0, limit).map((item) => structuredClone(item));
		}, []);
	}

	function deferUsdtNotification(orderId, { retryAfterMs = 25000 } = {}) {
		if (!validOrderId(orderId)) throw ledgerError("INVALID_USDT_ORDER_ID");
		if (!validCount(retryAfterMs) || retryAfterMs > 7 * 24 * 60 * 60 * 1000) throw ledgerError("INVALID_USDT_RETRY_DELAY");
		return serialized(async () => {
			const current = await load();
			const notification = current.usdt.notifications[orderId];
			if (!notification) throw ledgerError("USDT_NOTIFICATION_NOT_FOUND");
			if (notification.notifiedAt !== null) return { deferred: false };
			const retryAt = now() + retryAfterMs;
			if (!validCount(retryAt)) throw ledgerError("INVALID_USDT_TIME");
			const next = writeState === atomicWriteJson
				? { ...current, usdt: { ...current.usdt, notifications: {
					...current.usdt.notifications, [orderId]: { ...notification },
				} } }
				: structuredClone(current);
			next.usdt.notifications[orderId].attempts = addCount(notification.attempts, 1);
			next.usdt.notifications[orderId].retryAt = retryAt;
			await commit(next);
			return { deferred: true, attempts: next.usdt.notifications[orderId].attempts, retryAt };
		}, []);
	}

	function markUsdtNotified(orderId) {
		if (!validOrderId(orderId)) throw ledgerError("INVALID_USDT_ORDER_ID");
		return serialized(async () => {
			const current = await load();
			const notification = current.usdt.notifications[orderId];
			if (!notification) throw ledgerError("USDT_NOTIFICATION_NOT_FOUND");
			if (notification.notifiedAt !== null) return { marked: false };
			const next = writeState === atomicWriteJson
				? { ...current, usdt: { ...current.usdt, notifications: {
					...current.usdt.notifications, [orderId]: { ...notification },
				} } }
				: structuredClone(current);
			const notifiedAt = now();
			if (!validCount(notifiedAt) || notifiedAt < current.usdt.orders[orderId].settledAt) throw ledgerError("INVALID_USDT_TIME");
			next.usdt.notifications[orderId].notifiedAt = notifiedAt;
			await commit(next);
			return { marked: true };
		}, []);
	}

	function copyOkpay(current, maps, accountKey) {
		if (writeState !== atomicWriteJson) return structuredClone(current);
		const next = { ...current, okpay: { ...current.okpay } };
		for (const map of maps) next.okpay[map] = { ...current.okpay[map] };
		if (accountKey !== undefined) {
			next.accounts = { ...current.accounts };
			if (current.accounts[accountKey]) next.accounts[accountKey] = { ...current.accounts[accountKey] };
		}
		return next;
	}

	function reserveOkpayOrder(userId, baseUsdt, { merchantId, product } = {}) {
		const key = userKey(userId), id = String(userId);
		const normalizedProduct = product === undefined || product === null || product === ""
			? undefined
			: product === "unlimited_code" && baseUsdt === USDT_UNLIMITED_BASE ? "unlimited_code" : null;
		if (normalizedProduct === null) throw ledgerError("INVALID_OKPAY_TIER");
		const tier = normalizedProduct ? { baseUsdt, tokens: 0 } : USDT_TIERS.find(item => item.baseUsdt === baseUsdt);
		if (!tier) throw ledgerError("INVALID_OKPAY_TIER");
		if (!validOkpayIdentifier(merchantId)) throw ledgerError("INVALID_OKPAY_MERCHANT");
		return serialized(async () => {
			const current = await load(), timestamp = now();
			if (!validCount(timestamp) || timestamp === 0 || !validCount(timestamp + USDT_ORDER_TTL_MS)) throw ledgerError("INVALID_OKPAY_TIME");
			const userOkpayOrders = Object.values(current.okpay.orders).filter(order => order.userKey === key);
			const active = userOkpayOrders.filter(order => ["creating", "pending"].includes(order.status) && order.expiresAt > timestamp);
			const existing = active.find(order => order.baseUsdt === baseUsdt && (order.product ?? undefined) === normalizedProduct && order.merchantId === merchantId);
			if (existing) return { ...okpayOrderView(existing, timestamp), reused: true };
			if (active.length >= USDT_MAX_ACTIVE_ORDERS) throw ledgerError("OKPAY_TOO_MANY_ORDERS");
			if (userOkpayOrders.filter(order => order.createdAt > timestamp - 60 * 60 * 1000).length >= 10) throw ledgerError("OKPAY_ORDER_RATE_LIMITED");
			const next = copyOkpay(current, ["orders"], current.accounts[key] ? undefined : key);
			next.accounts[key] ||= { grantedTokens: initialTokens, balanceTokens: initialTokens, pendingUsageTurns: 0,
				createdAt: new Date(timestamp).toISOString(), lifetime: emptyUsage(), daily: {} };
			const order = { id: randomUUID(), userId: id, userKey: key, baseUsdt, tokens: normalizedProduct === "unlimited_code" ? 0 : tier.tokens, ...(normalizedProduct ? { product: normalizedProduct } : {}), merchantId,
				currency: "USDT", amountMicros: String(BigInt(baseUsdt) * 1000000n), createdAt: timestamp,
				expiresAt: timestamp + USDT_ORDER_TTL_MS, status: "creating" };
			next.okpay.orders[order.id] = order;
			await commit(next);
			return { ...okpayOrderView(order, timestamp), reused: false };
		}, [key]);
	}

	function attachOkpayOrder(orderId, { providerOrderId, payUrl } = {}) {
		if (!validOrderId(orderId)) throw ledgerError("INVALID_OKPAY_ORDER_ID");
		if (!validOkpayIdentifier(providerOrderId) || !isOkpayCheckout(payUrl)) throw ledgerError("INVALID_OKPAY_PROVIDER_ORDER");
		return serialized(async () => {
			const current = await load(), order = current.okpay.orders[orderId];
			if (!order) throw ledgerError("OKPAY_ORDER_NOT_FOUND");
			if (order.providerOrderId !== undefined && order.providerOrderId !== providerOrderId
				|| order.payUrl !== undefined && order.payUrl !== payUrl
				|| Object.values(current.okpay.orders).some(other => other.id !== orderId
					&& other.merchantId === order.merchantId && other.providerOrderId === providerOrderId)) throw ledgerError("OKPAY_ORDER_CONFLICT");
			if (order.providerOrderId === providerOrderId && order.payUrl === payUrl) return okpayOrderView(order, now());
			const next = copyOkpay(current, ["orders"]);
			next.okpay.orders[orderId] = { ...order, providerOrderId, payUrl, status: order.status === "creating" ? "pending" : order.status };
			await commit(next);
			return okpayOrderView(next.okpay.orders[orderId], now());
		}, []);
	}

	function getOkpayOrder(userId, orderId) {
		const key = userKey(userId);
		if (!validOrderId(orderId)) throw ledgerError("INVALID_OKPAY_ORDER_ID");
		return serialized(async () => {
			const order = (await load()).okpay.orders[orderId];
			return order?.userKey === key ? okpayOrderView(order, now()) : null;
		}, []);
	}

	// Internal service lookup for authenticated provider callbacks. Telegram
	// routes must retain the owner-scoped getOkpayOrder method above.
	function getOkpayOrderForCallback(orderId) {
		if (!validOrderId(orderId)) throw ledgerError("INVALID_OKPAY_ORDER_ID");
		return serialized(async () => {
			const order = (await load()).okpay.orders[orderId];
			return order ? okpayOrderView(order, now()) : null;
		}, []);
	}

	function getLatestOkpayOrders(userId, { limit = 5 } = {}) {
		const key = userKey(userId);
		if (!Number.isInteger(limit) || limit < 1 || limit > 20) throw ledgerError("INVALID_OKPAY_LIMIT");
		return serialized(async () => Object.values((await load()).okpay.orders).filter(order => order.userKey === key)
			.sort((a, b) => b.createdAt - a.createdAt || b.id.localeCompare(a.id)).slice(0, limit).map(order => okpayOrderView(order, now())), []);
	}

	// Time windows are [createdAfter, createdBefore): inclusive lower bound,
	// exclusive upper bound. This lets foreground and older reconciliation
	// cursors partition the order history without missing a boundary order.
	function listPendingOkpayOrders({ limit = 100, afterId = null, createdAfter = null, createdBefore = null, merchantId = null } = {}) {
		if (!Number.isInteger(limit) || limit < 1 || limit > 1000 || afterId !== null && !validOrderId(afterId)
			|| createdAfter !== null && !validCount(createdAfter) || createdBefore !== null && !validCount(createdBefore)
			|| createdAfter !== null && createdBefore !== null && createdAfter > createdBefore
			|| merchantId !== null && (typeof merchantId !== "string" || !/^\d{1,20}$/.test(merchantId))) throw ledgerError("INVALID_OKPAY_LIMIT");
		return serialized(async () => Object.values((await load()).okpay.orders)
			.filter(order => ["creating", "pending"].includes(order.status) && (afterId === null || order.id > afterId)
				&& (merchantId === null || order.merchantId === merchantId)
				&& (createdAfter === null || order.createdAt >= createdAfter) && (createdBefore === null || order.createdAt < createdBefore))
			.sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0).slice(0, limit).map(order => okpayOrderView(order, now())), []);
	}

	// Internal API: the service supplies only signature-verified, independently
	// queried final paid events. Public callback parameters alone cannot credit.
	function applyOkpayPayment(event) {
		if (!validOkpayEvent(event)) throw ledgerError("INVALID_OKPAY_PAYMENT");
		const verified = okpayEventSnapshot(event), eventKey = okpayEventKey(verified);
		return serialized(async () => {
			const current = await load(), order = current.okpay.orders[verified.orderId];
			const previous = current.okpay.processed[eventKey];
			if (previous) {
				// checkDeposit has no payment timestamp. Its adapter uses the trusted
				// query time as paidAt; preserve the first value but do not treat a
				// later verification of identical payment facts as a different event.
				if (["orderId", "merchantId", "providerOrderId", "transactionId", "currency", "amountMicros"]
					.some(key => previous.event[key] !== verified[key])) throw ledgerError("OKPAY_EVENT_CONFLICT");
				return { applied: false, duplicate: true, status: previous.status, reason: previous.reason,
					orderId: order.id, userId: order.userId, tokens: order.tokens };
			}
			if (!order) throw ledgerError("OKPAY_ORDER_NOT_FOUND");
			if (order.merchantId !== verified.merchantId || order.currency !== verified.currency || order.amountMicros !== verified.amountMicros
				|| verified.paidAt < order.createdAt || order.providerOrderId !== undefined && order.providerOrderId !== verified.providerOrderId) throw ledgerError("OKPAY_PAYMENT_MISMATCH");
			if (["paid", "review"].includes(order.status)) throw ledgerError("OKPAY_ORDER_ALREADY_SETTLED");
			if (Object.values(current.okpay.orders).some(other => other.id !== order.id && other.merchantId === verified.merchantId
				&& other.providerOrderId === verified.providerOrderId)) throw ledgerError("OKPAY_ORDER_CONFLICT");
			const processedAt = now();
			if (!validCount(processedAt) || processedAt < order.createdAt) throw ledgerError("INVALID_OKPAY_TIME");
			const next = copyOkpay(current, ["orders", "processed", "notifications"], order.userKey);
			let status = "paid", reason;
			if (order.product !== "unlimited_code") {
				try { credit(next.accounts[order.userKey], order.tokens); }
				catch (error) {
					if (error.code !== "TOKEN_COUNT_OVERFLOW") throw error;
					next.accounts[order.userKey] = writeState === atomicWriteJson ? { ...current.accounts[order.userKey] } : structuredClone(current.accounts[order.userKey]);
					status = "review"; reason = "token_overflow";
				}
			}
			next.okpay.orders[order.id] = { ...order, providerOrderId: verified.providerOrderId, status,
				eventKey, paidAt: verified.paidAt, settledAt: processedAt, ...(reason ? { reason } : {}) };
			next.okpay.processed[eventKey] = { event: verified, status, processedAt, ...(reason ? { reason } : {}) };
			next.okpay.notifications[order.id] = { orderId: order.id, userId: order.userId, tokens: order.tokens,
				...(order.product ? { product: order.product } : {}), status,
				currency: order.currency, amountMicros: order.amountMicros, providerOrderId: verified.providerOrderId,
				transactionId: verified.transactionId, ...(reason ? { reason } : {}), notifiedAt: null, attempts: 0, retryAt: 0 };
			await commit(next);
			return { applied: status === "paid", duplicate: false, status, reason, orderId: order.id, userId: order.userId, tokens: order.tokens };
		});
	}

	function listOkpayNotifications({ limit = 5 } = {}) {
		if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw ledgerError("INVALID_OKPAY_LIMIT");
		return serialized(async () => Object.values((await load()).okpay.notifications)
			.filter(item => item.notifiedAt === null && item.retryAt <= now())
			.sort((a, b) => a.retryAt - b.retryAt || a.orderId.localeCompare(b.orderId)).slice(0, limit).map(item => ({ ...item })), []);
	}

	function markOkpayNotified(orderId) {
		if (!validOrderId(orderId)) throw ledgerError("INVALID_OKPAY_ORDER_ID");
		return serialized(async () => {
			const current = await load(), notice = current.okpay.notifications[orderId];
			if (!notice) throw ledgerError("OKPAY_NOTIFICATION_NOT_FOUND");
			if (notice.notifiedAt !== null) return { marked: false };
			const notifiedAt = now();
			if (!validCount(notifiedAt) || notifiedAt < current.okpay.orders[orderId].settledAt) throw ledgerError("INVALID_OKPAY_TIME");
			const next = copyOkpay(current, ["notifications"]);
			next.okpay.notifications[orderId] = { ...notice, notifiedAt };
			await commit(next);
			return { marked: true };
		}, []);
	}

	function deferOkpayNotification(orderId, { retryAfterMs = 25000 } = {}) {
		if (!validOrderId(orderId)) throw ledgerError("INVALID_OKPAY_ORDER_ID");
		if (!validCount(retryAfterMs) || retryAfterMs > 7 * 24 * 60 * 60 * 1000) throw ledgerError("INVALID_OKPAY_RETRY_DELAY");
		return serialized(async () => {
			const current = await load(), notice = current.okpay.notifications[orderId];
			if (!notice) throw ledgerError("OKPAY_NOTIFICATION_NOT_FOUND");
			if (notice.notifiedAt !== null) return { deferred: false };
			const retryAt = now() + retryAfterMs;
			if (!validCount(retryAt)) throw ledgerError("INVALID_OKPAY_TIME");
			const next = copyOkpay(current, ["notifications"]), attempts = addCount(notice.attempts, 1);
			next.okpay.notifications[orderId] = { ...notice, attempts, retryAt };
			await commit(next);
			return { deferred: true, attempts, retryAt };
		}, []);
	}

	return { ensureAccount, ensurePanelAccount, getAccount, getAccountBalances, recordUsage, adminAdjustTokens, issueRmbCode, redeemRmbCode, retireRmbCodes, listKnownUserIds, claimDaily, membershipEffectsComplete, markMember, getInviteLink, saveInviteLink, rewardInvite, ensureReferralLink, ensureReferralCampaign, captureReferralStart, verifyReferralMember,
		upgradeUsdtOrderPolicy, checkUsdtOrderAdmission, createUsdtOrder, getUsdtOrder, getLatestUsdtOrders, getActiveUsdtOrders, getUsdtOrderHistory, cancelUsdtOrder, applyUsdtTransfer, getUsdtScanState, advanceUsdtScanCursor, listUsdtNotifications, markUsdtNotified, deferUsdtNotification,
		reserveOkpayOrder, attachOkpayOrder, getOkpayOrder, getOkpayOrderForCallback, getLatestOkpayOrders, listPendingOkpayOrders, applyOkpayPayment,
		listOkpayNotifications, markOkpayNotified, deferOkpayNotification, flush: () => tail };
}
