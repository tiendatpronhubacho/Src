import { createServer } from "node:http";
import { parseRetryAfterSeconds, validRetryAfterSeconds } from "./model-retry-after.js";
import timers from "node:timers/promises";
import { createHash, randomBytes } from "node:crypto";
import { Agent, fetch as undiciFetch } from "undici";
import { chargedTokens } from "./token-ledger.js";
import { createUpstreamOrder } from "./upstream-order.js";
import { createRelayJsonSerializer } from "./relay-json-client.js";
import { createSseDeltaCoalescer } from "./sse-delta-coalescer.js";
import { createFrameWriter } from "./relay-frame-writer.js";
import { CUSTOM_PROMPT_SPEC } from "./dsh-custom-prompt-host.js";

const OBSERVE_TEXT_FIELDS = ["content", "reasoning_content", "reasoning", "refusal"];
const OBSERVE_TOOL_FIELDS = ["name", "arguments"];

const ROUTE = "/v1/chat/completions";
// DSH assembles the full native system prompt before the private prefix expands.
const BODY_FIELDS = ["messages", "tools", "tool_choice", "parallel_tool_calls", "temperature", "top_p", "stop", "response_format", "seed", "presence_penalty", "frequency_penalty"];
const TEXT_ONLY_RECOVERY_CUE = "Continue the previous unfinished user request using the information already available, and provide a final answer for the user. Keep all primary system instructions (language, persona, and formatting). If completing it requires additional tools or actions, explain that limitation instead of claiming they were performed.";
const MAX_TEXT_ONLY_RECOVERIES = 32;
const TEXT_ONLY_CONTINUATION_REFERENCE = "\nHost text-only continuation reference: ";
const MAX_TEXT_ONLY_CONTINUATIONS = 256;
const MAX_TEXT_ONLY_CONTINUATION_INSTRUCTION_BYTES = 4096;
// Rejected HTTP requests generated no output and may be compacted by DSH.
// Bound recovery separately from successful tool rounds and text continuation.
const MAX_CONTEXT_REJECTIONS_PER_TURN = 8;

function lastUserText(messages) {
	const message = messages.findLast((entry) => entry.role === "user");
	if (typeof message?.content === "string") return message.content;
	if (Array.isArray(message?.content) && message.content.length === 1
		&& message.content[0]?.type === "text" && typeof message.content[0].text === "string") return message.content[0].text;
	return undefined;
}

function lastUserTextVariants(messages) {
	const message = messages.findLast((entry) => entry.role === "user");
	if (typeof message?.content === "string") return [message.content];
	if (!Array.isArray(message?.content)) return [];
	const texts = message.content.filter((part) => part?.type === "text" && typeof part.text === "string").map((part) => part.text);
	return [...texts, texts.join(""), texts.join("\n")];
}

function packetHasToolCalls(packet) {
	return Array.isArray(packet.choices) && packet.choices.some((choice) =>
		[choice?.delta, choice?.message].some((message) => message && (
			Array.isArray(message.tool_calls) && message.tool_calls.length > 0
			|| message.function_call !== undefined && message.function_call !== null))
		|| ["tool_calls", "function_call"].includes(choice?.finish_reason));
}

/** Only generated text or tool data is progress; SSE keepalives are not. */
function nonemptyProgressText(value) { return typeof value === "string" && /\S/.test(value); }
function toolHasModelProgress(call) { return nonemptyProgressText(call?.name) || nonemptyProgressText(call?.arguments); }
function messageHasModelProgress(message) {
	if (!message || typeof message !== "object") return false;
	if (nonemptyProgressText(message.content) || nonemptyProgressText(message.reasoning_content) || nonemptyProgressText(message.reasoning)) return true;
	if (Array.isArray(message.content)) for (const part of message.content) if (nonemptyProgressText(part?.text)) return true;
	if (Array.isArray(message.tool_calls)) for (const call of message.tool_calls) if (toolHasModelProgress(call?.function)) return true;
	return toolHasModelProgress(message.function_call);
}
function packetHasModelProgress(packet) {
	if (!Array.isArray(packet.choices)) return false;
	for (const choice of packet.choices) if (messageHasModelProgress(choice?.delta) || messageHasModelProgress(choice?.message)) return true;
	return false;
}

function failure(code, status = 400, retryAfterSeconds) {
	const error = Object.assign(new Error("Model relay request failed (" + code + ")"), { code, status });
	if (code === "UPSTREAM_RATE_LIMIT" && validRetryAfterSeconds(retryAfterSeconds)) error.retryAfterSeconds = retryAfterSeconds;
	return error;
}

function validCount(value) { return Number.isSafeInteger(value) && value >= 0; }
function hash(value) { return createHash("sha256").update(value).digest("hex"); }
function userIdentity(value) {
	const id = String(value);
	if (!/^[1-9]\d*$/.test(id) || !Number.isSafeInteger(Number(id))) throw failure("INVALID_RELAY_USER");
	return id;
}

function safeResponse(res, status, code, contextRecoveryAllowed = false, retryAfterSeconds) {
	if (res.destroyed || res.writableEnded) return;
	const error = { error: { message: contextRecoveryAllowed && code === "UPSTREAM_CONTEXT_LIMIT"
		? "Maximum context length exceeded: prompt is too long."
		: "Model request could not be completed.", type: "relay_error", code } };
	if (code === "UPSTREAM_RATE_LIMIT" && validRetryAfterSeconds(retryAfterSeconds)) {
		error.error.retry_after_seconds = retryAfterSeconds;
	}
	if (!res.headersSent) {
		res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
		res.end(JSON.stringify(error));
	} else {
		// The OpenAI SSE client retains only error.message. Preserve a bounded,
		// host-generated envelope there so native turn errors keep their cause.
		error.error.message = JSON.stringify(error.error);
		res.end("data: " + JSON.stringify(error) + "\n\n");
	}
}

const CONNECTION_CODES = new Set(["ECONNREFUSED", "ECONNRESET", "ECONNABORTED", "ENOTFOUND", "EAI_AGAIN", "EHOSTUNREACH", "ENETUNREACH", "EPIPE", "ETIMEDOUT", "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_SOCKET", "ERR_TLS_CERT_ALTNAME_INVALID", "CERT_HAS_EXPIRED", "DEPTH_ZERO_SELF_SIGNED_CERT", "UNABLE_TO_VERIFY_LEAF_SIGNATURE"]);
const PRE_HTTP_FAILURE_CODES = new Set(["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "UND_ERR_CONNECT_TIMEOUT", "ERR_TLS_CERT_ALTNAME_INVALID", "CERT_HAS_EXPIRED", "DEPTH_ZERO_SELF_SIGNED_CERT", "UNABLE_TO_VERIFY_LEAF_SIGNATURE"]);
const RETRY_CONNECT_CODES = new Set(["ECONNREFUSED", "EAI_AGAIN", "UND_ERR_CONNECT_TIMEOUT"]);
const FALLBACK_HTTP_STATUSES = new Set([429, 500, 502, 503, 504]);
const PASSIVE_FAILURE_CATEGORIES = new Set(["upstream-timeout", "upstream-unavailable", "upstream-cancelled"]);
const REASONING_EFFORTS = new Set(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);

/** Fetch supplies its own five-minute deadlines, even when Agent defaults are zero. */
class UnlimitedResponseAgent extends Agent {
	dispatch(options, handler) {
		return super.dispatch({ ...options, headersTimeout: 0, bodyTimeout: 0 }, handler);
	}
}

function canFailoverBeforeHttp(error, allowedCodes = PRE_HTTP_FAILURE_CODES) {
	// A socket reset or generic timeout might follow a dispatched HTTP request.
	// Require safe evidence in every branch, including nested AggregateErrors.
	const seen = new Set();
	function inspect(value) {
		if (!value || typeof value !== "object" || seen.has(value) || seen.size >= 16) return false;
		seen.add(value);
		if (value.code !== undefined && !allowedCodes.has(value.code)) return false;
		const children = [];
		if (value.cause !== undefined) children.push(value.cause);
		if (value.errors !== undefined) {
			if (!Array.isArray(value.errors) || value.errors.length > 8 || !value.errors.length) return false;
			children.push(...value.errors);
		}
		if (!children.length) return allowedCodes.has(value.code);
		return children.every(inspect);
	}
	return inspect(error);
}

function upstreamEndpoint(baseUrl) {
	let endpoint;
	try { endpoint = new URL(baseUrl); }
	catch { throw failure("INVALID_RELAY_ENDPOINT"); }
	if (!["http:", "https:"].includes(endpoint.protocol) || endpoint.username || endpoint.password || endpoint.search || endpoint.hash
		|| endpoint.protocol === "http:" && !["localhost", "127.0.0.1", "[::1]"].includes(endpoint.hostname)) throw failure("INVALID_RELAY_ENDPOINT");
	endpoint.pathname = endpoint.pathname.replace(/\/$/, "") + "/chat/completions";
	return endpoint;
}

function connectionFailure(error) {
	const queue = [error];
	const seen = new Set();
	for (let index = 0; index < queue.length && index < 16; index++) {
		const value = queue[index];
		if (!value || typeof value !== "object" || seen.has(value)) continue;
		seen.add(value);
		if (CONNECTION_CODES.has(value.code)) return failure("UPSTREAM_CONNECTION_FAILED", 502);
		if (value.cause) queue.push(value.cause);
		if (Array.isArray(value.errors)) queue.push(...value.errors.slice(0, 8));
	}
	return failure("UPSTREAM_REQUEST_FAILED", 502);
}

function providerErrorDetails(status, packet) {
	const result = (code, category) => ({ code, category });
	if (status === 401) return result("UPSTREAM_AUTH_FAILED", "authentication");
	if (status === 429) return result("UPSTREAM_RATE_LIMIT", "rate-limit");
	if (status >= 500) return result("UPSTREAM_UNAVAILABLE", "upstream-unavailable");
	if (status === 402) return result("UPSTREAM_QUOTA_EXCEEDED", "quota");
	if (status === 408) return result("UPSTREAM_REQUEST_TIMEOUT", "upstream-timeout");
	// A provider's 499 is a cancelled transport, not a model/parameter rejection.
	if (status === 499) return result("UPSTREAM_UNAVAILABLE", "upstream-cancelled");
	const error = packet?.error ?? packet;
	// Only bounded structured errors are inspected. Neither provider text nor any
	// parameter/message value is returned; diagnostics consist solely of enums.
	const text = typeof error === "string" ? error.slice(0, 8192)
		: error && typeof error === "object" && !Array.isArray(error)
			? [error.code, error.type, error.message, error.param].filter(value => typeof value === "string").map(value => value.slice(0, 8192)).join(" ").slice(0, 8192) : "";
	if (/quota|insufficient[_ -]?(?:quota|balance|credit|fund)|payment required|billing[_ -]limit/i.test(text)) return result("UPSTREAM_QUOTA_EXCEEDED", "quota");
	if (/\b(?:timeout|timed?\s*out|deadline exceeded)\b|超时/i.test(text)) return result("UPSTREAM_REQUEST_TIMEOUT", "upstream-timeout");
	if (/context[_ -]?(?:length|window).{0,40}(?:exceed|limit)|context.{0,40}(?:too long|exceed)|maximum context|too many tokens|\bprompt\s+is\s+too\s+long\b|\binput.{0,30}(?:too long|token.{0,20}(?:exceed|limit))|上下文.{0,20}(?:超出|超过|过长)/i.test(text)) return result("UPSTREAM_CONTEXT_LIMIT", "context-limit");
	if (/rate[_ -]?limit|too many requests/i.test(text)) return result("UPSTREAM_RATE_LIMIT", "rate-limit");
	// HTTP 403 is also used for account restrictions, content review and IP ACLs.
	// A bare vendor number (including 11140) cannot distinguish those causes.
	if (/content[_ -]?(?:filter|review|policy|moderation)|内容审核|内容.{0,12}(?:违规|不合规|被拒绝)/i.test(text)) return result("UPSTREAM_CONTENT_FILTER", "content-filter");
	if (/account.{0,60}(?:has been|is|was)?\s*(?:restricted|suspended|disabled|banned)|账号存在异常行为|账号.{0,20}(?:已被限制|被封禁|受限)/i.test(text)) return result("UPSTREAM_ACCOUNT_RESTRICTED", "account-restricted");
	if (/authentication[_ -]?(?:error|failed)|invalid[_ -]?(?:api[_ -]?key|credential)|(?:api[_ -]?key|credential).{0,40}(?:invalid|expired|missing)/i.test(text)
		|| status !== 403 && /unauthori[sz]ed/i.test(text)) return result("UPSTREAM_AUTH_FAILED", "authentication");
	if (status === 403) return result("UPSTREAM_ACCESS_DENIED", "access-denied");
	const clientCode = status >= 400 && status < 500 ? "UPSTREAM_BAD_REQUEST" : "UPSTREAM_UNAVAILABLE";
	if (/unknown[_ -]?model|model[_ -]?not[_ -]?found|model.{0,80}(?:does not exist|not found|not available)|模型.{0,20}(?:不存在|未找到)/i.test(text)) return result(clientCode, "unknown-model");
	// A provider may prefix a specific parameter error with generic service text.
	const parameterRejected = status === 400 && error && (error.code === "invalid_parameter" || error.type === "invalid_parameter"
		|| (error.code === "invalid_request_error" || error.type === "invalid_request_error")
			&& typeof error.param === "string" && error.param.trim().length > 0);
	if (!parameterRejected && /service unavailable|temporarily unavailable|server overloaded|no available (?:channel|provider)|upstream.{0,40}(?:error|failed|unavailable)|(?:connection|connect).{0,40}(?:refused|reset|failed|error)|无法连接|连接失败|暂时不可用|服务不可用/i.test(text)) return result("UPSTREAM_UNAVAILABLE", "upstream-unavailable");
	if (/reasoning_content/i.test(text) && /missing|required|must (?:be|include|contain)|not found|cannot be empty|缺少|必须/i.test(text)) return result(clientCode, "missing-reasoning-content");
	if (/(?:tool_calls?|tool_call_id|function_call)/i.test(text) && /respond|response|preced|follow|match|pair|missing|without|sequence|顺序|配对|缺少/i.test(text)) return result(clientCode, "tool-call-sequence");
	if (/(?:max_tokens|max_completion_tokens|max_output_tokens)/i.test(text) && /exceed|maximum|too (?:large|high)|less than|at most|range|between|must be|limit|大于|超过|范围/i.test(text)) return result(clientCode, "output-token-limit");
	if (/unsupported[_ -]?(?:parameter|param|field|value)|unknown[_ -]?(?:parameter|param|field)|unrecognized[_ -]?(?:parameter|param|field)|(?:parameter|param|field).{0,60}(?:not supported|unsupported|not allowed)|不支持.{0,20}参数/i.test(text)) return result(clientCode, "unsupported-parameter");
	if (parameterRejected || /invalid[_ -]?(?:parameter|param|argument)|missing[_ -]?required[_ -]?(?:parameter|param|field)|(?:parameter|param|field).{0,60}(?:invalid|required)|参数.{0,20}(?:错误|无效)/i.test(text)) return result(clientCode, "invalid-parameter");
	return result(clientCode, status >= 400 && status < 500 ? "bad-request-unclassified" : "upstream-error-unclassified");
}

async function rejectedResponseDetails(response, touch) {
	if ([401, 402, 408, 429, 499].includes(response.status) || response.status >= 500) return providerErrorDetails(response.status);
	if (!/application\/(?:[a-z0-9.+-]*\+)?json(?:\s*;|$)/i.test(response.headers.get("content-type") ?? "")) return providerErrorDetails(response.status);
	const chunks = []; let size = 0;
	const reader = response.body?.getReader();
	if (!reader) return providerErrorDetails(response.status);
	let timer;
	// Rejected responses must not hold a turn open while the provider drips a body.
	const deadline = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("Rejection body deadline")), 1000); timer.unref?.(); });
	try {
		for (;;) {
			const { done, value } = await Promise.race([reader.read(), deadline]);
			if (done) break;
			touch(); size += value.byteLength;
			if (size > 65536) return providerErrorDetails(response.status);
			chunks.push(Buffer.from(value));
		}
		if (size <= 65536) return providerErrorDetails(response.status, JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks))));
	} catch {}
	finally {
		clearTimeout(timer);
		void reader.cancel().catch(() => {});
		reader.releaseLock();
	}
	return providerErrorDetails(response.status);
}

function aborted(signal) {
	if (signal.aborted) throw cancellationFailure(signal);
}

function cancellationFailure(signal) {
	return signal.reason?.code && /^[A-Z][A-Z0-9_]{0,63}$/.test(signal.reason.code)
		? signal.reason : failure("REQUEST_CANCELLED", 499);
}

function withAbort(promise, signal) {
	return new Promise((resolve, reject) => {
		const onAbort = () => reject(cancellationFailure(signal));
		signal.addEventListener("abort", onAbort, { once: true });
		Promise.resolve(promise).then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
		// The caller already created this promise. Observe it even if cancellation
		// arrived during creation so a later rejection cannot terminate the bot.
		if (signal.aborted) onAbort();
	});
}

function readBody(req, limit, signal, observeBytes) {
	return new Promise((resolve, reject) => {
		const chunks = [];
		let size = 0;
		let finished = false;
		function finish(error) {
			if (finished) return;
			finished = true;
			req.removeListener("data", data);
			req.removeListener("end", end);
			req.removeListener("error", errored);
			req.removeListener("aborted", onAbort);
			signal.removeEventListener("abort", onAbort);
			if (error) { req.resume(); reject(error); }
			else resolve(Buffer.concat(chunks));
		}
		function data(chunk) {
			size += chunk.length;
			observeBytes?.(size);
			if (size > limit) finish(failure("REQUEST_TOO_LARGE", 413));
			else chunks.push(chunk);
		}
		function end() { finish(); }
		function errored() { finish(failure("INVALID_REQUEST", 400)); }
		function onAbort() { finish(failure("REQUEST_CANCELLED", 499)); }
		req.on("data", data);
		req.once("end", end);
		req.once("error", errored);
		req.once("aborted", onAbort);
		signal.addEventListener("abort", onAbort, { once: true });
		if (signal.aborted) onAbort();
	});
}

/** OpenAI counts include cached input and reasoning inside prompt/output totals. */
function totalUsage(usage) {
	if (!usage || typeof usage !== "object" || Array.isArray(usage)) return null;
	for (const key of ["total_tokens", "prompt_tokens", "completion_tokens"]) {
		if (Object.hasOwn(usage, key) && !validCount(usage[key])) return null;
	}
	const parts = (usage.prompt_tokens ?? 0) + (usage.completion_tokens ?? 0);
	if (!validCount(parts)) return null;
	const total = usage.total_tokens ?? (validCount(usage.prompt_tokens) && validCount(usage.completion_tokens) ? parts : null);
	if (!validCount(total) || parts > total) return null;
	const reasoning = usage.completion_tokens_details?.reasoning_tokens;
	if (reasoning !== undefined && (!validCount(reasoning) || usage.completion_tokens !== undefined && reasoning > usage.completion_tokens)) return null;
	return total;
}

function observeUsage(state, usage, allowPlaceholder = false) {
	if (usage === undefined || usage === null) return;
	if (typeof usage === "object" && !Array.isArray(usage)) {
		const cachedCandidate = usage.prompt_tokens_details?.cached_tokens ?? usage.prompt_cache_hit_tokens;
		if (validCount(cachedCandidate)) state.cachedTokens = Math.max(state.cachedTokens ?? 0, cachedCandidate);
	}
	if (allowPlaceholder && typeof usage === "object" && !Array.isArray(usage)) {
		const details = usage.prompt_tokens_details;
		if (Object.keys(usage).length === 1 && Object.hasOwn(usage, "prompt_tokens_details")
			&& details && typeof details === "object" && !Array.isArray(details)
			&& Object.keys(details).length === 1 && Object.hasOwn(details, "cached_tokens") && validCount(details.cached_tokens)) return;
		const counters = ["total_tokens", "prompt_tokens", "completion_tokens"].filter((key) => Object.hasOwn(usage, key));
		if (!Object.keys(usage).length || counters.length && counters.every((key) => usage[key] === null)) return;
	}
	const total = totalUsage(usage);
	if (total === null || state.valid && total < state.reported) state.invalid = true;
	if (total !== null) {
		state.reported = Math.max(state.reported, total);
		state.valid = true;
		if (validCount(usage.prompt_tokens)) {
			state.promptTokens = Math.max(state.promptTokens ?? 0, usage.prompt_tokens);
			state.hasPrompt = true;
		}
		if (validCount(usage.completion_tokens)) {
			state.completionTokens = Math.max(state.completionTokens ?? 0, usage.completion_tokens);
			state.hasCompletion = true;
		}
	}
}

// Used only when an accepted request ends without trustworthy final usage.
// This is an estimate, not a replacement for the provider's normal counters.
// Aggregate characters before rounding so smaller stream chunks cost no more.
function textSize(text) {
	if (typeof text !== "string") return { ascii: 0, unicode: 0 };
	let ascii = 0;
	let unicode = 0;
	for (let index = 0; index < text.length; index++) {
		const code = text.charCodeAt(index);
		if (code <= 0x7f) ascii++;
		else if (code <= 0x7ff) unicode += 2;
		else if (code >= 0xd800 && code <= 0xdbff && index + 1 < text.length
			&& text.charCodeAt(index + 1) >= 0xdc00 && text.charCodeAt(index + 1) <= 0xdfff) {
			unicode += 4; index++;
		} else unicode += 3; // BMP characters and isolated surrogate replacement.
	}
	return { ascii, unicode };
}

function estimatedTextTokens({ ascii, unicode }) {
	return Math.ceil(ascii / 4) + Math.ceil(unicode / 3);
}

function addText(size, text) {
	const next = textSize(text);
	size.ascii += next.ascii;
	size.unicode += next.unicode;
}

function addContent(size, content) {
	if (typeof content === "string") { addText(size, content); return 0; }
	let images = 0;
	if (Array.isArray(content)) for (const part of content) {
		if (!part || typeof part !== "object") continue;
		addText(size, part.text);
		// Encoded image bytes are not language tokens; do not charge base64 text.
		if (part.type === "image_url" && part.image_url) images++;
	}
	return images;
}

function inputEstimate(payload) {
	const size = { ascii: 0, unicode: 0 };
	let overhead = 3;
	for (const message of payload.messages) {
		overhead += 4 + addContent(size, message.content) * 1024;
		for (const field of ["name", "tool_call_id", "reasoning_content", "reasoning", "refusal"]) addText(size, message[field]);
		for (const call of Array.isArray(message.tool_calls) ? message.tool_calls : []) {
			overhead += 2;
			addText(size, call?.function?.name);
			addText(size, call?.function?.arguments);
		}
		addText(size, message.function_call?.name);
		addText(size, message.function_call?.arguments);
	}
	if (Array.isArray(payload.tools)) for (const tool of payload.tools) {
		const definition = tool?.function;
		if (!definition || typeof definition !== "object") continue;
		overhead += 4;
		addText(size, definition.name);
		addText(size, definition.description);
		if (definition.parameters !== undefined) addText(size, JSON.stringify(definition.parameters));
	}
	return overhead + estimatedTextTokens(size);
}

function observeOutput(state, packet) {
	if (!Array.isArray(packet.choices)) return;
	function field(key, value, delta) {
		if (typeof value !== "string" || !value.length) return;
		let size = state.fields.get(key);
		if (!size) state.fields.set(key, size = { ascii: 0, unicode: 0 });
		const next = textSize(value);
		if (delta) { size.ascii += next.ascii; size.unicode += next.unicode; }
		else {
			// Full response/message snapshots describe the same output seen so far.
			size.ascii = Math.max(size.ascii, next.ascii);
			size.unicode = Math.max(size.unicode, next.unicode);
		}
	}
	function inspectMessage(index, message, delta) {
		if (!message || typeof message !== "object") return;
		for (let f = 0; f < OBSERVE_TEXT_FIELDS.length; f++) {
			const name = OBSERVE_TEXT_FIELDS[f];
			const value = message[name];
			if (typeof value === "string") field(index + ":" + name, value, delta);
			else if (Array.isArray(value)) for (let partIndex = 0; partIndex < value.length; partIndex++) field(index + ":" + name + ":" + partIndex, value[partIndex]?.text, delta);
		}
		if (Array.isArray(message.tool_calls)) for (let callPosition = 0; callPosition < message.tool_calls.length; callPosition++) {
			const call = message.tool_calls[callPosition];
			const callIndex = validCount(call?.index) ? call.index : callPosition;
			const fn = call?.function;
			if (fn) for (let f = 0; f < OBSERVE_TOOL_FIELDS.length; f++) field(index + ":tool:" + callIndex + ":" + OBSERVE_TOOL_FIELDS[f], fn[OBSERVE_TOOL_FIELDS[f]], delta);
		}
		const fnCall = message.function_call;
		if (fnCall) for (let f = 0; f < OBSERVE_TOOL_FIELDS.length; f++) field(index + ":function:" + OBSERVE_TOOL_FIELDS[f], fnCall[OBSERVE_TOOL_FIELDS[f]], delta);
	}
	for (let position = 0; position < packet.choices.length; position++) {
		const choice = packet.choices[position];
		if (!choice || typeof choice !== "object") continue;
		const index = validCount(choice.index) ? choice.index : position;
		if (choice.delta) inspectMessage(index, choice.delta, true);
		if (choice.message) inspectMessage(index, choice.message, false);
	}
}

function outputEstimate(state) {
	const total = { ascii: 0, unicode: 0 };
	for (const size of state.fields.values()) { total.ascii += size.ascii; total.unicode += size.unicode; }
	return estimatedTextTokens(total);
}

function boundedInteger(value, fallback, minimum = 1, maximum = Number.MAX_SAFE_INTEGER) {
	const number = value ?? fallback;
	if (!Number.isSafeInteger(number) || number < minimum || number > maximum) throw failure("INVALID_RELAY_CONFIG");
	return number;
}

/** Keep the bot's transport capacity compatible with its million-token context.
 * This is a bounded byte setting, independent of model tokens or compaction.
 */
export function modelRelayBodyLimit(value) {
	if (value === undefined) return 24 * 1024 * 1024;
	const source = String(value);
	const bytes = Number(source);
	if (!/^[0-9]+$/.test(source) || !Number.isSafeInteger(bytes)
		|| bytes < 1024 * 1024 || bytes > 32 * 1024 * 1024) {
		throw new Error("TELEGRAM_MODEL_RELAY_MAX_BODY_BYTES must be an integer from 1048576 to 33554432 bytes");
	}
	return bytes;
}

/**
 * Trusted host-side model and billing transport. Container SDK usage is untrusted.
 * Scope capabilities carry no upstream credential and only work during a host turn.
 */
export function createModelRelay(options) {
	if (!options?.ledger?.getAccount || !options?.ledger?.recordUsage || typeof options.authorize !== "function" || typeof options.isAdmin !== "function") throw failure("INVALID_RELAY_CONFIG");
	if (options.blockIncompleteUsage !== undefined && typeof options.blockIncompleteUsage !== "boolean") throw failure("INVALID_RELAY_CONFIG");
	if (options.balanceAdmission !== undefined && !["reserved", "positive"].includes(options.balanceAdmission)) throw failure("INVALID_RELAY_CONFIG");
	if (options.onRequestError !== undefined && typeof options.onRequestError !== "function" || options.fetchImpl !== undefined && typeof options.fetchImpl !== "function"
		|| options.onUpstreamFallback !== undefined && typeof options.onUpstreamFallback !== "function"
		|| options.resolveUpstream !== undefined && typeof options.resolveUpstream !== "function"
		|| options.isUnlimited !== undefined && typeof options.isUnlimited !== "function"
		|| options.onRequestTiming !== undefined && typeof options.onRequestTiming !== "function") throw failure("INVALID_RELAY_CONFIG");
	if (options.upstreamFallbackBaseUrls !== undefined && !Array.isArray(options.upstreamFallbackBaseUrls)) throw failure("INVALID_RELAY_CONFIG");
	const endpoints = [...new Map([options.upstreamBaseUrl, ...(options.upstreamFallbackBaseUrls ?? [])]
		.map((baseUrl) => { const endpoint = upstreamEndpoint(baseUrl); return [endpoint.href, endpoint]; })).values()];
	const upstreamOrder = createUpstreamOrder(endpoints.length);
	if (typeof options.upstreamApiKey !== "string" || !options.upstreamApiKey || /[\r\n]/.test(options.upstreamApiKey)
		|| typeof options.model !== "string" || !options.model || options.model.length > 200) throw failure("INVALID_RELAY_CONFIG");
	const customPromptHost = options.customPromptHost;
	if (!customPromptHost || typeof customPromptHost.replaceMessages !== "function"
		|| !Number.isSafeInteger(customPromptHost.replacementByteDelta) || customPromptHost.replacementByteDelta < 0) throw failure("INVALID_RELAY_CONFIG");
	const config = {
		blockIncompleteUsage: options.blockIncompleteUsage ?? true,
		balanceAdmission: options.balanceAdmission ?? "reserved",
		host: options.host ?? "0.0.0.0",
		port: boundedInteger(options.port, 24081, 0, 65535),
		maxTokens: boundedInteger(options.maxTokens, 4096, 1, 1000000),
		maxBodyBytes: boundedInteger(options.maxBodyBytes, 4 * 1024 * 1024),
		maxResponseBytes: boundedInteger(options.maxResponseBytes, 32 * 1024 * 1024),
		maxFrameBytes: boundedInteger(options.maxFrameBytes, 1024 * 1024),
		maxConcurrent: boundedInteger(options.maxConcurrent, 12, 0),
		maxPerUser: boundedInteger(options.maxPerUser, 2),
		requestsPerMinute: boundedInteger(options.requestsPerMinute, 60),
		requestsPerTurn: boundedInteger(options.requestsPerTurn, 128, 0),
		maxScopes: boundedInteger(options.maxScopes, 256, 0),
		timeoutMs: boundedInteger(options.timeoutMs, 0, 0, 2147483647),
		inboundTimeoutMs: boundedInteger(options.inboundTimeoutMs, 30000, 1, 2147483647),
		idleTimeoutMs: boundedInteger(options.idleTimeoutMs, 75000, 0, 2147483647),
		progressTimeoutMs: boundedInteger(options.progressTimeoutMs, 0, 0, 2147483647),
		detachedDrainTimeoutMs: boundedInteger(options.detachedDrainTimeoutMs, 10000),
	};
	// Keep connection establishment bounded; unlimited response waits remain abortable.
	// Raise keepAliveTimeout from Undici's 4s default so multi-round turns reuse sockets.
	const upstreamDispatcher = !options.fetchImpl && config.timeoutMs === 0 && config.idleTimeoutMs === 0
		? new UnlimitedResponseAgent({ allowH2: false, connections: 512, connect: { timeout: 10000, noDelay: true }, keepAliveTimeout: 90000, keepAliveMaxTimeout: 300000 }) : undefined;
	const customPromptSpec = customPromptHost?.[CUSTOM_PROMPT_SPEC];
	const envWorkers = Number.parseInt(String(process.env.TELEGRAM_RELAY_JSON_WORKERS || ""), 10);
	const serializerWorkers = options.serializerWorkers
		?? (Number.isSafeInteger(envWorkers) && envWorkers >= 1 && envWorkers <= 16 ? envWorkers : 8);
	const payloadSerializer = createRelayJsonSerializer({
		workers: serializerWorkers,
		...(customPromptSpec ? { workerData: { customPrompt: customPromptSpec } } : {}),
	});
	const hostExpansionBytes = customPromptHost.replacementByteDelta;
	const scopes = new Map();
	const byToken = new Map();
	const recentTokens = new Map();
	const startedAt = Date.now();
	const forgedGraceMs = Number.isFinite(options.forgedProbeGraceMs) ? options.forgedProbeGraceMs : 600_000;
	const forgedThreshold = Number.isInteger(options.forgedProbeThreshold) && options.forgedProbeThreshold > 0 ? options.forgedProbeThreshold : 3;
	const forgedAttemptsByIp = new Map();
	function shouldReportForgedToken(req) {
		const nowMs = Date.now();
		if (nowMs - startedAt < forgedGraceMs) return false;
		const ip = String(req?.socket?.remoteAddress || "").replace(/^::ffff:/, "") || "unknown";
		const list = (forgedAttemptsByIp.get(ip) || []).filter((ts) => nowMs - ts < 60_000);
		list.push(nowMs);
		forgedAttemptsByIp.set(ip, list);
		if (forgedAttemptsByIp.size > 2048) {
			for (const [k, v] of forgedAttemptsByIp) {
				if (!v.length || nowMs - v.at(-1) >= 60_000) forgedAttemptsByIp.delete(k);
			}
		}
		return list.length >= forgedThreshold;
	}
	function recordRecentToken(tokenHash, userId) {
		recentTokens.delete(tokenHash);
		recentTokens.set(tokenHash, { userId, at: Date.now() });
		if (recentTokens.size > 4096) recentTokens.delete(recentTokens.keys().next().value);
	}
	function lookupRecentToken(tokenHash) {
		const rec = recentTokens.get(tokenHash);
		if (!rec) return null;
		if (Date.now() - rec.at > 900_000) { recentTokens.delete(tokenHash); return null; }
		return rec.userId;
	}
	function reportSecurityProbe(reason, req, userId = null) {
		if (typeof options.onSecurityProbe !== "function") return;
		try {
			const remoteAddress = String(req?.socket?.remoteAddress || "").replace(/^::ffff:/, "");
			const notified = options.onSecurityProbe({
				gateway: "model-relay", port: config.port, reason,
				method: String(req?.method || "").slice(0, 16),
				url: String(req?.url || "").slice(0, 128),
				remoteAddress, userId: userId || null,
			});
			if (notified?.then) void Promise.resolve(notified).catch(() => {});
		} catch {}
	}
	const users = new Map();
	const tasks = new Set();
	const sockets = new Set();
	let running = 0;
	let closing = false;
	let billingUnavailable = false;
	let startTask;
	let baseURL;
	let closeTask;

	function stateFor(userId) {
		let state = users.get(userId);
		if (!state) {
			state = { running: 0, reserved: 0, recent: [], tail: Promise.resolve(), blocked: false };
			users.set(userId, state);
		}
		return state;
	}
	function serial(user, action) {
		const promise = user.tail.then(action);
		user.tail = promise.catch(() => {});
		return promise;
	}
	function assertActive(scope, generation) {
		if (closing || billingUnavailable || scope.revoked || !scope.active || scope.generation !== generation || scope.failed || stateFor(scope.userId).blocked) throw failure("SCOPE_NOT_ACTIVE", 403);
		if (scope.turnFailure) throw failure(scope.turnFailure, 409, scope.turnRetryAfterSeconds);
	}
	function haltTurn(scope, code = "TURN_UPSTREAM_FAILED", except, retryAfterSeconds) {
		if (!scope) return;
		if (!scope.turnFailure) {
			scope.turnFailure = code;
			scope.turnRetryAfterSeconds = code === "UPSTREAM_RATE_LIMIT" && validRetryAfterSeconds(retryAfterSeconds) ? retryAfterSeconds : undefined;
		}
		for (const active of scope.requests) if (active !== except) active.controller.abort(failure(scope.turnFailure, 409, scope.turnRetryAfterSeconds));
	}

	async function finalizePayload(payload, tokenField, { skipIfTooLarge = false, signal, sizeHint = 0, timing } = {}) {
		const started = timing ? performance.now() : 0;
		let source;
		try { source = await payloadSerializer.serialize(payload, { signal, sizeHint }); }
		finally { if (timing) timing.serializeMs = (timing.serializeMs ?? 0) + Math.max(0, Math.round(performance.now() - started)); }
		if (signal) aborted(signal);
		const bytes = source.byteLength;
		if (bytes > config.maxBodyBytes) {
			if (skipIfTooLarge) return null;
			throw failure("REQUEST_TOO_LARGE", 413);
		}
		// A conservative UTF-8 upper bound keeps simultaneous requests from lending
		// one another the same balance. It is not the incomplete-usage estimate.
		return { payload, source, bytes, tokenField, reservation: chargedTokens(bytes + payload[tokenField] + 1024) };
	}

	async function payloadFor(raw, { selection = { model: options.model, effort: "max" }, signal, timing,
		maxTokens = config.maxTokens, conversationId, recoveryKeys = [], continuationKeys = [], needToolsHash = false } = {}) {
		if (customPromptSpec && raw.byteLength >= payloadSerializer.thresholdBytes) {
			const started = timing ? performance.now() : 0;
			let result;
			try {
				result = await payloadSerializer.prepareRaw(raw, {
					expectedModel: options.model, selection, maxTokens, configMaxTokens: config.maxTokens,
					maxBodyBytes: config.maxBodyBytes, conversationId, prependHostPrompt: true,
					recoveryKeys, continuationKeys, needToolsHash,
				}, { signal });
			} finally {
				if (timing) timing.serializeMs = (timing.serializeMs ?? 0) + Math.max(0, Math.round(performance.now() - started));
			}
			if (signal) aborted(signal);
			const bytes = result.source.byteLength;
			return {
				payload: undefined, source: result.source, bytes,
				tokenField: result.meta.tokenField, tokenLimit: result.meta.tokenLimit,
				reservation: chargedTokens(bytes + result.meta.tokenLimit + 1024),
				meta: result.meta,
			};
		}
		let body;
		try { body = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw)); }
		catch { throw failure("INVALID_REQUEST", 400); }
		return preparePayload(body, { selection, signal, timing, maxTokens, conversationId, sizeHint: raw.byteLength });
	}

	async function preparePayload(body, { prependHostPrompt = true, selection = { model: options.model, effort: "max" },
		signal, sizeHint = 0, timing, maxTokens = config.maxTokens, conversationId } = {}) {
		if (!body || typeof body !== "object" || Array.isArray(body) || body.model !== (prependHostPrompt ? options.model : selection.model)
			|| !Array.isArray(body.messages) || !body.messages.length
			|| body.stream !== undefined && typeof body.stream !== "boolean"
			|| body.n !== undefined && body.n !== 1) throw failure("INVALID_REQUEST", 400);
		// The bounded request body limits memory; a message-count cutoff rejects
		// valid long conversations before the model context budget is reached.
		for (const message of body.messages) {
			if (!message || typeof message !== "object" || Array.isArray(message) || !["system", "developer", "user", "assistant", "tool"].includes(message.role)) throw failure("INVALID_REQUEST", 400);
		}
		const payload = {};
		for (const field of BODY_FIELDS) if (Object.hasOwn(body, field)) payload[field] = body[field];
		if (conversationId !== undefined) payload.conversation_id = conversationId;
		// DSH owns prompt assembly and section ordering. Only expand its private slot.
		// Internal continuation payloads already contain the expansion.
		if (prependHostPrompt) payload.messages = customPromptHost.replaceMessages(body.messages);
		payload.model = selection.model;
		if (selection.effort !== null) payload.reasoning_effort = selection.effort === "off" ? "none" : selection.effort;
		payload.stream = body.stream === true;
		payload.n = 1;
		payload.store = false;
		const tokenField = body.max_completion_tokens !== undefined ? "max_completion_tokens" : "max_tokens";
		for (const field of ["max_tokens", "max_completion_tokens"]) {
			if (body[field] !== undefined && (!Number.isSafeInteger(body[field]) || body[field] < 1)) throw failure("INVALID_REQUEST", 400);
		}
		payload[tokenField] = Math.min(body[tokenField] ?? maxTokens, maxTokens, config.maxTokens);
		if (payload.stream) payload.stream_options = { include_usage: true };
		const serialization = { signal, sizeHint: sizeHint + (prependHostPrompt ? hostExpansionBytes : 0), timing };
		return finalizePayload(payload, tokenField, serialization);
	}

	async function handle(req, res) {
		const startedAt = performance.now();
		// Optional, content-free milestones. No request, response, header value,
		// user/scope identifier or model text is retained in this metadata object.
		const timing = options.onRequestTiming ? { upstreamAttempts: 0, inboundBytes: 0, bodyLimitBytes: config.maxBodyBytes } : undefined;
		const elapsed = () => Math.max(0, Math.round(performance.now() - startedAt));
		const mark = (field) => { if (timing && timing[field] === undefined) timing[field] = elapsed(); };
		let timingErrorCode;
		let contextRecoveryAllowed = false;
		let timingStatus;
		function observeTimingPacket(packet) {
			if (!timing) return;
			for (const choice of Array.isArray(packet.choices) ? packet.choices : []) {
				for (const message of [choice?.delta, choice?.message]) {
					if (!message || typeof message !== "object") continue;
					if (timing.firstReasoningMs === undefined
						&& (nonemptyProgressText(message.reasoning_content) || nonemptyProgressText(message.reasoning))) mark("firstReasoningMs");
					if (timing.firstTextMs === undefined && (nonemptyProgressText(message.content)
						|| Array.isArray(message.content) && message.content.some((part) => nonemptyProgressText(part?.text)))) mark("firstTextMs");
					if (timing.firstToolCallMs === undefined
						&& (Array.isArray(message.tool_calls) && message.tool_calls.length || message.function_call)) mark("firstToolCallMs");
				}
			}
			for (const field of ["firstReasoningMs", "firstTextMs", "firstToolCallMs"]) {
				if (timing[field] !== undefined && (timing.firstModelContentMs === undefined || timing[field] < timing.firstModelContentMs)) timing.firstModelContentMs = timing[field];
			}
			const usage = packet.usage;
			if (usage === undefined || usage === null) return;
			for (const [field, value] of [
				["usagePromptTokens", usage?.prompt_tokens], ["usageCompletionTokens", usage?.completion_tokens],
				["usageCachedTokens", usage?.prompt_tokens_details?.cached_tokens ?? usage?.prompt_cache_hit_tokens],
				["usageReasoningTokens", usage?.completion_tokens_details?.reasoning_tokens],
			]) if (validCount(value)) timing[field] = Math.max(timing[field] ?? 0, value);
		}
		let phase = "inbound";
		let upstreamStatus;
		let upstreamRejectionCategory;
		let upstreamEndpointIndex;
		let requestUpstreamOrder = upstreamOrder;
		let dispatched = false;
		let scope;
		let user;
		let request;
		let reservation = 0;
		let accepted = false;
		let admin = false;
		let unlimited = false;
		let settled;
		let upstream;
		let textOnlyRecovery;
		let textOnlyErrorPrefix = "TEXT_ONLY_RECOVERY_";
		let responseDetached = false;
		let streamCoalescer;
		let frameWriter;
		let streamStep;
		let toolCallStream = false;
		let upstreamComplete = false;
		let idleTimeout;
		let progressTimeout;
		let progressDeadline;
		let progressClosed = false;
		let detachedTimeout;
		const usage = { reported: 0, promptTokens: 0, cachedTokens: 0, completionTokens: 0, hasPrompt: false, hasCompletion: false, valid: false, invalid: false };
		let observedToolCall = false;
		const observedOutput = { fields: new Map() };
		let inputForEstimate;
		let inputSourceForEstimate;
		let estimatedInputTokens = 0;
		let estimatedOutputTokens = 0;
		let estimatedUsage = false;
		let settledUsageTokens = 0;
		const controller = new AbortController();
		const timeout = config.timeoutMs > 0 ? setTimeout(() => controller.abort(failure("UPSTREAM_REQUEST_TIMEOUT", 409)), config.timeoutMs) : undefined;
		timeout?.unref?.();
		const inboundTimeout = setTimeout(() => controller.abort(failure("INVALID_REQUEST", 408)), config.inboundTimeoutMs);
		inboundTimeout.unref?.();
		const touchUpstream = () => {
			clearTimeout(idleTimeout);
			if (config.idleTimeoutMs === 0) return;
			idleTimeout = setTimeout(() => controller.abort(failure("UPSTREAM_IDLE_TIMEOUT", 409)), config.idleTimeoutMs);
			idleTimeout.unref?.();
		};
		const stopProgressTimeout = () => {
			progressClosed = true;
			progressDeadline = undefined;
			if (progressTimeout !== undefined) clearTimeout(progressTimeout);
			progressTimeout = undefined;
		};
		const checkProgressTimeout = () => {
			progressTimeout = undefined;
			if (progressClosed || controller.signal.aborted || progressDeadline === undefined) return;
			const remaining = progressDeadline - performance.now();
			if (remaining <= 0) {
				if (timing) {
					const write = frameWriter?.snapshot();
					timing.progressTimeoutStage = write?.pendingWrite ? "downstream-write" : streamStep ?? phase;
					if (write) {
						timing.progressTimeoutWritePending = write.pendingWrite;
						timing.progressTimeoutWriteMs = Math.round(write.pendingWriteMs);
						timing.progressTimeoutWritableLength = write.writableLength;
						timing.progressTimeoutWritableNeedDrain = write.writableNeedDrain;
					}
				}
				controller.abort(failure("UPSTREAM_PROGRESS_TIMEOUT", 409)); return;
			}
			progressTimeout = setTimeout(checkProgressTimeout, remaining);
			progressTimeout.unref?.();
		};
		const touchProgressDeadline = () => {
			if (!progressClosed && config.progressTimeoutMs > 0 && !controller.signal.aborted)
				progressDeadline = performance.now() + config.progressTimeoutMs;
		};
		const startProgressTimeout = () => {
			touchProgressDeadline();
			if (progressClosed || controller.signal.aborted || progressDeadline === undefined || progressTimeout !== undefined) return;
			progressTimeout = setTimeout(checkProgressTimeout, config.progressTimeoutMs);
			progressTimeout.unref?.();
		};
		const touchModelProgress = (packet) => {
			if (!packetHasModelProgress(packet)) return;
			if (timing) {
				const at = elapsed();
				if (timing.lastModelProgressMs !== undefined) timing.maxModelProgressGapMs = Math.max(timing.maxModelProgressGapMs ?? 0, at - timing.lastModelProgressMs);
				timing.lastModelProgressMs = at;
				timing.modelProgressFrames = (timing.modelProgressFrames ?? 0) + 1;
			}
			// Hot streaming path updates only the monotonic deadline; the single
			// lazy timer reschedules itself only when it actually expires.
			touchProgressDeadline();
		};
		const cancelled = () => controller.abort();
		const disconnected = () => {
			if (responseDetached || upstreamComplete) return;
			responseDetached = true;
			streamCoalescer?.detach();
			// A disconnected tool stream may still have an upstream usage tail.
			// Bound that accounting drain; an abandoned ordinary response stops now.
			if (!accepted || !toolCallStream) controller.abort();
			else {
				detachedTimeout = setTimeout(() => controller.abort(failure("UPSTREAM_DRAIN_TIMEOUT", 409)), config.detachedDrainTimeoutMs);
				detachedTimeout.unref?.();
			}
		};
		req.once("aborted", cancelled);
		res.once("close", disconnected);
		res.on("error", disconnected);
		controller.signal.addEventListener("abort", stopProgressTimeout, { once: true });

		function recordProviderRejection(status, packet) {
			const rejection = providerErrorDetails(status, packet);
			rememberRejection(rejection, status);
			return rejection.code;
		}
		function rememberRejection(rejection, status) {
			upstreamRejectionCategory = rejection.category;
			// Endpoint health controls only the next new request. A timeout returned
			// as HTTP 400, or inside an accepted stream, does not authorize replay.
			if (upstreamEndpointIndex !== undefined && (FALLBACK_HTTP_STATUSES.has(status)
				|| PASSIVE_FAILURE_CATEGORIES.has(rejection.category))) requestUpstreamOrder?.failed(upstreamEndpointIndex);
		}

		async function settle(complete) {
			if (!accepted) return;
			if (!settled) {
				estimatedOutputTokens = outputEstimate(observedOutput);
				// A zero total contradicts observed generated text and cannot grant free output.
				if (usage.valid && usage.reported === 0 && estimatedOutputTokens > 0) usage.invalid = true;
				estimatedUsage = !complete || !usage.valid || usage.invalid;
				// Trustworthy upstream usage needs no full-history character scan.
				// Parse the retained wire Buffer lazily only when interrupted/missing-usage
				// settlement actually needs input estimation.
				if (estimatedUsage) estimatedInputTokens = inputEstimate(inputForEstimate ?? JSON.parse(inputSourceForEstimate.toString("utf8")));
				settledUsageTokens = estimatedUsage ? Math.max(usage.reported, estimatedInputTokens + estimatedOutputTokens) : usage.reported;
				const usageBreakdown = observedToolCall && !estimatedUsage && usage.hasPrompt && usage.hasCompletion
					? {
						promptTokens: usage.promptTokens,
						cachedTokens: Math.min(usage.cachedTokens, usage.promptTokens),
						completionTokens: usage.completionTokens,
					}
					: undefined;
				if (timing) {
					try { timing.usageChargedTokens = chargedTokens(settledUsageTokens, usageBreakdown); } catch {}
				}
				settled = Promise.resolve().then(() => options.ledger.recordUsage(scope.userId, settledUsageTokens, {
					admin,
					...(unlimited ? { freeUnlimited: true } : {}),
					...(usageBreakdown ? { usageBreakdown } : {}),
					...(estimatedUsage ? { incomplete: true, estimated: true } : {}),
				})).catch(() => {
					// A failed durable commit is never retried blindly: it could already
					// have published. Stop spending for every user while the shared
					// ledger is unavailable, until the process is repaired.
					billingUnavailable = true;
					user.blocked = true;
					for (const entry of scopes.values()) {
						entry.failed = true;
						for (const active of entry.requests) if (active !== request) active.controller.abort();
					}
					throw failure("BILLING_UNAVAILABLE", 503);
				});
			}
			await settled;
		}

		try {
			const bearer = /^Bearer ([a-f0-9]{64})$/.exec(req.headers.authorization ?? "");
			const bearerHash = bearer ? hash(bearer[1]) : null;
			if (req.method !== "POST" || req.url !== ROUTE) {
				const probedUid = bearerHash ? (byToken.get(bearerHash)?.userId || lookupRecentToken(bearerHash)) : null;
				reportSecurityProbe("invalid_route", req, probedUid);
				throw failure("ROUTE_NOT_AVAILABLE", 404);
			}
			if (!bearer) {
				reportSecurityProbe("missing_or_malformed_auth", req, null);
				throw failure("INVALID_SCOPE", 401);
			}
			scope = byToken.get(bearerHash);
			if (!scope) {
				if (!lookupRecentToken(bearerHash) && shouldReportForgedToken(req)) reportSecurityProbe("forged_scope_token", req, null);
				throw failure("INVALID_SCOPE", 401);
			}
			const generation = scope.generation;
			assertActive(scope, generation);
			// A new tool round may arrive before the previous socket's close event.
			const draining = [...scope.requests].filter((active) => active.isAccepted() && (active.isDetached() || active.hasToolCalls()));
			if (draining.length) {
				const drainStartedAt = performance.now();
				await withAbort(Promise.all(draining.map((active) => active.done)), controller.signal);
				if (timing) timing.priorDrainWaitMs = Math.max(0, Math.round(performance.now() - drainStartedAt));
				assertActive(scope, generation);
			}
			user = stateFor(scope.userId);
			const now = Date.now();
			user.recent = user.recent.filter((timestamp) => now - timestamp < 60000);
			if (config.maxConcurrent > 0 && running >= config.maxConcurrent || user.running >= config.maxPerUser || user.recent.length >= config.requestsPerMinute) throw failure("REQUEST_LIMIT", 429);
			user.recent.push(now);
			running++;
			user.running++;
			let finished;
			const done = new Promise((resolve) => { finished = resolve; });
			request = {
				controller, done, finished,
				holdsBalance: () => reservation > 0,
				isAccepted: () => accepted,
				isDetached: () => responseDetached || res.destroyed,
				hasToolCalls: () => toolCallStream,
			};
			scope.requests.add(request);
			const length = req.headers["content-length"];
			if (timing && length !== undefined && /^\d+$/.test(length) && Number.isSafeInteger(Number(length))) timing.inboundDeclaredBytes = Number(length);
			if (length !== undefined && (!/^\d+$/.test(length) || Number(length) > config.maxBodyBytes)) throw failure("REQUEST_TOO_LARGE", 413);
			if (!/^application\/json(?:\s*;|$)/i.test(req.headers["content-type"] ?? "")) throw failure("INVALID_CONTENT_TYPE", 415);
			const raw = await readBody(req, config.maxBodyBytes, controller.signal, (bytes) => { if (timing) timing.inboundBytes = bytes; });
			mark("inboundBodyMs");
			let requestEndpoints = endpoints;
			let requestApiKey = options.upstreamApiKey;
			let requestSelection = scope.turnSelection;
			let requestMaxTokens = config.maxTokens;
			const upstreamSessionId = hash(scope.id + "\0" + "ordinary");
			let conversationId;
			if (scope.turnRoute || options.resolveUpstream) {
				// Only the host chooses the provider. Keep one immutable route for the
				// whole turn, including subsequent tool rounds on this same scope.
				// A global switch never replays an in-flight request on another provider.
				const route = scope.turnRoute ?? await withAbort(options.resolveUpstream(scope.turnSelection), controller.signal);
				assertActive(scope, generation);
				aborted(controller.signal);
				if (!route || typeof route !== "object" || Array.isArray(route)
					|| typeof route.apiKey !== "string" || !route.apiKey || /[\r\n]/.test(route.apiKey)
					|| !route.selection || typeof route.selection.model !== "string" || !route.selection.model
					|| route.selection.model.length > 200 || /[\x00-\x20\x7f]/.test(route.selection.model)
					|| route.selection.effort !== null && !REASONING_EFFORTS.has(route.selection.effort)) throw failure("INVALID_UPSTREAM_CONFIG", 503);
				requestEndpoints = [upstreamEndpoint(route.baseUrl)];
				requestApiKey = route.apiKey;
				requestSelection = Object.freeze({ model: route.selection.model, effort: route.selection.effort });
				// Trae selects a sticky account from the body, and can use the same
				// host-owned conversation ID for upstream prompt-cache reuse.
				if (route.id === "trae") conversationId = upstreamSessionId;
				if (Number.isSafeInteger(route.capacity?.maxOutputTokens) && route.capacity.maxOutputTokens > 0) {
					requestMaxTokens = Math.min(requestMaxTokens, route.capacity.maxOutputTokens);
				}
				requestUpstreamOrder = null;
			}
			const recoveryVersionAtStart = scope.recoveryVersion;
			let prepared = await payloadFor(raw, {
				selection: requestSelection, signal: controller.signal, timing,
				maxTokens: requestMaxTokens, conversationId,
				recoveryKeys: scope.textOnlyRecoveries.size ? [...scope.textOnlyRecoveries.keys()] : [],
				continuationKeys: scope.textOnlyContinuations.size ? [...scope.textOnlyContinuations.keys()] : [],
				needToolsHash: Boolean(timing),
			});
			assertActive(scope, generation);
			aborted(controller.signal);
			if (prepared.meta && scope.recoveryVersion === recoveryVersionAtStart) {
				if (prepared.meta.matchedRecoveryKey !== undefined) {
					textOnlyRecovery = scope.textOnlyRecoveries.get(prepared.meta.matchedRecoveryKey);
				} else if (prepared.meta.matchedContinuationKey !== undefined) {
					textOnlyRecovery = scope.textOnlyContinuations.get(prepared.meta.matchedContinuationKey);
					if (textOnlyRecovery) textOnlyErrorPrefix = "TEXT_ONLY_CONTINUATION_";
				}
				if (!textOnlyRecovery) {
					if (prepared.meta.recoveryMismatch) throw failure("TEXT_ONLY_RECOVERY_MISMATCH", 409);
					if (prepared.meta.recoveryStale) throw failure("TEXT_ONLY_RECOVERY_STALE", 409);
					if (prepared.meta.continuationMismatch) throw failure("TEXT_ONLY_CONTINUATION_MISMATCH", 409);
					if (prepared.meta.continuationStale) throw failure("TEXT_ONLY_CONTINUATION_STALE", 409);
				}
			} else {
				const payloadObj = prepared.payload ?? JSON.parse(prepared.source.toString("utf8"));
				const lastInput = lastUserText(payloadObj.messages);
				textOnlyRecovery = scope.textOnlyRecoveries.get(lastInput);
				if (!textOnlyRecovery) {
					textOnlyRecovery = scope.textOnlyContinuations.get(lastInput);
					if (textOnlyRecovery) textOnlyErrorPrefix = "TEXT_ONLY_CONTINUATION_";
				}
				if (!textOnlyRecovery) {
					// A delayed SDK request must not regain tools after its capability has
					// closed or its turn ended. Only the last user input is reserved;
					// recovery references in ordinary earlier history have no effect.
					const variants = lastUserTextVariants(payloadObj.messages);
					if ([...scope.textOnlyRecoveries.keys()].some((input) => variants.some((text) => text.includes(input)))) throw failure("TEXT_ONLY_RECOVERY_MISMATCH", 409);
					if (variants.some((text) => text.includes(TEXT_ONLY_RECOVERY_CUE + "\nRecovery reference: "))) throw failure("TEXT_ONLY_RECOVERY_STALE", 409);
					if ([...scope.textOnlyContinuations.keys()].some((input) => variants.some((text) => text.includes(input)))) throw failure("TEXT_ONLY_CONTINUATION_MISMATCH", 409);
					if (variants.some((text) => text.includes(TEXT_ONLY_CONTINUATION_REFERENCE.trimStart()))) throw failure("TEXT_ONLY_CONTINUATION_STALE", 409);
				}
			}
			if (textOnlyRecovery) {
				if (textOnlyRecovery.closed || textOnlyRecovery.claimed || textOnlyRecovery.generation !== generation) throw failure(textOnlyErrorPrefix + "REPLAY", 409);
				// Claim synchronously before admission can yield: a capability permits one
				// request, including when an SDK retries or submits concurrent requests.
				textOnlyRecovery.claimed = true;
				if (!prepared.payload && customPromptSpec) {
					const started = timing ? performance.now() : 0;
					let stripped;
					try {
						stripped = await payloadSerializer.prepareRaw(prepared.source, {
							expectedModel: requestSelection.model, selection: requestSelection, maxTokens: requestMaxTokens,
							configMaxTokens: config.maxTokens, maxBodyBytes: config.maxBodyBytes, conversationId,
							prependHostPrompt: false, stripTools: true, needToolsHash: Boolean(timing),
						}, { signal: controller.signal });
					} finally {
						if (timing) timing.serializeMs = (timing.serializeMs ?? 0) + Math.max(0, Math.round(performance.now() - started));
					}
					prepared = {
						payload: undefined, source: stripped.source, bytes: stripped.source.byteLength,
						tokenField: stripped.meta.tokenField, tokenLimit: stripped.meta.tokenLimit,
						reservation: chargedTokens(stripped.source.byteLength + stripped.meta.tokenLimit + 1024),
						meta: stripped.meta,
					};
				} else {
					prepared.payload ??= JSON.parse(prepared.source.toString("utf8"));
					prepared.payload.tools = [];
					prepared.payload.tool_choice = "none";
					delete prepared.payload.parallel_tool_calls;
					// Revalidate the already-parsed plain JSON object. A stringify/parse
					// round trip here would serialize the same large history twice.
					prepared = await preparePayload(prepared.payload, { prependHostPrompt: false, selection: requestSelection,
						signal: controller.signal, sizeHint: prepared.bytes, timing, maxTokens: requestMaxTokens, conversationId });
				}
				assertActive(scope, generation);
				aborted(controller.signal);
			}
			inputForEstimate = prepared.payload;
			inputSourceForEstimate = prepared.source;
			if (timing) {
				const isStreamPayload = prepared.meta ? prepared.meta.stream : prepared.payload.stream;
				const toolCount = prepared.meta ? prepared.meta.toolCount : (Array.isArray(prepared.payload.tools) ? prepared.payload.tools.length : 0);
				const toolChoiceNone = prepared.meta ? prepared.meta.toolChoiceNone : prepared.payload.tool_choice === "none";
				timing.requestBytes = prepared.bytes;
				timing.stream = isStreamPayload;
				timing.cacheSystemVariant = "ordinary-v2";
				timing.cacheRequestMode = textOnlyRecovery
					? textOnlyErrorPrefix === "TEXT_ONLY_CONTINUATION_" ? "continuation" : "recovery"
					: !toolChoiceNone && toolCount ? "tools" : "text";
				timing.cacheToolCount = toolCount;
				// Compare the catalog within this scope; retain no catalog content in telemetry.
				const catalogHash = prepared.meta?.toolsHash ?? hash(JSON.stringify(prepared.payload.tools ?? []));
				if (scope.cacheCatalogHash !== undefined) timing.cacheToolsChanged = scope.cacheCatalogHash !== catalogHash;
				scope.cacheCatalogHash = catalogHash;
			}
			mark("preparedMs");
			clearTimeout(inboundTimeout);
			phase = "admission";
			const admit = () => serial(user, async () => {
				assertActive(scope, generation);
				if (await withAbort(options.authorize(scope.userId, { signal: controller.signal, retryTransient: true }), controller.signal) !== true) throw failure("USER_NOT_AUTHORIZED", 403);
				mark("authorizedMs");
				admin = await withAbort(options.isAdmin(scope.userId), controller.signal) === true;
				unlimited = !admin && typeof options.isUnlimited === "function"
					? await withAbort(options.isUnlimited(scope.userId), controller.signal) === true : false;
				const billingExempt = admin || unlimited;
				const account = await withAbort(options.ledger.getAccount(scope.userId), controller.signal);
				mark("accountReadMs");
				assertActive(scope, generation);
				if (textOnlyRecovery?.closed) throw failure(textOnlyErrorPrefix + "REPLAY", 409);
				aborted(controller.signal);
				if (!account || !billingExempt && config.blockIncompleteUsage && account.pendingUsageTurns > 0) throw failure("TOKEN_BALANCE_REQUIRED", 402);
				if (!billingExempt) {
					const available = account.balanceTokens - user.reserved;
					if (config.balanceAdmission === "positive") {
						if (account.balanceTokens <= 0) throw failure("TOKEN_BALANCE_REQUIRED", 402);
						if (available <= 0) {
							const holders = [...scopes.values()].filter((entry) => entry.userId === scope.userId)
								.flatMap((entry) => [...entry.requests]).filter((active) => active !== request && active.holdsBalance());
							if (!holders.length) throw failure("BILLING_UNAVAILABLE", 503);
							return { pending: Promise.all(holders.map((active) => active.done)) };
						}
						// Estimates only coordinate simultaneous calls; actual usage can
						// exhaust the balance after an already admitted call completes.
						reservation = Math.min(prepared.reservation, available);
					} else {
						if (available < prepared.reservation) {
							// Keep the original UTF-8 bound when lowering output to fit this
							// request's share of the balance, including concurrent reservations.
							const tokenBudget = available > 0 ? BigInt(available) / 9n : 0n;
							const outputBudget = tokenBudget - BigInt(prepared.bytes + 1024);
							if (outputBudget < 1n) throw failure("TOKEN_BALANCE_REQUIRED", 402);
							const adjustPayload = prepared.payload ?? JSON.parse(prepared.source.toString("utf8"));
							adjustPayload[prepared.tokenField] = Math.min(adjustPayload[prepared.tokenField], Number(outputBudget));
							const adjusted = await finalizePayload(adjustPayload, prepared.tokenField,
								{ signal: controller.signal, sizeHint: prepared.bytes, timing });
							assertActive(scope, generation);
							aborted(controller.signal);
							if (textOnlyRecovery?.closed) throw failure(textOnlyErrorPrefix + "REPLAY", 409);
							prepared = adjusted;
							inputForEstimate = prepared.payload;
							inputSourceForEstimate = prepared.source;
						}
						if (available < prepared.reservation) throw failure("TOKEN_BALANCE_REQUIRED", 402);
						reservation = prepared.reservation;
					}
					user.reserved += reservation;
				}
			});
			while (true) {
				const waiting = await admit();
				if (!waiting) break;
				// Settlement must be able to run while admission waits for funds.
				await withAbort(waiting.pending, controller.signal);
			}
			mark("admittedMs");
			let fallbackCause;
			const candidates = requestUpstreamOrder?.order() ?? [0];
			let activeEndpointUrl;
			let activeApiKey = requestApiKey;
			let activeSelection = requestSelection;
			let activeSource = prepared.source;
			const triedFallbackModels = new Set(activeSelection?.model ? [activeSelection.model] : []);
			let sameModelStatusRetried = false;
			let fallbackRoutesPromise = null;
			let fallbackRoutes = null;
			let fallbackRouteIndex = 0;
			let transientConnectRetries = 0;
			const maxTransientConnectRetries = typeof options.resolveFallbackModels === "function" ? 8 : 0;
			let skipBudget = false;
			for (let attempt = 0; attempt < candidates.length; attempt++) {
				const endpointIndex = candidates[attempt];
				assertActive(scope, generation);
				if (textOnlyRecovery?.closed) throw failure(textOnlyErrorPrefix + "REPLAY", 409);
				aborted(controller.signal);
				// Every endpoint consumes a turn attempt and minute budget. Retain one
				// balance reservation and settle only the accepted attempt below.
				if (!skipBudget) {
					if (config.requestsPerTurn > 0 && scope.requestCount >= config.requestsPerTurn) {
						haltTurn(scope, "TURN_REQUEST_LIMIT");
						throw failure("TURN_REQUEST_LIMIT", 409);
					}
					if (attempt > 0) {
						const now = Date.now();
						user.recent = user.recent.filter((timestamp) => now - timestamp < 60000);
						if (user.recent.length >= config.requestsPerMinute) throw failure("REQUEST_LIMIT", 429);
						user.recent.push(now);
					}
					scope.requestCount++;
				}
				skipBudget = false;
				// Unknown send state must still retain incomplete usage accounting.
				accepted = true;
				dispatched = true;
				phase = "sending";
				upstreamEndpointIndex = endpointIndex;
				upstreamStatus = undefined;
				upstreamRejectionCategory = undefined;
				touchUpstream();
				try {
					mark("dispatchMs");
					// Start before headers/first content; only generated content renews
					// this budget, never keepalives, role markers, or empty deltas.
					startProgressTimeout();
					if (timing) {
						timing.upstreamAttempts++;
						timing.activeAttemptDispatchMs = elapsed();
						delete timing.upstreamHeadersMs;
						delete timing.activeAttemptHeadersMs;
						delete timing.responseEncoding;
					}
					const pendingUpstream = (options.fetchImpl ?? (upstreamDispatcher ? undiciFetch : fetch))(activeEndpointUrl ?? requestEndpoints[endpointIndex], {
						method: "POST", redirect: "manual", signal: controller.signal,
						...(upstreamDispatcher ? { dispatcher: upstreamDispatcher } : {}),
						// The upstream uses this opaque host-owned key only for the authorized
						// bot's bounded long-conversation cache pool. Client headers never choose it.
						headers: { "content-type": "application/json", authorization: "Bearer " + activeApiKey,
							"x-deepseeknb-cache-session": upstreamSessionId,
							"x-session-id": upstreamSessionId },
						body: activeSource,
					});
					if (fallbackCause) {
						try {
							const notified = options.onUpstreamFallback?.({ ...fallbackCause, fromAttempt: attempt, toAttempt: attempt + 1 });
							if (notified?.then) void Promise.resolve(notified).catch(() => {});
						} catch {}
					}
					phase = "awaiting-headers";
					upstream = await pendingUpstream;
					if (timing) {
						timing.upstreamHeadersMs = elapsed();
						timing.activeAttemptHeadersMs = timing.upstreamHeadersMs - timing.activeAttemptDispatchMs;
						const encoding = upstream.headers.get("content-encoding")?.trim().toLowerCase() || "identity";
						timing.responseEncoding = ["identity", "gzip", "deflate", "br", "zstd"].includes(encoding) ? encoding : "other";
					}
				} catch (error) {
					if (!canFailoverBeforeHttp(error)) throw error;
					accepted = false;
					if (controller.signal.aborted) throw error;
					requestUpstreamOrder?.failed(endpointIndex);
					if (attempt + 1 >= candidates.length) {
						if (maxTransientConnectRetries > 0 && transientConnectRetries < maxTransientConnectRetries
							&& canFailoverBeforeHttp(error, RETRY_CONNECT_CODES)) {
							transientConnectRetries++;
							const delay = 800 + Math.floor(Math.random() * 400);
							await timers.setTimeout(delay, undefined, { signal: controller.signal });
							assertActive(scope, generation);
							if (textOnlyRecovery?.closed) throw failure(textOnlyErrorPrefix + "REPLAY", 409);
							fallbackCause = { code: "UPSTREAM_CONNECTION_FAILED" };
							skipBudget = true;
							attempt--;
							continue;
						}
						// Reconnect only an initial text request that never reached HTTP.
						// Each later dispatch consumes the existing turn and rate budgets.
						const ordinaryText = prepared.meta
							? (!prepared.meta.toolCount || prepared.meta.toolChoiceNone)
							: (!prepared.payload.tools?.length || prepared.payload.tool_choice === "none");
						const lastRole = prepared.meta ? prepared.meta.lastMessageRole : prepared.payload.messages.at(-1)?.role;
						const hasLastUser = prepared.meta ? prepared.meta.hasLastUserText : lastUserText(prepared.payload.messages) !== undefined;
						if (candidates.length !== 1 || scope.requestCount !== 1 || !ordinaryText
							|| lastRole !== "user" || textOnlyRecovery
							|| !hasLastUser
							|| !canFailoverBeforeHttp(error, RETRY_CONNECT_CODES)) throw error;
						const delay = 150 + Math.floor(Math.random() * 150);
						await timers.setTimeout(delay, undefined, { signal: controller.signal });
						assertActive(scope, generation);
						if (await withAbort(options.authorize(scope.userId, { signal: controller.signal, retryTransient: true }), controller.signal) !== true
							|| (await withAbort(options.isAdmin(scope.userId), controller.signal) === true) !== admin)
							throw failure("USER_NOT_AUTHORIZED", 403);
						unlimited = !admin && typeof options.isUnlimited === "function"
							? await withAbort(options.isUnlimited(scope.userId), controller.signal) === true : false;
						if (!admin && !unlimited) {
							const account = await withAbort(options.ledger.getAccount(scope.userId), controller.signal);
							if (!account || account.balanceTokens < reservation || config.blockIncompleteUsage && account.pendingUsageTurns > 0)
								throw failure("TOKEN_BALANCE_REQUIRED", 402);
						}
						if (scope.requestCount !== 1) throw error;
						candidates.push(endpointIndex);
						continue;
					}
					fallbackCause = { code: "UPSTREAM_CONNECTION_FAILED" };
					continue;
				}
				upstreamStatus = upstream.status;
				touchUpstream();
				if (upstream.ok) { requestUpstreamOrder?.succeeded(endpointIndex); break; }
				accepted = false;
				phase = "response";
				const rejection = await rejectedResponseDetails(upstream, touchUpstream);
				const code = rejection.code;
				rememberRejection(rejection, upstream.status);
				await upstream.body?.cancel().catch(() => {});
				if (attempt + 1 >= candidates.length || !FALLBACK_HTTP_STATUSES.has(upstream.status)) {
					const canSeamlessRetry = typeof options.resolveFallbackModels === "function"
						&& !controller.signal.aborted
						&& (upstream.status === 429 || upstream.status === 502 || upstream.status === 503
							|| (fallbackRoutes !== null && upstream.status === 403));
					if (canSeamlessRetry) {
						if (!sameModelStatusRetried && upstream.status !== 403) {
							sameModelStatusRetried = true;
							const retryDelay = 500 + Math.floor(Math.random() * 400);
							await timers.setTimeout(retryDelay, undefined, { signal: controller.signal });
							assertActive(scope, generation);
							if (textOnlyRecovery?.closed) throw failure(textOnlyErrorPrefix + "REPLAY", 409);
							fallbackCause = { code, upstreamStatus: upstream.status };
							skipBudget = true;
							attempt--;
							continue;
						}
						if (fallbackRoutes === null) {
							try {
								fallbackRoutesPromise ??= Promise.resolve(
									options.resolveFallbackModels(activeSelection?.model, activeSelection?.effort ?? null, [...triedFallbackModels])
								);
								const resolved = await withAbort(fallbackRoutesPromise, controller.signal);
								fallbackRoutes = Array.isArray(resolved) ? resolved : [];
							} catch {
								fallbackRoutes = [];
							}
						}
						let switchedFallback = false;
						while (fallbackRouteIndex < fallbackRoutes.length) {
							const fbRoute = fallbackRoutes[fallbackRouteIndex++];
							if (!fbRoute || typeof fbRoute !== "object" || Array.isArray(fbRoute)
								|| typeof fbRoute.apiKey !== "string" || !fbRoute.apiKey || /[\r\n]/.test(fbRoute.apiKey)
								|| !fbRoute.selection || typeof fbRoute.selection.model !== "string" || !fbRoute.selection.model
								|| fbRoute.selection.model.length > 200 || /[\x00-\x20\x7f]/.test(fbRoute.selection.model)
								|| (fbRoute.selection.effort !== null && !REASONING_EFFORTS.has(fbRoute.selection.effort))) continue;
							if (triedFallbackModels.has(fbRoute.selection.model)) continue;
							triedFallbackModels.add(fbRoute.selection.model);
							const fromModel = activeSelection?.model || options.model;
							const nextSelection = Object.freeze({ model: fbRoute.selection.model, effort: fbRoute.selection.effort });
							try {
								const basePayload = prepared.payload ?? JSON.parse(prepared.source.toString("utf8"));
								const swappedPayload = { ...basePayload, model: nextSelection.model };
								if (nextSelection.effort !== null) {
									swappedPayload.reasoning_effort = nextSelection.effort === "off" ? "none" : nextSelection.effort;
								} else {
									delete swappedPayload.reasoning_effort;
								}
								if (Number.isSafeInteger(fbRoute.capacity?.maxOutputTokens) && fbRoute.capacity.maxOutputTokens > 0) {
									const tf = swappedPayload.max_completion_tokens !== undefined ? "max_completion_tokens" : "max_tokens";
									if (Number.isSafeInteger(swappedPayload[tf])) {
										swappedPayload[tf] = Math.min(swappedPayload[tf], fbRoute.capacity.maxOutputTokens);
									}
								}
								activeSource = Buffer.from(JSON.stringify(swappedPayload), "utf8");
								activeEndpointUrl = upstreamEndpoint(fbRoute.baseUrl);
								activeApiKey = fbRoute.apiKey;
								activeSelection = nextSelection;
								fallbackCause = { code, upstreamStatus: upstream.status };
								try {
									const notified = options.onModelFallback?.({ code, upstreamStatus: upstream.status, fromModel, toModel: nextSelection.model });
									if (notified?.then) void Promise.resolve(notified).catch(() => {});
								} catch {}
								switchedFallback = true;
								break;
							} catch {}
						}
						if (switchedFallback) {
							assertActive(scope, generation);
							if (textOnlyRecovery?.closed) throw failure(textOnlyErrorPrefix + "REPLAY", 409);
							skipBudget = true;
							attempt--;
							continue;
						}
					}
					if (upstream.status === 429) throw failure(code, 429, parseRetryAfterSeconds(upstream.headers.get("retry-after")));
					throw failure(code, 502);
				}
				fallbackCause = { code, upstreamStatus: upstream.status };
			}
			const isStream = prepared.meta ? prepared.meta.stream : prepared.payload.stream;
			if (isStream) {
				phase = "streaming";
				if (timing) { timing.sseInputPackets = 0; timing.sseForwardedPackets = 0; }
				if (!/text\/event-stream/i.test(upstream.headers.get("content-type") ?? "")) throw failure("INVALID_UPSTREAM_RESPONSE", 502);
				if (!responseDetached) res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-store", "x-accel-buffering": "no" });
				timingStatus = 200;
				const decoder = new TextDecoder("utf-8", { fatal: true });
				let buffer = "";
				let frameLines = [];
				let frameSize = 0;
				let totalBytes = 0;
				let done = false;
				let streamError = false;
				frameWriter = createFrameWriter(res, controller.signal, { onError: () => disconnected() });
				async function emitFrame(frame) {
					if (responseDetached) return;
					try { await frameWriter.write(frame); mark("firstForwardedFrameMs"); }
					catch (error) {
						if (controller.signal.aborted || error?.code !== "REQUEST_CANCELLED") throw error;
						disconnected();
						aborted(controller.signal);
					}
				}
				streamCoalescer = createSseDeltaCoalescer({ write: async (frame) => {
					await emitFrame(frame);
					if (timing && !responseDetached) timing.sseForwardedPackets = Math.min(Number.MAX_SAFE_INTEGER, timing.sseForwardedPackets + 1);
				}, signal: controller.signal,
					onError: (error) => controller.abort(error?.code && /^[A-Z][A-Z0-9_]{0,63}$/.test(error.code)
						? error : connectionFailure(error)) });
				async function dispatch() {
					// Single-line data events dominate token streams. Avoid temporary
					// filter/map arrays and a regexp for every upstream packet.
					let data = "";
					let dataLines = 0;
					for (const line of frameLines) {
						if (!line.startsWith("data:")) continue;
						if (dataLines++) data += "\n";
						data += line.slice(line[5] === " " ? 6 : 5);
					}
					frameLines = [];
					frameSize = 0;
					if (!data) return;
					mark("firstSseDataMs");
					if (data === "[DONE]") {
						done = true;
						streamStep = "completion";
						stopProgressTimeout();
						if (!responseDetached) await streamCoalescer.flush();
						await settle(!streamError);
						upstreamComplete = !streamError;
						await emitFrame("data: [DONE]\n\n");
						if (!responseDetached) res.end();
						return;
					}
					let packet;
					try { packet = JSON.parse(data); }
					catch { throw failure("INVALID_UPSTREAM_RESPONSE", 502); }
					if (!packet || typeof packet !== "object" || Array.isArray(packet)) throw failure("INVALID_UPSTREAM_RESPONSE", 502);
					if (timing) {
						timing.sseInputPackets = Math.min(Number.MAX_SAFE_INTEGER, timing.sseInputPackets + 1);
						timing.sseLastInputKind = packetHasToolCalls(packet) ? "tool"
							: Array.isArray(packet.choices) && packet.choices.some(choice => choice?.finish_reason != null) ? "finish"
							: packetHasModelProgress(packet) ? "content" : packet.usage != null ? "usage" : "other";
					}
					if (packetHasToolCalls(packet)) observedToolCall = true;
					observeUsage(usage, packet.usage, true);
					observeOutput(observedOutput, packet);
					observeTimingPacket(packet);
					touchModelProgress(packet);
					if (textOnlyRecovery && packetHasToolCalls(packet)) throw failure(textOnlyErrorPrefix + "TOOL_CALL", 502);
					if (Array.isArray(packet.choices) && packet.choices.some((choice) =>
						Array.isArray(choice?.delta?.tool_calls) && choice.delta.tool_calls.length || choice?.delta?.function_call)) toolCallStream = true;
					if (packet.error !== undefined && packet.error !== null) {
						streamError = true;
						throw failure(recordProviderRejection(0, packet), 502);
					} else {
						if (!responseDetached) {
							streamStep = "coalescer";
							await streamCoalescer.push(packet, "data: " + data + "\n\n");
						}
						if (!responseDetached && timing?.firstTextMs !== undefined) mark("firstTextForwardedMs");
						if (!responseDetached && timing?.firstReasoningMs !== undefined) mark("firstReasoningForwardedMs");
					}
				}
				async function consume(text, eof = false) {
					buffer += text;
					let pos = 0;
					const len = buffer.length;
					let nextCr = buffer.indexOf("\r", 0);
					while (!done && pos < len) {
						const lf = buffer.indexOf("\n", pos);
						if (nextCr !== -1 && nextCr < pos) nextCr = buffer.indexOf("\r", pos);
						let index;
						if (lf === -1) index = nextCr;
						else if (nextCr === -1 || lf < nextCr) index = lf;
						else index = nextCr;
						if (index === -1 || buffer.charCodeAt(index) === 13 && index === len - 1 && !eof) break;
						const width = buffer.charCodeAt(index) === 13 && index + 1 < len && buffer.charCodeAt(index + 1) === 10 ? 2 : 1;
						const line = buffer.slice(pos, index);
						pos = index + width;
						if (line === "") await dispatch();
						else { frameLines.push(line); frameSize += Buffer.byteLength(line) + 1; }
						if (frameSize > config.maxFrameBytes) throw failure("RESPONSE_TOO_LARGE", 502);
					}
					if (pos > 0) buffer = pos < len ? buffer.slice(pos) : "";
					if (!done && Buffer.byteLength(buffer) + frameSize > config.maxFrameBytes) throw failure("RESPONSE_TOO_LARGE", 502);
					if (eof && !done && (buffer || frameLines.length)) {
						if (buffer) frameLines.push(buffer);
						buffer = "";
						await dispatch();
					}
				}
				streamStep = "upstream-read";
				for await (const chunk of upstream.body) {
					touchUpstream();
					if (chunk.byteLength) mark("firstUpstreamChunkMs");
					totalBytes += chunk.byteLength;
					if (totalBytes > config.maxResponseBytes) throw failure("RESPONSE_TOO_LARGE", 502);
					await consume(decoder.decode(chunk, { stream: true }));
					if (done) break;
					streamStep = "upstream-read";
				}
				if (!done) await consume(decoder.decode(), true);
				if (!done) {
					await settle(false);
					throw failure("UPSTREAM_STREAM_INTERRUPTED", 502);
				}
			} else {
				phase = "response";
				const chunks = [];
				let size = 0;
				for await (const chunk of upstream.body) {
					touchUpstream();
					// Nonstream JSON has no decoded deltas before EOF; arriving body
					// bytes are its progress signal, while headers alone are not.
					if (chunk.byteLength) touchProgressDeadline();
					if (chunk.byteLength) mark("firstUpstreamChunkMs");
					size += chunk.byteLength;
					if (size > config.maxResponseBytes) throw failure("RESPONSE_TOO_LARGE", 502);
					chunks.push(Buffer.from(chunk));
				}
				let packet;
				try { packet = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks))); }
				catch { throw failure("INVALID_UPSTREAM_RESPONSE", 502); }
				if (!packet || typeof packet !== "object" || Array.isArray(packet)) throw failure("INVALID_UPSTREAM_RESPONSE", 502);
				if (packetHasToolCalls(packet)) observedToolCall = true;
				observeUsage(usage, packet.usage);
				observeOutput(observedOutput, packet);
				observeTimingPacket(packet);
				if (textOnlyRecovery && packetHasToolCalls(packet)) {
					await settle(true);
					throw failure(textOnlyErrorPrefix + "TOOL_CALL", 502);
				}
				const hasError = packet.error !== undefined && packet.error !== null;
				stopProgressTimeout();
				await settle(!hasError);
				if (hasError) throw failure(recordProviderRejection(0, packet), 502);
				upstreamComplete = true;
				const responseBody = JSON.stringify(packet);
				aborted(controller.signal);
				if (res.destroyed) throw failure("REQUEST_CANCELLED", 499);
				res.writeHead(200, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
				timingStatus = 200;
				res.end(responseBody);
			}
		} catch (error) {
			// Preserve pending text before a provider/protocol error, while a
			// client cancellation discards it and must never resume writing.
			try { if (!controller.signal.aborted && !responseDetached) await streamCoalescer?.flush(); }
			catch (writeError) { error = writeError; }
			streamCoalescer?.cancel();
			if (controller.signal.aborted) error = cancellationFailure(controller.signal);
			else if (dispatched && (!error?.status || !error?.code || !/^[A-Z][A-Z0-9_]{0,63}$/.test(error.code))) error = connectionFailure(error);
			else if (!error?.code || !/^[A-Z][A-Z0-9_]{0,63}$/.test(error.code)) error = failure("UPSTREAM_REQUEST_FAILED", 502);
			if (dispatched && !upstreamComplete) {
				contextRecoveryAllowed = !accepted && upstreamStatus === 400
					&& error.code === "UPSTREAM_CONTEXT_LIMIT" && !controller.signal.aborted
					&& ++scope.contextRejections <= MAX_CONTEXT_REJECTIONS_PER_TURN;
				if (contextRecoveryAllowed) error = failure("UPSTREAM_CONTEXT_LIMIT", 400);
				if (!contextRecoveryAllowed) {
					if (!accepted && error.code === "UPSTREAM_CONTEXT_LIMIT"
						&& scope.contextRejections > MAX_CONTEXT_REJECTIONS_PER_TURN) error = failure("CONTEXT_RECOVERY_EXHAUSTED", 400);
					haltTurn(scope, error.code, request, error.retryAfterSeconds);
				}
				controller.abort(error);
			}
			try { await settle(false); }
			catch { phase = "billing"; error = failure("BILLING_UNAVAILABLE", 503); }
			if (!accepted && error?.code === "REQUEST_CANCELLED" && (scope?.failed || user?.blocked)) {
				error = failure(billingUnavailable ? "BILLING_UNAVAILABLE" : "SCOPE_NOT_ACTIVE", billingUnavailable ? 503 : 403);
			}
			const code = error?.code && /^[A-Z][A-Z0-9_]{0,63}$/.test(error.code) ? error.code : controller.signal.aborted ? "REQUEST_CANCELLED" : "UPSTREAM_REQUEST_FAILED";
			const status = error?.status >= 400 && error.status <= 599 ? error.status : controller.signal.aborted ? 499 : 502;
			timingErrorCode = code;
			timingStatus = status;
			try {
				const notified = options.onRequestError?.({ code, status, phase, elapsedMs: Math.max(0, Math.round(performance.now() - startedAt)),
					...(upstreamStatus === undefined ? {} : { upstreamStatus }), accepted, usageReportedTokens: usage.reported,
					...(upstreamRejectionCategory === undefined ? {} : { upstreamRejectionCategory }),
					...(upstreamEndpointIndex === undefined ? {} : { upstreamEndpointIndex }),
					usageIncomplete: accepted && (!upstreamComplete || !usage.valid || usage.invalid),
					usageEstimated: estimatedUsage, usageSettledTokens: settledUsageTokens,
					...(estimatedUsage ? { estimatedInputTokens, estimatedOutputTokens } : {}) });
				if (notified?.then) void Promise.resolve(notified).catch(() => {});
			} catch {}
			safeResponse(res, status, code, contextRecoveryAllowed, error?.retryAfterSeconds);
		} finally {
			if (timing && frameWriter) {
				const write = frameWriter.snapshot();
				timing.sseWriteWaitCount = write.writeWaitCount;
				timing.sseWriteWaitMs = Math.round(write.writeWaitMs);
				timing.sseMaxWriteWaitMs = Math.round(write.maxWriteWaitMs);
				timing.sseWriteCallbackRescues = write.writeCallbackRescueCount;
				timing.sseLastWriteWaitOutcome = write.writeWaitOutcome;
			}
			frameWriter?.dispose();
			if (timing && streamCoalescer) {
				const stats = streamCoalescer.stats();
				timing.sseMergedPackets = stats.mergedPackets;
				timing.sseDroppedNullPackets = stats.droppedNullPackets;
			}
			streamCoalescer?.cancel();
			clearTimeout(timeout);
			clearTimeout(inboundTimeout);
			clearTimeout(idleTimeout);
			stopProgressTimeout();
			clearTimeout(detachedTimeout);
			req.removeListener("aborted", cancelled);
			res.removeListener("close", disconnected);
			res.removeListener("error", disconnected);
			controller.signal.removeEventListener("abort", stopProgressTimeout);
			controller.abort();
			await upstream?.body?.cancel().catch(() => {});
			if (request) {
				user.reserved -= reservation;
				user.running--;
				running--;
				scope.requests.delete(request);
				request.finished();
			}
			if (!req.complete) req.destroy();
			if (timing) {
				try {
					const notified = options.onRequestTiming({ ...timing, elapsedMs: elapsed(), phase,
						status: timingStatus ?? 503, outcome: timingErrorCode ? "failed" : upstreamComplete ? "completed" : "incomplete",
						...(timingErrorCode ? { code: timingErrorCode } : {}),
						...(upstreamStatus === undefined ? {} : { upstreamStatus }),
						...(upstreamEndpointIndex === undefined ? {} : { upstreamEndpointIndex }),
						responseDetached, upstreamComplete });
					if (notified?.then) void Promise.resolve(notified).catch(() => {});
				} catch {}
			}
		}
	}

	function scopeTemplate(userId, tokenHash) {
		return { id: randomBytes(24).toString("base64url"), userId, tokenHash, active: false, generation: 0, recoveryVersion: 0, requestCount: 0, contextRejections: 0,
			requests: new Set(), textOnlyRecoveries: new Map(), textOnlyContinuations: new Map(),
			revoked: false, failed: false, turnFailure: null, turnSelection: null };
	}
	const server = createServer((req, res) => {
		const task = handle(req, res).catch(() => safeResponse(res, 503, "RELAY_UNAVAILABLE"));
		tasks.add(task);
		void task.finally(() => tasks.delete(task));
	});
	server.requestTimeout = config.inboundTimeoutMs;
	server.headersTimeout = Math.min(10000, config.inboundTimeoutMs);
	server.keepAliveTimeout = 5000;
	server.maxHeadersCount = 32;
	if (config.maxConcurrent > 0) server.maxConnections = Math.max(32, config.maxConcurrent * 4);
	server.on("connection", (socket) => { sockets.add(socket); socket.once("close", () => sockets.delete(socket)); });
	server.on("clientError", (_error, socket) => { socket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n"); });

	async function start() {
		if (closing) throw failure("RELAY_CLOSED");
		startTask ??= new Promise((resolve, reject) => {
			server.once("error", reject);
			server.listen(config.port, config.host, () => {
				server.removeListener("error", reject);
				const hostname = options.publicHost ?? (["0.0.0.0", "::"].includes(config.host) ? "host.docker.internal" : config.host.includes(":") ? "[" + config.host + "]" : config.host);
				baseURL = "http://" + hostname + ":" + server.address().port + "/v1";
				resolve({ baseURL });
			});
		});
		return startTask;
	}
	function openScope(userId, scopeOptions = {}) {
		if (!baseURL || closing || billingUnavailable || config.maxScopes > 0 && scopes.size >= config.maxScopes) throw failure("RELAY_NOT_AVAILABLE");
		if (!scopeOptions || typeof scopeOptions !== "object" || Array.isArray(scopeOptions)
			|| Object.keys(scopeOptions).some(key => key !== "purpose")
			|| scopeOptions.purpose !== undefined && scopeOptions.purpose !== "conversation") throw failure("INVALID_SCOPE_OPTIONS");
		userId = userIdentity(userId);
		const apiKey = randomBytes(32).toString("hex");
		const scope = scopeTemplate(userId, hash(apiKey));
		const id = scope.id;
		scopes.set(id, scope);
		byToken.set(scope.tokenHash, scope);
		recordRecentToken(scope.tokenHash, userId);
		return Object.freeze({ id, apiKey, baseURL });
	}
	function beginTurn(scopeId, selection = { model: options.model, effort: "max" }, route) {
		const scope = scopes.get(scopeId);
		if (!scope || closing || billingUnavailable || scope.active || scope.requests.size || scope.revoked || scope.failed || stateFor(scope.userId).blocked) throw failure("SCOPE_NOT_AVAILABLE");
		if (!selection || typeof selection !== "object" || Array.isArray(selection)
			|| Object.keys(selection).some(key => !["model", "effort"].includes(key))
			|| typeof selection.model !== "string" || !selection.model || selection.model.length > 200 || /[\x00-\x20\x7f]/.test(selection.model)
			|| selection.effort !== null && !REASONING_EFFORTS.has(selection.effort)) throw failure("INVALID_RELAY_CONFIG");
		if (route !== undefined) {
			if (!route || typeof route !== "object" || Array.isArray(route)
				|| typeof route.apiKey !== "string" || !route.apiKey || /[\r\n]/.test(route.apiKey)
				|| typeof route.selection?.model !== "string" || !route.selection.model || route.selection.model.length > 200
				|| /[\x00-\x20\x7f]/.test(route.selection.model)
				|| route.selection.effort !== null && !REASONING_EFFORTS.has(route.selection.effort)) throw failure("INVALID_UPSTREAM_CONFIG", 503);
			upstreamEndpoint(route.baseUrl);
			if (route.capacity !== undefined && (!route.capacity || typeof route.capacity !== "object" || Array.isArray(route.capacity)
				|| route.capacity.maxOutputTokens !== undefined && (!Number.isSafeInteger(route.capacity.maxOutputTokens) || route.capacity.maxOutputTokens < 1))) throw failure("INVALID_UPSTREAM_CONFIG", 503);
		}
		scope.turnRoute = route === undefined ? null : Object.freeze({ ...route,
			selection: Object.freeze({ ...route.selection }), ...(route.capacity ? { capacity: Object.freeze({ ...route.capacity }) } : {}) });
		scope.turnSelection = Object.freeze({ model: selection.model, effort: selection.effort });
		scope.active = true;
		scope.generation++;
		scope.requestCount = 0;
		scope.contextRejections = 0;
		scope.turnFailure = null;
		scope.turnRetryAfterSeconds = undefined;
		scope.textOnlyRecoveries.clear();
		scope.textOnlyContinuations.clear();
	}
	/** Host-only, single-request recovery; its nonce cannot arm a later turn. */
	function openTextOnlyRecovery(scopeId) {
		const scope = scopes.get(scopeId);
		if (!scope) throw failure("SCOPE_NOT_AVAILABLE");
		assertActive(scope, scope.generation);
		if (scope.textOnlyRecoveries.size >= MAX_TEXT_ONLY_RECOVERIES) throw failure("TEXT_ONLY_RECOVERY_LIMIT", 409);
		const input = TEXT_ONLY_RECOVERY_CUE + "\nRecovery reference: " + randomBytes(24).toString("base64url");
		const capability = { generation: scope.generation, claimed: false, closed: false };
		scope.textOnlyRecoveries.set(input, capability);
		scope.recoveryVersion++;
		return Object.freeze({ input, close() { capability.closed = true; } });
	}
	/** Host-only continuation: each segment needs its own bounded, one-use capability. */
	function openTextOnlyContinuation(scopeId, instruction) {
		const scope = scopes.get(scopeId);
		if (!scope) throw failure("SCOPE_NOT_AVAILABLE");
		assertActive(scope, scope.generation);
		if (typeof instruction !== "string" || !instruction.trim() || !instruction.isWellFormed()
			|| Buffer.byteLength(instruction) > MAX_TEXT_ONLY_CONTINUATION_INSTRUCTION_BYTES
			|| instruction.includes(TEXT_ONLY_CONTINUATION_REFERENCE.trimStart())
			|| instruction.includes(TEXT_ONLY_RECOVERY_CUE + "\nRecovery reference: ")) throw failure("INVALID_TEXT_ONLY_CONTINUATION");
		if (scope.textOnlyContinuations.size >= MAX_TEXT_ONLY_CONTINUATIONS) throw failure("TEXT_ONLY_CONTINUATION_LIMIT", 409);
		const input = instruction + TEXT_ONLY_CONTINUATION_REFERENCE + randomBytes(24).toString("base64url");
		const capability = { generation: scope.generation, claimed: false, closed: false };
		scope.textOnlyContinuations.set(input, capability);
		scope.recoveryVersion++;
		return Object.freeze({ input, close() { capability.closed = true; } });
	}
	/** Stop this turn's upstream work without destroying the reusable scope. */
	async function abortTurn(scopeId) {
		const scope = scopes.get(scopeId);
		if (!scope || !scope.active) return;
		haltTurn(scope, "TURN_ABORTED");
		await Promise.allSettled([...scope.requests].map((request) => request.done));
		scope.textOnlyRecoveries.clear();
		scope.textOnlyContinuations.clear();
	}
	async function endTurn(scopeId, { drain = false } = {}) {
		const scope = scopes.get(scopeId);
		if (!scope) return;
		scope.active = false;
		scope.generation++;
		for (const request of scope.requests) if (!drain || !request.isAccepted()) request.controller.abort();
		await Promise.allSettled([...scope.requests].map((request) => request.done));
		scope.turnSelection = null;
		scope.turnRoute = null;
		scope.textOnlyRecoveries.clear();
		scope.textOnlyContinuations.clear();
	}
	async function revoke(scopeId) {
		const scope = scopes.get(scopeId);
		if (!scope) return;
		scope.revoked = true;
		byToken.delete(scope.tokenHash);
		await endTurn(scopeId);
		scopes.delete(scopeId);
	}
	async function revokeUser(userId) {
		userId = userIdentity(userId);
		await Promise.allSettled([...scopes.values()].filter((scope) => scope.userId === userId).map((scope) => revoke(scope.id)));
	}
	// Preliminary host identity for per-owner admission. This never performs or
	// replaces fresh access and membership authorization.
	function identifyScope(apiKey, { requireActive = true } = {}) {
		if (typeof apiKey !== "string" || !/^[a-f0-9]{64}$/.test(apiKey) || closing || billingUnavailable) return null;
		const scope = byToken.get(hash(apiKey));
		if (!scope || scope.revoked || scope.failed || scope.turnFailure || stateFor(scope.userId).blocked
			|| requireActive && !scope.active) return null;
		return Object.freeze({ id: scope.id, userId: scope.userId, generation: scope.generation });
	}
	async function authorizeScope(apiKey, { requireActive = true, signal } = {}) {
		const identity = identifyScope(apiKey, { requireActive });
		if (!identity || signal?.aborted) return null;
		function available() {
			const current = identifyScope(apiKey, { requireActive });
			return !signal?.aborted && current && current.id === identity.id && current.generation === identity.generation;
		}
		if (!available()) return null;
		try { if (await options.authorize(identity.userId, { signal, waitForSettlement: true }) !== true) return null; }
		catch { return null; }
		return available() ? identity : null;
	}
	async function close() {
		closeTask ??= (async () => {
			closing = true;
			await payloadSerializer.close();
			if (startTask) await startTask.catch(() => {});
			await Promise.allSettled([...scopes.keys()].map(revoke));
			await Promise.allSettled([...tasks]);
			for (const socket of sockets) socket.destroy();
			if (server.listening) await new Promise((resolve) => server.close(resolve));
			await upstreamDispatcher?.destroy();
		})();
		return closeTask;
	}
	function identifyRecentScope(apiKey) {
		if (typeof apiKey !== "string" || !/^[a-f0-9]{64}$/.test(apiKey)) return null;
		const h = hash(apiKey);
		return byToken.get(h)?.userId || lookupRecentToken(h);
	}
	return { start, openScope, beginTurn, openTextOnlyRecovery, openTextOnlyContinuation, endTurn, abortTurn, revoke, revokeUser, identifyScope, identifyRecentScope, authorizeScope, close };
}
