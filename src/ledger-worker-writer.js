import { Worker } from "node:worker_threads";
import { setImmediate } from "node:timers/promises";
import { basename } from "node:path";

// The ledger and registry fallback use copy-on-write snapshots. Opted-in SQLite
// registry batches publish replacement entries to their private mirror only
// after durable ACK. Send changed entries so whole-map copies do not stall I/O.
let uncertainCommit = false;
let sharedAvailabilityGate;

export function installSharedAvailabilityGate(shared) {
	if (!(shared instanceof SharedArrayBuffer) || shared.byteLength < Int32Array.BYTES_PER_ELEMENT) {
		throw new TypeError("Shared snapshot availability gate required");
	}
	sharedAvailabilityGate = new Int32Array(shared, 0, 1);
	if (uncertainCommit) Atomics.store(sharedAvailabilityGate, 0, 0);
}

function markUncertain() {
	uncertainCommit = true;
	if (sharedAvailabilityGate) {
		Atomics.store(sharedAvailabilityGate, 0, 0);
		Atomics.notify(sharedAvailabilityGate, 0);
	}
}

function plain(value) {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

async function changes(before, after, delta) {
	const accounts = trackedAccountChanges(before, after, delta);
	const patches = [];
	let visited = 0;
	// Keep a small CPU slice without paying a full event-loop turn for every
	// 2048 cheap identity checks. Reset after resuming so scheduler wait does not
	// consume the next slice and force another immediate yield under load.
	let sliceStartedAt = performance.now();
	async function visit(left, right, path) {
		if (++visited % 2048 === 0 && performance.now() - sliceStartedAt >= 4) {
			await setImmediate();
			sliceStartedAt = performance.now();
		}
		if (left === right) return;
		if (path.length === 1 && path[0] === "accounts" && accounts !== undefined) {
			patches.push(...accounts);
			return;
		}
		const descend = path.length < 2 || path.length === 2 && ["usdt", "okpay", "referralCampaign"].includes(path[0]);
		if (!descend || !plain(left) || !plain(right)) {
			patches.push({ path, value: right });
			return;
		}
		for (const key of Object.keys(left)) {
			if (++visited % 2048 === 0 && performance.now() - sliceStartedAt >= 4) {
				await setImmediate();
				sliceStartedAt = performance.now();
			}
			if (!Object.hasOwn(right, key)) patches.push({ path: [...path, key], remove: true });
		}
		for (const key of Object.keys(right)) {
			if (++visited % 2048 === 0 && performance.now() - sliceStartedAt >= 4) {
				await setImmediate();
				sliceStartedAt = performance.now();
			}
			if (Object.hasOwn(left, key) && left[key] === right[key]) continue;
			await visit(left[key], right[key], [...path, key]);
		}
	}
	await visit(before, after, []);
	return patches;
}

// Only the registry supplies this internal hint. It tracks every changed user
// in a batch; matching the exact committed base prevents a stale hint from
// skipping changes after a failure, cold start, or worker replacement.
function registryChanges(before, after, delta) {
	if (!before || before !== delta?.before || !plain(before) || !plain(after)
		|| !plain(before.users) || !plain(after.users) || !Array.isArray(delta.users)) return;
	const left = Object.keys(before), right = Object.keys(after);
	if (left.length !== right.length || left.some((key) => !Object.hasOwn(after, key)
		|| key !== "users" && before[key] !== after[key])) return;
	const patches = [];
	for (const id of delta.users) {
		if (!Object.hasOwn(after.users, id)) {
			if (Object.hasOwn(before.users, id)) patches.push({ path: ["users", id], remove: true });
		} else if (!Object.hasOwn(before.users, id) || before.users[id] !== after.users[id]) {
			patches.push({ path: ["users", id], value: after.users[id] });
		}
	}
	return patches;
}

// The ledger supplies a complete account hint only while every account mutation
// is tracked. Other maps still receive the full diff in mixed batches.
function trackedAccountChanges(before, after, delta) {
	if (!before || before !== delta?.before || !plain(before) || !plain(after)
		|| !plain(before.accounts) || !plain(after.accounts) || !Array.isArray(delta.accounts)) return;
	const patches = [];
	for (const id of delta.accounts) {
		// recordUsage never adds or removes accounts; anything else is not this hint.
		if (!Object.hasOwn(before.accounts, id) || !Object.hasOwn(after.accounts, id)) return;
		if (before.accounts[id] !== after.accounts[id]) patches.push({ path: ["accounts", id], value: after.accounts[id] });
	}
	return patches;
}

function usageChanges(before, after, delta) {
	const patches = trackedAccountChanges(before, after, delta);
	if (patches === undefined) return;
	const left = Object.keys(before), right = Object.keys(after);
	if (left.length !== right.length || left.some((key) => !Object.hasOwn(after, key)
		|| key !== "accounts" && before[key] !== after[key])) return;
	return patches;
}

function reportSlowWrite(file, timing, enqueuedAt, ok) {
	try {
		const totalMs = performance.now() - enqueuedAt;
		if (totalMs < 500) return;
		const name = basename(file);
		const domain = name === "token-ledger.json" ? "ledger" : name === "users.json" ? "registry" : undefined;
		if (!domain) return;
		const fields = { domain, ok, coldWorker: timing.coldWorker, fullSnapshot: timing.fullSnapshot, trustedDelta: timing.trustedDelta };
		for (const key of ["writerQueueMs", "diffMs", "postMessageMs", "ackMs"]) {
			if (Number.isFinite(timing[key])) fields[key] = Math.round(timing[key]);
		}
		fields.totalMs = Math.round(totalMs);
		console.info("snapshot writer timing", JSON.stringify(fields));
	} catch {}
}

export function snapshotWriterAvailable() {
	return !uncertainCommit && (!sharedAvailabilityGate || Atomics.load(sharedAvailabilityGate, 0) === 1);
}

// A persistence domain owns one FIFO, worker, and set of mirrors. Domains must
// own disjoint files; an uncertain commit still closes admission process-wide.
export function createLedgerSnapshotWriter({ retainSqliteMirrors = false, registryEntryWrites = false, accountEntryWrites = false } = {}) {
	let worker;
	let sequence = 0;
	let idleTimer;
	const snapshots = new Map();
	const revisions = new Map();
	const pending = new Map();
	let tail = Promise.resolve();

	function releaseMirrors() {
		// SQLite applies deltas to its durable database, unlike the JSON worker
		// which needs a full root after restart. A registry can retain its one
		// private committed mirror across clean idle worker replacement. Revision
		// checks still reject any external database modification.
		for (const file of snapshots.keys()) {
			if (!retainSqliteMirrors || !Number.isSafeInteger(revisions.get(file)) || revisions.get(file) < 0) snapshots.delete(file);
		}
	}

	function failed(instance) {
		if (worker !== instance) return;
		// The worker may have renamed a durable snapshot before losing its reply.
		// Continuing from the caller's old in-memory state could undo that commit.
		// Block every domain until a full process restart reloads disk.
		if (pending.size) markUncertain();
		worker = undefined;
		clearTimeout(idleTimer);
		snapshots.clear();
		for (const operation of pending.values()) operation.reject(new Error("Ledger persistence worker unavailable"));
		pending.clear();
	}

	function getWorker() {
		if (!snapshotWriterAvailable()) throw new Error("Ledger persistence requires reload");
		clearTimeout(idleTimer);
		if (worker) return worker;
		releaseMirrors();
		const instance = new Worker(new URL("./ledger-persistence-worker.js", import.meta.url));
		worker = instance;
		instance.on("error", () => failed(instance));
		instance.on("exit", () => failed(instance));
		instance.on("message", ({ id, ok, fatal, code, ...result }) => {
			const operation = pending.get(id);
			if (!operation || worker !== instance) return;
			pending.delete(id);
			if (fatal) markUncertain();
			if (ok && snapshotWriterAvailable()) operation.resolve(result);
			else if (ok) operation.reject(new Error("Ledger persistence requires reload"));
			else operation.reject(Object.assign(new Error("Ledger snapshot write failed"), { code }));
			if (!pending.size) {
				instance.unref();
				// Release mirrors and worker memory in short-lived tools/tests. Active
				// production traffic reuses one persistent worker and its snapshots.
				idleTimer = setTimeout(() => {
					if (worker === instance && !pending.size) {
						worker = undefined;
						releaseMirrors();
						void instance.terminate();
					}
				}, 30_000);
				idleTimer.unref();
			}
		});
		instance.unref();
		return instance;
	}

	async function write(file, state, delta, enqueuedAt) {
		const startedAt = performance.now();
		const timing = { writerQueueMs: startedAt - enqueuedAt, coldWorker: !worker, fullSnapshot: false, trustedDelta: false };
		let ok = false;
		try {
			const instance = getWorker();
			const before = snapshots.get(file);
			timing.fullSnapshot = before === undefined;
			const diffStartedAt = performance.now();
			let patches;
			if (delta?.registryEntries) {
				// Only the registry owner opts into in-place publication. It stages
				// complete replacement records and must not publish them until this
				// durable write resolves. The mirror remains the same object.
				if (!canWriteRegistryEntries(file, state) || delta.before !== state) throw new Error("Registry delta base unavailable");
				patches = delta.registryEntries.map(([id, profile]) => ({ path: ["users", id], value: profile }));
			} else if (delta?.accountEntries) {
				// SQLite ledger usage batches stage only changed account records and
				// publish them in-place after durable commit, avoiding O(N) map copies.
				if (!canWriteAccountEntries(file, state) || delta.before !== state) throw new Error("Ledger account delta base unavailable");
				patches = delta.accountEntries.map(([id, account]) => ({ path: ["accounts", id], value: account }));
			} else if (delta?.ledgerEntries) {
				if (!canWriteAccountEntries(file, state) || delta.before !== state) throw new Error("Ledger entry delta base unavailable");
				patches = delta.ledgerEntries;
			} else patches = registryChanges(before, state, delta) ?? usageChanges(before, state, delta);
			timing.trustedDelta = patches !== undefined;
			patches ??= await changes(before, state, delta);
			timing.diffMs = performance.now() - diffStartedAt;
			if (!snapshotWriterAvailable()) throw new Error("Ledger persistence requires reload");
			if (worker !== instance) throw new Error("Ledger persistence worker unavailable");
			// No operation can be acknowledged before the worker's fsync and rename.
			const id = ++sequence;
			let postedAt;
			try {
					const result = await new Promise((resolve, reject) => {
					pending.set(id, { resolve, reject });
					instance.ref();
					const postStartedAt = performance.now();
						try { instance.postMessage({ id, file, patches, revision: revisions.get(file) }); }
					catch (error) { pending.delete(id); instance.unref(); reject(error); }
					finally { postedAt = performance.now(); timing.postMessageMs = postedAt - postStartedAt; }
				});
					if (result.revision !== undefined) revisions.set(file, result.revision);
			} finally { if (postedAt !== undefined) timing.ackMs = performance.now() - postedAt; }
			if (!snapshotWriterAvailable()) throw new Error("Ledger persistence requires reload");
			if (worker === instance) snapshots.set(file, state);
			ok = true;
		} finally { reportSlowWrite(file, timing, enqueuedAt, ok); }
	}

	function writeLedgerSnapshot(file, state, trustedDelta) {
		// Copy the bounded hint at admission so a caller cannot change queued ids.
		let delta;
		if (trustedDelta && Array.isArray(trustedDelta.users) && trustedDelta.accounts === undefined
			&& trustedDelta.users.every((id) => typeof id === "string")) {
			delta = { before: trustedDelta.before, users: [...new Set(trustedDelta.users)] };
		} else if (trustedDelta && Array.isArray(trustedDelta.accounts) && trustedDelta.users === undefined
			&& trustedDelta.accounts.length > 0 && trustedDelta.accounts.length <= 32
			&& trustedDelta.accounts.every((id) => typeof id === "string" && /^[a-f0-9]{24}$/.test(id))) {
			delta = { before: trustedDelta.before, accounts: [...new Set(trustedDelta.accounts)] };
		}
		const enqueuedAt = performance.now();
		const operation = tail.then(() => write(file, state, delta, enqueuedAt));
		tail = operation.catch(() => {});
		return operation;
	}

	function readLedgerSnapshot(file) {
		const operation = tail.then(async () => {
			const instance = getWorker();
			const id = ++sequence;
			const result = await new Promise((resolve, reject) => {
				pending.set(id, { resolve, reject });instance.ref();
				try { instance.postMessage({ id, kind: "read", file }); }
				catch (error) { pending.delete(id);if (!pending.size) instance.unref();reject(error); }
			});
			if (!snapshotWriterAvailable()) throw new Error("Ledger persistence requires reload");
			revisions.set(file, result.revision);
			// The registry validates without mutating this snapshot, then uses
			// fallback COW or bounded entry publication only after durable ACK.
			if (retainSqliteMirrors && Number.isSafeInteger(result.revision) && result.revision >= 0) snapshots.set(file, result.state);
			// A cold writer can rebuild patches from the validated caller state.
			return result.state;
		});
		tail = operation.catch(() => {});
		return operation;
	}

	function canWriteRegistryEntries(file, state) {
		return registryEntryWrites && retainSqliteMirrors && snapshotWriterAvailable()
			&& Number.isSafeInteger(revisions.get(file)) && revisions.get(file) >= 0
			&& snapshots.get(file) === state && plain(state) && plain(state.users)
			&& state.version === 1 && Object.keys(state).length === 2;
	}

	function writeRegistryEntries(file, state, entries) {
		if (!canWriteRegistryEntries(file, state) || !(entries instanceof Map) || !entries.size || entries.size > 32) {
			return Promise.reject(new Error("Registry delta unavailable"));
		}
		const records = [];
		for (const [id, profile] of entries) {
			if (typeof id !== "string" || !/^[1-9]\d*$/.test(id) || !Number.isSafeInteger(Number(id))
				|| !plain(profile) || profile.id !== id) return Promise.reject(new Error("Invalid registry delta"));
			records.push([id, { ...profile }]);
		}
		const enqueuedAt = performance.now();
		const operation = tail.then(() => write(file, state, { before: state, registryEntries: records }, enqueuedAt));
		tail = operation.catch(() => {});
		return operation;
	}

	function canWriteAccountEntries(file, state) {
		return accountEntryWrites && retainSqliteMirrors && snapshotWriterAvailable()
			&& Number.isSafeInteger(revisions.get(file)) && revisions.get(file) >= 0
			&& snapshots.get(file) === state && plain(state) && plain(state.accounts);
	}

	function writeAccountEntries(file, state, entries) {
		if (!canWriteAccountEntries(file, state) || !(entries instanceof Map) || !entries.size || entries.size > 32) {
			return Promise.reject(new Error("Ledger account delta unavailable"));
		}
		const records = [];
		for (const [id, account] of entries) {
			if (typeof id !== "string" || !/^[a-f0-9]{24}$/.test(id) || !plain(account)) {
				return Promise.reject(new Error("Invalid ledger account delta"));
			}
			records.push([id, account]);
		}
		const enqueuedAt = performance.now();
		const operation = tail.then(() => write(file, state, { before: state, accountEntries: records }, enqueuedAt));
		tail = operation.catch(() => {});
		return operation;
	}

	function writeLedgerEntries(file, state, entries) {
		if (!canWriteAccountEntries(file, state) || !Array.isArray(entries) || !entries.length || entries.length > 128) {
			return Promise.reject(new Error("Ledger entry delta unavailable"));
		}
		const validated = [];
		for (const entry of entries) {
			const path = entry?.path;
			if (!Array.isArray(path) || (path.length !== 2 && path.length !== 3) || path.some((part) => typeof part !== "string")) {
				return Promise.reject(new Error("Invalid ledger entry path"));
			}
			if (path.length === 3) {
				const [bucket, sub, key] = path;
				if (bucket === "referralCampaign" && sub === "qualifiedInvitees") {
					if (!/^[a-f0-9]{24}$/.test(key) || typeof entry.value !== "string") return Promise.reject(new Error("Invalid ledger campaign invitee entry"));
				} else if (bucket === "referralCampaign" && sub === "progress") {
					if (!/^[a-f0-9]{24}$/.test(key) || !plain(entry.value)) return Promise.reject(new Error("Invalid ledger campaign progress entry"));
				} else {
					return Promise.reject(new Error("Unsupported ledger entry bucket"));
				}
				validated.push({ path: [bucket, sub, key], value: entry.value });
				continue;
			}
			const [bucket, key] = path;
			if (bucket === "accounts") {
				if (!/^[a-f0-9]{24}$/.test(key) || !plain(entry.value)) return Promise.reject(new Error("Invalid ledger account entry"));
			} else if (bucket === "seenMembers") {
				if (!/^[a-f0-9]{24}$/.test(key) || typeof entry.value !== "string") return Promise.reject(new Error("Invalid ledger seenMember entry"));
			} else if (bucket === "referralTokens") {
				if (!/^[A-Za-z0-9_-]{16,64}$/.test(key) || !plain(entry.value)) return Promise.reject(new Error("Invalid ledger referralToken entry"));
			} else if (bucket === "referralStarts") {
				if (!/^[a-f0-9]{24}$/.test(key) || !plain(entry.value)) return Promise.reject(new Error("Invalid ledger referralStart entry"));
			} else if (bucket === "referralBindings") {
				if (!/^[a-f0-9]{24}$/.test(key) || !plain(entry.value)) return Promise.reject(new Error("Invalid ledger referralBinding entry"));
			} else if (bucket === "inviteRewards") {
				if (!/^[a-f0-9]{24}$/.test(key) || typeof entry.value !== "string") return Promise.reject(new Error("Invalid ledger inviteReward entry"));
			} else if (bucket === "adminAdjustments") {
				if (!key.length || key.length > 128 || !plain(entry.value)) return Promise.reject(new Error("Invalid ledger adminAdjustment entry"));
			} else if (bucket === "usdt" && (key === "cursor" || key === "reconcileCursor")) {
				if (entry.value !== null && (!plain(entry.value) || !Number.isSafeInteger(entry.value.blockNumber) || !Number.isSafeInteger(entry.value.blockTimestamp))) {
					return Promise.reject(new Error("Invalid ledger usdt cursor entry"));
				}
			} else {
				return Promise.reject(new Error("Unsupported ledger entry bucket"));
			}
			validated.push({ path: [bucket, key], value: entry.value });
		}
		const enqueuedAt = performance.now();
		const operation = tail.then(() => write(file, state, { before: state, ledgerEntries: validated }, enqueuedAt));
		tail = operation.catch(() => {});
		return operation;
	}

	return { writeLedgerSnapshot, readLedgerSnapshot, snapshotWriterAvailable, canWriteRegistryEntries, writeRegistryEntries, canWriteAccountEntries, writeAccountEntries, writeLedgerEntries };
}

const defaultWriter = createLedgerSnapshotWriter({ retainSqliteMirrors: true, accountEntryWrites: true });

export function writeLedgerSnapshot(file, state, trustedDelta) {
	return defaultWriter.writeLedgerSnapshot(file, state, trustedDelta);
}

export function readLedgerSnapshot(file) {
	return defaultWriter.readLedgerSnapshot(file);
}

export function canWriteAccountEntries(file, state) {
	return defaultWriter.canWriteAccountEntries(file, state);
}

export function writeAccountEntries(file, state, entries) {
	return defaultWriter.writeAccountEntries(file, state, entries);
}

export function writeLedgerEntries(file, state, entries) {
	return defaultWriter.writeLedgerEntries(file, state, entries);
}
