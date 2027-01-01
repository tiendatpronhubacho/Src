import { Worker } from "node:worker_threads";
import { requireAdminAssertion, runSyncAdminCallback } from "./admin-auth.js";

const METHODS = [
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
];

function workerError(code, cause) {
	const error = new Error(code);
	error.code = code;
	if (cause) error.cause = cause;
	return error;
}

function remoteError(details) {
	const error = new Error(details?.message || details?.code || "TOKEN_LEDGER_WORKER_FAILED");
	if (details?.code) error.code = details.code;
	return error;
}

function callbackResult(shared, error) {
	const header = new Int32Array(shared, 0, 2);
	const payload = new Uint8Array(shared, 8);
	if (error) {
		const value = JSON.stringify({ code: typeof error.code === "string" ? error.code.slice(0, 128) : undefined,
			message: (typeof error.message === "string" ? error.message : String(error)).slice(0, 512) });
		const bytes = new TextEncoder().encode(value);
		const length = Math.min(bytes.length, payload.length);
		payload.set(bytes.subarray(0, length));
		Atomics.store(header, 1, length);
		Atomics.store(header, 0, -1);
	} else Atomics.store(header, 0, 1);
	Atomics.notify(header, 0);
}

/** A single worker owns ledger state; only method arguments and results cross threads. */
export function createTokenLedgerWorker(options) {
	if (!options?.file) throw workerError("TOKEN_LEDGER_FILE_REQUIRED");
	if (options.now !== undefined || options.writeState !== undefined) {
		throw workerError("TOKEN_LEDGER_WORKER_UNSUPPORTED_OPTIONS");
	}
	const { onBatchTiming, onFatal, gate, ...workerOptions } = options;
	if (onBatchTiming !== undefined && typeof onBatchTiming !== "function") {
		throw workerError("INVALID_TOKEN_LEDGER_OPTIONS");
	}
	if (onFatal !== undefined && typeof onFatal !== "function") throw workerError("INVALID_TOKEN_LEDGER_OPTIONS");
	if (gate !== undefined && !(gate?.buffer instanceof SharedArrayBuffer)) {
		throw workerError("TOKEN_LEDGER_WORKER_INVALID_GATE");
	}
	const gateView = gate ? new Int32Array(gate.buffer, 0, 1) : null;
	const worker = new Worker(new URL("./token-ledger-worker-entry.js", import.meta.url),
		{ workerData: { ...workerOptions, gate: gate?.buffer } });
	const pending = new Map();
	let nextId = 0;
	let terminal;
	let closing = false;
	let expectedExit = false;
	let closePromise;
	worker.unref();

	function fail(error, notify = true) {
		if (terminal) return;
		terminal = error;
		if (notify && gateView) {
			Atomics.store(gateView, 0, 0);
			Atomics.notify(gateView, 0);
		}
		for (const { reject } of pending.values()) reject(error);
		pending.clear();
		if (notify) {
			try { onFatal?.(error); } catch {}
		}
		worker.unref();
		void worker.terminate();
	}

	function request(method, args, callbacks = {}, internal = false) {
		if (terminal || gateView && Atomics.load(gateView, 0) !== 1 || closing && !internal) {
			return Promise.reject(terminal || workerError("TOKEN_LEDGER_WORKER_UNAVAILABLE"));
		}
		const id = ++nextId;
		return new Promise((resolve, reject) => {
			pending.set(id, { resolve, reject, callbacks });
			worker.ref();
			try { worker.postMessage({ type: "call", id, method, args, callbackNames: Object.keys(callbacks) }); }
			catch (error) {
				pending.delete(id);
				if (!pending.size) worker.unref();
				reject(error);
			}
		});
	}

	worker.on("message", (message) => {
		if (gateView && Atomics.load(gateView, 0) !== 1) {
			fail(workerError("TOKEN_LEDGER_WORKER_UNAVAILABLE"));
			return;
		}
		if (message?.type === "timing") {
			try { Promise.resolve(onBatchTiming?.(message.value)).catch(() => {}); } catch {}
			return;
		}
		if (message?.type === "fatal") {
			fail(remoteError(message.error));
			return;
		}
		if (message?.type === "callback") {
			const callback = pending.get(message.id)?.callbacks[message.name];
			if (!callback) return;
			if (message.async === true) {
				Promise.resolve().then(callback).then(requireAdminAssertion).then(
					() => worker.postMessage({ type: "callback-result", callbackId: message.callbackId, ok: true }),
					(error) => worker.postMessage({ type: "callback-result", callbackId: message.callbackId,
						ok: false, error: { code: typeof error?.code === "string" ? error.code : undefined,
							message: typeof error?.message === "string" ? error.message : String(error) } }),
				).catch((error) => fail(workerError("TOKEN_LEDGER_WORKER_UNAVAILABLE", error)));
				return;
			}
			if (!(message.shared instanceof SharedArrayBuffer)) return;
			try { runSyncAdminCallback(callback, message.name === "assertAuthorized"); }
			catch (error) { callbackResult(message.shared, error || workerError("ADMIN_ACCESS_DENIED")); return; }
			callbackResult(message.shared);
			return;
		}
		if (message?.type !== "result") return;
		const item = pending.get(message.id);
		if (!item) return;
		pending.delete(message.id);
		if (!pending.size) worker.unref();
		if (message.ok) item.resolve(message.value);
		else {
			const error = remoteError(message.error);
			if (error.code === "TOKEN_LEDGER_WORKER_CALLBACK_TIMEOUT") fail(error);
			item.reject(error);
		}
	});
	worker.on("error", (error) => fail(workerError("TOKEN_LEDGER_WORKER_UNAVAILABLE", error)));
	worker.on("exit", (code) => fail(workerError("TOKEN_LEDGER_WORKER_UNAVAILABLE", new Error(`worker exited: ${code}`)), !expectedExit));

	const allowWorkerRmbAdmin = process.env.DEEPSEEKNB_ALLOW_WORKER_RMB_ISSUE === "1";
	const api = {};
	for (const method of METHODS) api[method] = (...args) => {
		if (!allowWorkerRmbAdmin && (method === "issueRmbCode" || method === "retireRmbCodes")) {
			return Promise.reject(workerError("RMB_ISSUANCE_DISABLED_IN_BOT"));
		}
		const callbacks = {};
		if (method === "adminAdjustTokens" || method === "issueRmbCode") {
			const index = method === "adminAdjustTokens" ? 2 : 1;
			const settings = args[index];
			if (settings && typeof settings === "object") {
				for (const name of ["assertAuthorized", "onCommit"]) {
					if (typeof settings[name] === "function") callbacks[name] = settings[name];
				}
				args[index] = { ...settings };
				for (const name of Object.keys(callbacks)) delete args[index][name];
			}
		}
		return request(method, args, callbacks);
	};
	api.close = () => {
		if (closePromise) return closePromise;
		if (terminal) return Promise.resolve();
		closing = true;
		closePromise = (async () => {
			let closeError;
			try { await request("flush", [], {}, true); }
			catch (error) { closeError = error; }
			finally {
				expectedExit = true;
				try { await worker.terminate(); }
				catch (error) { closeError ||= error; }
				fail(closeError || workerError("TOKEN_LEDGER_WORKER_UNAVAILABLE"), !!closeError);
			}
			if (closeError) throw closeError;
		})();
		return closePromise;
	};
	api.available = () => !terminal && !closing && (!gateView || Atomics.load(gateView, 0) === 1);
	return api;
}
