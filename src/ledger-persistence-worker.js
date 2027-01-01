import { parentPort } from "node:worker_threads";
import { randomUUID } from "node:crypto";
import { mkdir, open, rename, unlink } from "node:fs/promises";
import { basename, dirname } from "node:path";
import { performance } from "node:perf_hooks";
import { LedgerSqliteStore, readLedgerFile } from "./ledger-sqlite-store.js";
import { existsSync } from "node:fs";

const snapshots = new Map();
const databases = new Map();
let tail = Promise.resolve();

// Worker snapshots are immutable: apply() copies every modified branch. Reuse
// JSON for unchanged entries rather than traversing every account's history on
// every durable write. Weak keys release fragments with obsolete snapshots.
export function createSnapshotSerializer() {
	const fragments = new WeakMap();
	function serialize(value, depth = 0) {
		if (value === null || typeof value !== "object") return JSON.stringify(value);
		if (fragments.has(value)) return fragments.get(value);
		const prototype = Object.getPrototypeOf(value);
		let result;
		if (depth >= 2 || Array.isArray(value) || prototype !== Object.prototype && prototype !== null) {
			result = JSON.stringify(value);
		} else {
			const entries = [];
			for (const key of Object.keys(value)) {
				const child = serialize(value[key], depth + 1);
				if (child !== undefined) entries.push(JSON.stringify(key) + ":" + child);
			}
			result = "{" + entries.join(",") + "}";
		}
		fragments.set(value, result);
		return result;
	}
	return serialize;
}

const serializeSnapshot = createSnapshotSerializer();

function reportSlowWrite(file, timing, started, ok) {
	// Fixed domains and numeric stages only. Diagnostics cannot fail a commit.
	try {
		const totalMs = performance.now() - started;
		if (totalMs < 500) return;
		const name = basename(file);
		const domain = name === "token-ledger.json" ? "ledger" : name === "users.json" ? "registry" : undefined;
		if (!domain) return;
		const fields = { domain, ok };
		for (const key of ["applyMs", "stringifyMs", "writeFileMs", "fsyncMs", "renameMs", "bytes"]) {
			if (Number.isFinite(timing[key])) fields[key] = Math.round(timing[key]);
		}
		fields.totalMs = Math.round(totalMs);
		console.info("snapshot persistence timing", JSON.stringify(fields));
	} catch {}
}

function property(target, key, value) {
	Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true });
}

function apply(snapshot, patches) {
	// Copy only branches touched by the patch. A failed write must leave the
	// worker's previous durable mirror intact for the following transaction.
	const copied = new WeakSet();
	let next = snapshot;
	for (const patch of patches) {
		if (!patch.path.length) { next = patch.value; if (next && typeof next === "object") copied.add(next); continue; }
		if (!copied.has(next)) { next = { ...next }; copied.add(next); }
		let target = next;
		for (const key of patch.path.slice(0, -1)) {
			if (!Object.hasOwn(target, key) || !target[key] || typeof target[key] !== "object") throw new Error("Invalid ledger patch");
			if (!copied.has(target[key])) { const child = { ...target[key] }; property(target, key, child); copied.add(child); }
			target = target[key];
		}
		const key = patch.path.at(-1);
		if (patch.remove) delete target[key];
		else property(target, key, patch.value);
	}
	return next;
}

async function persist(file, state, timing) {
	await mkdir(dirname(file), { recursive: true });
	const temporary = file + "." + randomUUID() + ".tmp";
	let handle;
	try {
		handle = await open(temporary, "wx", 0o600);
		let started = performance.now();
		// Account histories dominate ledger serialization. Small registry entries
		// are faster with native JSON, so keep that path unchanged.
		const serialized = (basename(file) === "token-ledger.json" ? serializeSnapshot(state) : JSON.stringify(state)) + "\n";
		timing.stringifyMs = performance.now() - started;
		timing.bytes = Buffer.byteLength(serialized, "utf8");
		started = performance.now();
		try { await handle.writeFile(serialized, "utf8"); }
		finally { timing.writeFileMs = performance.now() - started; }
		started = performance.now();
		try { await handle.sync(); }
		finally { timing.fsyncMs = performance.now() - started; }
		await handle.close();
		handle = undefined;
		started = performance.now();
		try { await rename(temporary, file); }
		finally { timing.renameMs = performance.now() - started; }
	} finally {
		await handle?.close().catch(() => {});
		await unlink(temporary).catch(() => {});
	}
}

parentPort?.on("message", (message) => {
	tail = tail.then(async () => {
		const { id, file, patches, kind, revision } = message;
		const started = performance.now();
		const timing = {};
		let ok = false;
		try {
			if (kind === "read") {
				const entry = readLedgerFile(file);
				if (entry.storage === "sqlite" && !databases.has(file)) databases.set(file, new LedgerSqliteStore(file));
				parentPort.postMessage({ id, ok: true, ...entry });
				ok = true;
				return;
			}
			if (revision !== undefined && revision !== null) {
				let database = databases.get(file);
				if (!database) { database = new LedgerSqliteStore(file); databases.set(file, database); }
				const started = performance.now();
				const committed = database.commit(patches, revision);
				timing.writeFileMs = performance.now() - started;
				parentPort.postMessage({ id, ok: true, revision: committed });
				ok = true;
				return;
			}
			// Never replace a migrated ledger descriptor with a stale JSON snapshot.
			if (existsSync(file + ".sqlite")) throw Object.assign(new Error("Ledger revision required"), { code: "LEDGER_STORAGE_UNCERTAIN" });
			const applyStarted = performance.now();
			const next = apply(snapshots.get(file), patches);
			timing.applyMs = performance.now() - applyStarted;
			await persist(file, next, timing);
			snapshots.set(file, next);
			parentPort.postMessage({ id, ok: true });
			ok = true;
		} catch (error) {
			parentPort.postMessage({ id, ok: false, fatal: error.code === "LEDGER_STORAGE_UNCERTAIN", code: ["ENOENT", "INVALID_LEDGER_STORAGE"].includes(error.code) ? error.code : undefined });
		} finally {
			reportSlowWrite(file, timing, started, ok);
		}
	}).catch(() => {});
});
