import { lookup as systemLookup } from "node:dns";

const installations = new WeakSet();
const MAX_CACHE_ENTRIES = 64;

function copyResult(values) {
	return values.map((value) => Array.isArray(value) ? value.map((entry) => ({ ...entry })) : value);
}

function deliver(callback, error, values = []) {
	const copy = copyResult(values);
	queueMicrotask(() => callback(error, ...copy));
}

/** Cache successful Telegram resolutions without changing hostname, TLS, or address-family policy. */
export function createTelegramDnsLookup({ lookup = systemLookup, ttlMs = 60000, refreshAfterMs = 30000, refreshBackoffMs = 1000, now = Date.now, onLookup = () => {} } = {}) {
	if (typeof lookup !== "function" || typeof now !== "function" || typeof onLookup !== "function") throw new TypeError("DNS lookup, clock and observer must be functions");
	for (const value of [ttlMs, refreshAfterMs, refreshBackoffMs]) {
		if (!Number.isFinite(value) || value <= 0) throw new TypeError("DNS cache durations must be positive");
	}
	if (refreshAfterMs >= ttlMs) throw new TypeError("DNS refresh must precede cache expiry");
	const cache = new Map();
	const pending = new Map();

	function resolve(hostname, options, key, callback, receiver) {
		const existing = pending.get(key);
		if (existing) {
			if (callback) existing.waiters.push(callback);
			return;
		}
		const flight = { waiters: callback ? [callback] : [] };
		pending.set(key, flight);
		const started = performance.now();
		let finished = false;
		const done = (error, ...values) => {
			if (finished) return;
			finished = true;
			// Also coalesce synchronous custom resolvers and keep every callback asynchronous.
			queueMicrotask(() => {
				pending.delete(key);
				const time = now();
				const previous = cache.get(key);
				const cacheHits = previous?.cacheHits ?? 0;
				if (!error) {
					cache.delete(key);
					cache.set(key, { values: copyResult(values), expiresAt: time + ttlMs, refreshAt: time + refreshAfterMs, cacheHits: 0 });
					while (cache.size > MAX_CACHE_ENTRIES) cache.delete(cache.keys().next().value);
				} else {
					if (previous) { previous.refreshAt = time + refreshBackoffMs; previous.cacheHits = 0; }
				}
				for (const waiter of flight.waiters) deliver(waiter, error, values);
				const metadata = { durationMs: Math.round(performance.now() - started), ok: !error, waiters: flight.waiters.length, cacheHits };
				if (error) metadata.errorCode = typeof error.code === "string" && /^E[A-Z0-9_]{1,63}$/.test(error.code) ? error.code : "DNS_LOOKUP_FAILED";
				try { void Promise.resolve(onLookup(metadata)).catch(() => {}); } catch {}
			});
		};
		try { lookup.call(receiver, hostname, options, done); }
		catch (error) { done(error); }
	}

	return function telegramDnsLookup(hostname, options, callback) {
		if (typeof options === "function") { callback = options; options = {}; }
		if (typeof callback !== "function") throw new TypeError("DNS lookup callback is required");
		if (typeof options === "number") options = { family: options };
		else options = options == null ? {} : { ...options };
		if (typeof hostname !== "string" || hostname.toLowerCase() !== "api.telegram.org") {
			// Foreign endpoints retain their original resolver and never enter this cache.
			return lookup.call(this, hostname, options, (error, ...values) => deliver(callback, error, values));
		}
		const key = JSON.stringify([hostname.toLowerCase(), options.family ?? 0, options.hints ?? 0, options.all ?? false, options.order ?? null, options.verbatim ?? null]);
		const entry = cache.get(key);
		const time = now();
		if (entry && time < entry.expiresAt) {
			entry.cacheHits++;
			deliver(callback, null, entry.values);
			if (time >= entry.refreshAt) resolve(hostname, options, key, undefined, this);
			return;
		}
		resolve(hostname, options, key, callback, this);
	};
}

/** Telegraf shares this Agent with each update's Telegram instance. */
export function installTelegramDnsCache(telegram) {
	const agent = telegram?.options?.agent;
	if (!agent || !agent.options || typeof agent.options !== "object" || installations.has(agent)) return telegram;
	const lookup = agent.options.lookup ?? systemLookup;
	if (typeof lookup !== "function") return telegram;
	agent.options.lookup = createTelegramDnsLookup({ lookup, onLookup: (metadata) => console.log("telegram dns lookup", JSON.stringify(metadata)) });
	installations.add(agent);
	return telegram;
}
