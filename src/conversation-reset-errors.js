const STAGES = new Set(["runtime-stop", "history-remove", "reset-journal"]);
const resetStages = new WeakMap();
const STORAGE_REASON_TEXT = new Map([
	["STORAGE_LEASE_BUSY", "工作区正在使用。"],
	["COLD_RECALL_BUSY", "存储正在恢复历史工作区，当前没有空闲名额。"],
	["BROKER_CONNECT_FAILED", "暂时无法连接工作区存储服务。"],
	["BROKER_TIMEOUT", "等待工作区存储响应超时。"],
	["LEASE_RELEASE_UNCONFIRMED", "尚未收到工作区清理结束的确认。"],
]);

/** Tag only local reset operations, without mutating native or frozen errors. */
export async function runConversationResetStage(stage, operation) {
	if (!STAGES.has(stage) || typeof operation !== "function") throw new TypeError("Invalid conversation reset stage");
	try { return await operation(); }
	catch (error) {
		const failure = error && (typeof error === "object" || typeof error === "function")
			? error : Object.assign(new Error("Conversation reset operation failed"), { code: "CONVERSATION_RESET_FAILED" });
		if (!resetStages.has(failure)) resetStages.set(failure, stage);
		throw failure;
	}
}

export function conversationResetStage(error) {
	return error && (typeof error === "object" || typeof error === "function") ? resetStages.get(error) : undefined;
}

/** All output is fixed text; native errors may contain user paths or secrets. */
export function conversationResetUserFacingError(error, explicitReset = false) {
	const stage = conversationResetStage(error);
	if (!explicitReset && stage === undefined) return undefined;
	let code, reason;
	try {
		if (error?.name === "AbortError") return undefined;
		code = error?.code;
		reason = error?.reason;
	} catch { /* Unknown native diagnostics use the fixed fallback. */ }
	if (stage === "reset-journal") return "清除对话尚未确认完成，清理状态未能保存。请稍后重新发送 /clear 并确认；持续失败请联系管理员。";
	if (code === "RUNTIME_STORAGE_UNAVAILABLE") {
		const detail = STORAGE_REASON_TEXT.get(reason) ?? "工作区存储尚未确认清理结果。";
		const retry = stage === "history-remove" ? "请稍后发一条消息，机器人会先重试清理。" : "请稍后重新发送 /clear 并确认。";
		return "清除对话尚未完成。" + detail + retry;
	}
	if (code === "RUNTIME_CLEANUP_FAILED") return "上一任务尚未确认停止，清除对话尚未完成。请稍后重新发送消息重试；持续失败请联系管理员。";
	if (["CONVERSATION_HISTORY_UNSAFE_PATH", "EACCES", "EPERM", "EROFS", "EIO", "ENOSPC", "EDQUOT"].includes(code)) {
		return "清除对话尚未完成：存储状态异常，请联系管理员修复后重试。";
	}
	return "清除对话尚未完成，暂时无法开始新对话。请稍后重新发送消息重试；持续失败请联系管理员。";
}
