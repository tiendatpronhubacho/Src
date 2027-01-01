import { randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename, stat, unlink } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { runSyncAdminCallback } from "./admin-auth.js";
import { createLedgerSnapshotWriter, snapshotWriterAvailable } from "./ledger-worker-writer.js";

const registrySnapshotWriter = createLedgerSnapshotWriter({ retainSqliteMirrors: true, registryEntryWrites: true });

const VERSION = 1;
const OWNER_ID = String(process.env.TELEGRAM_OWNER_USER_ID || "").trim();
const UNKNOWN_NAME = "未知用户";
const NAME_LIMIT = 256;
const USERNAME_LIMIT = 64;
const MAX_LAST_SEEN_WRITE_INTERVAL_MS = 60_000;
const BEIJING_OFFSET_MS = 8 * 60 * 60 * 1000;

// Fallback profile observations only need a shallow copy: individual profiles
// are replaced, never mutated. Bound each copying slice so unrelated ban reads
// can run while preparing a private map; SQLite entry batches bypass this copy.
export async function copyRegistryUsers(users) {
	return copyRegistryUsersFromKeys(users, Object.keys(users));
}

async function copyRegistryUsersFromKeys(users, keys) {
	const copy = {};
	let sliceStarted = performance.now();
	for (let index = 0; index < keys.length; index++) {
		const key = keys[index];
		copy[key] = users[key];
		if ((index + 1) % 2048 === 0 && index + 1 < keys.length && performance.now() - sliceStarted >= 4) {
			await new Promise((resolve) => setImmediate(resolve));
			sliceStarted = performance.now();
		}
	}
	return copy;
}

function registryError(code) {
	return Object.assign(new Error("User registry operation failed (" + code + ")"), { code });
}

function userId(value) {
	const id = String(value);
	if (!/^[1-9]\d*$/.test(id) || !Number.isSafeInteger(Number(id))) throw registryError("INVALID_TELEGRAM_USER");
	return id;
}

function validString(value, limit, allowEmpty = true) {
	return typeof value === "string" && value.length <= limit && (allowEmpty || value.trim().length > 0);
}

function validTimestamp(value) {
	if (typeof value !== "string" || value.length > 27) return false;
	const time = Date.parse(value);
	return Number.isFinite(time) && new Date(time).toISOString() === value;
}

function displayName(firstName, lastName) {
	return [firstName, lastName].filter(Boolean).join(" ") || UNKNOWN_NAME;
}

function copyProfile(profile) { return profile ? { ...profile } : null; }
function readBanStatus(profile) { return profile?.banned !== false; }

function sameBeijingMonth(left, right) {
	const leftDate = new Date(left + BEIJING_OFFSET_MS);
	const rightDate = new Date(right + BEIJING_OFFSET_MS);
	return leftDate.getUTCFullYear() === rightDate.getUTCFullYear() && leftDate.getUTCMonth() === rightDate.getUTCMonth();
}

export function validateUserRegistryState(state) {
	if (!state || state.version !== VERSION || !state.users || typeof state.users !== "object" || Array.isArray(state.users)) throw registryError("INVALID_USER_REGISTRY");
	for (const [id, profile] of Object.entries(state.users)) {
		if (userId(id) !== id || !profile || profile.id !== id
			|| !validString(profile.firstName, NAME_LIMIT, false) || !validString(profile.lastName, NAME_LIMIT)
			|| !validString(profile.username, USERNAME_LIMIT) || profile.name !== displayName(profile.firstName, profile.lastName)
			|| !validTimestamp(profile.firstSeenAt) || !validTimestamp(profile.lastSeenAt)
			|| Date.parse(profile.lastSeenAt) < Date.parse(profile.firstSeenAt)
			|| typeof profile.privateChat !== "boolean" || typeof profile.banned !== "boolean"
			|| (profile.bannedAt !== undefined && !validTimestamp(profile.bannedAt))
			|| (profile.bannedBy !== undefined && userId(profile.bannedBy) !== profile.bannedBy)
			|| (profile.banned && (!profile.bannedAt || !profile.bannedBy || id === OWNER_ID))) throw registryError("INVALID_USER_REGISTRY");
	}
	return state;
}

async function atomicWriteJson(file, state, delta) {
	try {
		await registrySnapshotWriter.writeLedgerSnapshot(file, state, delta);
	} catch {
		throw registryError("USER_REGISTRY_WRITE_FAILED");
	}
}

// Keep the exact request-local ordering while selecting only the small leading
// pages shown by the admin menu. No cached profile, count, or ban state is used.
function registryPage(profiles, offset, limit, exactId) {
	if (offset >= profiles.length) return [];
	const end = Math.min(profiles.length, offset + limit);
	const compare = (left, right) => right.exact - left.exact
		|| right.lastSeen - left.lastSeen || left.numericId - right.numericId;
	const rowFor = (profile) => ({ profile, exact: Number(profile.id === exactId),
		lastSeen: Date.parse(profile.lastSeenAt), numericId: Number(profile.id) });
	let ordered;
	if (end > 256 || end >= profiles.length) ordered = profiles.map(rowFor);
	else {
		// The worst retained row stays at the root of this bounded max-heap.
		ordered = [];
		for (const profile of profiles) {
			const row = rowFor(profile);
			if (ordered.length < end) {
				ordered.push(row);
				for (let child = ordered.length - 1; child > 0;) {
					const parent = (child - 1) >> 1;
					if (compare(ordered[parent], ordered[child]) >= 0) break;
					[ordered[parent], ordered[child]] = [ordered[child], ordered[parent]];
					child = parent;
				}
			} else if (compare(row, ordered[0]) < 0) {
				ordered[0] = row;
				for (let parent = 0;;) {
					let child = parent * 2 + 1;
					if (child >= end) break;
					if (child + 1 < end && compare(ordered[child], ordered[child + 1]) < 0) child++;
					if (compare(ordered[parent], ordered[child]) >= 0) break;
					[ordered[parent], ordered[child]] = [ordered[child], ordered[parent]];
					parent = child;
				}
			}
		}
	}
	ordered.sort(compare);
	return ordered.slice(offset, end).map(({ profile }) => ({ ...profile }));
}

function compareActivity(left, right) {
	const leftTime = left.lastSeenAt, rightTime = right.lastSeenAt;
	if (leftTime === rightTime) return Number(left.id) - Number(right.id);
	if (leftTime.length === 24 && rightTime.length === 24) return leftTime > rightTime ? -1 : 1;
	return Date.parse(rightTime) - Date.parse(leftTime);
}

function leadingActivityPage(users, keys, offset, limit) {
	const end = offset + limit;
	const leading = [];
	let cutoff, bannedCount = 0;
	for (const key of keys) {
		const profile = users[key];
		if (profile.banned) bannedCount++;
		if (cutoff && compareActivity(profile, cutoff) >= 0) continue;
		leading.push(profile);
		if (leading.length === 2 * end) {
			leading.sort(compareActivity);
			leading.length = end;
			cutoff = leading[end - 1];
		}
	}
	leading.sort(compareActivity);
	return { users: leading.slice(offset, end).map(profile => ({ ...profile })), total: keys.length, bannedCount };
}

export function createUserRegistry(options) {
	if (!options || typeof options.file !== "string" || !options.file.trim()) throw registryError("USER_REGISTRY_FILE_REQUIRED");
	if ((options.now !== undefined && typeof options.now !== "function") || (options.writeState !== undefined && typeof options.writeState !== "function")) throw registryError("INVALID_USER_REGISTRY_OPTIONS");
	if (options.onBatchTiming !== undefined && typeof options.onBatchTiming !== "function") throw registryError("INVALID_USER_REGISTRY_OPTIONS");
	const lastSeenWriteIntervalMs = options.lastSeenWriteIntervalMs === undefined ? 0 : options.lastSeenWriteIntervalMs;
	if (!Number.isSafeInteger(lastSeenWriteIntervalMs) || lastSeenWriteIntervalMs < 0 || lastSeenWriteIntervalMs > MAX_LAST_SEEN_WRITE_INTERVAL_MS) throw registryError("INVALID_USER_REGISTRY_OPTIONS");
	const batchWrites = options.batchWrites ?? true;
	if (typeof batchWrites !== "boolean") throw registryError("INVALID_USER_REGISTRY_OPTIONS");
	const file = resolve(options.file);
	const now = options.now || Date.now;
	const writeState = options.writeState || atomicWriteJson;
	// Fixed numerical timings carry no user, profile, path, or error content.
	const onBatchTiming = options.onBatchTiming || (writeState === atomicWriteJson
		? (timing) => console.info("user registry batch timing", JSON.stringify(timing)) : undefined);
	let state;
	let tail = Promise.resolve();
	let batch;
	let scheduled = false;
	const queued = [];
	const userWrites = new Map();
	// Only built-in snapshots use this hint. Maps stay private; cached key lists
	// can be shared with a fallback copy until a new user changes its structure.
	// SQLite entry publication invalidates the committed map's hint after ACK
	// when adding a user. Failed writes never publish their staged entries.
	const observationKeys = new WeakMap();
	const ACTIVITY_CACHE_LIMIT = 512;
	let activityCache = null;

	function buildActivityCache(users) {
		const keys = observationKeys.get(users) ?? Object.keys(users);
		if (writeState === atomicWriteJson) observationKeys.set(users, keys);
		const res = leadingActivityPage(users, keys, 0, ACTIVITY_CACHE_LIMIT);
		return { usersRef: users, total: res.total, bannedCount: res.bannedCount, top: res.users.map((p) => users[p.id]) };
	}

	function updateActivityCache(users, id, prevProfile, nextProfile) {
		if (!activityCache || activityCache.usersRef !== users) { activityCache = null; return; }
		if (!prevProfile) activityCache.total++;
		if (prevProfile?.banned) activityCache.bannedCount--;
		if (nextProfile.banned) activityCache.bannedCount++;
		const top = activityCache.top;
		const prevIdx = top.findIndex((p) => p.id === id);
		if (prevIdx !== -1) top.splice(prevIdx, 1);
		if (top.length < ACTIVITY_CACHE_LIMIT || compareActivity(nextProfile, top[top.length - 1]) < 0) {
			let lo = 0, hi = top.length;
			while (lo < hi) {
				const mid = (lo + hi) >>> 1;
				if (compareActivity(nextProfile, top[mid]) < 0) hi = mid; else lo = mid + 1;
			}
			top.splice(lo, 0, nextProfile);
			if (top.length > ACTIVITY_CACHE_LIMIT) top.length = ACTIVITY_CACHE_LIMIT;
		} else if (prevIdx !== -1 && top.length < activityCache.total) {
			activityCache = null;
		}
	}

	async function copyObservationUsers(users) {
		const keys = observationKeys.get(users) ?? Object.keys(users);
		observationKeys.set(users, keys);
		const copy = await copyRegistryUsersFromKeys(users, keys);
		observationKeys.set(copy, keys);
		return copy;
	}

	function timestamp() {
		const value = now();
		if (!Number.isSafeInteger(value) || value < 0 || !Number.isFinite(new Date(value).getTime())) throw registryError("INVALID_USER_REGISTRY_TIME");
		return value;
	}

	async function databaseExists() {
		try { await stat(file + ".sqlite"); return true; }
		catch (error) { if (error.code === "ENOENT") return false; throw registryError("USER_REGISTRY_READ_FAILED"); }
	}

	async function load() {
		if (writeState === atomicWriteJson && !snapshotWriterAvailable()) throw registryError("USER_REGISTRY_WRITE_FAILED");
		if (batch?.working) return batch.working;
		if (state) return state;
		let contents;
		try { contents = await readFile(file, "utf8"); }
		catch (error) {
			if (writeState === atomicWriteJson && !snapshotWriterAvailable()) throw registryError("USER_REGISTRY_WRITE_FAILED");
			if (error.code === "ENOENT") {
				if (writeState === atomicWriteJson && await databaseExists()) throw registryError("USER_REGISTRY_READ_FAILED");
				return state = { version: VERSION, users: {} };
			}
			throw registryError("USER_REGISTRY_READ_FAILED");
		}
		if (writeState === atomicWriteJson && !snapshotWriterAvailable()) throw registryError("USER_REGISTRY_WRITE_FAILED");
		let parsed;
		try { parsed = JSON.parse(contents); }
		catch { throw registryError("INVALID_USER_REGISTRY"); }
		if (parsed?.format === "deepseeknb-ledger-sqlite") {
			// Keep injected writers on their original JSON-only contract. The
			// production writer owns the database revision and committed mirror;
			// entry batches publish to that private mirror only after durable ACK.
			if (writeState !== atomicWriteJson) throw registryError("INVALID_USER_REGISTRY");
			try { parsed = await registrySnapshotWriter.readLedgerSnapshot(file); }
			catch { throw registryError("USER_REGISTRY_READ_FAILED"); }
		} else if (writeState === atomicWriteJson && await databaseExists()) throw registryError("USER_REGISTRY_READ_FAILED");
		try { state = validateUserRegistryState(parsed); }
		catch { throw registryError("INVALID_USER_REGISTRY"); }
		return state;
	}

	function serialized(action, changedUser, batchable = false) {
		if (writeState === atomicWriteJson && !snapshotWriterAvailable()) throw registryError("USER_REGISTRY_WRITE_FAILED");
		let operation;
		if (batchWrites) {
			operation = new Promise((resolve, reject) => queued.push({ action, batchable, resolve, reject, enqueuedAt: performance.now() }));
			if (!scheduled) { scheduled = true; setImmediate(drain); }
		} else operation = tail.then(action);
		tail = operation.catch(() => {});
		if (changedUser !== undefined) {
			const barrier = tail;
			userWrites.set(changedUser, barrier);
			void barrier.then(() => {
				if (userWrites.get(changedUser) === barrier) userWrites.delete(changedUser);
			});
		}
		return operation;
	}

	async function drain() {
		try {
			if (!queued[0].batchable) {
				// Bans and reads retain their own FIFO boundary. In particular,
				// a ban's final guard and onCommit still immediately precede its write.
				const operation = queued.shift();
				try { operation.resolve(await operation.action()); }
				catch (error) { operation.reject(error); }
				return;
			}
			const startedAt = performance.now(), queueWaitMs = startedAt - queued[0].enqueuedAt;
			const current = { working: state, dirty: false, users: undefined, dirtyUsers: new Set(), undo: undefined, usersMapCopies: 0, entries: undefined };
			batch = current;
			const successful = [], failed = [];
			let writeMs = 0, ok = false;
			let sliceStartedAt = performance.now();
			try {
				// Only consecutive profile observations can share one durable write.
				// Bound the batch so continued arrivals cannot postpone publication.
				for (let count = 0; count < 32 && queued[0]?.batchable; count++) {
					const operation = queued.shift();
					const previous = current.working, wasDirty = current.dirty;
					current.undo = undefined;
					try { successful.push({ ...operation, value: await operation.action() }); }
					catch (error) {
						current.undo?.();
						current.working = previous; current.dirty = wasDirty;
						failed.push({ ...operation, error });
					}
					// Keep I/O responsive while allowing cheap observations to share
					// one CPU slice. Reset after resuming so scheduler wait cannot
					// consume the next slice; the 32-operation boundary stays intact.
					if (count + 1 < 32 && queued[0]?.batchable && performance.now() - sliceStartedAt >= 4) {
						await new Promise((resolve) => setImmediate(resolve));
						sliceStartedAt = performance.now();
					}
				}
				if (current.dirty) {
					const writeStartedAt = performance.now();
					try {
						if (current.entries) {
							await registrySnapshotWriter.writeRegistryEntries(file, state, current.entries);
							// A single synchronous publication follows the durable ACK.
							// All public profile reads return copies; no private map escapes.
							for (const [id, profile] of current.entries) {
								const prev = Object.hasOwn(state.users, id) ? state.users[id] : undefined;
								if (!prev) observationKeys.delete(state.users);
								state.users[id] = profile;
								updateActivityCache(state.users, id, prev, profile);
							}
							current.working = state;
						} else await persist(current.working, current.dirtyUsers);
					}
					catch { throw registryError("USER_REGISTRY_WRITE_FAILED"); }
					finally { writeMs = performance.now() - writeStartedAt; }
					if (state !== current.working) activityCache = null;
					state = current.working;
				}
				ok = true;
				for (const operation of successful) operation.resolve(operation.value);
			} catch (error) {
				for (const operation of successful) operation.reject(error);
			} finally {
				// Even a later failed observation remains a barrier until all earlier
				// staged changes in this batch have settled their durable write.
				for (const operation of failed) operation.reject(operation.error);
				batch = undefined;
				if (onBatchTiming) {
					try {
						Promise.resolve(onBatchTiming({ operations: successful.length + failed.length, failedOperations: failed.length,
							usersMapCopies: current.usersMapCopies, queueWaitMs, writeMs, totalMs: performance.now() - startedAt,
							ok, queuedRemaining: queued.length })).catch(() => {});
					} catch {}
				}
			}
		} finally {
			if (queued.length) setImmediate(drain);
			else scheduled = false;
		}
	}

	function persist(next, dirtyUsers) {
		// Preserve the two-argument custom-writer contract. Only our own writer
		// may trust the complete set of ids maintained by these mutation sites.
		return writeState === atomicWriteJson
			? writeState(file, next, { before: state, users: [...dirtyUsers] })
			: writeState(file, next);
	}

	async function commit(next, changedUser) {
		if (batch) { batch.working = next; batch.dirty = true; batch.dirtyUsers.add(changedUser); return; }
		try { await persist(next, new Set([changedUser])); }
		catch { throw registryError("USER_REGISTRY_WRITE_FAILED"); }
		state = next;
	}

	async function observationSnapshot(current, id) {
		if (writeState !== atomicWriteJson) return structuredClone(current);
		if (!batch) return { ...current, users: await copyObservationUsers(current.users) };
		// On this fallback path the committed map and mirror remain unchanged
		// until ACK. Share only the private copy within this observation batch.
		if (!batch.users) { batch.users = await copyObservationUsers(current.users); batch.usersMapCopies++; }
		const users = batch.users, existed = Object.hasOwn(users, id), previous = users[id];
		// An action may fail after staging. Restore its entry before restoring
		// the batch snapshot, which can already refer to this private map.
		batch.undo = () => { if (existed) users[id] = previous; else delete users[id]; };
		return { ...current, users };
	}

	async function recordUser(telegramUser, settings = {}) {
		if (writeState === atomicWriteJson && !snapshotWriterAvailable()) throw registryError("USER_REGISTRY_WRITE_FAILED");
		const id = userId(telegramUser?.id);
		if (!settings || typeof settings !== "object" || Array.isArray(settings)) throw registryError("INVALID_USER_REGISTRY_OPTIONS");
		const privateChat = settings.privateChat;
		if (privateChat !== undefined && typeof privateChat !== "boolean") throw registryError("INVALID_USER_REGISTRY_OPTIONS");
		const incoming = {};
		for (const [field, limit, allowEmpty] of [["first_name", NAME_LIMIT, false], ["last_name", NAME_LIMIT, true], ["username", USERNAME_LIMIT, true]]) {
			const value = telegramUser[field];
			if (value !== undefined && !validString(value, limit, allowEmpty)) throw registryError("INVALID_TELEGRAM_USER_PROFILE");
			incoming[field] = value;
		}
		const cached = state?.users[id];
		if (cached && !userWrites.has(id) && lastSeenWriteIntervalMs > 0
			&& (incoming.first_name === undefined || incoming.first_name === UNKNOWN_NAME || incoming.first_name === cached.firstName)
			&& (incoming.last_name === undefined || incoming.last_name === cached.lastName)
			&& (incoming.username === undefined || incoming.username === cached.username)
			&& (privateChat !== true || cached.privateChat)) {
			const previousTime = Date.parse(cached.lastSeenAt);
			const nextTime = Math.max(timestamp(), previousTime);
			// Preserve the existing durable 60-second activity window without
			// joining unrelated writes when this observation changes nothing.
			if (nextTime - previousTime < lastSeenWriteIntervalMs && sameBeijingMonth(previousTime, nextTime)) return { ...cached };
		}
		return serialized(async () => {
			const current = await load();
			const time = timestamp();
			const previous = batch?.entries?.get(id) ?? current.users[id];
			const profile = previous ? { ...previous } : {
				id, firstName: UNKNOWN_NAME, lastName: "", username: "", name: UNKNOWN_NAME,
				firstSeenAt: new Date(time).toISOString(), lastSeenAt: new Date(time).toISOString(),
				privateChat: false, banned: false,
			};
			if (incoming.first_name !== undefined && (incoming.first_name !== UNKNOWN_NAME || profile.firstName === UNKNOWN_NAME)) profile.firstName = incoming.first_name;
			if (incoming.last_name !== undefined) profile.lastName = incoming.last_name;
			if (incoming.username !== undefined) profile.username = incoming.username;
			profile.name = displayName(profile.firstName, profile.lastName);
			profile.lastSeenAt = new Date(Math.max(time, Date.parse(profile.lastSeenAt))).toISOString();
			profile.privateChat ||= privateChat === true;
			if (previous && lastSeenWriteIntervalMs > 0
				&& profile.firstName === previous.firstName && profile.lastName === previous.lastName
				&& profile.username === previous.username && profile.name === previous.name && profile.privateChat === previous.privateChat) {
				const previousTime = Date.parse(previous.lastSeenAt);
				const nextTime = Date.parse(profile.lastSeenAt);
				// Keep a persisted snapshot within the short window; the next month must be recorded immediately.
				if (nextTime - previousTime < lastSeenWriteIntervalMs && sameBeijingMonth(previousTime, nextTime)) return { ...previous };
			}
			if (previous && JSON.stringify(profile) === JSON.stringify(previous)) return { ...profile };
			const entryWrite = writeState === atomicWriteJson && batch && !batch.users
				&& registrySnapshotWriter.canWriteRegistryEntries?.(file, current);
			if (batch?.entries && !entryWrite) throw registryError("USER_REGISTRY_WRITE_FAILED");
			if (entryWrite) {
				const entries = batch.entries ||= new Map();
				const existed = entries.has(id), prior = entries.get(id);
				batch.undo = () => { if (existed) entries.set(id, prior); else entries.delete(id); };
				entries.set(id, profile);
				await commit(current, id);
				return { ...profile };
			}
			const next = await observationSnapshot(current, id);
			if (!Object.hasOwn(next.users, id)) observationKeys.delete(next.users);
			next.users[id] = profile;
			await commit(next, id);
			return { ...profile };
		}, id, true);
	}

	async function readProfile(value, select) {
		if (writeState === atomicWriteJson && !snapshotWriterAvailable()) throw registryError("USER_REGISTRY_WRITE_FAILED");
		const id = userId(value);
		if (state) {
			// Wait for this user's already queued profile/ban writes. Unrelated
			// writes cannot change this profile; only durable state is published.
			await userWrites.get(id);
			if (writeState === atomicWriteJson && !snapshotWriterAvailable()) throw registryError("USER_REGISTRY_WRITE_FAILED");
			return select(state.users[id]);
		}
		return serialized(async () => select((await load()).users[id]));
	}

	function getUser(value) {
		return readProfile(value, copyProfile);
	}

	async function listUsers(settings = {}) {
		if (!settings || typeof settings !== "object") throw registryError("INVALID_USER_REGISTRY_PAGE");
		const { offset = 0, limit = 10, query = "" } = settings;
		if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw registryError("INVALID_USER_REGISTRY_PAGE");
		if (!validString(query, NAME_LIMIT)) throw registryError("INVALID_USER_REGISTRY_QUERY");
		const search = query.trim().normalize("NFKC").toLowerCase();
		if (!search && offset + limit <= 256) return serialized(async () => {
			const { users } = await load();
			if (!activityCache || activityCache.usersRef !== users) activityCache = buildActivityCache(users);
			return {
				users: activityCache.top.slice(offset, offset + limit).map((profile) => ({ ...profile })),
				total: activityCache.total,
				bannedCount: activityCache.bannedCount,
			};
		});
		const usernameOnly = search.startsWith("@");
		const term = usernameOnly ? search.slice(1) : search;
		const exactId = usernameOnly ? "" : search;
		return serialized(async () => {
			const { users } = await load();
			const keys = observationKeys.get(users);
			const profiles = (keys ? keys.map(id => users[id]) : Object.values(users)).filter((profile) => !search || term && (usernameOnly
				? [profile.username]
				: [profile.id, profile.username, profile.name, profile.firstName, profile.lastName]
			).some((value) => value.normalize("NFKC").toLowerCase().includes(term)));
			// Selection remains inside the durable FIFO snapshot used by all listings.
			return { users: registryPage(profiles, offset, limit, exactId), total: profiles.length,
				bannedCount: profiles.filter((profile) => profile.banned).length };
		});
	}

	function listAllUsers() {
		return serialized(async () => Object.values((await load()).users).map((profile) => ({ ...profile })));
	}

	async function setBanned(value, banned, settings = {}) {
		const id = userId(value);
		if (typeof banned !== "boolean") throw registryError("INVALID_USER_BAN_FLAG");
		const actorId = userId(settings?.actorId);
		const assertAuthorized = settings?.assertAuthorized;
		const onCommit = settings?.onCommit;
		if (typeof assertAuthorized !== "function" || (onCommit !== undefined && typeof onCommit !== "function")) throw registryError("INVALID_USER_REGISTRY_OPTIONS");
		if (id === OWNER_ID && banned) throw registryError("PROTECTED_ADMIN_USER");
		return serialized(async () => {
			const current = await load();
			runSyncAdminCallback(assertAuthorized, true);
			if (!current.users[id]) throw registryError("USER_NOT_FOUND");
			if (current.users[id].banned === banned) return { ...current.users[id] };
			const useEntryWrite = writeState === atomicWriteJson && !batch
				&& registrySnapshotWriter.canWriteRegistryEntries?.(file, current);
			if (useEntryWrite) {
				const prev = current.users[id];
				const profile = { ...prev, banned };
				if (banned) {
					profile.bannedAt = new Date(timestamp()).toISOString();
					profile.bannedBy = actorId;
				} else {
					delete profile.bannedAt;
					delete profile.bannedBy;
				}
				runSyncAdminCallback(assertAuthorized, true);
				if (onCommit) runSyncAdminCallback(onCommit, false);
				try { await registrySnapshotWriter.writeRegistryEntries(file, current, new Map([[id, profile]])); }
				catch { throw registryError("USER_REGISTRY_WRITE_FAILED"); }
				state.users[id] = profile;
				updateActivityCache(state.users, id, prev, profile);
				return { ...profile };
			}
			const next = writeState === atomicWriteJson
				? { ...current, users: { ...current.users, [id]: { ...current.users[id] } } }
				: structuredClone(current);
			const profile = next.users[id];
			profile.banned = banned;
			if (banned) {
				profile.bannedAt = new Date(timestamp()).toISOString();
				profile.bannedBy = actorId;
			} else {
				delete profile.bannedAt;
				delete profile.bannedBy;
			}
			// This synchronous boundary runs after queue waiting and immediately before persistence starts.
			runSyncAdminCallback(assertAuthorized, true);
			if (onCommit) runSyncAdminCallback(onCommit, false);
			await commit(next, id);
			activityCache = null;
			return { ...profile };
		}, id);
	}

	function isBanned(value) {
		return readProfile(value, readBanStatus);
	}

	// Fast path for panel/command access checks when lastSeenWriteIntervalMs > 0:
	// existing unbanned users whose profile fields did not change do not block on
	// SQLite lastSeenAt fsync. New users, profile edits, banned users, and in-flight
	// ban writes remain strictly synchronous.
	async function fastRecordUserAndCheckBanned(telegramUser, settings = {}) {
		if (writeState === atomicWriteJson && !snapshotWriterAvailable()) throw registryError("USER_REGISTRY_WRITE_FAILED");
		const id = userId(telegramUser?.id);
		if (!settings || typeof settings !== "object" || Array.isArray(settings)) throw registryError("INVALID_USER_REGISTRY_OPTIONS");
		const privateChat = settings.privateChat;
		if (privateChat !== undefined && typeof privateChat !== "boolean") throw registryError("INVALID_USER_REGISTRY_OPTIONS");
		const incoming = {};
		for (const [field, limit, allowEmpty] of [["first_name", NAME_LIMIT, false], ["last_name", NAME_LIMIT, true], ["username", USERNAME_LIMIT, true]]) {
			const value = telegramUser[field];
			if (value !== undefined && !validString(value, limit, allowEmpty)) throw registryError("INVALID_TELEGRAM_USER_PROFILE");
			incoming[field] = value;
		}
		const cached = state?.users[id];
		if (lastSeenWriteIntervalMs > 0 && cached && cached.banned === false && !userWrites.has(id)
			&& (incoming.first_name === undefined || incoming.first_name === UNKNOWN_NAME || incoming.first_name === cached.firstName)
			&& (incoming.last_name === undefined || incoming.last_name === cached.lastName)
			&& (incoming.username === undefined || incoming.username === cached.username)
			&& (privateChat !== true || cached.privateChat)) {
			const previousTime = Date.parse(cached.lastSeenAt);
			const nextTime = Math.max(timestamp(), previousTime);
			if (nextTime - previousTime >= lastSeenWriteIntervalMs || !sameBeijingMonth(previousTime, nextTime)) {
				void recordUser(telegramUser, settings).catch(() => {});
			}
			return false;
		}
		await recordUser(telegramUser, settings);
		return await isBanned(id);
	}

	return { recordUser, fastRecordUserAndCheckBanned, getUser, listUsers, listAllUsers, setBanned, isBanned, flush: () => tail };
}
