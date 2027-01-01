// TRON mainnet USDT (TRC20) payment configuration.
// Set TELEGRAM_USDT_RECEIVER in .env to your own TRC20 wallet address before enabling USDT top-up.
export const USDT_NETWORK = "tron-mainnet";
// Official public Tether TRC20 USDT smart contract on TRON mainnet
export const USDT_CONTRACT = "TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t";

const DEFAULT_PLACEHOLDER_RECEIVER = "TYourTronUsdtReceiverAddressHere1111";
const configuredReceiver = String(process.env.TELEGRAM_USDT_RECEIVER || "").trim() || DEFAULT_PLACEHOLDER_RECEIVER;
const retiredReceivers = String(process.env.TELEGRAM_USDT_RETIRED_RECEIVERS || "")
	.split(",")
	.map((s) => s.trim())
	.filter(Boolean);

export const USDT_ADDRESS = configuredReceiver;
export const USDT_RECEIVER = USDT_ADDRESS;
export const USDT_LEGACY_RECEIVER = retiredReceivers[0] || USDT_RECEIVER;
export const USDT_RECEIVERS = Object.freeze([...new Set([USDT_RECEIVER, ...retiredReceivers])]);

export function usdtOrderReceiver(order) {
	return order.receiver === undefined ? USDT_LEGACY_RECEIVER : order.receiver;
}

export const USDT_ORDER_TTL_MS = 10 * 60 * 1000;
export const USDT_LEGACY_ORDER_TTL_MS = 60 * 60 * 1000;
export const USDT_MAX_AMOUNT_OFFSET = 9999;
export const USDT_MAX_MILLI_OFFSET = 999;
export const USDT_AMOUNT_STEP_MICROS = 1000;
export const USDT_MAX_ACTIVE_ORDERS = 5;
export const USDT_UNLIMITED_BASE = 13;
export const USDT_UNLIMITED_HISTORY_BASES = Object.freeze([10, 13]);

export const USDT_TIERS = Object.freeze([
	{ baseUsdt: 5, tokens: 700000000 },
	{ baseUsdt: 10, tokens: 1500000000 },
	{ baseUsdt: 20, tokens: 3200000000 },
	{ baseUsdt: 30, tokens: 5000000000 },
	{ baseUsdt: 40, tokens: 6800000000 },
	{ baseUsdt: 50, tokens: 8800000000 },
	{ baseUsdt: 80, tokens: 14500000000 },
].map(Object.freeze));

export function formatUsdtMicros(micros) {
	if (typeof micros !== "string" || !/^(?:0|[1-9]\d*)$/.test(micros)) throw new TypeError("Invalid USDT amount");
	const amount = BigInt(micros);
	const fraction = amount % 1000000n;
	return String(amount / 1000000n) + "." + (fraction % 1000n === 0n
		? String(fraction / 1000n).padStart(3, "0") : String(fraction).padStart(6, "0"));
}
