import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { BrowserUseProviderName } from "@deepseek-ai/dsh-browser-use/brand";
import * as McpClient from "@deepseek-ai/dsh-mcp-client";
import { createScope } from "@deepseek-ai/dsh-scope";
import { SessionResources } from "@deepseek-ai/dsh-experimental-browser-use-runtime";

export const name = "telegram-playwright-browser";
export const inject = ["browserUse", "agents", "tools", "systemPrompt"];

const PLAYWRIGHT_SERVER_NAME = "playwright-mcp";
const PLAYWRIGHT_TOOL_PREFIX = `mcp__${PLAYWRIGHT_SERVER_NAME}__`;
const RESOURCE_TOOLS = new Set(["list_mcp_resources", "list_mcp_resource_templates", "read_mcp_resource"]);
const DISALLOWED_BROWSER_TOOL = /(?:_unsafe$|(?:^|__)browser_run_code(?:$|_))/i;

// WeakMap keyed by root Cordis ctx so telegram-ondemand-tools can lazily wake Playwright MCP on first use.
const lazyControllers = new WeakMap();

export function getLazyBrowserController(ctx) {
	if (!ctx) return undefined;
	return lazyControllers.get(ctx.root ?? ctx);
}

export function browserLaunchOptions({ executablePath = process.env.TELEGRAM_CHROMIUM_PATH || "/usr/bin/chromium", toolCallTimeoutMs = 90_000 } = {}) {
	if (typeof executablePath !== "string" || !executablePath.startsWith("/") || !Number.isInteger(toolCallTimeoutMs) || toolCallTimeoutMs < 1) {
		throw new Error("Invalid isolated browser launch configuration");
	}
	const cli = join(dirname(fileURLToPath(import.meta.resolve("@playwright/mcp/package.json"))), "cli.js");
	return {
		name: PLAYWRIGHT_SERVER_NAME,
		exclusive: false,
		command: process.execPath,
		args: [
			cli, "--browser", "chromium", "--executable-path", executablePath,
			"--isolated", "--headless", "--no-sandbox", "--caps", "pdf,devtools",
			"--image-responses", "omit", "--output-dir", "/user/workspace/browser",
			"--output-max-size", "104857600",
		],
		env: Object.fromEntries(Object.keys(process.env).filter((key) => key.toUpperCase().startsWith("PLAYWRIGHT_MCP_")).map((key) => [key, ""])),
		toolCallTimeoutMs,
	};
}

/**
 * Lazy per-Session MCP browser mount.
 * Preserves DSH ownership guards, BrowserUse provider registration, and exact system prompt,
 * while avoiding spawning a ~100MB Playwright MCP Node subprocess until the agent actually invokes a browser tool.
 */
export function mountLazySessionMcp(ctx, options) {
	const workingDirectory = ctx.get("workingDirectory");
	if (workingDirectory === undefined) {
		throw new Error(`${options.name}: browser MCP requires a working-directory provider`);
	}
	let resources;
	const clients = new Map();
	const toolPrefix = `mcp__${options.name}__`;
	let stopping = false;
	let refreshingMasks = false;

	const refreshBlockedMasks = () => {
		if (stopping || refreshingMasks) return;
		refreshingMasks = true;
		try {
			for (const [agent, state] of clients) {
				if (state.status !== "blocked") continue;
				const inherited = ctx.tools.schemas(agent).filter((tool) => tool.name.startsWith(toolPrefix));
				if (inherited.length === 0) continue;
				state.mask ??= createScope(ctx, agent);
				state.mask.ctx.tools.restrict({ deny: inherited.map((tool) => tool.name) });
			}
		} finally {
			refreshingMasks = false;
		}
	};

	const awaitWithSignal = (promise, signal) => {
		if (!signal) return promise;
		if (signal.aborted) return Promise.reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
		return new Promise((resolve, reject) => {
			const onAbort = () => reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
			signal.addEventListener("abort", onAbort, { once: true });
			promise.then(
				(value) => { signal.removeEventListener("abort", onAbort); resolve(value); },
				(error) => { signal.removeEventListener("abort", onAbort); reject(error); },
			);
		});
	};

	const ensureMounted = async (agent, signal) => {
		if (stopping || !agent || ctx.get("agents")?.get(agent.id) !== agent) {
			throw new Error(`${options.name}: Session is not a live browser owner`);
		}
		let state = clients.get(agent);
		if (!state) {
			state = { status: resources?.available(agent) ? "lazy" : "blocked", mounting: null, abortController: new AbortController() };
			clients.set(agent, state);
		}
		if (state.status === "blocked") {
			throw new Error(`${options.name}: browser tool belongs to another Session`);
		}
		if (state.status === "ready") return;
		if (!state.mounting) {
			state.mounting = (async () => {
				try {
					await resources.get(agent, state.abortController.signal);
					state.status = "ready";
				} finally {
					if (state.status !== "ready") state.mounting = null;
				}
			})();
			state.mounting.catch(() => {});
		}
		await awaitWithSignal(state.mounting, signal);
	};

	const isAvailable = (agent) => {
		if (stopping || !agent || ctx.get("agents")?.get(agent.id) !== agent) return false;
		const state = clients.get(agent);
		if (state) return state.status !== "blocked";
		return resources?.available(agent) === true;
	};

	const isMounted = (agent) => clients.get(agent)?.status === "ready";

	const controller = Object.freeze({
		serverName: options.name,
		toolPrefix,
		ensureMounted,
		isAvailable,
		isMounted,
	});

	ctx.effect(function* () {
		const rootCtx = ctx.root ?? ctx;
		lazyControllers.set(rootCtx, controller);
		yield () => {
			if (lazyControllers.get(rootCtx) === controller) lazyControllers.delete(rootCtx);
		};
		yield ctx.browserUse.register(BrowserUseProviderName(options.name));
		resources = new SessionResources(ctx, {
			label: options.name,
			exclusive: options.exclusive,
			async open(agent, signal) {
				const scope = createScope(ctx, agent);
				let cancellation;
				const cancel = () => { cancellation = scope.dispose(); };
				signal.addEventListener("abort", cancel, { once: true });
				try {
					signal.throwIfAborted();
					scope.ctx.on("tools/execute", async (exec, next) => {
						if (DISALLOWED_BROWSER_TOOL.test(String(exec.name || ""))) {
							throw new Error("SANDBOX_INTERNAL_DENIED: Unsafe Playwright code execution tool is disabled");
						}
						if (!exec.name.startsWith(toolPrefix)) return next();
						if (exec.agent !== agent) {
							if (ctx.tools.get(exec.name, exec.agent) !== ctx.tools.get(exec.name, agent)) return next();
							throw new Error(`${options.name}: browser tool belongs to another Session`);
						}
						return next();
					});
					await scope.ctx.plugin(McpClient, McpClient.Config({
						transport: "stdio",
						serverName: options.name,
						command: options.command,
						args: options.args,
						...options.env === undefined ? {} : { env: options.env },
						cwd: await workingDirectory.ensure(agent, signal),
						...options.toolCallTimeoutMs === undefined ? {} : { toolCallTimeoutMs: options.toolCallTimeoutMs },
						failOnStartupError: true,
						reconnect: { enabled: false },
					}));
					// Note: DISALLOWED_BROWSER_TOOL (browser_run_code / *_unsafe) is strictly blocked at:
					// 1) scope tools/execute hook above, 2) global tools/execute hook below,
					// 3) telegram-ondemand-tools catalog & dispatcher, and 4) telegram-workspace-jail.
					// Do NOT pass scoped MCP tool names to scope.ctx.tools.restrict(), which throws on non-global names.
					signal.throwIfAborted();
					return {
						value: scope,
						close() {
							clients.delete(agent);
							return scope.dispose();
						},
					};
				} catch (error) {
					await (cancellation ?? scope.dispose());
					throw error;
				} finally {
					signal.removeEventListener("abort", cancel);
				}
			},
		});
		yield async () => {
			stopping = true;
			await resources.dispose();
			clients.clear();
		};
	}, `${options.name}.sessions`);

	// Do NOT eagerly spawn @playwright/mcp on agent/created; defer process creation until first browser tool use.
	ctx.on("agent/created", async ({ agent }) => {
		const state = { status: resources.available(agent) ? "lazy" : "blocked", mounting: null, abortController: new AbortController() };
		agent.ctx.effect(() => async () => {
			state.abortController.abort(new Error(`${options.name}: Session disposed`));
			clients.delete(agent);
			await state.mask?.dispose();
		}, `${options.name}.activation`);
		clients.set(agent, state);
		if (state.status === "blocked") {
			refreshBlockedMasks();
		}
	}, { prepend: true });

	ctx.on("tools/change", refreshBlockedMasks);

	ctx.on("tools/execute", async (exec, next) => {
		if (DISALLOWED_BROWSER_TOOL.test(String(exec.name || ""))) {
			throw new Error("SANDBOX_INTERNAL_DENIED: Unsafe Playwright code execution tool is disabled");
		}
		const ownResource = RESOURCE_TOOLS.has(exec.name)
			&& typeof exec.arguments === "object" && exec.arguments !== null
			&& exec.arguments.server === options.name;
		if (!exec.name.startsWith(toolPrefix) && !ownResource) return next();
		const agent = exec.agent;
		if (agent === undefined) {
			throw new Error(`${options.name}: browser tool belongs to another Session`);
		}
		const state = clients.get(agent);
		if (!state || state.status === "blocked") {
			throw new Error(`${options.name}: browser tool belongs to another Session`);
		}
		if (state.status === "lazy") {
			await ensureMounted(agent, exec.signal);
		}
		return resources.run(agent, exec.signal, async (_scope, combined) => {
			const original = exec.signal;
			exec.signal = combined;
			try {
				return await next();
			} finally {
				exec.signal = original;
			}
		});
	});

	// Keep systemPrompt sections 100% byte-identical before and after lazy MCP mount (KV-cache safe).
	ctx.on("system-prompt/assemble", async (_assembly, context, next) => {
		const assembly = await next();
		if (!Array.isArray(assembly?.sections)) return assembly;
		let sections = assembly.sections.filter((section) => section?.name !== `mcp:${options.name}`);
		let changed = sections.length !== assembly.sections.length;
		const agent = context?.scope;
		if (agent && isAvailable(agent) && !isMounted(agent)) {
			const idx = sections.findIndex((s) => s?.name === "mcp-resource-servers");
			if (idx >= 0) {
				const existing = sections[idx];
				let names = [];
				const match = /\[([^\]]*)\]\.$/.exec(String(existing.text || ""));
				if (match) {
					try { names = JSON.parse("[" + match[1] + "]"); } catch { names = []; }
				}
				if (!names.includes(options.name)) {
					names.push(options.name);
					names.sort();
					if (!changed) sections = sections.slice();
					sections[idx] = {
						...existing,
						text: `## MCP resource servers\n\nUse list_mcp_resources, list_mcp_resource_templates, or read_mcp_resource with one of these names as the server argument: ${JSON.stringify(names)}.`,
					};
					changed = true;
				}
			}
		}
		if (!changed) return assembly;
		return { ...assembly, sections };
	});

	return controller;
}

/** Native DSH ownership guards give every live agent its own lazy isolated MCP browser. */
export function apply(ctx, config = {}) {
	mountLazySessionMcp(ctx, browserLaunchOptions(config));
}
