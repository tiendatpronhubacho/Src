import { createHash, randomUUID } from "node:crypto";
import { validRetryAfterSeconds } from "./model-retry-after.js";
import { safeErrorMetadata } from "./error-metadata.js";
import { conversationResetUserFacingError } from "./conversation-reset-errors.js";
import { instrumentTelegramApi } from "./telegram-performance-diagnostics.js";
import { installTelegramDnsCache } from "./telegram-dns-cache.js";
import { sharedTelegramPreviewBudget } from "./telegram-preview-budget.js";
import { buildFloodAlertText, extractTelegramRetryAfterMs, observeTelegram429, observeTelegramSuccess } from "./telegram-chat-flood.js";

const telegramControlMethods = new Set([
	"getMe", "getChat", "getChatMember", "setMyCommands", "setChatMenuButton", "answerCallbackQuery",
	"sendChatAction", "deleteWebhook", "getWebhookInfo",
]);
const telegramMessageMethods = new Set(["sendMessage", "editMessageText", "editMessageReplyMarkup", "editMessageCaption", "deleteMessage"]);
const telegramHeavyUploadMethods = new Set(["sendDocument", "sendVideo", "sendAudio", "sendAnimation"]);
const telegramHeavyDownloadMethods = new Set(["getFile"]);
const telegramDeadlineInstallations = new WeakSet();

function envPositiveInt(name, fallback, min, max) {
	const v = Number.parseInt(String(process.env[name] ?? ""), 10);
	return Number.isSafeInteger(v) && v >= min && v <= max ? v : fallback;
}

function envNonNegativeInt(name, fallback, max) {
	const v = Number.parseInt(String(process.env[name] ?? ""), 10);
	return Number.isSafeInteger(v) && v >= 0 && v <= max ? v : fallback;
}

function createAbortableSemaphore(limit) {
	let active = 0;
	const waiters = [];
	function release() {
		active = Math.max(0, active - 1);
		while (waiters.length > 0 && active < limit) {
			const next = waiters.shift();
			if (next.cancelled) continue;
			active++;
			next.grant();
			return;
		}
	}
	async function acquire(signal) {
		if (signal?.aborted) throw signal.reason ?? Object.assign(new Error("Aborted"), { name: "AbortError" });
		if (active < limit) {
			active++;
			let released = false;
			return () => { if (!released) { released = true; release(); } };
		}
		await new Promise((resolve, reject) => {
			const entry = {
				cancelled: false,
				grant() {
					signal?.removeEventListener("abort", onAbort);
					resolve();
				},
			};
			const onAbort = () => {
				entry.cancelled = true;
				const idx = waiters.indexOf(entry);
				if (idx !== -1) waiters.splice(idx, 1);
				reject(signal.reason ?? Object.assign(new Error("Aborted"), { name: "AbortError" }));
			};
			signal?.addEventListener("abort", onAbort, { once: true });
			waiters.push(entry);
		});
		let released = false;
		return () => { if (!released) { released = true; release(); } };
	}
	return { acquire };
}

// Telegraf constructs a separate ctx.telegram client per incoming update;
// heavy file transfer gates belong to the process, not to an individual update.
const DEFAULT_MAX_CONCURRENT_DOC_UPLOADS = envPositiveInt("TELEGRAM_MAX_CONCURRENT_DOC_UPLOADS", 1, 1, 16);
const DEFAULT_MAX_CONCURRENT_FILE_DOWNLOADS = envPositiveInt("TELEGRAM_MAX_CONCURRENT_FILE_DOWNLOADS", 1, 1, 16);
const DEFAULT_MAX_CONCURRENT_HEAVY_TRANSFERS = envPositiveInt("TELEGRAM_MAX_CONCURRENT_HEAVY_TRANSFERS", 1, 1, 16);
const DEFAULT_LARGE_UPLOAD_DURATION_MS = envPositiveInt("TELEGRAM_LARGE_UPLOAD_DURATION_MS", 3000, 500, 60000);
const DEFAULT_LARGE_UPLOAD_COOLDOWN_MS = envNonNegativeInt("TELEGRAM_LARGE_UPLOAD_COOLDOWN_MS", 2500, 15000);
const sharedTelegramUploadGate = createAbortableSemaphore(DEFAULT_MAX_CONCURRENT_DOC_UPLOADS);
const sharedTelegramDownloadGate = createAbortableSemaphore(DEFAULT_MAX_CONCURRENT_FILE_DOWNLOADS);
const sharedTelegramHeavyTransferGate = createAbortableSemaphore(DEFAULT_MAX_CONCURRENT_HEAVY_TRANSFERS);

/** Bound panel requests and long polling while preserving file transfer behavior. */
export function installTelegramControlDeadlines(telegram, {
	controlTimeoutMs = 8000, messageTimeoutMs = 15000, previewTimeoutMs = 4000, pollingTimeoutMs = 75000,
	onTimeout = () => {}, previewBudget = sharedTelegramPreviewBudget,
	maxConcurrentDocUploads,
	maxConcurrentFileDownloads,
	maxConcurrentHeavyTransfers,
	largeUploadDurationMs = DEFAULT_LARGE_UPLOAD_DURATION_MS,
	largeUploadCooldownMs = DEFAULT_LARGE_UPLOAD_COOLDOWN_MS,
} = {}) {
	if (telegramDeadlineInstallations.has(telegram)) return telegram;
	if (typeof telegram?.callApi !== "function") throw new TypeError("Telegram callApi is required");
	if (typeof onTimeout !== "function") throw new TypeError("Telegram timeout handler must be a function");
	if (typeof previewBudget?.acquire !== "function") throw new TypeError("Telegram preview budget is required");
	for (const duration of [controlTimeoutMs, messageTimeoutMs, previewTimeoutMs, pollingTimeoutMs]) {
		if (!Number.isSafeInteger(duration) || duration <= 0 || duration > 2147483647) {
			throw new TypeError("Telegram request deadlines must be positive timer durations");
		}
	}
	installTelegramDnsCache(telegram);
	const uploadGate = maxConcurrentDocUploads === undefined
		? sharedTelegramUploadGate
		: createAbortableSemaphore(maxConcurrentDocUploads);
	const downloadGate = maxConcurrentFileDownloads === undefined
		? sharedTelegramDownloadGate
		: createAbortableSemaphore(maxConcurrentFileDownloads);
	const heavyTransferGate = maxConcurrentHeavyTransfers !== undefined
		? createAbortableSemaphore(maxConcurrentHeavyTransfers)
		: (maxConcurrentDocUploads !== undefined || maxConcurrentFileDownloads !== undefined
			? null
			: sharedTelegramHeavyTransferGate);
	const originalCallApi = telegram.callApi;
	telegram.callApi = async function (method, payload, options) {
		const polling = method === "getUpdates";
		// Only replaceable streaming edits get the shorter budget. Keep sends and
		// canonical/final edits on their existing deadline and retry semantics.
		const preview = method === "editMessageText" && options?.preview === true;
		const duration = polling ? pollingTimeoutMs : telegramControlMethods.has(method) ? controlTimeoutMs
			: preview ? Math.min(previewTimeoutMs, messageTimeoutMs) : telegramMessageMethods.has(method) ? messageTimeoutMs : undefined;
		const floodChatId = payload?.chat_id;
		if (duration === undefined) {
			const gate = telegramHeavyUploadMethods.has(method) ? uploadGate
				: telegramHeavyDownloadMethods.has(method) ? downloadGate : null;
			if (!gate) {
				try {
					const res = await originalCallApi.apply(this, arguments);
					if (floodChatId !== undefined) observeTelegramSuccess(floodChatId, method);
					return res;
				}
				catch (error) {
					const ra = extractTelegramRetryAfterMs(error);
					if (ra > 0 && floodChatId !== undefined) observeTelegram429(floodChatId, ra, method);
					throw error;
				}
			}
			const isHeavyUpload = gate === uploadGate;
			const releaseHeavy = heavyTransferGate ? await heavyTransferGate.acquire(options?.signal) : null;
			let releaseTransfer;
			try {
				releaseTransfer = await gate.acquire(options?.signal);
			} catch (error) {
				releaseHeavy?.();
				throw error;
			}
			const releaseAll = () => {
				try { releaseTransfer(); } finally { releaseHeavy?.(); }
			};
			const transferStartedAt = isHeavyUpload ? Date.now() : 0;
			let deferredRelease = false;
			try {
				const res = await originalCallApi.apply(this, arguments);
				if (floodChatId !== undefined) observeTelegramSuccess(floodChatId, method);
				return res;
			}
			catch (error) {
				const ra = extractTelegramRetryAfterMs(error);
				if (ra > 0 && floodChatId !== undefined) observeTelegram429(floodChatId, ra, method);
				throw error;
			}
			finally {
				if (isHeavyUpload && largeUploadCooldownMs > 0 && Date.now() - transferStartedAt >= largeUploadDurationMs) {
					deferredRelease = true;
					const cooldownTimer = setTimeout(releaseAll, largeUploadCooldownMs);
					cooldownTimer?.unref?.();
				}
				if (!deferredRelease) releaseAll();
			}
		}
		// Admission never queues: the display retains its dirty state and retries its latest
		// snapshot on its existing cadence. Ordinary operations always enter immediately.
		const releasePreviewBudget = previewBudget.acquire(method, options);
		const controller = new AbortController();
		const parentSignal = options?.signal;
		const abortFromParent = () => controller.abort(parentSignal.reason);
		let timer;
		let timedOut = false;
		const timeoutError = new Error(polling ? "Telegram long polling deadline exceeded" : "Telegram request deadline exceeded");
		// Telegraf retries FetchError, but AbortError ends its polling iterator.
		timeoutError.name = polling ? "FetchError" : "TelegramRequestTimeoutError";
		timeoutError.code = polling ? "TELEGRAM_POLL_TIMEOUT" : "TELEGRAM_REQUEST_TIMEOUT";
		try {
			if (parentSignal?.aborted) abortFromParent();
			else parentSignal?.addEventListener("abort", abortFromParent, { once: true });
			if (!controller.signal.aborted) timer = setTimeout(() => {
				if (controller.signal.aborted) return;
				timedOut = true;
				controller.abort(timeoutError);
				try { void Promise.resolve(onTimeout({ method, code: timeoutError.code, timeoutMs: duration, ...(preview ? { preview: true } : {}) })).catch(() => {}); }
				catch {}
			}, duration);
			const { preview: _preview, previewProtected: _previewProtected, previewPriority: _previewPriority, ...requestOptions } = options || {};
			// Await the aborted transport itself before releasing the display's
			// serial edit queue; a detached timeout race could leave stale writes.
			const res = await originalCallApi.call(this, method, payload, { ...requestOptions, signal: controller.signal });
			if (floodChatId !== undefined) observeTelegramSuccess(floodChatId, method);
			return res;
		} catch (error) {
			const ra = extractTelegramRetryAfterMs(error);
			if (ra > 0 && floodChatId !== undefined) observeTelegram429(floodChatId, ra, method);
			// Shutdown wins over a concurrent local polling deadline: retain the
			// underlying AbortError so Telegraf stops instead of scheduling a retry.
			if (timedOut && (!polling || !parentSignal?.aborted)) throw timeoutError;
			throw error;
		} finally {
			clearTimeout(timer);
			parentSignal?.removeEventListener("abort", abortFromParent);
			// Keep the slot until the transport actually settles, including after abort.
			releasePreviewBudget();
		}
	};
	telegram.callApi = instrumentTelegramApi(telegram.callApi);
	telegramDeadlineInstallations.add(telegram);
	return telegram;
}

export function parseAllowedUsers(value) {
	return new Set(String(value || "").split(/[\s,]+/).filter(Boolean));
}

export function opaqueUserKey(userId) {
	return createHash("sha256").update(String(userId)).digest("hex").slice(0, 24);
}

export function newSessionId(userId) {
	return "tg-" + createHash("sha256").update(String(userId) + ":" + randomUUID()).digest("hex").slice(0, 32);
}

export function dshChildEnvironment(parentEnv, home) {
	const names = ["PATH", "Path", "SYSTEMROOT", "SystemRoot", "WINDIR", "TEMP", "TMP", "HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA"];
	const env = {};
	for (const name of names) if (parentEnv[name]) env[name] = parentEnv[name];
	env.DSH_HOME = home;
	for (const name of [
		"TELEGRAM_LLM_BASE_URL",
		"TELEGRAM_LLM_API_KEY",
		"TELEGRAM_LLM_MODEL",
		"TELEGRAM_LLM_CONTEXT_WINDOW",
		"TELEGRAM_LLM_MAX_TOKENS",
	]) {
		if (parentEnv[name]) env[name] = parentEnv[name];
	}
	env.DSH_TELEMETRY_DISABLED = "1";
	return env;
}

function modelTurnError(code) {
	const error = new Error("Model turn failed (" + code + ")");
	error.name = "ModelTurnError";
	error.code = code;
	return error;
}

const RELAY_TURN_ERROR_CODES = new Set([
	"TOKEN_BALANCE_REQUIRED", "REQUEST_LIMIT", "USER_NOT_AUTHORIZED", "AUTHORIZATION_UNAVAILABLE",
	"INVALID_SCOPE", "SCOPE_NOT_ACTIVE", "BILLING_UNAVAILABLE", "RELAY_UNAVAILABLE",
	"INVALID_REQUEST", "INVALID_CUSTOM_PROMPT_SLOT", "INVALID_CONTENT_TYPE", "ROUTE_NOT_AVAILABLE",
	"REQUEST_TOO_LARGE", "RESPONSE_TOO_LARGE", "REQUEST_CANCELLED",
	"UPSTREAM_REQUEST_FAILED", "INVALID_UPSTREAM_RESPONSE", "UPSTREAM_STREAM_INTERRUPTED",
	"UPSTREAM_CONNECTION_FAILED", "UPSTREAM_UNAVAILABLE", "UPSTREAM_AUTH_FAILED",
	"UPSTREAM_ACCESS_DENIED", "UPSTREAM_ACCOUNT_RESTRICTED", "UPSTREAM_CONTENT_FILTER",
	"UPSTREAM_RATE_LIMIT", "UPSTREAM_QUOTA_EXCEEDED", "UPSTREAM_BAD_REQUEST", "UPSTREAM_CONTEXT_LIMIT", "CONTEXT_RECOVERY_EXHAUSTED",
	"MODEL_NOT_AVAILABLE_ON_UPSTREAM", "MODEL_ALIAS_AMBIGUOUS", "MODEL_CATALOG_UNAVAILABLE", "INVALID_MODEL_CATALOG_RESPONSE",
	"TURN_REQUEST_LIMIT", "TURN_ABORTED", "TURN_UPSTREAM_FAILED", "UPSTREAM_REQUEST_TIMEOUT", "UPSTREAM_IDLE_TIMEOUT", "UPSTREAM_PROGRESS_TIMEOUT", "UPSTREAM_DRAIN_TIMEOUT",
	"TEXT_ONLY_CONTINUATION_REPLAY", "TEXT_ONLY_CONTINUATION_MISMATCH", "TEXT_ONLY_CONTINUATION_STALE", "TEXT_ONLY_CONTINUATION_TOOL_CALL", "TEXT_ONLY_CONTINUATION_LIMIT",
]);

function relayTurnError(message) {
	if (typeof message !== "string" || message.length > 8192) return undefined;
	// pi-ai prefixes the JSON body with its HTTP status; OpenAI may unwrap error.
	const source = message.trim().replace(/^[45]\d{2}:?[ \t]+(?=\{)/, "");
	let body;
	try { body = JSON.parse(source); }
	catch { return undefined; }
	if (!body || typeof body !== "object" || Array.isArray(body)) return undefined;
	const failure = Object.hasOwn(body, "error") ? body.error : body;
	if (!failure || typeof failure !== "object" || Array.isArray(failure)
		|| failure.type !== "relay_error" || typeof failure.message !== "string"
		|| !RELAY_TURN_ERROR_CODES.has(failure.code)) return undefined;
	const error = modelTurnError(failure.code);
	if (failure.code === "UPSTREAM_RATE_LIMIT" && validRetryAfterSeconds(failure.retry_after_seconds)) {
		error.retryAfterSeconds = failure.retry_after_seconds;
	}
	return error;
}

/** Only completed formal text is retained; tools and reasoning never become answers. */
export function telegramAssistantOutput(event) {
	if (event?.type !== "assistant/message" || event.data?.interrupted === true) return undefined;
	const message = event.data?.message;
	if (!Array.isArray(message?.content)) return undefined;
	const text = message.content.filter((block) => block?.type === "text" && typeof block.text === "string").map((block) => block.text).join("");
	if (!text.trim()) return undefined;
	const outputId = typeof message.id === "string" && message.id.length > 0 && message.id.length <= 256
		? "message:" + message.id
		: Number.isSafeInteger(event.seq) && event.seq >= 0 ? "event:" + event.seq : undefined;
	return outputId === undefined ? undefined : { outputId, text };
}

/** The SDK supplies current-interval root events, rather than previous conversation history. */
export function telegramTurnOutputs(result) {
	const outputs = [];
	const seen = new Set();
	for (const event of Array.isArray(result?.events) ? result.events : []) {
		const output = telegramAssistantOutput(event);
		if (!output || seen.has(output.outputId)) continue;
		seen.add(output.outputId);
		outputs.push(output);
	}
	return outputs;
}

export function telegramTurnText(result) {
	const ended = [...(result.events || [])].reverse().find((event) => event.type === "turn/end");
	const reason = ended?.data?.reason;
	if (reason?.kind === "error") {
		const failure = reason.error || {};
		// The host emits this bounded envelope; adapter HTTP classification is less precise.
		const relayError = relayTurnError(failure.message);
		let code = relayError?.code ?? (/^[A-Z][A-Z0-9_]{0,63}$/.test(failure.code || "") ? failure.code : "UNKNOWN");
		if (["PI_AI_ERROR", "UNKNOWN"].includes(failure.code)
			&& failure.message === "Provider finish_reason: content_filter") code = "UPSTREAM_CONTENT_FILTER";
		if (["UNKNOWN", "PI_AI_ERROR", "INVALID_REQUEST"].includes(code)
			&& /\b(?:unknown[_\s-]+model|model[_\s-]+not[_\s-]+found|model.{0,80}(?:does not exist|not found|not available))\b/i.test(String(failure.message || ""))) code = "UNKNOWN_MODEL";
		throw code === relayError?.code ? relayError : modelTurnError(code);
	}
	if (reason?.kind === "aborted") throw modelTurnError("ABORTED");
	if (reason?.kind === "blocked") throw modelTurnError("TURN_BLOCKED");
	const text = typeof result.finalResponse === "string" ? result.finalResponse : "";
	if (!text.trim()) throw modelTurnError(reason?.kind === "max-tokens" ? "OUTPUT_LIMIT" : "EMPTY_RESPONSE");
	return text;
}

/** Expose fixed messages only; native diagnostics and response bodies never reach Telegram. */
export function telegramUserFacingError(error, imageErrorCode) {
	const floodMs = extractTelegramRetryAfterMs(error);
	if (floodMs > 0) return buildFloodAlertText(floodMs);
	const code = imageErrorCode || String(error?.code || "");
	const resetMessage = conversationResetUserFacingError(error);
	if (resetMessage) return resetMessage;
	if (["ATTACHMENT_IMAGE_UNSUPPORTED", "UNSUPPORTED_IMAGE_TYPE", "INVALID_IMAGE", "IMAGE_TYPE_MISMATCH", "INVALID_IMAGE_BASE64"].includes(code)) return "图片格式不支持或文件已损坏，请重新发送 JPG、PNG、WebP 或 GIF 图片。";
	if (["IMAGE_TOO_LARGE", "IMAGES_TOO_LARGE", "IMAGE_TOO_MANY_PIXELS", "IMAGE_DIMENSION_TOO_LARGE", "ARTIFACT_TOO_LARGE"].includes(code)) return "附件过大，请压缩后重新发送；图片可以直接以照片形式发送。";
	if (code === "TOO_MANY_IMAGES") return "本次图片数量过多，请分批发送。";
	if (/^(?:TOKEN_LEDGER_|INVALID_TOKEN_LEDGER|TOKEN_COUNT_OVERFLOW)/.test(code)) return "余额记录暂时不可用，请联系管理员检查后再试。";
	if (code === "BOT_BUSY") return "机器人当前比较忙，请稍后再试。";
	if (code === "RUNTIME_CLEANUP_FAILED") return "上一任务尚未确认停止，本条消息暂未开始。请稍后重试。";
	if (code === "RUNTIME_STORAGE_UNAVAILABLE") return "会话存储暂时不可用，本轮已暂停。请稍后重试；持续失败请联系管理员。";
	if (code === "TOKEN_BALANCE_REQUIRED") return "token 余额已用完。请领取每日余额后重试。";
	if (code === "USER_NOT_AUTHORIZED") return "本轮因使用权限校验未通过而停止。请确认仍在要求的群内且账号未被封禁，再发送“继续”。对话和文件仍保留。";
	if (code === "AUTHORIZATION_UNAVAILABLE") return "暂时无法确认群成员资格，自动重试后仍未恢复，本轮已暂停。对话和文件仍保留，稍后发送“继续”即可。";
	if (["INVALID_SCOPE", "SCOPE_NOT_ACTIVE"].includes(code)) return "本轮运行会话已失效，已停止继续调用。对话和文件仍保留，请发送“继续”恢复。";
	if (["ABORTED", "TURN_ABORTED", "REQUEST_CANCELLED", "ABORT_ERR"].includes(code) || error?.name === "AbortError") return "本轮执行已中断。对话和文件仍保留，可以发送“继续”接着处理。";
	if (code === "TELEGRAM_REQUEST_TIMEOUT") return "Telegram 消息服务暂时未响应。请稍后重试；已保存的对话和文件仍保留。";
	if (["ATTACHMENT_SAVE_FAILED", "ATTACHMENT_DOWNLOAD_FAILED"].includes(code)) return "附件下载或保存失败，本次附件尚未交给模型处理。请重新发送附件；若持续失败，请联系管理员检查网络和存储。";
	if (code === "REQUEST_LIMIT") return "模型请求较多，请稍后重试。";
	if (code === "TURN_TIMEOUT") return error?.cleanupError ? "本轮已超时，任务清理尚未完成，请稍后重试。" : "本轮处理时间过长，已停止继续生成。可以缩小问题范围后重新发送。";
	if (code === "TURN_REQUEST_LIMIT") return "本轮已达到处理上限，已停止继续调用模型。已保存的对话和文件仍保留，可以直接发送“继续”接着处理，无需清除对话。";
	if (code === "CONTINUATION_NO_PROGRESS") return "模型连续续写未产生新正文，已暂停以避免重复生成。已生成的内容和对话仍保留，可以发送“继续”或补充要求。";
	if (code === "LONGFORM_NO_PROGRESS") return "长文续写连续未产生足够的新正文，已暂停。已生成的内容仍保留，但尚未确认完整完成写作要求，请补充写作方向后继续。";
	if (code === "LONGFORM_SEGMENT_LIMIT") return "本次长文自动补写已达到单轮处理次数，已暂停。已生成的正文仍保留，尚未达到全部目标，可以发送明确的剩余字数或章节要求继续。";
	if (code === "LONGFORM_PAUSED") return "本次长文自动补写已暂停，尚未确认完整完成写作要求。请查看上面的回复，补充需要的信息或调整写作要求。";
	if (["TEXT_ONLY_CONTINUATION_REPLAY", "TEXT_ONLY_CONTINUATION_MISMATCH", "TEXT_ONLY_CONTINUATION_STALE", "TEXT_ONLY_CONTINUATION_LIMIT"].includes(code)) return "长文续写状态校验未通过，已暂停以避免重复请求。已生成的正文仍保留，请重新说明剩余的写作要求。";
	if (code === "TEXT_ONLY_CONTINUATION_TOOL_CALL") return "模型在正文续写中尝试调用工具，已暂停；此次工具操作未执行。已生成的正文仍保留，请补充写作要求。";
	if (code === "CONTINUATION_SEGMENT_LIMIT") return "本轮已达到配置的自动续写次数，已生成的内容和对话仍保留。可以发送“继续”接着处理。";
	if (code === "CONTINUATION_UNSAFE_RESULT") return "模型返回的结束状态无法安全续写，已暂停。已生成的内容和对话仍保留，可以发送“继续”或调整要求。";
	if (code === "OUTPUT_CONTINUATION_UNSAFE") return "工具调用参数在达到输出上限时被截断，已停止自动续写，避免重复或错误执行。已生成的内容和对话仍保留。";
	if (code === "UPSTREAM_CONNECTION_FAILED") return "模型接口暂时无法连接，本轮已停止。请等待接口恢复或联系管理员。";
	if (code === "UPSTREAM_CONTENT_FILTER") return "上游模型因内容策略限制终止了本次回答。继续发送或重试无法恢复，只有清理对话可以解决，请点击下方「🧹 清理对话」按钮重新开始。";
	if (code === "UPSTREAM_PROGRESS_TIMEOUT") return "上游已连续 120 秒未返回有效内容，本轮已停止，请稍后重试。";
	if (code === "MODEL_NOT_AVAILABLE_ON_UPSTREAM") return "当前上游不支持你已选择的模型。请打开主菜单的“模型选择”，更换一个可用模型后重试。";
	if (code === "MODEL_ALIAS_AMBIGUOUS") return "当前上游存在多个名称相近的模型，无法确定对应关系。请打开主菜单的“模型选择”，重新选择准确的模型后重试。";
	if (["MODEL_CATALOG_UNAVAILABLE", "INVALID_MODEL_CATALOG_RESPONSE"].includes(code)) return "当前上游的模型列表暂时无法确认，请稍后重试；你的模型选择保持不变。";
	if (code === "UPSTREAM_UNAVAILABLE") return "模型服务暂时无法完成这次请求。请稍后重新发送。如果反复出现，请联系管理员。";
	if (code === "RELAY_UNAVAILABLE") return "机器人暂时无法转发这次模型请求。请稍后重试。如果持续出现，请联系管理员。";
	if (code === "TURN_UPSTREAM_FAILED") return "本轮先前的模型请求已失败，后续处理已停止。请重新发送需要处理的内容。";
	if (code === "UPSTREAM_REQUEST_FAILED" || code === "SERVER") return "这次模型请求未完成，暂时无法确定原因。请稍后重试。如果持续出现，请联系管理员。";
	if (["UPSTREAM_REQUEST_TIMEOUT", "UPSTREAM_IDLE_TIMEOUT", "UPSTREAM_DRAIN_TIMEOUT", "TIMEOUT"].includes(code)) return "模型接口响应超时，本轮已停止。请等待接口恢复或联系管理员。";
	if (["INVALID_UPSTREAM_RESPONSE", "UPSTREAM_STREAM_INTERRUPTED", "TRANSPORT", "PROTOCOL", "STREAM_CLOSED", "RESPONSE_TOO_LARGE"].includes(code)) return "模型接口响应异常或连接中断，本轮已停止。请联系管理员检查接口。";
	if (["TransportClosedError", "SdkProtocolError", "RequestTimeoutError"].includes(error?.name)) return "机器人运行连接异常，本轮已停止，正在恢复会话。请稍后再试。";
	if (safeErrorMetadata(error).memoryStage === "storage-full") return "你的存储空间已满，暂时无法保存对话。请清理工作区中不需要的文件，或确认清除对话及工作区；清除操作会删除历史和文件。也可以联系管理员扩容后重试。";
	if (code === "CONVERSATION_MEMORY_UNAVAILABLE" || /CONVERSATION_MEMORY_UNAVAILABLE/.test(String(error?.message || ""))) return "历史记录暂时无法恢复，已暂停本轮以免丢失上下文。请稍后重试或联系管理员。";
	if (["UNKNOWN_MODEL", "NO_ADAPTER", "UNSUPPORTED_REASONING_EFFORT"].includes(code)) return "模型配置无法使用，请联系机器人管理员检查模型名称和兼容接口设置。";
	if (["AUTH", "MISSING_CREDENTIAL", "INVALID_CREDENTIAL", "UPSTREAM_AUTH_FAILED"].includes(code)) return "模型接口认证失败，请联系机器人管理员检查 API Key。";
	if (code === "UPSTREAM_ACCOUNT_RESTRICTED") return "上游账号受到限制，本轮已停止，请联系管理员检查账号状态。";
	if (code === "UPSTREAM_ACCESS_DENIED") return "模型服务拒绝了本次访问，请联系管理员检查账号状态或接口访问权限。";
	if (code === "INVALID_REQUEST") return "机器人本地请求校验未通过，请联系管理员检查会话参数。";
	if (code === "INVALID_CUSTOM_PROMPT_SLOT") return "机器人提示词装载校验未通过，本轮已停止。请联系管理员检查配置；对话和文件仍保留。";
	if (code === "REQUEST_TOO_LARGE") return "本轮会话内容超过请求大小限制，请联系管理员检查会话容量设置。";
	if (code === "UPSTREAM_BAD_REQUEST") return "模型接口拒绝了请求，请联系机器人管理员检查模型名称和接口参数。";
	if (code === "UPSTREAM_RATE_LIMIT") {
		const wait = error?.retryAfterSeconds;
		return validRetryAfterSeconds(wait)
			? "上游对本次请求限流。服务建议的等待时间为 " + wait + " 秒，请稍后手动重试，或打开主菜单的“模型选择”切换其他模型。"
			: "上游对本次请求限流，请稍后手动重试，或打开主菜单的“模型选择”切换其他模型。";
	}
	if (code === "RATE_LIMIT") return "模型接口目前繁忙，本轮已停止。请等待限流解除，或打开主菜单的“模型选择”切换其他模型。";
	if (["QUOTA_EXCEEDED", "UPSTREAM_QUOTA_EXCEEDED"].includes(code)) return "模型接口额度不足，请联系机器人管理员检查账户额度。";
	if (code === "CONTEXT_RECOVERY_EXHAUSTED") return "本次请求仍超出模型上下文容量，自动恢复未成功，本轮已停止。对话和文件仍保留，请联系管理员检查上下文设置。";
	if (["CONTEXT_WINDOW_EXCEEDED", "UPSTREAM_CONTEXT_LIMIT"].includes(code)) return "本次请求超出模型上下文容量，本轮已停止。对话和文件仍保留，请联系管理员检查上下文设置。";
	if (code === "OUTPUT_LIMIT") return "模型在返回完整答案前已达到输出长度上限，请联系机器人管理员调整输出上限。";
	if (code === "EMPTY_RESPONSE") return "模型接口返回了空响应，请稍后再试。";
	const message = String(error?.message || "");
	if (/UNKNOWN_MODEL|NO_ADAPTER/.test(message)) return "模型配置无法使用，请联系机器人管理员检查模型名称和兼容接口设置。";
	// A transport/Telegram HTTP status or an incidental number is not model-key evidence.
	if (/(?:^|[^A-Z0-9_])(?:MISSING_CREDENTIAL|INVALID_CREDENTIAL)(?=$|[^A-Z0-9_])/.test(message)) return "模型接口认证失败，请联系机器人管理员检查 API Key。";
	if (/RATE_LIMIT|429/.test(message)) return "模型接口目前繁忙，本轮已停止。请等待限流解除，或打开主菜单的“模型选择”切换其他模型。";
	return "本轮没有完成，请稍后重试；如果持续发生，请联系机器人管理员。";
}

/** A failed release cannot leave an unconfirmed conversation available for reuse. */
export async function releaseConversationOrCloseRuntime({ release, close, onError = () => {} }) {
	try { await release(); return true; }
	catch (error) {
		try { onError(error); } catch {}
		// Closing does not wait for the caller's runtime lease; its finally releases it.
		await close();
		return false;
	}
}

export function splitTelegramReply(text, maxChars = 3800) {
	let remaining = String(text || "").trim();
	const output = [];
	while (remaining.length > maxChars) {
		let cut = remaining.lastIndexOf("\n", maxChars);
		if (cut < Math.floor(maxChars * 0.6)) cut = remaining.lastIndexOf(" ", maxChars);
		if (cut < Math.floor(maxChars * 0.6)) cut = maxChars;
		output.push(remaining.slice(0, cut));
		remaining = remaining.slice(cut);
	}
	if (remaining) output.push(remaining);
	return output.length ? output : ["模型没有返回文本。"];
}
