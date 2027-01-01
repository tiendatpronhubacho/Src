import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const navigationTool = "mcp__playwright-mcp__browser_navigate";
const mcpNames = (tools) => tools.map((tool) => tool.name).filter((name) => name.startsWith("mcp__playwright-mcp__")).sort();

async function probe() {
	const root = await mkdtemp(join(tmpdir(), "dsh-browser-bootstrap-"));
	const workspace = join(root, "workspace");
	const home = join(root, "home");
	let ctx;
	let handle;
	try {
		await Promise.all([mkdir(workspace), mkdir(home)]);
		const path = process.env.PATH;
		for (const key of Object.keys(process.env)) delete process.env[key];
		Object.assign(process.env, {
			...(path === undefined ? {} : { PATH: path }),
			HOME: home,
			DSH_HOME: join(root, "dsh-home"),
			DSH_TELEMETRY_DISABLED: "true",
			TELEGRAM_LLM_BASE_URL: "http://127.0.0.1:9/v1",
			TELEGRAM_LLM_API_KEY: "unused-bootstrap-probe-key",
			TELEGRAM_LLM_MODEL: "bootstrap-probe",
		});
		process.chdir(workspace);

		const [{ runProfile }, { assembleContextFor }, { stringify }] = await Promise.all([
			import("../node_modules/@deepseek-ai/dsh/lib/profile-boot.js"),
			import("../node_modules/@deepseek-ai/dsh-agent/lib/index.js"),
			import("yaml"),
		]);
		const patch = join(root, "bootstrap.cordis.yml");
		// Keep the production profile and plugin loader, without owning stdio or user files.
		await writeFile(patch, stringify([
			{ id: "telegram-stream-jsonrpc-server", disabled: true },
			{ id: "sdk-app-startup", disabled: true },
			{ id: "sandbox-policy", config: { workspaceRoot: workspace } },
			{ id: "fs-sandbox", config: { cwd: workspace } },
		]));
		({ ctx } = await runProfile({
			environment: new Map(Object.entries(process.env).map(([key, value]) => [key, { value }])),
			profile: "sdk",
			args: [],
			patchFiles: [fileURLToPath(new URL("../config/telegram-tools.cordis.yml", import.meta.url)), patch],
		}));

		const ids = ["browser-use", "telegram-playwright-browser"];
		for (const id of ids) {
			const entry = [...ctx.loader.entries()].find((candidate) => candidate.options.id === id);
			assert.equal(entry?.fiber?.state, 2, `${id} must activate from the independent SDK profile`);
		}
		assert.equal(ctx.get("browserUse")?.providerName, "playwright-mcp", "browser provider must be mounted");
		assert.deepEqual(mcpNames(ctx.tools.schemas()), [], "browser tools must remain agent scoped");
		handle = await ctx.agents.create({
			sessionId: "bootstrap-browser-probe",
			meta: { cwd: workspace },
			agentOptions: { provider: "telegram-openai", model: "bootstrap-probe" },
		});
		const registered = mcpNames(ctx.tools.schemas(handle.agent));
		assert.ok(registered.includes(navigationTool), "agent registry must expose browser navigation");
		const assembly = await ctx.systemPrompt.assemble(assembleContextFor(handle.agent));
		const assembled = mcpNames(assembly.tools);
		assert.deepEqual(assembled, registered, "request assembly must preserve every agent browser tool");
		return {
			ok: true,
			provider: ctx.browserUse.providerName,
			activePlugins: ids,
			globalMcpTools: 0,
			agentMcpTools: registered.length,
			assembledMcpTools: assembled.length,
			navigationTool,
		};
	} finally {
		try {
			await handle?.dispose();
		} finally {
			try {
				await ctx?.fiber.dispose();
			} finally {
				process.chdir(tmpdir());
				await rm(root, { recursive: true, force: true });
			}
		}
	}
}

if (process.platform !== "linux") {
	process.stdout.write(JSON.stringify({ skipped: true, reason: "Linux SDK container profile required" }) + "\n");
} else {
	try {
		process.stdout.write(JSON.stringify(await probe()) + "\n");
	} catch (error) {
		process.stderr.write(error instanceof assert.AssertionError ? error.message + "\n" : "Browser SDK bootstrap failed\n");
		process.exitCode = 1;
	}
}
