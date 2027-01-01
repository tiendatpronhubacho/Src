import { createHash } from "node:crypto";
import { parentPort, workerData } from "node:worker_threads";
import { replaceCustomPromptMessages } from "./dsh-custom-prompt-host.js";

const BODY_FIELDS = ["messages", "tools", "tool_choice", "parallel_tool_calls", "temperature", "top_p", "stop", "response_format", "seed", "presence_penalty", "frequency_penalty"];
const ALLOWED_ROLES = new Set(["system", "developer", "user", "assistant", "tool"]);
const TEXT_ONLY_RECOVERY_MARKER = "Continue the previous unfinished user request using the information already available, and provide a final answer for the user. Keep all primary system instructions (language, persona, and formatting). If completing it requires additional tools or actions, explain that limitation instead of claiming they were performed.\nRecovery reference: ";
const TEXT_ONLY_CONTINUATION_MARKER = "Host text-only continuation reference: ";

const customPrompt = workerData?.customPrompt;
let utf8Fatal = new TextDecoder("utf-8", { fatal: true });

function toTransferableBuffer(encoded) {
	// Small Buffers may share Node's non-transferable slab. Never transfer or
	// expose that slab; large request bodies already own their entire buffer.
	return encoded.byteOffset === 0 && encoded.byteLength === encoded.buffer.byteLength
		? encoded.buffer : encoded.buffer.slice(encoded.byteOffset, encoded.byteOffset + encoded.byteLength);
}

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

function sha256Hex(value) {
	return createHash("sha256").update(value).digest("hex");
}

function prepareRaw(raw, params) {
	let text;
	try {
		text = utf8Fatal.decode(new Uint8Array(raw));
	} catch {
		utf8Fatal = new TextDecoder("utf-8", { fatal: true });
		return { errorCode: "INVALID_REQUEST", errorStatus: 400 };
	}
	let body;
	try {
		body = JSON.parse(text);
	} catch {
		return { errorCode: "INVALID_REQUEST", errorStatus: 400 };
	}
	if (!body || typeof body !== "object" || Array.isArray(body) || body.model !== params.expectedModel
		|| !Array.isArray(body.messages) || !body.messages.length
		|| body.stream !== undefined && typeof body.stream !== "boolean"
		|| body.n !== undefined && body.n !== 1) {
		return { errorCode: "INVALID_REQUEST", errorStatus: 400 };
	}
	for (const message of body.messages) {
		if (!message || typeof message !== "object" || Array.isArray(message) || !ALLOWED_ROLES.has(message.role)) {
			return { errorCode: "INVALID_REQUEST", errorStatus: 400 };
		}
	}
	const payload = {};
	for (const field of BODY_FIELDS) if (Object.hasOwn(body, field)) payload[field] = body[field];
	if (params.conversationId !== undefined) payload.conversation_id = params.conversationId;
	if (params.prependHostPrompt) {
		if (!customPrompt) return { failed: true };
		try {
			payload.messages = replaceCustomPromptMessages(body.messages, customPrompt.slot, customPrompt.text, customPrompt.precedenceAnchor !== false);
		} catch (error) {
			if (error?.code === "INVALID_CUSTOM_PROMPT_SLOT") return { errorCode: "INVALID_CUSTOM_PROMPT_SLOT", errorStatus: 400 };
			return { failed: true };
		}
	}
	if (params.stripTools === true) {
		payload.tools = [];
		payload.tool_choice = "none";
		delete payload.parallel_tool_calls;
	}
	payload.model = params.selection.model;
	if (params.selection.effort !== null) payload.reasoning_effort = params.selection.effort === "off" ? "none" : params.selection.effort;
	payload.stream = body.stream === true;
	payload.n = 1;
	payload.store = false;
	const tokenField = body.max_completion_tokens !== undefined ? "max_completion_tokens" : "max_tokens";
	for (const field of ["max_tokens", "max_completion_tokens"]) {
		if (body[field] !== undefined && (!Number.isSafeInteger(body[field]) || body[field] < 1)) {
			return { errorCode: "INVALID_REQUEST", errorStatus: 400 };
		}
	}
	payload[tokenField] = Math.min(body[tokenField] ?? params.maxTokens, params.maxTokens, params.configMaxTokens);
	if (payload.stream) payload.stream_options = { include_usage: true };

	const lastInput = lastUserText(payload.messages);
	const recoveryKeys = Array.isArray(params.recoveryKeys) ? params.recoveryKeys : [];
	const continuationKeys = Array.isArray(params.continuationKeys) ? params.continuationKeys : [];
	let matchedRecoveryKey;
	let matchedContinuationKey;
	if (lastInput !== undefined) {
		if (recoveryKeys.includes(lastInput)) matchedRecoveryKey = lastInput;
		else if (continuationKeys.includes(lastInput)) matchedContinuationKey = lastInput;
	}
	let recoveryMismatch = false;
	let recoveryStale = false;
	let continuationMismatch = false;
	let continuationStale = false;
	if (matchedRecoveryKey === undefined && matchedContinuationKey === undefined) {
		const variants = lastUserTextVariants(payload.messages);
		if (recoveryKeys.length && recoveryKeys.some((input) => variants.some((item) => item.includes(input)))) recoveryMismatch = true;
		else if (variants.some((item) => item.includes(TEXT_ONLY_RECOVERY_MARKER))) recoveryStale = true;
		else if (continuationKeys.length && continuationKeys.some((input) => variants.some((item) => item.includes(input)))) continuationMismatch = true;
		else if (variants.some((item) => item.includes(TEXT_ONLY_CONTINUATION_MARKER))) continuationStale = true;
	}

	const encoded = Buffer.from(JSON.stringify(payload));
	if (encoded.byteLength > params.maxBodyBytes) {
		return { errorCode: "REQUEST_TOO_LARGE", errorStatus: 413 };
	}
	const meta = {
		stream: payload.stream,
		tokenField,
		tokenLimit: payload[tokenField],
		toolCount: Array.isArray(payload.tools) ? payload.tools.length : 0,
		toolChoiceNone: payload.tool_choice === "none",
		lastMessageRole: payload.messages.at(-1)?.role,
		hasLastUserText: lastInput !== undefined,
		matchedRecoveryKey,
		matchedContinuationKey,
		recoveryMismatch,
		recoveryStale,
		continuationMismatch,
		continuationStale,
		toolsHash: params.needToolsHash ? sha256Hex(JSON.stringify(payload.tools ?? [])) : undefined,
	};
	return { body: toTransferableBuffer(encoded), meta };
}

// Payloads contain private context. Return only encoded bytes, fixed error codes,
// or bounded non-sensitive metadata; never leak exception messages or payload values.
parentPort.on("message", (message) => {
	const id = message?.id;
	try {
		if (message?.op === "prepareRaw") {
			const result = prepareRaw(message.raw, message.params);
			if (result.body instanceof ArrayBuffer) {
				parentPort.postMessage({ id, body: result.body, meta: result.meta }, [result.body]);
			} else if (result.errorCode) {
				parentPort.postMessage({ id, errorCode: result.errorCode, errorStatus: result.errorStatus });
			} else {
				parentPort.postMessage({ id, failed: true });
			}
			return;
		}
		const encoded = Buffer.from(JSON.stringify(message.payload));
		const body = toTransferableBuffer(encoded);
		parentPort.postMessage({ id, body }, [body]);
	} catch {
		parentPort.postMessage({ id, failed: true });
	}
});
