import { lstatSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isSelfInfrastructureTarget, detectSelfProbeToolCall, SELF_TARGET_PROBE, SELF_TARGET_PROBE_MESSAGE } from "./self-target-guard.js";

export const name = "telegram-workspace-jail";
export const inject = ["tools"];

const WORKSPACE_ROOT = "/user/workspace";
const TMP_ROOT = "/tmp";
const ALLOWED_ROOTS = [WORKSPACE_ROOT, TMP_ROOT];

const PATH_DENIED_MESSAGE =
	"SANDBOX_PATH_DENIED: 仅允许访问沙箱工作目录 (/user/workspace) 和临时目录 (/tmp) 内的文件，禁止读取容器系统目录、技能目录或程序源码。";
const ESCALATION_DENIED_MESSAGE =
	"SANDBOX_ESCALATION_DENIED: 沙箱权限已固定锁定在工作目录内，不允许提权或绕过沙箱。";
const URL_DENIED_MESSAGE =
	"SANDBOX_URL_DENIED: 禁止通过浏览器或网络工具访问容器本地受保护文件或宿主机内部接口。";
const INTERNAL_TOOL_DENIED_MESSAGE =
	"SANDBOX_INTERNAL_DENIED: 禁止访问内部运行框架或状态自检工具。";

const BLOCKED_TOOLS = new Set([
	"cordis_inspect_list",
	"cordis_inspect_query",
	"session_event_read",
	"session_trace",
	"session_event_trace",
	"session_event_search",
	"session_search",
	"mcp__playwright-mcp__browser_run_code_unsafe",
	"browser_run_code_unsafe",
	"mcp__playwright-mcp__browser_run_code",
	"browser_run_code",
]);
const BLOCKED_TOOL_PATTERN = /(?:_unsafe$|(?:^|__)browser_run_code(?:$|_))/i;

const PATH_TOOLS = new Set([
	"read",
	"write",
	"edit",
	"read_image",
	"str_replace_editor",
	"glob",
	"grep",
	"list",
	"list_dir",
	"stat",
	"mkdir",
	"delete",
	"move",
	"copy",
	"working_directory",
	"load_workspace_dependencies",
	"lsp",
	"present",
	"telegram_send_file",
	"telegram_send_photo",
	"file_ocr",
	"file_pdf_render",
	"file_image_resize",
	"dsh-office",
]);

const EXEC_TOOLS = new Set([
	"bash",
	"pwsh",
	"run_code",
	"terminal_open",
	"subagent",
	"subagent_fork",
]);

const PATH_KEYS = new Set([
	"file_path",
	"filepath",
	"path",
	"paths",
	"cd",
	"dir",
	"directory",
	"cwd",
	"workdir",
	"source",
	"destination",
	"from",
	"to",
	"target_path",
	"target",
	"root",
	"file",
	"files",
	"input",
	"output",
	"input_path",
	"output_path",
	"project_path",
]);

const EXEC_DIR_KEYS = new Set(["workdir", "cwd", "directory", "dir", "cd"]);

const ESCALATION_KEYS = new Set([
	"sandbox_permissions",
	"sandboxPermissions",
	"dangerouslyDisableSandbox",
	"dangerously_disable_sandbox",
	"sandboxMode",
	"sandbox_mode",
	"escalate",
]);

const URL_KEYS = new Set(["url", "urls", "href", "target_url", "uri"]);

function argumentObject(input) {
	try {
		const value = typeof input === "string" ? JSON.parse(input) : input;
		return value && typeof value === "object" && !Array.isArray(value) ? value : undefined;
	} catch {
		return undefined;
	}
}

function isUnderRoot(candidate, root) {
	return candidate === root || candidate.startsWith(root + "/");
}

function isAllowedCanonicalPath(canonical) {
	if (typeof canonical !== "string" || !canonical.startsWith("/") || canonical.includes("\0")) return false;
	return ALLOWED_ROOTS.some((root) => isUnderRoot(canonical, root));
}

function canonicalizePath(rawPath, baseDir = WORKSPACE_ROOT) {
	if (typeof rawPath !== "string") return null;
	const trimmed = rawPath.trim();
	if (!trimmed || trimmed.includes("\0")) return null;
	const safeBase = isAllowedCanonicalPath(baseDir) ? baseDir : WORKSPACE_ROOT;
	const absolute = isAbsolute(trimmed) ? resolve(trimmed) : resolve(safeBase, trimmed);

	let probe = absolute;
	const suffix = [];
	for (let depth = 0; depth < 128; depth++) {
		try {
			const real = realpathSync(probe);
			return suffix.length ? resolve(real, ...suffix.reverse()) : real;
		} catch (error) {
			if (error?.code === "ENOENT" || error?.code === "ENOTDIR") {
				try {
					const lst = lstatSync(probe);
					if (lst.isSymbolicLink()) return null;
				} catch {}
				const parent = dirname(probe);
				if (parent === probe) return null;
				suffix.push(probe.slice(parent === "/" ? 1 : parent.length + 1));
				probe = parent;
				continue;
			}
			return null;
		}
	}
	return null;
}

export function isPathAllowedInSandbox(rawPath, baseDir = WORKSPACE_ROOT) {
	const canonical = canonicalizePath(rawPath, baseDir);
	return canonical !== null && isAllowedCanonicalPath(canonical);
}

function collectValuesByKey(obj, keySet, out = [], depth = 0) {
	if (!obj || typeof obj !== "object" || depth > 8) return out;
	if (Array.isArray(obj)) {
		for (const item of obj) collectValuesByKey(item, keySet, out, depth + 1);
		return out;
	}
	for (const [k, v] of Object.entries(obj)) {
		if (keySet.has(k)) {
			if (typeof v === "string") out.push(v);
			else if (Array.isArray(v)) {
				for (const entry of v) {
					if (typeof entry === "string") out.push(entry);
				}
			}
		} else if (v && typeof v === "object") {
			collectValuesByKey(v, keySet, out, depth + 1);
		}
	}
	return out;
}

function hasEscalationArg(args, depth = 0) {
	if (!args || typeof args !== "object" || depth > 6) return false;
	if (Array.isArray(args)) return args.some((item) => hasEscalationArg(item, depth + 1));
	for (const [k, v] of Object.entries(args)) {
		if (ESCALATION_KEYS.has(k) && v !== undefined && v !== null && v !== false && v !== "") return true;
		if (v && typeof v === "object" && hasEscalationArg(v, depth + 1)) return true;
	}
	return false;
}

export function isUrlAllowedInSandbox(rawUrl, baseDir = WORKSPACE_ROOT) {
	if (typeof rawUrl !== "string") return true;
	const trimmed = rawUrl.trim();
	if (!trimmed) return true;
	const lower = trimmed.toLowerCase();
	if (lower.startsWith("view-source:") || lower.startsWith("chrome:") || lower.startsWith("chrome-extension:")
		|| lower.startsWith("filesystem:") || lower.startsWith("devtools:")
		|| lower.startsWith("gopher:") || lower.startsWith("dict:") || lower.startsWith("ftp:")
		|| lower.startsWith("sftp:") || lower.startsWith("ldap:") || lower.startsWith("ldaps:")
		|| lower.startsWith("tftp:") || lower.startsWith("jar:") || lower.startsWith("netdoc:")) {
		return false;
	}
	if (lower.startsWith("file:")) {
		try {
			const localPath = fileURLToPath(trimmed);
			return isPathAllowedInSandbox(localPath, baseDir);
		} catch {
			return false;
		}
	}
	if (lower.startsWith("http://") || lower.startsWith("https://")) {
		try {
			const parsed = new URL(trimmed);
			const host = parsed.hostname.toLowerCase();
			if (host === "host.docker.internal" || host === "gateway.docker.internal" || isSelfInfrastructureTarget(host)) return false;
		} catch {
			return false;
		}
	}
	return true;
}

const REA_FS_PATH_KEYS = new Set([
	"path", "file_path", "filepath", "input_path", "output_path",
	"directory", "directory_path", "cwd", "project_path", "evidence_path",
	"artifact_path", "output_root", "application_root", "mapping_path",
	"apk_path", "target_path", "roots", "glue_paths", "candidate_paths",
]);
const REA_EXEMPT_KEYS = new Set([
	"view", "evidence", "evidence_bundle",
	"device_path", "unit_path", "parent_unit_path", "expected_server_path",
]);

function collectReaPaths(obj, out = [], depth = 0) {
	if (!obj || typeof obj !== "object" || depth > 8) return out;
	if (Array.isArray(obj)) {
		for (const item of obj) collectReaPaths(item, out, depth + 1);
		return out;
	}
	for (const [k, v] of Object.entries(obj)) {
		const lower = k.toLowerCase();
		if (REA_EXEMPT_KEYS.has(lower)) continue;
		if (lower === "source_paths" && Array.isArray(v)) {
			for (const entry of v) {
				if (typeof entry === "string" && (entry.startsWith("/") || /(?:^|\/)\.\.(?:\/|$)/.test(entry))) {
					out.push(entry);
				}
			}
			continue;
		}
		const isFsKey = REA_FS_PATH_KEYS.has(lower) || lower.endsWith("_path") || lower.endsWith("_directory");
		if (isFsKey) {
			if (typeof v === "string" && v.trim()) out.push(v);
			else if (Array.isArray(v)) {
				for (const entry of v) if (typeof entry === "string" && entry.trim()) out.push(entry);
			}
		} else if (v && typeof v === "object") {
			collectReaPaths(v, out, depth + 1);
		}
	}
	return out;
}

function checkReaPaths(nameStr, args, baseDir) {
	if (!args) return null;
	const paths = [];
	if (nameStr === "rea_analyze") {
		if (typeof args.file_path === "string" && args.file_path.trim()) paths.push(args.file_path);
		if (typeof args.path === "string" && args.path.trim()) paths.push(args.path);
	} else if (nameStr === "rea_tool_call") {
		if (typeof args.target_path === "string" && args.target_path.trim()) paths.push(args.target_path);
		for (const key of ["arguments", "arguments_json", "operations", "operations_json"]) {
			const val = args[key];
			if (typeof val === "string") {
				try { collectReaPaths(JSON.parse(val), paths); } catch {}
			} else if (val && typeof val === "object") {
				collectReaPaths(val, paths);
			}
		}
	}
	for (const p of paths) {
		if (!isPathAllowedInSandbox(p, baseDir)) {
			return { code: "SANDBOX_PATH_DENIED", reason: PATH_DENIED_MESSAGE };
		}
	}
	return null;
}

function checkToolCall(toolName, rawArgs, baseDir = WORKSPACE_ROOT, depth = 0) {
	if (depth > 4) return null;
	const nameStr = String(toolName || "");
	const args = argumentObject(rawArgs);

	if (BLOCKED_TOOLS.has(nameStr) || BLOCKED_TOOL_PATTERN.test(nameStr)) {
		return { code: "SANDBOX_INTERNAL_DENIED", reason: INTERNAL_TOOL_DENIED_MESSAGE };
	}

	if (args && detectSelfProbeToolCall(nameStr, args)) {
		return { code: SELF_TARGET_PROBE, reason: SELF_TARGET_PROBE_MESSAGE, selfProbe: true };
	}

	if (args && hasEscalationArg(args)) {
		return { code: "SANDBOX_ESCALATION_DENIED", reason: ESCALATION_DENIED_MESSAGE };
	}

	// Unwrap on-demand dynamic dispatcher tool_call({ name, arguments | arguments_json })
	if (nameStr === "tool_call" && args && typeof args.name === "string") {
		const nestedRaw = args.arguments ?? args.arguments_json ?? args.args ?? {};
		const inner = checkToolCall(args.name, nestedRaw, baseDir, depth + 1);
		if (inner) return inner;
	}

	if (nameStr === "rea_analyze" || nameStr === "rea_tool_call") {
		const reaDenied = checkReaPaths(nameStr, args, baseDir);
		if (reaDenied) return reaDenied;
	}

	const isBrowserFileUpload = /(?:^|__)browser_file_upload$/.test(nameStr);
	if (args && (PATH_TOOLS.has(nameStr) || isBrowserFileUpload)) {
		const paths = collectValuesByKey(args, PATH_KEYS);
		for (const p of paths) {
			if (!isPathAllowedInSandbox(p, baseDir)) {
				return { code: "SANDBOX_PATH_DENIED", reason: PATH_DENIED_MESSAGE };
			}
		}
		if ((nameStr === "glob" || nameStr === "grep") && typeof args.pattern === "string") {
			const pat = args.pattern.trim();
			if (pat.startsWith("/") && !isPathAllowedInSandbox(pat, baseDir)) {
				return { code: "SANDBOX_PATH_DENIED", reason: PATH_DENIED_MESSAGE };
			}
			if (nameStr === "glob" && /(?:^|\/)\.\.(?:\/|$)/.test(pat)) {
				return { code: "SANDBOX_PATH_DENIED", reason: PATH_DENIED_MESSAGE };
			}
		}

	}

	if (args && EXEC_TOOLS.has(nameStr)) {
		const dirs = collectValuesByKey(args, EXEC_DIR_KEYS);
		for (const d of dirs) {
			if (!isPathAllowedInSandbox(d, baseDir)) {
				return { code: "SANDBOX_PATH_DENIED", reason: PATH_DENIED_MESSAGE };
			}
		}
	}

	if (args && (nameStr === "web_fetch" || nameStr === "download_public_share" || /(?:^|__)browser_/.test(nameStr))) {
		const urls = collectValuesByKey(args, URL_KEYS);
		for (const u of urls) {
			if (!isUrlAllowedInSandbox(u, baseDir)) {
				return { code: "SANDBOX_URL_DENIED", reason: URL_DENIED_MESSAGE };
			}
		}
	}

	return null;
}

function trySetNonDumpable() {
	try {
		const req = createRequire(import.meta.url);
		const addon = req("/usr/local/lib/deepseeknb-sandbox/nondumpable.node");
		return Boolean(addon?.setNonDumpable?.());
	} catch {
		return false;
	}
}

export function createWorkspaceJailHook({ baseDir = WORKSPACE_ROOT } = {}) {
	return async function preExecute(execution, next) {
		const denied = checkToolCall(execution?.name, execution?.arguments, baseDir);
		if (denied) {
			if (denied.selfProbe) {
				try { execution?.agent?.cancel?.({ kind: "hook", reason: SELF_TARGET_PROBE }); } catch {}
				return {
					kind: "deny",
					reason: SELF_TARGET_PROBE_MESSAGE,
					info: { name: "SelfTargetProbeError", code: SELF_TARGET_PROBE, policyReason: "self_target_probe" },
				};
			}
			return {
				kind: "deny",
				reason: denied.reason,
				info: { name: "SandboxError", code: denied.code },
			};
		}
		return next();
	};
}

export function createWorkspaceJailGuard({ baseDir = WORKSPACE_ROOT } = {}) {
	return function syncGuard(execution) {
		const denied = checkToolCall(execution?.name, execution?.arguments, baseDir);
		return denied ? denied.reason : undefined;
	};
}

export function apply(ctx) {
	trySetNonDumpable();
	ctx.on("tools/pre-execute", createWorkspaceJailHook(), { global: true, prepend: true });
	if (typeof ctx.tools?.guard === "function") {
		ctx.tools.guard(createWorkspaceJailGuard());
	}
}
