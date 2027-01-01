import { randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename, unlink } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { BOT_MODEL_SELECTION, createModelCatalog, parseReasoningEffortOverride, selectReasoningEffort } from "./model-catalog.js";
import { canonicalModelAlias, matchModelAlias } from "./model-aliases.js";
import { modelCapacity } from "./model-capacity.js";
import { isRetiredModel, normalizeRetiredModel } from "./model-policy.js";
import { requireAdminAssertion } from "./admin-auth.js";

const ID = /^[a-z][a-z0-9_-]{0,31}$/;
const MODEL = /^[A-Za-z0-9][A-Za-z0-9._:/+-]{0,199}$/;
const ACTOR = /^[1-9]\d{0,15}$/;

function failure(code) {
	return Object.assign(new Error("Upstream operation failed (" + code + ")"), {
		code, status: code === "MODEL_NOT_AVAILABLE_ON_UPSTREAM" ? 400 : 503,
	});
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
		// Rename is the commit point. Do not report failure after it and leave
		// the in-memory route behind the already committed persisted route.
		if (process.platform !== "win32") {
			let directory;
			try { directory = await open(dirname(file), "r"); await directory.sync(); }
			catch { /* The file is already atomically committed. */ }
			finally { await directory?.close().catch(() => {}); }
		}
	} finally {
		await handle?.close().catch(() => {});
		await unlink(temporary).catch(() => {});
	}
}

const HIDDEN_MODEL_FALLBACKS = Object.freeze({
	"dm-auto-model/text.L1": "deepseek-v41-flash",
	"dm-auto-model/text.L2": "deepseek-v41-flash",
	"kimi-k31": "deepseek-v41-flash",
	"qwen4-max": "deepseek-v41-flash",
});

function validModels(models) {
	if (!Array.isArray(models) || !models.length || models.length > 256
		|| models.some((model) => !MODEL.test(model?.id ?? ""))
		|| new Set(models.map((model) => model.id)).size !== models.length) {
		throw failure("INVALID_MODEL_CATALOG_RESPONSE");
	}
	return models.filter((model) => !isRetiredModel(model.id));
}

function applyAllowedModels(models, allowedList) {
	if (!Array.isArray(allowedList) || allowedList.length === 0) return models;
	const allowedExact = new Set(allowedList);
	const allowedCanonical = new Set(allowedList.map((id) => canonicalModelAlias(id)).filter(Boolean));
	const filtered = models.filter((m) => {
		if (allowedExact.has(m.id)) return true;
		const cId = canonicalModelAlias(m.id);
		return Boolean(cId && allowedCanonical.has(cId));
	});
	// Fail-safe: never brick the catalog if admin switches to an upstream with unrelated IDs.
	return filtered.length > 0 ? filtered : models;
}

function sanitizeProvider(provider) {
	if (!provider || !ID.test(provider.id ?? "") || typeof provider.label !== "string"
		|| !provider.label.trim() || provider.label.length > 60 || /[\x00-\x1f\x7f]/.test(provider.label)
		|| typeof provider.apiKey !== "string" || !provider.apiKey || /[\r\n]/.test(provider.apiKey)) throw failure("INVALID_UPSTREAM_CONFIG");
	let endpoint;
	try { endpoint = new URL(provider.baseUrl); } catch { throw failure("INVALID_UPSTREAM_CONFIG"); }
	if (endpoint.username || endpoint.password || endpoint.search || endpoint.hash
		|| !["http:", "https:"].includes(endpoint.protocol)
		|| endpoint.protocol === "http:" && !["localhost", "127.0.0.1", "[::1]"].includes(endpoint.hostname)) throw failure("INVALID_UPSTREAM_CONFIG");
	const defaultModel = normalizeRetiredModel(provider.defaultModel ?? BOT_MODEL_SELECTION.model);
	if (!MODEL.test(defaultModel)) throw failure("INVALID_UPSTREAM_CONFIG");
	return Object.freeze({ id: provider.id, label: provider.label, baseUrl: endpoint.href.replace(/\/$/, ""), apiKey: provider.apiKey, defaultModel });
}

export function createUpstreamControl({
	stateFile, providers, defaultId = "workbuddy", catalogFactory = createModelCatalog,
	writeState = atomicWrite, reasoningEffortOverride = undefined, getAllowedModels = undefined,
} = {}) {
	if (typeof stateFile !== "string" || !stateFile.trim() || !Array.isArray(providers) || !providers.length
		|| providers.length > 16 || typeof catalogFactory !== "function" || typeof writeState !== "function") throw failure("INVALID_UPSTREAM_CONFIG");
	let effortOverrides = null;
	try { effortOverrides = parseReasoningEffortOverride(reasoningEffortOverride); }
	catch { throw failure("INVALID_UPSTREAM_CONFIG"); }
	const allowedList = () => (typeof getAllowedModels === "function" ? getAllowedModels() : null);
	const filterModels = (raw) => applyAllowedModels(validModels(raw), allowedList());
	const file = resolve(stateFile);
	const entries = providers.map(sanitizeProvider);
	const byId = new Map(entries.map((provider) => [provider.id, provider]));
	if (byId.size !== entries.length || !byId.has(defaultId)) throw failure("INVALID_UPSTREAM_CONFIG");
	const catalogs = new Map();
	const missingRefreshes = new WeakMap();
	let state;
	let initialization;
	let switching = false;
	function newCatalog(provider) {
		const catalog = catalogFactory({ baseUrl: provider.baseUrl, apiKey: provider.apiKey });
		if (typeof catalog?.list !== "function" || typeof catalog?.snapshot !== "function") throw failure("INVALID_UPSTREAM_CONFIG");
		return catalog;
	}
	function catalogFor(provider) {
		if (!catalogs.has(provider.id)) catalogs.set(provider.id, newCatalog(provider));
		return catalogs.get(provider.id);
	}
	function refreshMissing(provider, previousCatalog) {
		const existing = missingRefreshes.get(previousCatalog);
		if (existing && (!existing.completedAt || Date.now() - existing.completedAt < 5_000)) return existing.promise;
		const fresh = newCatalog(provider);
		const entry = { completedAt: 0, promise: null };
		entry.promise = Promise.resolve().then(() => fresh.list()).then(validModels).then((models) => {
			if (state.activeId === provider.id && catalogs.get(provider.id) === previousCatalog) catalogs.set(provider.id, fresh);
			return models;
		}).finally(() => { entry.completedAt = Date.now(); });
		// Share both the in-flight refresh and its short miss cache. A burst of
		// users with old model preferences must not fan out into catalog calls.
		missingRefreshes.set(previousCatalog, entry);
		missingRefreshes.set(fresh, entry);
		return entry.promise;
	}
	function validateState(value) {
		if (!value || value.version !== 1 || !byId.has(value.activeId)
			|| !Number.isSafeInteger(value.revision) || value.revision < 0
			|| value.actorId !== null && (typeof value.actorId !== "string" || !ACTOR.test(value.actorId) || !Number.isSafeInteger(Number(value.actorId)))
			|| Object.keys(value).some((key) => !["version", "activeId", "revision", "actorId"].includes(key))) throw failure("INVALID_UPSTREAM_STATE");
		return Object.freeze({ version: 1, activeId: value.activeId, revision: value.revision, actorId: value.actorId });
	}
	function ready() {
		if (!initialization) initialization = (async () => {
			let raw;
			try { raw = await readFile(file, "utf8"); }
			catch (error) { if (error?.code !== "ENOENT") throw failure("UPSTREAM_STATE_READ_FAILED"); }
			if (raw !== undefined) {
				try { if (raw.length > 4096) throw new Error(); state = validateState(JSON.parse(raw)); }
				catch { throw failure("INVALID_UPSTREAM_STATE"); }
			} else {
				const initial = validateState({ version: 1, activeId: defaultId, revision: 0, actorId: null });
				try { await writeState(file, initial); } catch { throw failure("UPSTREAM_WRITE_FAILED"); }
				state = initial;
			}
			catalogFor(byId.get(state.activeId));
		})();
		return initialization;
	}
	function describe() {
		if (!state) throw failure("UPSTREAM_NOT_READY");
		return {
			activeId: state.activeId, revision: state.revision,
			providers: entries.map(({ id, label }) => ({ id, label })),
			...(effortOverrides ? { reasoningEffortOverride: effortOverrides } : {}),
		};
	}
	async function currentListing(navigation) {
		await ready();
		for (let attempt = 0; attempt < 2; attempt++) {
			const captured = state;
			const catalog = catalogFor(byId.get(captured.activeId));
			let result, error;
			try { result = await (navigation && typeof catalog.listForNavigation === "function" ? catalog.listForNavigation() : catalog.list()); }
			catch (caught) { error = caught; }
			if (state !== captured) continue;
			if (error) throw error;
			return filterModels(result);
		}
		throw failure("MODEL_CATALOG_REFRESHING");
	}
	const catalog = Object.freeze({
		list: () => currentListing(false),
		listForNavigation: () => currentListing(true),
		snapshot: () => {
			if (!state) return null;
			const snap = catalogFor(byId.get(state.activeId)).snapshot();
			if (!Array.isArray(snap) || !snap.length) return snap;
			try { return filterModels(snap); } catch { return snap; }
		},
	});
	async function switchTo(id, { expectedRevision, actorId, assertAuthorized } = {}) {
		await ready();
		if (!byId.has(id) || !Number.isSafeInteger(expectedRevision) || expectedRevision < 0
			|| !ACTOR.test(String(actorId ?? "")) || !Number.isSafeInteger(Number(actorId))
			|| assertAuthorized !== undefined && typeof assertAuthorized !== "function") throw failure("UPSTREAM_INVALID_SELECTION");
		if (expectedRevision !== state.revision) throw failure("UPSTREAM_REVISION_CONFLICT");
		if (switching) throw failure("UPSTREAM_SWITCH_BUSY");
		if (id === state.activeId) return describe();
		if (state.revision === Number.MAX_SAFE_INTEGER) throw failure("UPSTREAM_REVISION_CONFLICT");
		switching = true;
		try {
			const target = byId.get(id);
			const fresh = newCatalog(target);
			try { validModels(await fresh.list()); } catch { throw failure("UPSTREAM_UNAVAILABLE"); }
			if (assertAuthorized) {
				try { requireAdminAssertion(await assertAuthorized()); }
				catch { throw failure("UPSTREAM_FORBIDDEN"); }
			}
			const next = validateState({ version: 1, activeId: id, revision: state.revision + 1, actorId: String(actorId) });
			try { await writeState(file, next); } catch { throw failure("UPSTREAM_WRITE_FAILED"); }
			catalogs.set(id, fresh);
			state = next;
			return describe();
		} finally { switching = false; }
	}
	async function resolveRequest(selection = {}) {
		const atInvocation = state;
		await ready();
		// A request keeps this provider even if an administrator switches while
		// its catalog fetch is pending. Later requests see the new provider.
		const provider = byId.get((atInvocation ?? state).activeId);
		const selectedCatalog = catalogFor(provider);
		const cached = selectedCatalog.snapshot();
		const rawModels = validModels(cached ?? await selectedCatalog.list());
		const allow = allowedList();
		let models = applyAllowedModels(rawModels, allow);
		const rawRequested = normalizeRetiredModel(selection?.model || provider.defaultModel);
		const requested = HIDDEN_MODEL_FALLBACKS[rawRequested] || rawRequested;
		let details = matchModelAlias(models, requested);
		if (!details && Array.isArray(allow) && allow.length > 0 && models.length > 0) {
			// Gracefully migrate users whose previously saved model was removed from the allowlist.
			details = matchModelAlias(models, provider.defaultModel) || models[0];
		}
		if (!details && cached) {
			// A cached catalog cannot establish absence after an upstream update.
			// Probe a fresh instance; keep both the provider and credentials fixed.
			models = applyAllowedModels(await refreshMissing(provider, selectedCatalog), allow);
			details = matchModelAlias(models, requested);
		}
		if (!details) throw failure("MODEL_NOT_AVAILABLE_ON_UPSTREAM");
		const providerOverride = effortOverrides ? (effortOverrides[provider.id] ?? effortOverrides["*"]) : undefined;
		const userEffort = selection?.effort && selection.effort !== "default" ? selection.effort : undefined;
		const effectiveOverride = userEffort ?? providerOverride;
		const resolved = selectReasoningEffort(models, { model: details.id }, provider.defaultModel, { effortOverride: effectiveOverride });
		return Object.freeze({ id: provider.id, baseUrl: provider.baseUrl, apiKey: provider.apiKey,
			selection: Object.freeze(resolved), capacity: modelCapacity(details) });
	}
	return Object.freeze({ ready, describe, switchTo, catalog, resolveRequest });
}
