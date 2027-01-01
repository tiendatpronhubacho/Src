import { randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename, unlink } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { createUpstreamControl } from "./upstream-control.js";
import { requireAdminAssertion, synchronousAdminRole } from "./admin-auth.js";

const ACTOR = /^[1-9]\d{0,15}$/;
const PROVIDER_ID = /^[a-z][a-z0-9_-]{0,31}$/;
const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:/+-]{0,199}$/;
const PROVIDER_KEYS = ["id", "label", "baseUrl", "apiKey", "defaultModel"];

function failure(code) {
	return Object.assign(new Error("Admin test upstream operation failed"), { code });
}

function validActor(value) {
	return typeof value === "string" && ACTOR.test(value) && Number.isSafeInteger(Number(value));
}

function sanitizeProvider(value) {
	if (!value || typeof value !== "object" || Array.isArray(value)
		|| Object.keys(value).length !== PROVIDER_KEYS.length
		|| Object.keys(value).some((key) => !PROVIDER_KEYS.includes(key))
		|| value.id !== "workbuddy-legacy" || value.label !== "旧版 WorkBuddy"
		|| value.baseUrl !== "http://127.0.0.1:8788/v1"
		|| value.defaultModel !== "deepseek-v4.1-flash"
		|| typeof value.apiKey !== "string" || !value.apiKey || value.apiKey.length > 4096
		|| /[\s\x00-\x1f\x7f]/.test(value.apiKey)) throw failure("INVALID_UPSTREAM_CONFIG");
	return Object.freeze({ ...value });
}

function sanitizeConfiguredProvider(value) {
	if (!value || typeof value !== "object" || Array.isArray(value)
		|| Object.keys(value).length !== PROVIDER_KEYS.length
		|| Object.keys(value).some((key) => !PROVIDER_KEYS.includes(key))
		|| typeof value.id !== "string" || !PROVIDER_ID.test(value.id)
		|| typeof value.label !== "string" || !value.label.trim() || value.label.length > 60
		|| /[\x00-\x1f\x7f]/.test(value.label)
		|| typeof value.defaultModel !== "string" || !MODEL_ID.test(value.defaultModel)
		|| typeof value.apiKey !== "string" || !value.apiKey || value.apiKey.length > 4096
		|| /[\s\x00-\x1f\x7f]/.test(value.apiKey)) throw failure("INVALID_UPSTREAM_CONFIG");
	let endpoint;
	try { endpoint = new URL(value.baseUrl); } catch { throw failure("INVALID_UPSTREAM_CONFIG"); }
	if (endpoint.username || endpoint.password || endpoint.search || endpoint.hash
		|| !["https:", "http:"].includes(endpoint.protocol)
		|| endpoint.protocol === "http:" && !["localhost", "127.0.0.1", "[::1]"].includes(endpoint.hostname)) throw failure("INVALID_UPSTREAM_CONFIG");
	return Object.freeze({ ...value, baseUrl: endpoint.href.replace(/\/$/, "") });
}

export async function loadAdminTestProvider({ env = process.env, read = readFile } = {}) {
	let bytes;
	try { bytes = await read(env.TELEGRAM_ADMIN_TEST_UPSTREAM_CONFIG || "/etc/deepseeknb/admin-test-upstream.json"); }
	catch (error) {
		if (error?.code === "ENOENT") return null;
		throw failure("INVALID_UPSTREAM_CONFIG");
	}
	try {
		if (bytes.length > 16 * 1024) throw failure("INVALID_UPSTREAM_CONFIG");
		const text = typeof bytes === "string" ? bytes : new TextDecoder("utf-8", { fatal: true }).decode(bytes);
		return sanitizeProvider(JSON.parse(text));
	} catch { throw failure("INVALID_UPSTREAM_CONFIG"); }
}

async function atomicWrite(file, state) {
	await mkdir(dirname(file), { recursive: true, mode: 0o700 });
	const temporary = file + "." + randomUUID() + ".tmp";
	let handle;
	try {
		handle = await open(temporary, "wx", 0o600);
		await handle.writeFile(JSON.stringify(state) + "\n");
		await handle.sync();
		await handle.close(); handle = undefined;
		await rename(temporary, file);
		if (process.platform !== "win32") {
			let directory;
			try { directory = await open(dirname(file), "r"); await directory.sync(); }
			catch { /* Rename has committed the selection. */ }
			finally { await directory?.close().catch(() => {}); }
		}
	} finally {
		await handle?.close().catch(() => {});
		await unlink(temporary).catch(() => {});
	}
}

function validateState(value, byId, legacyId = null) {
	if (!value || ![1, 2].includes(value.version) || !value.users || typeof value.users !== "object" || Array.isArray(value.users)
		|| Object.keys(value).length !== 2 || Object.keys(value).some((key) => !["version", "users"].includes(key))
		|| Object.keys(value.users).length > 1000) throw failure("INVALID_UPSTREAM_STATE");
	const users = Object.create(null);
	for (const [actorId, entry] of Object.entries(value.users)) {
		const selectionKey = value.version === 1 ? "enabled" : "activeId";
		if (!validActor(actorId) || !entry || typeof entry !== "object" || Array.isArray(entry)
			|| Object.keys(entry).length !== 2 || Object.keys(entry).some((key) => ![selectionKey, "revision"].includes(key))
			|| !Number.isSafeInteger(entry.revision) || entry.revision < 0
			|| value.version === 1 && typeof entry.enabled !== "boolean"
			|| value.version === 2 && entry.activeId !== null && !byId.has(entry.activeId)) throw failure("INVALID_UPSTREAM_STATE");
		// Historical enabled flags only retain their meaning for the old single-provider API.
		const activeId = value.version === 1 ? entry.enabled && legacyId || null : entry.activeId;
		users[actorId] = Object.freeze({ activeId, revision: entry.revision });
	}
	return Object.freeze({ version: 2, users: Object.freeze(users) });
}

/** A personal, authorized route layered over the existing global provider. */
export function createAdminTestUpstream({ provider, providers, directory, isAdmin, controlFactory = createUpstreamControl, writeState = atomicWrite, reasoningEffortOverride, getAllowedModels } = {}) {
	const legacy = providers === undefined;
	if (!legacy && (!Array.isArray(providers) || !providers.length || providers.length > 16)) throw failure("INVALID_UPSTREAM_CONFIG");
	const entries = legacy ? [sanitizeProvider(provider)] : providers.map(sanitizeConfiguredProvider);
	const byId = new Map(entries.map((entry) => [entry.id, entry]));
	if (byId.size !== entries.length) throw failure("INVALID_UPSTREAM_CONFIG");
	const target = entries[0];
	if (typeof directory !== "string" || !directory.trim() || typeof isAdmin !== "function"
		|| typeof controlFactory !== "function" || typeof writeState !== "function") throw failure("INVALID_UPSTREAM_CONFIG");
	const root = resolve(directory);
	const stateFile = join(root, "admin-test-upstream-state.json");
	const controls = new Map(entries.map((entry) => {
		const file = legacy ? "admin-test-provider.json" : "admin-test-provider-" + entry.id + ".json";
		const control = controlFactory({ stateFile: join(root, file), providers: [entry], defaultId: entry.id, ...(reasoningEffortOverride !== undefined ? { reasoningEffortOverride } : {}), ...(getAllowedModels ? { getAllowedModels } : {}) });
		if (typeof control?.ready !== "function" || typeof control?.resolveRequest !== "function" || typeof control?.catalog?.list !== "function") throw failure("INVALID_UPSTREAM_CONFIG");
		return [entry.id, control];
	}));
	let state;
	let initialization;
	let mutations = Promise.resolve();
	function authorized(actorId) {
		try { return validActor(actorId) && synchronousAdminRole(isAdmin, actorId) === true; }
		catch { return false; }
	}
	function assertAuthorized(actorId) { if (!authorized(actorId)) throw failure("UPSTREAM_FORBIDDEN"); }
	function ready() {
		if (!initialization) initialization = (async () => {
			let raw;
			try { raw = await readFile(stateFile, "utf8"); }
			catch (error) { if (error?.code !== "ENOENT") throw failure("UPSTREAM_STATE_READ_FAILED"); }
			try {
				if (raw !== undefined && raw.length > 128 * 1024) throw failure("INVALID_UPSTREAM_STATE");
				state = validateState(raw === undefined ? { version: 2, users: {} } : JSON.parse(raw), byId, legacy ? target.id : null);
			} catch { throw failure("INVALID_UPSTREAM_STATE"); }
			await Promise.all([...controls.values()].map((control) => control.ready()));
		})();
		return initialization;
	}
	function isEnabled(actorId) { return authorized(actorId) && Boolean(state?.users[actorId]?.activeId); }
	function describe(actorId) {
		assertAuthorized(actorId);
		if (!state) throw failure("UPSTREAM_NOT_READY");
		const entry = state.users[actorId];
		const activeId = entry?.activeId ?? null;
		return { enabled: activeId !== null, revision: entry?.revision ?? 0, label: byId.get(activeId)?.label ?? target.label,
			activeId, providers: entries.map(({ id, label }) => ({ id, label })) };
	}
	function catalogFor(actorId) { return isEnabled(actorId) ? controls.get(state.users[actorId].activeId).catalog : null; }
	async function resolveRequest(actorId, selection) {
		await ready();
		if (!isEnabled(actorId)) return undefined;
		const control = controls.get(state.users[actorId].activeId);
		const route = await control.resolveRequest(selection);
		return authorized(actorId) ? route : undefined;
	}
	async function setProvider(actorId, providerId, { expectedRevision, assertAuthorized: assertion } = {}) {
		assertAuthorized(actorId);
		if (providerId !== null && !byId.has(providerId) || !Number.isSafeInteger(expectedRevision) || expectedRevision < 0
			|| assertion !== undefined && typeof assertion !== "function") throw failure("UPSTREAM_INVALID_SELECTION");
		const operation = async () => {
			await ready();
			assertAuthorized(actorId);
			const previous = describe(actorId);
			if (previous.revision !== expectedRevision || previous.revision === Number.MAX_SAFE_INTEGER) throw failure("UPSTREAM_REVISION_CONFLICT");
			if (providerId !== null) {
				try {
					const models = await controls.get(providerId).catalog.list();
					if (!Array.isArray(models) || !models.length) throw failure("UPSTREAM_UNAVAILABLE");
				} catch { throw failure("UPSTREAM_UNAVAILABLE"); }
			}
			assertAuthorized(actorId);
			if (assertion) {
				try { requireAdminAssertion(await assertion()); }
				catch { throw failure("UPSTREAM_FORBIDDEN"); }
			}
			assertAuthorized(actorId);
			if (previous.activeId === providerId) return describe(actorId);
			const next = validateState({ version: 2, users: { ...state.users, [actorId]: { activeId: providerId, revision: previous.revision + 1 } } }, byId);
			try { await writeState(stateFile, next); }
			catch { throw failure("UPSTREAM_WRITE_FAILED"); }
			state = next;
			return describe(actorId);
		};
		const result = mutations.then(operation, operation);
		mutations = result.catch(() => {});
		return result;
	}
	async function setEnabled(actorId, enabled, options) {
		assertAuthorized(actorId);
		if (typeof enabled !== "boolean") throw failure("UPSTREAM_INVALID_SELECTION");
		return setProvider(actorId, enabled ? state?.users[actorId]?.activeId ?? target.id : null, options);
	}
	return Object.freeze({ ready, describe, isEnabled, catalogFor, resolveRequest, setEnabled, setProvider });
}
