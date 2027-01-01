import { closeSync, constants, fstatSync, openSync, readFileSync } from "node:fs";
import { DSH_CUSTOM_PROMPT_POLICY } from "./dsh-custom-prompt-policy.js";

// SDK adaptation of dsh-prompt-custom 0.20.12's per-agent replace sections.
// The private prompt is resolved by the trusted host; this process has only a slot.
export const name = "dsh-prompt-custom";
export const inject = ["systemPrompt"];
export const SLOT_CONFIG_PATH = "/app/config/dsh-prompt-custom-slot.json";
const SLOT_PATTERN = /^\[\[DSH_CUSTOM_PROMPT_V1_[a-f0-9]{64}\]\](?![\s\S])/;

function invalidConfig() {
	return Object.assign(new Error("Custom prompt slot configuration is invalid"), { code: "DSH_CUSTOM_PROMPT_CONFIG_INVALID" });
}

export function validateSlotConfig(value) {
	if (!value || typeof value !== "object" || Array.isArray(value)
		|| Object.keys(value).length !== 3 || !Object.hasOwn(value, "enabled")
		|| !Object.hasOwn(value, "mode") || !Object.hasOwn(value, "text")
		|| value.enabled !== true || value.mode !== "replace"
		|| typeof value.text !== "string" || !SLOT_PATTERN.test(value.text)) throw invalidConfig();
	return Object.freeze({ enabled: true, mode: "replace", text: value.text });
}

export function readSlotConfig() {
	let descriptor;
	try {
		descriptor = openSync(SLOT_CONFIG_PATH, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
		const info = fstatSync(descriptor);
		if (!info.isFile() || info.size < 1 || info.size > 512 || (info.mode & 0o022) !== 0
			|| process.platform === "linux" && info.uid !== 0) throw invalidConfig();
		return validateSlotConfig(JSON.parse(readFileSync(descriptor, "utf8")));
	} catch {
		// Parser and filesystem errors must never include configuration contents.
		throw invalidConfig();
	} finally {
		if (descriptor !== undefined) closeSync(descriptor);
	}
}

function orderOf(service, key, fallback) {
	const value = typeof service.getSectionOrder === "function" ? service.getSectionOrder(key) : undefined;
	return Number.isFinite(value) ? value : fallback;
}

export async function installCustomPrompt(ctx, input) {
	const config = validateSlotConfig(input);
	const entries = new Map();
	const disposedAgents = new WeakSet();
	let closed = false;
	let queue = Promise.resolve();
	const serialize = (operation) => {
		const result = queue.then(operation);
		queue = result.catch(() => {});
		return result;
	};
	const remove = async (agent) => {
		const fiber = entries.get(agent);
		entries.delete(agent);
		if (fiber) await fiber.dispose();
	};
	const install = (agent) => serialize(async () => {
		if (closed || !agent || typeof agent !== "object" || disposedAgents.has(agent)) return;
		if (!agent.ctx || typeof agent.ctx.inject !== "function") {
			throw Object.assign(new Error("Custom prompt agent scope is unavailable"), { code: "DSH_CUSTOM_PROMPT_SCOPE_INVALID" });
		}
		if (entries.has(agent)) return;
		let fiber;
		try {
			fiber = agent.ctx.inject(["systemPrompt"], (scope) => {
				const sp = scope.systemPrompt;
				sp.section({ name: "harness:identity", order: orderOf(sp, "HARNESS_IDENTITY", -1000), text: "", interpolate: false });
				sp.section({ name: "deployment:persona-prefix", order: orderOf(sp, "DEPLOYMENT_PERSONA_PREFIX", 0), text: () => config.text, interpolate: false });
				sp.section({ name: "deployment:persona-suffix", order: orderOf(sp, "DEPLOYMENT_PERSONA_SUFFIX", 10200), text: "", interpolate: false });
				sp.section({ name: "telegram:runtime-policy", order: 100, text: DSH_CUSTOM_PROMPT_POLICY, interpolate: false });
			});
			await fiber;
			if (closed || disposedAgents.has(agent)) await fiber.dispose();
			else entries.set(agent, fiber);
		} catch {
			try { await fiber?.dispose(); } catch { /* Preserve the installation failure. */ }
			throw Object.assign(new Error("Custom prompt scoped installation failed"), { code: "DSH_CUSTOM_PROMPT_INSTALL_FAILED" });
		}
	});
	const dispose = async () => {
		closed = true;
		await queue;
		const results = await Promise.allSettled([...entries.keys()].map(remove));
		if (results.some((result) => result.status === "rejected")) throw new Error("Custom prompt scoped cleanup failed");
	};
	ctx.effect(() => dispose, "dsh-prompt-custom.lifecycle()");
	ctx.on("agent/created", ({ agent } = {}) => install(agent));
	ctx.on("agent/disposed", ({ agent } = {}) => {
		if (!agent || typeof agent !== "object") return;
		disposedAgents.add(agent);
		return serialize(() => remove(agent));
	});
	try {
		const agents = typeof ctx.get === "function" ? ctx.get("agents") : undefined;
		const existing = typeof agents?.list === "function" ? agents.list() : [];
		for (const agent of existing) await install(agent);
	} catch (error) {
		await dispose();
		throw error;
	}
	return Object.freeze({ dispose, idle: () => queue });
}

export async function apply(ctx) {
	await installCustomPrompt(ctx, readSlotConfig());
}
