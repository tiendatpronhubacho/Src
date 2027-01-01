import { createHash, timingSafeEqual } from "node:crypto";

export const USDT_TRC20_CONTRACT = "TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t";
export const USDT_DECIMALS = 6;

const ORIGIN = "https://api.trongrid.io";
const PUBLIC_RPC_ORIGIN = "https://tron-rpc.publicnode.com";
const PUBLIC_INDEX_ORIGIN = "https://apilist.tronscan.org";
const READER_ERROR = Symbol("TRON reader error");
const ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const TRANSFER_TOPIC = "ddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
const FAILED_RESULTS = new Set(["FAILED", "REVERT", "BAD_JUMP_DESTINATION", "OUT_OF_MEMORY", "PRECOMPILED_CONTRACT", "STACK_TOO_SMALL", "STACK_TOO_LARGE", "ILLEGAL_OPERATION", "STACK_OVERFLOW", "OUT_OF_ENERGY", "OUT_OF_TIME", "JVM_STACK_OVER_FLOW", "TRANSFER_FAILED", "INVALID_CODE"]);

function failure(code, extra = {}) {
	return Object.assign(new Error("TRON receipt reader failed (" + code + ")"), { code, [READER_ERROR]: true, ...extra });
}

function checksum(bytes) {
	return createHash("sha256").update(createHash("sha256").update(bytes).digest()).digest().subarray(0, 4);
}

function decodeAddress(address) {
	if (typeof address !== "string" || address.length !== 34 || !/^[1-9A-HJ-NP-Za-km-z]+$/.test(address)) throw failure("TRON_INVALID_ADDRESS");
	let value = 0n;
	for (const character of address) value = value * 58n + BigInt(ALPHABET.indexOf(character));
	let hex = value.toString(16);
	if (hex.length % 2) hex = "0" + hex;
	const bytes = Buffer.from(hex, "hex");
	if (bytes.length !== 25 || bytes[0] !== 0x41 || !timingSafeEqual(checksum(bytes.subarray(0, 21)), bytes.subarray(21))) throw failure("TRON_INVALID_ADDRESS");
	return bytes.subarray(1, 21).toString("hex");
}

function encodeAddress(hex) {
	const payload = Buffer.concat([Buffer.from([0x41]), Buffer.from(hex, "hex")]);
	const bytes = Buffer.concat([payload, checksum(payload)]);
	let value = BigInt("0x" + bytes.toString("hex"));
	let result = "";
	while (value) { result = ALPHABET[Number(value % 58n)] + result; value /= 58n; }
	return result;
}

export function validateTronAddress(address) {
	try { decodeAddress(address); return true; } catch { return false; }
}

const USDT_HEX = decodeAddress(USDT_TRC20_CONTRACT);

function boundedInteger(value, fallback, minimum, maximum) {
	const result = value ?? fallback;
	if (!Number.isSafeInteger(result) || result < minimum || result > maximum) throw failure("TRON_INVALID_OPTIONS");
	return result;
}

function hexValue(value, length) {
	if (typeof value !== "string") return null;
	const normalized = value.replace(/^0x/i, "").toLowerCase();
	return normalized.length === length && /^[a-f0-9]+$/.test(normalized) ? normalized : null;
}

function contractHex(value) {
	if (typeof value !== "string") return null;
	if (validateTronAddress(value)) return decodeAddress(value);
	const hex = value.replace(/^0x/i, "").toLowerCase();
	return /^[a-f0-9]{40}$/.test(hex) ? hex : /^41[a-f0-9]{40}$/.test(hex) ? hex.slice(2) : null;
}

function topicAddress(value) {
	const topic = hexValue(value, 64);
	return topic && /^0{24}/.test(topic) ? topic.slice(24) : null;
}

async function boundedJson(response, maximum, signal) {
	const length = response.headers?.get?.("content-length");
	if (length && /^\d+$/.test(length) && BigInt(length) > BigInt(maximum)) throw failure("TRON_RESPONSE_TOO_LARGE");
	if (!response.body?.getReader) throw failure("TRON_BAD_RESPONSE");
	const reader = response.body.getReader();
	const onAbort = () => { void reader.cancel().catch(() => {}); };
	signal.addEventListener("abort", onAbort, { once: true });
	if (signal.aborted) onAbort();
	let total = 0;
	const chunks = [];
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			if (!(value instanceof Uint8Array)) throw failure("TRON_BAD_RESPONSE");
			total += value.byteLength;
			if (total > maximum) throw failure("TRON_RESPONSE_TOO_LARGE");
			chunks.push(value);
		}
		try { return JSON.parse(Buffer.concat(chunks).toString("utf8")); }
		catch { throw failure("TRON_BAD_RESPONSE"); }
	} catch (error) {
		await reader.cancel().catch(() => {});
		throw error;
	} finally { signal.removeEventListener("abort", onAbort); reader.releaseLock(); }
}

// This reader emits observed chain facts only. It creates no orders and credits no balances.
export function createTronUsdtReader(options = {}) {
	const fetchImpl = options.fetchImpl ?? globalThis.fetch;
	if (typeof fetchImpl !== "function") throw failure("TRON_INVALID_OPTIONS");
	const now = options.now ?? Date.now;
	if (typeof now !== "function") throw failure("TRON_INVALID_OPTIONS");
	const provider = options.provider ?? "trongrid";
	if (provider !== "trongrid" && provider !== "public") throw failure("TRON_INVALID_OPTIONS");
	const rpcOrigin = provider === "public" ? PUBLIC_RPC_ORIGIN : ORIGIN;
	const indexOrigin = provider === "public" ? PUBLIC_INDEX_ORIGIN : ORIGIN;
	const apiKey = options.apiKey;
	if (apiKey !== undefined && (typeof apiKey !== "string" || !apiKey.length || apiKey.length > 1024 || /[\r\n\x00]/.test(apiKey))) throw failure("TRON_INVALID_OPTIONS");
	const timeoutMs = boundedInteger(options.timeoutMs, 10000, 1, 60000);
	const maxBodyBytes = boundedInteger(options.maxBodyBytes, 512 * 1024, 1, 4 * 1024 * 1024);
	const maxPages = boundedInteger(options.maxPages, 20, 1, 100);
	const maxTransfers = boundedInteger(options.maxTransfers, 2000, 1, 20000);
	const requestIntervalMs = boundedInteger(options.requestIntervalMs, apiKey && provider === "trongrid" ? 0 : 1200, 0, 60000);
	// Public mode keeps the index, receipt RPC and confirmed-head services
	// independent. An index cooldown must not block a confirmed checkpoint.
	// Requests to the same origin still share pacing, cancellation and fairness.
	let headFlight;
	let lastAcceptedHead;
	const allowedOrigins = new Set([rpcOrigin, indexOrigin, ...(provider === "public" ? [ORIGIN] : [])]);
	const schedulers = new Map([...allowedOrigins]
		.map((origin) => [origin, createScheduler()]));
	function createScheduler() {
		const waitingRequests = new Set();
		const admissionSignals = new Map();
		let admissionTimer;
		let nextRequestAt = 0;
		let cooldownUntil = 0;
		let consecutiveHeads = 0;
		const maxHeadBurst = 3;

		function cancelAdmissionTimer() {
			if (admissionTimer !== undefined) clearTimeout(admissionTimer);
			admissionTimer = undefined;
		}
		function finishAdmission(entry, error) {
			if (!waitingRequests.delete(entry)) return;
			const subscription = entry.signal && admissionSignals.get(entry.signal);
			if (subscription) {
				subscription.entries.delete(entry);
				if (!subscription.entries.size) {
					entry.signal.removeEventListener("abort", subscription.onAbort);
					admissionSignals.delete(entry.signal);
				}
			}
			if (error) entry.reject(error);
			else entry.resolve();
		}
		function pumpAdmissions() {
			cancelAdmissionTimer();
			const timestamp = Date.now();
			if (cooldownUntil > timestamp) {
				for (const entry of waitingRequests) finishAdmission(entry, failure("TRON_RATE_LIMIT", { retryAfterMs: cooldownUntil - timestamp }));
				return;
			}
			for (const entry of waitingRequests) {
				if (entry.signal?.aborted) finishAdmission(entry, failure("TRON_REQUEST_ABORTED"));
			}
			let head, background;
			for (const entry of waitingRequests) {
				if (entry.priority === "head") head ||= entry;
				else background ||= entry;
				if (head && background) break;
			}
			// Preserve FIFO within each class. At most three queued heads can pass
			// a waiting scan request, so ongoing checkout traffic cannot starve scans.
			const entry = head && (!background || consecutiveHeads < maxHeadBurst) ? head : background;
			if (!entry) return;
			if (timestamp < nextRequestAt) {
				admissionTimer = setTimeout(pumpAdmissions, Math.min(nextRequestAt - timestamp, 60000));
				return;
			}
			// Acquiring one send slot is synchronous. Aborted queued calls neither
			// reserve a later interval nor strand the next caller behind a promise.
			nextRequestAt = timestamp + requestIntervalMs;
			consecutiveHeads = entry.priority === "head" ? Math.min(maxHeadBurst, consecutiveHeads + 1) : 0;
			finishAdmission(entry);
			if (waitingRequests.size) {
				admissionTimer = setTimeout(pumpAdmissions, Math.max(0, nextRequestAt - Date.now()));
			}
		}
		function awaitAdmission(signal, priority) {
			if (signal?.aborted) return Promise.reject(failure("TRON_REQUEST_ABORTED"));
			return new Promise((resolve, reject) => {
				const entry = { signal, priority, resolve, reject };
				waitingRequests.add(entry);
				if (signal) {
					let subscription = admissionSignals.get(signal);
					if (!subscription) {
						subscription = { entries: new Set() };
						subscription.onAbort = () => {
							for (const pending of subscription.entries) finishAdmission(pending, failure("TRON_REQUEST_ABORTED"));
							pumpAdmissions();
						};
						admissionSignals.set(signal, subscription);
						signal.addEventListener("abort", subscription.onAbort, { once: true });
					}
					subscription.entries.add(entry);
				}
				pumpAdmissions();
			});
		}
		function applyCooldown(milliseconds) {
			cooldownUntil = Math.max(cooldownUntil, Date.now() + milliseconds);
			// Requests already waiting for a send slot fail now instead of sitting
			// through the cooldown and producing another burst when it expires.
			pumpAdmissions();
		}

		return {
			awaitAdmission, applyCooldown,
			get remainingCooldown() { return cooldownUntil - Date.now(); },
			markSent() { nextRequestAt = Math.max(nextRequestAt, Date.now() + requestIntervalMs); },
		};
	}

	async function request(url, { signal, priority, requestTimeoutMs = timeoutMs, ...requestOptions } = {}) {
		if (!allowedOrigins.has(url.origin) || url.username || url.password || url.hash) throw failure("TRON_BAD_PAGINATION");
		if (signal && (typeof signal.addEventListener !== "function" || typeof signal.removeEventListener !== "function")) throw failure("TRON_INVALID_OPTIONS");
		if (signal?.aborted) throw failure("TRON_REQUEST_ABORTED");
		const scheduler = schedulers.get(url.origin);
		await scheduler.awaitAdmission(signal, priority);
		if (signal?.aborted) throw failure("TRON_REQUEST_ABORTED");
		const remainingCooldown = scheduler.remainingCooldown;
		if (remainingCooldown > 0) throw failure("TRON_RATE_LIMIT", { retryAfterMs: remainingCooldown });
		const controller = new AbortController();
		let response;
		let rejectStopped;
		let stopped;
		const interruption = new Promise((_, reject) => { rejectStopped = reject; });
		function stop(code) {
			if (stopped) return;
			stopped = failure(code);
			controller.abort(stopped);
			rejectStopped(stopped);
			void response?.body?.cancel?.().catch(() => {});
		}
		const onAbort = () => stop("TRON_REQUEST_ABORTED");
		signal?.addEventListener("abort", onAbort, { once: true });
		const timer = setTimeout(() => stop("TRON_REQUEST_TIMEOUT"), requestTimeoutMs);
		const headers = { accept: "application/json", ...(apiKey && url.origin === ORIGIN ? { "TRON-PRO-API-KEY": apiKey } : {}), ...requestOptions.headers };
		const operation = (async () => {
			// Measure from the actual fetch call as well as admission, so an
			// event-loop delay cannot shorten the public endpoint's send spacing.
			scheduler.markSent();
			response = await fetchImpl(url.href, { ...requestOptions, headers, signal: controller.signal, redirect: "error" });
			if (stopped) { void response?.body?.cancel?.().catch(() => {}); throw stopped; }
			if (!response || !Number.isInteger(response.status)) throw failure("TRON_BAD_RESPONSE");
			// Redirects are forbidden even if a custom fetch adapter ignores redirect:error.
			if (response.redirected || (response.url && new URL(response.url).origin !== url.origin)) throw failure("TRON_BAD_PAGINATION");
			if (response.status === 429) {
				const retry = response.headers?.get?.("retry-after");
				const retryAfterMs = retry && /^\d+$/.test(retry) ? Math.max(1000, Math.min(Number(retry), 3600) * 1000) : 30000;
				scheduler.applyCooldown(retryAfterMs);
				throw failure("TRON_RATE_LIMIT", { retryAfterMs });
			}
			if (response.status !== 200) throw failure("TRON_UPSTREAM_UNAVAILABLE", { status: response.status });
			return boundedJson(response, maxBodyBytes, controller.signal);
		})();
		try { return await Promise.race([operation, interruption]); }
		catch (error) {
			controller.abort();
			void response?.body?.cancel?.().catch(() => {});
			if (stopped) throw stopped;
			if (error?.[READER_ERROR] === true) throw error;
			throw failure("TRON_UPSTREAM_UNAVAILABLE");
		} finally { clearTimeout(timer); signal?.removeEventListener("abort", onAbort); }
	}

	function nextPage(next, initial) {
		if (typeof next !== "string" || !next.length || next.length > 8192) throw failure("TRON_BAD_PAGINATION");
		let link;
		try { link = new URL(next, initial); } catch { throw failure("TRON_BAD_PAGINATION"); }
		if (link.origin !== ORIGIN || link.pathname !== initial.pathname || link.username || link.password || link.hash) throw failure("TRON_BAD_PAGINATION");
		for (const [key, value] of link.searchParams) {
			if (link.searchParams.getAll(key).length !== 1 || (key !== "fingerprint" && initial.searchParams.get(key) !== value)) throw failure("TRON_BAD_PAGINATION");
		}
		const fingerprint = link.searchParams.get("fingerprint");
		if (!fingerprint || fingerprint.length > 2048) throw failure("TRON_BAD_PAGINATION");
		const result = new URL(initial);
		result.searchParams.set("fingerprint", fingerprint);
		return result;
	}

	async function readConfirmedHead(signal) {
		// A full current block can exceed the bounded response budget during
		// busy periods. Request only the confirmed header, never transactions.
		const settings = { signal, priority: "head", requestTimeoutMs: Math.min(timeoutMs, 3000),
			method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ detail: false }) };
		async function fromOrigin(origin) {
			const block = await request(new URL("/walletsolidity/getblock", origin), settings);
			if (signal?.aborted) throw failure("TRON_REQUEST_ABORTED");
			const data = block?.block_header?.raw_data;
			if (!data || !Number.isSafeInteger(data.number) || data.number < 0 || !Number.isSafeInteger(data.timestamp) || data.timestamp < 0) throw failure("TRON_BAD_RESPONSE");
			const timestamp = now();
			if (!Number.isSafeInteger(timestamp) || timestamp < 0) throw failure("TRON_INVALID_OPTIONS");
			if (data.timestamp > timestamp + 30_000 || timestamp - data.timestamp > 5 * 60_000) throw failure("TRON_CHAIN_STALE");
			if (lastAcceptedHead && (data.number < lastAcceptedHead.blockNumber || data.timestamp < lastAcceptedHead.blockTimestamp)) throw failure("TRON_HEAD_REGRESSION");
			// Retain a validation floor only. Every returned header comes from
			// this request; never return the old header or combine two providers.
			lastAcceptedHead = { blockNumber: data.number, blockTimestamp: data.timestamp };
			return { ...lastAcceptedHead };
		}
		try { return await fromOrigin(ORIGIN); }
		catch (error) {
			// Prefer the official confirmed head; a public node can lag while
			// still returning HTTP 200. One alternative must pass the same
			// freshness and monotonic checks. A limited official origin keeps its
			// cooldown; public mode may read this one independent RPC instead.
			// Never retry the limited origin or continue after cancellation.
			if (provider !== "public" || !["TRON_UPSTREAM_UNAVAILABLE", "TRON_REQUEST_TIMEOUT",
				"TRON_BAD_RESPONSE", "TRON_CHAIN_STALE", "TRON_HEAD_REGRESSION", "TRON_RATE_LIMIT"].includes(error?.code)) throw error;
			if (signal?.aborted) throw failure("TRON_REQUEST_ABORTED");
			return fromOrigin(PUBLIC_RPC_ORIGIN);
		}
	}

	function settleHead(flight, error, head) {
		flight.settled = true;
		if (headFlight === flight) headFlight = undefined;
		for (const caller of [...flight.callers]) caller.finish(error, head);
	}

	async function getConfirmedHead({ signal } = {}) {
		if (signal && (typeof signal.addEventListener !== "function" || typeof signal.removeEventListener !== "function")) throw failure("TRON_INVALID_OPTIONS");
		if (signal?.aborted) throw failure("TRON_REQUEST_ABORTED");
		const created = !headFlight;
		if (!headFlight) {
			const flight = { controller: new AbortController(), callers: new Set(), signals: new Map(), settled: false };
			headFlight = flight;
		}
		const flight = headFlight;
		const result = new Promise((resolve, reject) => {
			let subscription;
			const caller = {
				finish(error, head) {
					if (!flight.callers.delete(caller)) return;
					if (subscription) {
						subscription.callers.delete(caller);
						if (!subscription.callers.size) {
							signal.removeEventListener("abort", subscription.onAbort);
							flight.signals.delete(signal);
						}
					}
					if (error) reject(error);
					else resolve({ ...head });
				},
			};
			flight.callers.add(caller);
			if (signal) {
				subscription = flight.signals.get(signal);
				if (!subscription) {
					subscription = { callers: new Set() };
					subscription.onAbort = () => {
						for (const waiting of [...subscription.callers]) waiting.finish(failure("TRON_REQUEST_ABORTED"));
						if (!flight.settled && !flight.callers.size) {
							if (headFlight === flight) headFlight = undefined;
							flight.controller.abort();
						}
					};
					flight.signals.set(signal, subscription);
					signal.addEventListener("abort", subscription.onAbort, { once: true });
				}
				subscription.callers.add(caller);
				if (signal.aborted) subscription.onAbort();
			}
		});
		// Share only an in-flight read; a later call always obtains a fresh
		// confirmed header. No completed header is cached for order creation.
		if (created) void readConfirmedHead(flight.controller.signal).then(
			(head) => settleHead(flight, undefined, head),
			(error) => settleHead(flight, error),
		);
		return result;
	}

	async function readConfirmedReceipt(txid, signal) {
		async function fromOrigin(origin) {
			const receipt = await request(new URL("/walletsolidity/gettransactioninfobyid", origin), {
				signal, method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ value: txid }),
			});
			if (signal?.aborted) throw failure("TRON_REQUEST_ABORTED");
			if (!receipt || receipt.id === undefined || receipt.id === null || receipt.id === "") throw failure("TRON_RECEIPT_PENDING");
			if (hexValue(receipt.id, 64) !== txid) throw failure("TRON_BAD_RESPONSE");
			if (FAILED_RESULTS.has(receipt.receipt?.result)) return receipt;
			if (receipt.receipt?.result !== "SUCCESS") throw failure("TRON_RECEIPT_PENDING");
			if (!Number.isSafeInteger(receipt.blockNumber) || receipt.blockNumber < 0 || !Number.isSafeInteger(receipt.blockTimeStamp) || receipt.blockTimeStamp < 0 || !Array.isArray(receipt.log)) throw failure("TRON_BAD_RESPONSE");
			return receipt;
		}
		try { return await fromOrigin(ORIGIN); }
		catch (error) {
			// A lagging solidity node can return an empty HTTP-200 receipt for
			// an already-confirmed transfer. Check one alternative, retaining
			// the complete response and transaction identity from that source.
			// Official rate limits keep their cooldown while this independent
			// public RPC verifies the receipt once, with every check intact.
			if (provider !== "public" || !["TRON_UPSTREAM_UNAVAILABLE", "TRON_REQUEST_TIMEOUT", "TRON_RECEIPT_PENDING", "TRON_RATE_LIMIT"].includes(error?.code)) throw error;
			if (signal?.aborted) throw failure("TRON_REQUEST_ABORTED");
			return fromOrigin(PUBLIC_RPC_ORIGIN);
		}
	}

	async function scanConfirmedTransfers({ receiver, minTimestamp = 0, maxTimestamp, signal } = {}) {
		const receiverHex = decodeAddress(receiver);
		boundedInteger(minTimestamp, 0, 0, Number.MAX_SAFE_INTEGER);
		if (maxTimestamp !== undefined) boundedInteger(maxTimestamp, 0, minTimestamp, Number.MAX_SAFE_INTEGER);
		const initial = provider === "public"
			? new URL("/api/token_trc20/transfers", indexOrigin)
			: new URL("/v1/accounts/" + receiver + "/transactions/trc20", indexOrigin);
		const query = provider === "public"
			? { relatedAddress: receiver, contract_address: USDT_TRC20_CONTRACT, limit: "200", start: "0", sort: "timestamp", start_timestamp: String(minTimestamp), ...(maxTimestamp === undefined ? {} : { end_timestamp: String(maxTimestamp) }) }
			: { only_confirmed: "true", only_to: "true", contract_address: USDT_TRC20_CONTRACT, limit: "200", order_by: "block_timestamp,asc", min_timestamp: String(minTimestamp), ...(maxTimestamp === undefined ? {} : { max_timestamp: String(maxTimestamp) }) };
		for (const [key, value] of Object.entries(query)) initial.searchParams.set(key, value);
		const results = [];
		const seenPages = new Set();
		const seenTransactions = new Set();
		let page = initial;
		while (page) {
			if (seenPages.size >= maxPages) throw failure("TRON_PAGE_LIMIT");
			if (seenPages.has(page.href)) throw failure("TRON_BAD_PAGINATION");
			seenPages.add(page.href);
			const listing = await request(page, { signal });
			const candidates = provider === "public" ? listing?.token_transfers : listing?.data;
			if (!listing || !Array.isArray(candidates) || (provider === "trongrid" && listing.success !== true)) throw failure("TRON_BAD_RESPONSE");
			if (provider === "public" && candidates.length > 200) throw failure("TRON_BAD_RESPONSE");
			for (const candidate of candidates) {
				const contract = provider === "public" ? candidate?.contract_address : candidate?.token_info?.address;
				const target = provider === "public" ? candidate?.to_address : candidate?.to;
				const type = provider === "public" ? candidate?.event_type : candidate?.type;
				if (!candidate || type !== "Transfer" || (provider === "public" && candidate.confirmed !== true) || contractHex(contract) !== USDT_HEX || contractHex(target) !== receiverHex) continue;
				const txid = hexValue(candidate.transaction_id, 64);
				if (!txid) throw failure("TRON_BAD_RESPONSE");
				if (seenTransactions.has(txid)) continue;
				if (seenTransactions.size >= maxTransfers) throw failure("TRON_TRANSFER_LIMIT");
				seenTransactions.add(txid);
				const receipt = await readConfirmedReceipt(txid, signal);
				// A lagging solidity node must not let the caller advance its durable scan cursor.
				if (!receipt || hexValue(receipt.id, 64) !== txid) throw failure("TRON_RECEIPT_PENDING");
				if (FAILED_RESULTS.has(receipt.receipt?.result)) continue;
				if (receipt.receipt?.result !== "SUCCESS") throw failure("TRON_RECEIPT_PENDING");
				if (!Number.isSafeInteger(receipt.blockNumber) || receipt.blockNumber < 0 || !Number.isSafeInteger(receipt.blockTimeStamp) || receipt.blockTimeStamp < 0 || !Array.isArray(receipt.log)) throw failure("TRON_BAD_RESPONSE");
				if (receipt.blockTimeStamp < minTimestamp || (maxTimestamp !== undefined && receipt.blockTimeStamp > maxTimestamp)) continue;
				for (let logIndex = 0; logIndex < receipt.log.length; logIndex++) {
					const log = receipt.log[logIndex];
					if (!log || contractHex(log.address) !== USDT_HEX || !Array.isArray(log.topics) || log.topics.length !== 3 || hexValue(log.topics[0], 64) !== TRANSFER_TOPIC) continue;
					const senderHex = topicAddress(log.topics[1]);
					const targetHex = topicAddress(log.topics[2]);
					const amountHex = hexValue(log.data, 64);
					if (!senderHex || targetHex !== receiverHex || !amountHex) continue;
					const amount = BigInt("0x" + amountHex);
					if (amount === 0n) continue;
					if (results.length >= maxTransfers) throw failure("TRON_TRANSFER_LIMIT");
					results.push({ txid, logIndex, from: encodeAddress(senderHex), to: receiver, amountMicros: amount.toString(), contract: USDT_TRC20_CONTRACT, network: "tron-mainnet", blockTimestamp: receipt.blockTimeStamp, blockNumber: receipt.blockNumber });
				}
			}
			if (provider === "public") {
				page = candidates.length < 200 ? null : new URL(initial);
				if (page) page.searchParams.set("start", String(seenPages.size * 200));
			} else {
				const next = listing.meta?.links?.next;
				page = next === undefined || next === null ? null : nextPage(next, initial);
			}
		}
		return results.sort((left, right) => left.blockTimestamp - right.blockTimestamp || left.txid.localeCompare(right.txid) || left.logIndex - right.logIndex);
	}

	return { scanConfirmedTransfers, getConfirmedHead };
}
