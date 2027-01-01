import { parentPort, workerData } from "node:worker_threads";
import { createTokenLedger } from "./token-ledger.js";
import { installSharedAvailabilityGate, snapshotWriterAvailable } from "./ledger-worker-writer.js";

const METHODS = new Set([
	"ensureAccount", "ensurePanelAccount", "getAccount", "getAccountBalances", "recordUsage", "adminAdjustTokens",
	"issueRmbCode", "redeemRmbCode", "retireRmbCodes", "listKnownUserIds", "claimDaily", "membershipEffectsComplete", "markMember",
	"getInviteLink", "saveInviteLink", "rewardInvite", "ensureReferralLink",
	"ensureReferralCampaign", "captureReferralStart", "verifyReferralMember",
	"upgradeUsdtOrderPolicy", "checkUsdtOrderAdmission", "createUsdtOrder",
	"getUsdtOrder", "getLatestUsdtOrders", "getActiveUsdtOrders", "getUsdtOrderHistory", "cancelUsdtOrder",
	"applyUsdtTransfer", "getUsdtScanState", "advanceUsdtScanCursor",
	"listUsdtNotifications", "markUsdtNotified", "deferUsdtNotification", "flush",
	"reserveOkpayOrder", "attachOkpayOrder", "getOkpayOrder", "getLatestOkpayOrders", "listPendingOkpayOrders",
	"applyOkpayPayment", "listOkpayNotifications", "markOkpayNotified", "deferOkpayNotification",
	"getOkpayOrderForCallback",
]);

if (workerData.gate) installSharedAvailabilityGate(workerData.gate);
const { gate, ...ledgerOptions } = workerData;
const ledger = createTokenLedger({ ...ledgerOptions, onBatchTiming: (value) => parentPort.postMessage({ type: "timing", value }) });
const decoder = new TextDecoder();
let fatalSent = false;
let nextCallbackId = 0;
const asyncCallbacks = new Map();

function sendFatal(error) {
	if (fatalSent) return;
	fatalSent = true;
	if (gate) {
		const availability = new Int32Array(gate, 0, 1);
		Atomics.store(availability, 0, 0);
		Atomics.notify(availability, 0);
	}
	parentPort.postMessage({ type: "fatal", error: { code: "TOKEN_LEDGER_WORKER_UNAVAILABLE",
		message: typeof error?.message === "string" ? error.message : "Ledger persistence unavailable" } });
}

function callbackToParent(id, name, isAsync) {
	if (isAsync) return new Promise((resolve, reject) => {
		const callbackId = ++nextCallbackId;
		const timeout = setTimeout(() => {
			asyncCallbacks.delete(callbackId);
			const error = new Error("TOKEN_LEDGER_WORKER_CALLBACK_TIMEOUT");
			error.code = "TOKEN_LEDGER_WORKER_CALLBACK_TIMEOUT";
			reject(error);
		}, 60_000);
		asyncCallbacks.set(callbackId, { resolve, reject, timeout });
		parentPort.postMessage({ type: "callback", id, name, async: true, callbackId });
	});
	const shared = new SharedArrayBuffer(8 + 4096);
	const header = new Int32Array(shared, 0, 2);
	parentPort.postMessage({ type: "callback", id, name, async: isAsync, shared });
	const status = Atomics.wait(header, 0, 0, 60_000);
	if (status === "timed-out") {
		const error = new Error("TOKEN_LEDGER_WORKER_CALLBACK_TIMEOUT");
		error.code = "TOKEN_LEDGER_WORKER_CALLBACK_TIMEOUT";
		throw error;
	}
	if (Atomics.load(header, 0) === 1) return;
	let details;
	try { details = JSON.parse(decoder.decode(new Uint8Array(shared, 8, Atomics.load(header, 1)))); }
	catch { details = {}; }
	const error = new Error(details.message || "TOKEN_LEDGER_WORKER_CALLBACK_FAILED");
	if (details.code) error.code = details.code;
	throw error;
}

parentPort.on("message", async (message) => {
	if (message?.type === "callback-result") {
		const callback = asyncCallbacks.get(message.callbackId);
		if (!callback) return;
		asyncCallbacks.delete(message.callbackId);
		clearTimeout(callback.timeout);
		if (message.ok) callback.resolve();
		else {
			const error = new Error(message.error?.message || "TOKEN_LEDGER_WORKER_CALLBACK_FAILED");
			if (message.error?.code) error.code = message.error.code;
			callback.reject(error);
		}
		return;
	}
	if (message?.type !== "call") return;
	const { id, method } = message;
	try {
		if (!snapshotWriterAvailable()) throw new Error("TOKEN_LEDGER_WORKER_UNAVAILABLE");
		if (!METHODS.has(method)) throw new Error("TOKEN_LEDGER_WORKER_INVALID_METHOD");
		if (process.env.DEEPSEEKNB_ALLOW_WORKER_RMB_ISSUE !== "1" && (method === "issueRmbCode" || method === "retireRmbCodes")) {
			throw Object.assign(new Error("RMB_ISSUANCE_DISABLED_IN_BOT"), { code: "RMB_ISSUANCE_DISABLED_IN_BOT" });
		}
		const args = message.args;
		if (!Array.isArray(args)) throw new Error("TOKEN_LEDGER_WORKER_INVALID_ARGUMENTS");
		if (method === "adminAdjustTokens" || method === "issueRmbCode") {
			const index = method === "adminAdjustTokens" ? 2 : 1;
			const callbackNames = message.callbackNames || [];
			const settings = { ...(args[index] || {}) };
			for (const name of callbackNames) {
				if (name !== "assertAuthorized" && name !== "onCommit") throw new Error("TOKEN_LEDGER_WORKER_INVALID_CALLBACK");
				settings[name] = () => callbackToParent(id, name, method === "issueRmbCode" && name === "assertAuthorized");
			}
			args[index] = settings;
		}
		const value = await ledger[method](...args);
		if (!snapshotWriterAvailable()) throw new Error("TOKEN_LEDGER_WORKER_UNAVAILABLE");
		parentPort.postMessage({ type: "result", id, ok: true, value });
	} catch (error) {
		if (!snapshotWriterAvailable() || error?.code === "TOKEN_LEDGER_WORKER_CALLBACK_TIMEOUT") sendFatal(error);
		parentPort.postMessage({ type: "result", id, ok: false,
			error: { code: typeof error?.code === "string" ? error.code : undefined,
				message: typeof error?.message === "string" ? error.message : String(error) } });
	}
});
