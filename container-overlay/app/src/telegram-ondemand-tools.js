import { readFileSync } from "node:fs";
import { defineTool } from "@deepseek-ai/dsh-tools";
import { HarnessError } from "@deepseek-ai/dsh-llm";
import { getLazyBrowserController } from "./telegram-playwright-browser.js";

export const name = "telegram-ondemand-tools";
export const inject = ["tools", "systemPrompt"];

const PLAYWRIGHT_PREFIX = "mcp__playwright-mcp__";
const BLOCKED_ONDEMAND_TOOL = /(?:_unsafe$|(?:^|__)browser_run_code(?:$|_))/i;

/**
 * Explicit set of specialized/heavy tools hidden from the per-call LLM `tools[]` header
 * and served on-demand via static `tool_search` + `tool_call`.
 *
 * Keeping the allowlist/deferlist 100% STATIC across the entire session guarantees:
 * 1. Prefix KV cache NEVER invalidates mid-conversation (zero `toolsChanged()` drift).
 * 2. System prompt sections/contexts/variables are NEVER modified.
 * 3. Unknown or scope-local subagent output tools are NEVER accidentally hidden.
 */
export const DEFERRED_TOOL_NAMES = Object.freeze(new Set([
	// Security (ARTEX) — REA, subagent/todo/memory, web_research, smart docs, background jobs, OCR/PDF/image & download_public_share stay directly visible!
	"artex_search", "artex_record", "artex_capabilities", "artex_asset_path",
	// Secondary subagent control
	"interrupt_agent", "send_message",
	// Workflow / long-term goals / plan mode
	"workflow", "create_goal", "update_goal", "get_goal", "exit_plan_mode",
	// Transfers, cwd
	"telegram_file_transfers", "working_directory",
	// MCP resources
	"list_mcp_resources", "read_mcp_resource", "list_mcp_resource_templates",
]));

export function isDeferredToolName(toolName) {
	if (typeof toolName !== "string" || !toolName) return false;
	return toolName.startsWith(PLAYWRIGHT_PREFIX) || DEFERRED_TOOL_NAMES.has(toolName);
}

// Pre-extracted static Playwright MCP schemas so tool_search never needs to spawn Node/Chromium.
function loadStaticPlaywrightCatalog() {
	try {
		const raw = readFileSync(new URL("./playwright-mcp-catalog.json", import.meta.url), "utf8");
		const parsed = JSON.parse(raw);
		if (!Array.isArray(parsed)) return [];
		return Object.freeze(parsed.filter((item) => item && typeof item.name === "string" && item.name.startsWith(PLAYWRIGHT_PREFIX) && !BLOCKED_ONDEMAND_TOOL.test(item.name)));
	} catch {
		return [];
	}
}

const STATIC_PLAYWRIGHT_CATALOG = loadStaticPlaywrightCatalog();
const PLAYWRIGHT_SHORT_ALIASES = new Map(
	STATIC_PLAYWRIGHT_CATALOG.map((item) => [item.name.slice(PLAYWRIGHT_PREFIX.length), item.name]),
);

const BILINGUAL_QUERY_EXPANSIONS = [
	[/浏览器|网页|点击|输入|截图|表单|标签页|打开网页|渲染页面|playwright|browser|click|snapshot|navigate|tab|video|trace|console|network/i, "browser playwright"],
	[/逆向|反编译|固件|二进制|汇编|ghidra|radare2|\br2\b|\belf\b|\bapk\b|\bexe\b|\bdll\b|\brea\b|reverse/i, "rea_"],
	[/安全|渗透|漏洞|\bcve\b|知识库|artex|pentest|security/i, "artex_"],
	[/\bocr\b|识别文字|\bpdf\b|渲染|缩放|压缩图片|resize|image|document/i, "file_ocr file_pdf_render file_image_resize"],
	[/子代理|分身|并行|委派|子任务|agent|subagent|fork|delegate|interrupt|message/i, "subagent list_agents interrupt_agent send_message"],
	[/工作流|计划|目标|待办|workflow|plan|goal|todo/i, "workflow todo_write goal exit_plan_mode"],
	[/记忆|历史|回忆|之前|聊天记录|memory|recall|history/i, "memory_"],
	[/后台|作业|任务|杀死|输出|\bjob\b|background/i, "job_"],
	[/网盘|123云盘|123pan|分享链接|下载|download|share/i, "download_public_share"],
	[/传输|附件|取消发送|transfer|upload/i, "telegram_file_transfers"],
	[/目录|工作目录|\bcwd\b|\bpwd\b|working_directory/i, "working_directory"],
	[/\bmcp\b|资源|resource/i, "mcp_resource"],
];

function resolveToolName(rawName, liveVisibleMap) {
	if (typeof rawName !== "string") return "";
	const trimmed = rawName.trim();
	if (!trimmed) return "";
	if (liveVisibleMap?.has(trimmed)) return trimmed;
	if (PLAYWRIGHT_SHORT_ALIASES.has(trimmed)) return PLAYWRIGHT_SHORT_ALIASES.get(trimmed);
	if (!trimmed.startsWith(PLAYWRIGHT_PREFIX) && trimmed.startsWith("browser_")) {
		const candidate = PLAYWRIGHT_PREFIX + trimmed;
		if (liveVisibleMap?.has(candidate) || STATIC_PLAYWRIGHT_CATALOG.some((t) => t.name === candidate)) {
			return candidate;
		}
	}
	return trimmed;
}

function parseCallArguments(args) {
	const rawObj = args?.arguments ?? args?.args ?? args?.params ?? args?.input;
	const hasObj = rawObj !== undefined;
	const hasJson = args && Object.hasOwn(args, "arguments_json") && args.arguments_json !== undefined;
	if (hasObj && hasJson) {
		throw new HarnessError("Provide either `arguments` (object) or `arguments_json` (JSON string), not both.", "INVALID_TOOL_CALL_ARGS");
	}
	if (hasObj) {
		if (typeof rawObj === "string") {
			let parsed;
			try { parsed = JSON.parse(rawObj); }
			catch { throw new HarnessError("`arguments` string is not valid JSON object.", "INVALID_TOOL_CALL_ARGS"); }
			if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
				throw new HarnessError("`arguments` must decode to a JSON object.", "INVALID_TOOL_CALL_ARGS");
			}
			return parsed;
		}
		if (rawObj === null || typeof rawObj !== "object" || Array.isArray(rawObj)) {
			throw new HarnessError("`arguments` must be a JSON object.", "INVALID_TOOL_CALL_ARGS");
		}
		return rawObj;
	}
	if (hasJson) {
		if (typeof args.arguments_json !== "string") {
			throw new HarnessError("`arguments_json` must be a JSON object string.", "INVALID_TOOL_CALL_ARGS");
		}
		let parsed;
		try { parsed = JSON.parse(args.arguments_json); }
		catch { throw new HarnessError("`arguments_json` is not valid JSON.", "INVALID_TOOL_CALL_ARGS"); }
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
			throw new HarnessError("`arguments_json` must decode to a JSON object.", "INVALID_TOOL_CALL_ARGS");
		}
		return parsed;
	}
	return {};
}

function buildSearchCatalog(ctx, agent) {
	const view = ctx.tools.view(agent);
	const items = new Map();
	for (const [toolName, definition] of view.visible.entries()) {
		if (!isDeferredToolName(toolName) || BLOCKED_ONDEMAND_TOOL.test(toolName)) continue;
		items.set(toolName, {
			name: toolName,
			...(toolName.startsWith(PLAYWRIGHT_PREFIX) ? { alias: toolName.slice(PLAYWRIGHT_PREFIX.length) } : {}),
			description: String(definition.description ?? ""),
			parameters: definition.parameters ?? { type: "object", properties: {} },
		});
	}
	// Include static lazy Playwright tools when Playwright MCP is available for this agent and not yet mounted.
	const browserCtrl = getLazyBrowserController(ctx);
	if (browserCtrl?.isAvailable(agent) && !browserCtrl.isMounted(agent)) {
		// Only expose lazy Playwright catalog when this agent actually has tool_search/tool_call visibility (not restricted away).
		if (view.visible.has("tool_call")) {
			for (const pw of STATIC_PLAYWRIGHT_CATALOG) {
				if (!items.has(pw.name)) {
					items.set(pw.name, {
						name: pw.name,
						alias: pw.name.slice(PLAYWRIGHT_PREFIX.length),
						description: String(pw.description ?? ""),
						parameters: pw.parameters ?? { type: "object", properties: {} },
					});
				}
			}
		}
	}
	return items;
}

function scoreTool(item, rawTerms, expandedTerms) {
	const hayName = `${item.name} ${item.alias ?? ""}`.toLowerCase();
	const hayDesc = item.description.toLowerCase();
	let score = 0;
	for (const term of rawTerms) {
		if (hayName === term || (item.alias && item.alias.toLowerCase() === term)) score += 100;
		else if (hayName.includes(term)) score += 25;
		else if (hayDesc.includes(term)) score += 8;
	}
	for (const term of expandedTerms) {
		if (hayName.includes(term)) score += 15;
		else if (hayDesc.includes(term)) score += 4;
	}
	return score;
}

function extractErrorText(innerResult) {
	const texts = (innerResult?.content ?? [])
		.filter((b) => b?.type === "text" && typeof b.text === "string" && b.text.trim())
		.map((b) => b.text);
	const raw = texts.length
		? texts.join("\n")
		: (typeof innerResult?.error?.message === "string" && innerResult.error.message.trim()
			? innerResult.error.message
			: "Deferred tool execution failed.");
	return raw.replace(/^Error:\s*/i, "");
}

export function apply(ctx) {
	let subCallCounter = 0;

	// 1. Register `tool_search` (compact, static, zero-side-effect schema discovery).
	ctx.tools.register(defineTool({
		name: "tool_search",
		description: "Discover and inspect schemas for on-demand tools not listed directly: browser/Playwright automation (38 browser_* tools: navigate, snapshot, click, type, fill_form, screenshot, pdf_save, network, evaluate, tabs, close), ARTEX security/CVE (artex_search, artex_record, artex_capabilities, artex_asset_path), document/image tools (file_ocr, file_pdf_render, file_image_resize), subagents (subagent, subagent_fork, list_agents, interrupt_agent, send_message), workflow/planning/goals (workflow, todo_write, create_goal, update_goal, get_goal, exit_plan_mode), conversation memory (memory_search, memory_read), background jobs (job_list, job_output, job_kill), 123pan download (download_public_share), transfers (telegram_file_transfers), working_directory, and MCP resources. Search by query or exact names, then invoke via tool_call.",
		parameters: {
			query: { type: "string", description: "Optional keyword or category (e.g. 'browser', 'browser_navigate', 'rea', 'artex', 'pdf', 'ocr', 'subagent', 'workflow', 'goal', 'memory', 'job', 'download', 'all'). Chinese keywords also work." },
			names: { type: "array", items: { type: "string" }, description: "Optional exact tool names or short browser_* aliases (max 16) to inspect schemas directly." },
			include_schemas: { type: "boolean", description: "Include full parameter schemas. Defaults to true when `names` is provided or <= 8 tools match; false for broad category listings." },
		},
		output: {
			schema: { type: "object", additionalProperties: true },
			render: (_args, value) => [{ type: "text", text: JSON.stringify(value) }],
		},
		timeoutMs: 10000,
		isConcurrencySafe: () => true,
		async execute(args, exec) {
			const catalog = buildSearchCatalog(ctx, exec.agent);
			let matched = [];

			if (Array.isArray(args.names) && args.names.length > 0) {
				const seen = new Set();
				for (const raw of args.names.slice(0, 16)) {
					const resolved = resolveToolName(raw, catalog);
					const item = catalog.get(resolved);
					if (item && !seen.has(item.name)) {
						seen.add(item.name);
						matched.push(item);
					}
				}
			} else {
				const q = typeof args.query === "string" ? args.query.trim() : "";
				if (!q || /^(?:all|\*|list|全部|所有)$/i.test(q)) {
					matched = [...catalog.values()];
				} else {
					const rawTerms = q.toLowerCase().split(/[\s,，、/|]+/).filter(Boolean);
					const expandedSet = new Set();
					for (const [pattern, expansion] of BILINGUAL_QUERY_EXPANSIONS) {
						if (pattern.test(q)) {
							for (const token of expansion.toLowerCase().split(/\s+/)) {
								if (token) expandedSet.add(token);
							}
						}
					}
					const expandedTerms = [...expandedSet];
					matched = [...catalog.values()]
						.map((item) => ({ item, score: scoreTool(item, rawTerms, expandedTerms) }))
						.filter((row) => row.score > 0)
						.sort((a, b) => b.score - a.score || a.item.name.localeCompare(b.item.name))
						.map((row) => row.item);
				}
			}

			const includeSchemas = typeof args.include_schemas === "boolean"
				? args.include_schemas
				: (Array.isArray(args.names) && args.names.length > 0) || matched.length <= 8;

			const maxReturned = includeSchemas ? 16 : 64;
			const slice = matched.slice(0, maxReturned);
			return {
				total_deferred_tools: catalog.size,
				matched_count: matched.length,
				truncated: matched.length > slice.length,
				tools: slice.map((item) => ({
					name: item.name,
					...(item.alias ? { alias: item.alias } : {}),
					description: item.description,
					...(includeSchemas ? { parameters: item.parameters } : {}),
				})),
				hint: includeSchemas
					? "Invoke any matched tool via tool_call({ name, arguments })."
					: "Call tool_search with exact `names` (or `include_schemas: true`) to load parameter schemas, then invoke via tool_call({ name, arguments }).",
			};
		},
	}));

	// 2. Register `tool_call` (transparent dispatcher preserving all DSH guards, skill checks, concurrency, and multimodal outputs).
	ctx.tools.register(defineTool({
		name: "tool_call",
		description: "Invoke any on-demand tool discovered via tool_search (e.g. browser_navigate or mcp__playwright-mcp__browser_navigate, rea_analyze, rea_tools, rea_tool_call, artex_search, file_pdf_render, file_ocr, subagent, workflow, memory_search, download_public_share, job_list, etc.). Pass exact tool name and matching JSON object arguments. If unsure of parameters, call tool_search first.",
		parameters: {
			name: { type: "string", required: true, description: "Exact tool name (or short browser_* alias like 'browser_navigate')." },
			arguments: { type: "object", additionalProperties: true, description: "JSON object matching the target tool's parameter schema." },
			arguments_json: { type: "string", description: "Optional fallback JSON-encoded object string if `arguments` is omitted." },
		},
		output: {
			schema: { type: "object", additionalProperties: true },
			render: (_args, value) => {
				if (Array.isArray(value?.__passthroughContent) && value.__passthroughContent.length > 0) {
					return value.__passthroughContent;
				}
				return [{ type: "text", text: JSON.stringify(value) }];
			},
		},
		timeoutMs: 960000,
		isConcurrencySafe: (args) => {
			try {
				const rawName = typeof args?.name === "string" ? args.name.trim() : "";
				if (!rawName || rawName === "tool_call" || rawName === "tool_search") return false;
				const resolved = resolveToolName(rawName, null);
				const def = ctx.tools.get(resolved);
				if (!def || typeof def.isConcurrencySafe !== "function") return false;
				const parsed = parseCallArguments(args);
				return def.isConcurrencySafe(parsed) === true;
			} catch {
				return false;
			}
		},
		async execute(args, exec) {
			const rawCandidate = args?.name ?? args?.tool ?? args?.tool_name ?? "";
			const rawName = typeof rawCandidate === "string" ? rawCandidate.trim() : "";
			if (!rawName) throw new HarnessError("`name` is required for tool_call.", "INVALID_TOOL_CALL_ARGS");
			if (rawName === "tool_call" || rawName === "tool_search") {
				throw new HarnessError(`Cannot recursively invoke "${rawName}" through tool_call.`, "INVALID_TOOL_CALL_ARGS");
			}

			const liveView = ctx.tools.view(exec.agent).visible;
			const resolvedName = resolveToolName(rawName, liveView);
			if (BLOCKED_ONDEMAND_TOOL.test(rawName) || BLOCKED_ONDEMAND_TOOL.test(resolvedName)) {
				throw new HarnessError(`Tool "${rawName}" is permanently disabled by sandbox security policy.`, "SANDBOX_INTERNAL_DENIED");
			}
			const parsedArgs = parseCallArguments(args);

			// Lazily mount Playwright MCP on the first browser tool call (or MCP resource query targeting playwright-mcp).
			const needsBrowserMcp = resolvedName.startsWith(PLAYWRIGHT_PREFIX)
				|| (["list_mcp_resources", "list_mcp_resource_templates", "read_mcp_resource"].includes(resolvedName)
					&& parsedArgs?.server === "playwright-mcp");
			if (needsBrowserMcp) {
				const browserCtrl = getLazyBrowserController(ctx);
				if (!browserCtrl || !browserCtrl.isAvailable(exec.agent)) {
					throw new HarnessError(`Browser tool "${resolvedName}" is unavailable in this session.`, "BROWSER_UNAVAILABLE");
				}
				await browserCtrl.ensureMounted(exec.agent, exec.signal);
			}

			// Enforce calling agent's exact tool visibility (preserves subagent tools.restrict() boundaries).
			const targetDef = ctx.tools.get(resolvedName, exec.agent);
			if (!targetDef) {
				const catalog = buildSearchCatalog(ctx, exec.agent);
				const suggestions = [...catalog.values()]
					.map((item) => ({ name: item.name, score: scoreTool(item, [rawName.toLowerCase()], []) }))
					.filter((r) => r.score > 0)
					.sort((a, b) => b.score - a.score)
					.slice(0, 5)
					.map((r) => r.name);
				const hint = suggestions.length
					? ` Did you mean: ${suggestions.join(", ")}? Call tool_search to verify exact names.`
					: " Call tool_search to discover available on-demand tool names.";
				throw new HarnessError(`Unknown or restricted tool "${rawName}".${hint}`, "UNKNOWN_TOOL");
			}

			const innerResult = await ctx.tools.execute({
				name: resolvedName,
				arguments: parsedArgs,
				agent: exec.agent,
				callId: `${exec.callId}:od:${++subCallCounter}`,
				rootCallId: exec.rootCallId ?? exec.callId,
				parent: exec.token,
				signal: exec.signal,
			});

			if (Array.isArray(innerResult?.additionalContexts)) {
				for (const contextMsg of innerResult.additionalContexts) {
					exec.deferContext(contextMsg);
				}
			}

			if (innerResult?.isError) {
				const code = innerResult?.error?.info?.code
					?? innerResult?.error?.code
					?? "TOOL_CALL_FAILED";
				const message = extractErrorText(innerResult);
				throw new HarnessError(message, code);
			}

			return {
				ok: true,
				tool: resolvedName,
				__passthroughContent: Array.isArray(innerResult?.content) ? innerResult.content : [],
			};
		},
	}));

	// 3. Static wire-schema filter: remove deferred tools from `assembly.tools` while keeping
	// `assembly.sections`, `assembly.contexts`, and `assembly.variables` 100% untouched!
	ctx.on("system-prompt/assemble", async (_assembly, _context, next) => {
		const assembled = await next();
		if (!Array.isArray(assembled?.tools) || assembled.tools.length === 0) return assembled;
		const filtered = assembled.tools.filter((tool) => !isDeferredToolName(tool?.name));
		if (filtered.length === assembled.tools.length) return assembled;
		return { ...assembled, tools: filtered };
	});
}
