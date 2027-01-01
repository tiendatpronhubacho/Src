import { randomBytes } from "node:crypto";
import { mkdir, open, readFile, rename, rm, rmdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { canonicalTelegramUserId, runSyncAdminCallback } from "./admin-auth.js";

const TERMINAL = new Set(["sent", "failed", "unknown"]);
const STATUSES = new Set(["draft", "running", "paused", "completed", "cancelled"]);
const ENTITY_TYPES = new Set(["mention", "hashtag", "cashtag", "bot_command", "url", "email", "phone_number", "bold", "italic", "underline", "strikethrough", "spoiler", "blockquote", "expandable_blockquote", "code", "pre", "text_link", "text_mention", "custom_emoji"]);
const ACTIVE_DIRECTORIES = new Set();
const error = (code) => Object.assign(new Error(code), { code });
const validId = (value) => /^(?:[1-9]\d*)$/.test(String(value)) && Number.isSafeInteger(Number(value));
const campaignId = (value) => typeof value === "string" && /^[a-f0-9]{16}$/.test(value);
const plain = (value) => value !== null && typeof value === "object" && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype;

function validateContent(text, entities = []) {
	if (typeof text !== "string" || !text.trim() || text.length > 4096 || !Array.isArray(entities) || entities.length > 100) throw error("BROADCAST_INVALID_CONTENT");
	const boundary = (at) => !(at > 0 && at < text.length && /[\uD800-\uDBFF]/.test(text[at - 1]) && /[\uDC00-\uDFFF]/.test(text[at]));
	const result = entities.map((entity) => {
		if (!plain(entity) || !ENTITY_TYPES.has(entity.type) || !Number.isSafeInteger(entity.offset) || !Number.isSafeInteger(entity.length)
			|| entity.offset < 0 || entity.length < 1 || entity.offset + entity.length > text.length || !boundary(entity.offset) || !boundary(entity.offset + entity.length)) throw error("BROADCAST_INVALID_ENTITIES");
		const allowed = new Set(["type", "offset", "length"]);
		if (entity.type === "text_link") {
			allowed.add("url");
			try { if (typeof entity.url !== "string" || entity.url.length > 4096 || !["http:", "https:", "tg:", "mailto:", "tel:"].includes(new URL(entity.url).protocol)) throw Error(); }
			catch { throw error("BROADCAST_INVALID_ENTITIES"); }
		}
		if (entity.type === "pre") {
			allowed.add("language");
			if (entity.language !== undefined && (typeof entity.language !== "string" || entity.language.length > 100)) throw error("BROADCAST_INVALID_ENTITIES");
		}
		if (entity.type === "custom_emoji") {
			allowed.add("custom_emoji_id");
			if (typeof entity.custom_emoji_id !== "string" || !/^\d{1,30}$/.test(entity.custom_emoji_id)) throw error("BROADCAST_INVALID_ENTITIES");
		}
		if (entity.type === "text_mention") {
			allowed.add("user");
			const user = entity.user;
			const fields = new Set(["id", "is_bot", "first_name", "last_name", "username", "language_code", "is_premium", "added_to_attachment_menu"]);
			if (!plain(user) || typeof user.id !== "number" || !validId(user.id) || typeof user.is_bot !== "boolean" || typeof user.first_name !== "string" || !user.first_name
				|| Object.keys(user).some((key) => !fields.has(key))
				|| ["first_name", "last_name", "username", "language_code"].some((key) => user[key] !== undefined && (typeof user[key] !== "string" || user[key].length > 256))
				|| ["is_premium", "added_to_attachment_menu"].some((key) => user[key] !== undefined && typeof user[key] !== "boolean")) throw error("BROADCAST_INVALID_ENTITIES");
		}
		if (Object.keys(entity).some((key) => !allowed.has(key))) throw error("BROADCAST_INVALID_ENTITIES");
		return structuredClone(entity);
	});
	for (let i = 0; i < result.length; i++) for (let j = i + 1; j < result.length; j++) {
		const a = result[i], b = result[j], ae = a.offset + a.length, be = b.offset + b.length;
		if (a.offset >= be || b.offset >= ae) continue;
		if (!(a.offset <= b.offset && ae >= be || b.offset <= a.offset && be >= ae)
			|| [a.type, b.type].some((type) => type === "code" || type === "pre")
			|| [a.type, b.type].every((type) => type === "blockquote" || type === "expandable_blockquote")) throw error("BROADCAST_INVALID_ENTITIES");
	}
	return { text, entities: result };
}

async function atomicJson(path, value, beforePublish) {
	const temporary = path + "." + randomBytes(8).toString("hex") + ".tmp";
	const file = await open(temporary, "wx", 0o600);
	try {
		try { await file.writeFile(JSON.stringify(value) + "\n"); await file.sync(); }
		finally { await file.close(); }
		if (beforePublish) await beforePublish();
		await rename(temporary, path);
	} catch (failure) {
		await rm(temporary, { force: true });
		throw failure;
	}
}

/** One service instance belongs to the bot process. It never reads or edits account balances. */
export function createBroadcastService(options) {
	if (!options || typeof options.directory !== "string" || !options.directory || typeof options.telegram?.sendMessage !== "function"
		|| typeof options.registry?.listAllUsers !== "function" || typeof options.isAdmin !== "function") throw error("BROADCAST_INVALID_OPTIONS");
	const directory = resolve(options.directory), currentPath = join(directory, "current.json");
	const now = options.now || Date.now, wait = options.wait || ((ms) => new Promise((done) => setTimeout(done, ms)));
	const workers = options.workers ?? 12, rate = options.ratePerSecond ?? 18, timeoutMs = options.requestTimeoutMs ?? 30000;
	if (typeof now !== "function" || typeof wait !== "function" || !Number.isSafeInteger(workers) || workers < 1 || workers > 12
		|| !Number.isFinite(rate) || rate <= 0 || rate > 18 || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 120000) throw error("BROADCAST_INVALID_OPTIONS");
	let current = null, recipients = [], states = new Map(), counts = new Map(), journal;
	let tail = Promise.resolve(), initialization, runner, closed = false, closePromise, storageFailed = false, directoryOwned = false;
	let nextDispatch = 0, cooldown = 0;
	const timestamp = () => new Date(now()).toISOString();
	const serialized = (fn) => { const operation = tail.then(fn); tail = operation.catch(() => {}); return operation; };
	const count = (status) => counts.get(status) || 0;
	function setState(id, status) {
		const previous = states.get(id);
		if (previous) counts.set(previous, count(previous) - 1);
		states.set(id, status); counts.set(status, count(status) + 1);
	}
	async function authorized(actorId) {
		const id = canonicalTelegramUserId(actorId);
		if (!id || (await options.isAdmin(id)) !== true) throw error("BROADCAST_FORBIDDEN");
		return id;
	}
	function checkCommit(actorId, assertAuthorized) {
		return async () => {
			await authorized(actorId);
			if (assertAuthorized !== undefined) runSyncAdminCallback(assertAuthorized, true);
		};
	}
	function summary() {
		if (!current) return null;
		return { ...structuredClone(current), total: recipients.length, sent: count("sent"), failed: count("failed"), unknown: count("unknown"),
			inFlight: count("sending"), retry: count("retry"), pending: recipients.length - count("sent") - count("failed") - count("unknown") - count("sending") };
	}
	async function control(status, reason = undefined, beforePublish, changes) {
		const next = { ...current, ...changes, status, reason, updatedAt: timestamp() };
		await atomicJson(currentPath, next, beforePublish); current = next;
	}
	async function append(id, status, extra = {}) {
		const data = Buffer.from(JSON.stringify({ id, status, time: timestamp(), ...extra }) + "\n");
		const result = await journal.write(data);
		if (result.bytesWritten !== data.length) throw error("BROADCAST_STORAGE_FAILED");
		await journal.sync(); setState(id, status);
	}
	async function initialize() {
		if (ACTIVE_DIRECTORIES.has(directory)) throw error("BROADCAST_ALREADY_OPEN");
		ACTIVE_DIRECTORIES.add(directory); directoryOwned = true;
		try {
			await mkdir(directory, { recursive: true, mode: 0o700 });
			try { current = JSON.parse(await readFile(currentPath, "utf8")); }
			catch (failure) { if (failure.code === "ENOENT") return; throw failure; }
			if (!plain(current) || !campaignId(current.id) || !STATUSES.has(current.status) || !validId(current.actorId) || !Number.isSafeInteger(current.excluded) || current.excluded < 0) throw error("BROADCAST_INVALID_STATE");
			validateContent(current.text, current.entities);
			recipients = JSON.parse(await readFile(join(directory, current.id, "recipients.json"), "utf8"));
			if (!Array.isArray(recipients) || recipients.some((id) => typeof id !== "string" || !validId(id)) || new Set(recipients).size !== recipients.length) throw error("BROADCAST_INVALID_STATE");
			const targetSet = new Set(recipients), journalPath = join(directory, current.id, "deliveries.jsonl");
			// Every published campaign already has a durable journal. Its loss is not an empty campaign.
			const contents = await readFile(journalPath, "utf8");
			for (const line of contents.split("\n").filter(Boolean)) {
				const item = JSON.parse(line);
				if (!targetSet.has(item.id) || !["sending", "retry", ...TERMINAL].includes(item.status) || TERMINAL.has(states.get(item.id))) throw error("BROADCAST_INVALID_STATE");
				setState(item.id, item.status);
			}
			journal = await open(journalPath, "a", 0o600);
			for (const [id, status] of states) if (status === "sending") await append(id, "unknown", { reason: "interrupted_after_submission" });
			if (current.status === "running") await control("paused", "process_restarted");
		} catch (failure) {
			await journal?.close(); journal = undefined; ACTIVE_DIRECTORIES.delete(directory); directoryOwned = false; throw failure;
		}
	}
	function ready() { return initialization ||= initialize(); }
	async function publicCall(actorId, id, action) {
		await ready();
		return serialized(async () => {
			if (closed) throw error("BROADCAST_CLOSED");
			if (storageFailed) throw error("BROADCAST_STORAGE_FAILED");
			const actor = await authorized(actorId);
			if (id !== undefined && (!campaignId(id) || current?.id !== id)) throw error("BROADCAST_NOT_FOUND");
			return action(actor);
		});
	}
	async function createDraft({ actorId, text, entities = [], assertAuthorized }) {
		const content = validateContent(text, entities);
		return publicCall(actorId, undefined, async (actor) => {
			if (runner || current && ["running", "paused"].includes(current.status)) throw error("BROADCAST_BUSY");
			if (current?.status === "draft" && current.actorId !== actor) throw error("BROADCAST_BUSY");
			const profiles = await options.registry.listAllUsers();
			if (!Array.isArray(profiles) || profiles.some((profile) => !plain(profile) || !validId(profile.id) || typeof profile.privateChat !== "boolean")) throw error("BROADCAST_INVALID_REGISTRY");
			const targets = [...new Set(profiles.filter((profile) => profile.privateChat).map((profile) => String(profile.id)))].sort((a, b) => Number(a) - Number(b));
			const id = randomBytes(8).toString("hex"), folder = join(directory, id);
			const beforePublish = checkCommit(actor, assertAuthorized);
			await beforePublish();
			await mkdir(folder, { mode: 0o700 });
			const next = { id, status: "draft", actorId: actor, ...content, excluded: profiles.filter((profile) => !profile.privateChat).length, createdAt: timestamp(), updatedAt: timestamp() };
			let nextJournal;
			try {
				await atomicJson(join(folder, "recipients.json"), targets);
				nextJournal = await open(join(folder, "deliveries.jsonl"), "a", 0o600);
				await nextJournal.sync(); await atomicJson(currentPath, next, beforePublish);
			} catch (failure) {
				await nextJournal?.close();
				await rm(join(folder, "deliveries.jsonl"), { force: true });
				await rm(join(folder, "recipients.json"), { force: true });
				await rmdir(folder);
				throw failure;
			}
			const previousJournal = journal; journal = nextJournal;
			current = next; recipients = targets; states = new Map(); counts = new Map();
			await previousJournal?.close();
			return summary();
		});
	}
	async function rateSlot() {
		while (!closed && current.status === "running") {
			const time = now(), at = Math.max(nextDispatch, cooldown);
			if (time >= at) return true;
			await wait(Math.min(100, at - time));
		}
		return false;
	}
	async function send(id) {
		let timer;
		try {
			return await Promise.race([
				Promise.resolve().then(() => options.telegram.sendMessage(Number(id), current.text, {
					entities: structuredClone(current.entities), link_preview_options: { is_disabled: true }, allow_paid_broadcast: false,
				})),
				new Promise((_, reject) => { timer = setTimeout(() => reject(error("BROADCAST_SEND_TIMEOUT")), timeoutMs); }),
			]);
		} finally { clearTimeout(timer); }
	}
	async function runCampaign() {
		const queue = recipients.filter((id) => !TERMINAL.has(states.get(id))); let cursor = 0;
		async function worker() {
			while (!closed && current.status === "running" && !storageFailed) {
				const id = queue[cursor++]; if (id === undefined) return;
				let retry = true;
				while (retry && await rateSlot()) {
					const permitted = await serialized(async () => {
						if (closed || storageFailed || current.status !== "running") return false;
						if (now() < Math.max(nextDispatch, cooldown)) return "wait";
						try { await authorized(current.authorizedBy); }
						catch { await control("paused", "administrator_permission_revoked"); return false; }
						await append(id, "sending");
						try { await authorized(current.authorizedBy); }
						catch { await append(id, "retry", { reason: "permission_revoked_before_dispatch" }); await control("paused", "administrator_permission_revoked"); return false; }
						nextDispatch = now() + 1000 / rate; return true;
					});
					if (permitted === "wait") continue;
					if (!permitted) return;
					let result, failure;
					try { result = await send(id); } catch (caught) { failure = caught; }
					retry = await serialized(async () => {
						if (!failure && result?.chat && String(result.chat.id) === id && Number.isSafeInteger(result.message_id) && result.message_id > 0) {
							await append(id, "sent", { messageId: result.message_id }); return false;
						}
						const response = failure?.response, code = response?.error_code;
						const description = typeof response?.description === "string" ? response.description.toLowerCase() : "";
						if (code === 429) {
							const seconds = response.parameters?.retry_after;
							cooldown = Math.max(cooldown, now() + (Number.isFinite(seconds) && seconds >= 0 ? seconds : 10) * 1000 + 1000);
							await append(id, "retry", { reason: "rate_limited" }); return true;
						}
						if (code === 403 || code === 400 && /chat not found|user not found|user is deactivated/.test(description)) {
							await append(id, "failed", { reason: code === 403 ? "recipient_unavailable" : "chat_unavailable" }); return false;
						}
						if (code === 400 || code === 401 || code === 404) {
							await append(id, "failed", { reason: "api_rejected_" + code });
							if (current.status === "running") await control("paused", "api_rejected_" + code);
							return false;
						}
						await append(id, "unknown", { reason: "delivery_unconfirmed" }); return false;
					});
				}
			}
		}
		const results = await Promise.allSettled(Array.from({ length: workers }, () => worker().catch((failure) => { storageFailed = true; throw failure; })));
		await serialized(async () => {
			if (results.some((result) => result.status === "rejected")) {
				storageFailed = true;
				try { if (current.status === "running") await control("paused", "storage_error"); } catch { /* Keep dispatch disabled even when disk writes fail. */ }
			} else if (current.status === "running") await control("completed");
		});
	}
	function launch() {
		if (runner) return;
		runner = runCampaign().catch(() => { storageFailed = true; }).finally(() => { runner = undefined; });
	}
	function activate({ actorId, id, assertAuthorized }, resume) {
		return publicCall(actorId, id ?? null, async (actor) => {
			if (!current) throw error("BROADCAST_NOT_FOUND");
			if (current.actorId !== actor) throw error("BROADCAST_FORBIDDEN");
			if (current.status === "running") return summary();
			if (current.status !== (resume ? "paused" : "draft")) throw error("BROADCAST_INVALID_TRANSITION");
			if (runner) throw error("BROADCAST_DRAINING");
			await control("running", undefined, checkCommit(actor, assertAuthorized), { authorizedBy: actor }); launch(); return summary();
		});
	}
	function pause({ actorId, id, assertAuthorized }) {
		return publicCall(actorId, id ?? null, async (actor) => {
			if (!current) throw error("BROADCAST_NOT_FOUND");
			if (current.status === "running") await control("paused", "administrator_paused", checkCommit(actor, assertAuthorized));
			else if (current.status !== "paused") throw error("BROADCAST_INVALID_TRANSITION");
			return summary();
		});
	}
	function cancel({ actorId, id, assertAuthorized }) {
		return publicCall(actorId, id ?? null, async (actor) => {
			if (!current) throw error("BROADCAST_NOT_FOUND");
			if (!["draft", "running", "paused", "cancelled"].includes(current.status)) throw error("BROADCAST_INVALID_TRANSITION");
			if (current.status !== "cancelled") await control("cancelled", "administrator_cancelled", checkCommit(actor, assertAuthorized));
			return summary();
		});
	}
	function close() {
		return closePromise ||= (async () => {
			try {
				try { await ready(); } catch { return; }
				closed = true;
				await serialized(async () => {
					try { if (current?.status === "running") await control("paused", "service_stopped"); }
					catch { storageFailed = true; }
				});
				await runner; await tail; await journal?.close(); journal = undefined;
			} finally { closed = true; if (directoryOwned) { ACTIVE_DIRECTORIES.delete(directory); directoryOwned = false; } }
		})();
	}
	return { ready, createDraft, start: (input) => activate(input, false), resume: (input) => activate(input, true),
		getStatus: ({ actorId, id } = {}) => publicCall(actorId, id, () => summary()), pause, cancel, close };
}
