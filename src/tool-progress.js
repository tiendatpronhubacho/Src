// Only a small projection of durable events reaches the progress message.
// Tool arguments, result contents, raw errors and metadata never leave here.
const LIMIT = 256;
const COMMAND_TOOLS = new Set(["bash", "shell", "exec_command", "run_shell_command"]);

function id(value) {
	return typeof value === "string" && value.length > 0 && value.length <= 256;
}

/**
 * Resolve the effective tool name (unwrapping on-demand `tool_call` wrappers cleanly).
 * The returned string is NEVER exposed externally — it is only fed into the strict allowlist in classifyToolStage().
 */
function resolveEffectiveToolName(data) {
	let raw = String(data?.name || "").trim();
	if (raw === "tool_call") {
		try {
			const args = typeof data?.arguments === "string" ? JSON.parse(data.arguments) : data?.arguments;
			const inner = args?.name ?? args?.tool ?? args?.tool_name;
			if (typeof inner === "string" && inner.trim()) raw = inner.trim();
		} catch {}
	}
	return raw;
}

/**
 * Map a raw tool name into a strictly safe, zero-leak high-level semantic stage category.
 * Never returns arbitrary tool names, arguments, file paths, or URLs.
 */
export function classifyToolStage(toolName) {
	const name = String(toolName || "").trim().toLowerCase();
	if (!name) return "tool";
	if (COMMAND_TOOLS.has(name)) return "command";
	if (name === "web_research" || name === "web_search" || name === "web_fetch") return "research";
	if (name.includes("browser_") || name.includes("playwright")) return "browser";
	if (name === "edit" || name === "write" || name === "str_replace_editor") return "edit";
	if (name === "read" || name === "glob" || name === "grep" || name === "list_dir" || name === "file_inspect_bundle") return "read";
	if (name.startsWith("rea_") || name.startsWith("ghidra_") || name.startsWith("artex_")) return "reverse";
	if (name === "subagent" || name === "subagent_fork" || name === "workflow" || name === "list_agents") return "subagent";
	if (name === "todo_write" || name.includes("goal") || name === "exit_plan_mode") return "plan";
	if (name.includes("memory")) return "memory";
	if (name === "telegram_send_file" || name === "workspace_package_zip" || name === "file_pdf_render" || name === "file_ocr" || name === "file_image_resize" || name === "download_public_share") return "artifact";
	return "tool";
}

export function createToolProgress(publish) {
	const pending = new Map();
	let completed = 0;
	let lastSeq = -1;
	const snapshot = (kind) => {
		const stages = [...pending.values()];
		const primaryStage = stages.length ? stages[stages.length - 1] : undefined;
		return {
			kind,
			active: pending.size,
			completed,
			command: stages.includes("command"),
			stage: primaryStage,
		};
	};
	return {
		event(event) {
			if (!["turn/start", "tool/call", "tool/result"].includes(event?.type)
				|| !Number.isSafeInteger(event.seq) || event.seq < 0 || event.seq <= lastSeq) return;
			lastSeq = event.seq;
			if (event.type === "turn/start") {
				pending.clear();
				completed = 0;
				return;
			}
			if (event.type === "tool/call") {
				const callId = event.data?.callId;
				if (!id(callId) || pending.has(callId) || pending.size >= LIMIT) return;
				pending.set(callId, classifyToolStage(resolveEffectiveToolName(event.data)));
				publish(snapshot("tool-running"));
				return;
			}
			const callId = event.data?.message?.toolCallId;
			if (!id(callId) || !pending.delete(callId)) return;
			completed = Math.min(1000000, completed + 1);
			publish(snapshot(pending.size ? "tool-running" : "tool-returned"));
		},
		model() { publish(snapshot(pending.size ? "tool-running" : "model-waiting")); },
	};
}
