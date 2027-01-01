import { constants } from "node:fs";
import { chmod, lstat, mkdir, open, realpath, rename, unlink } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { randomUUID } from "node:crypto";

const SESSION_ID = /^tg-[a-f0-9]{32}$/;
const CHECKPOINT = "telegram-current.json";

/** Classify bounded causal errors by errno only; native messages may contain private data. */
function storageFull(cause) {
	const pending = [cause];
	const seen = new Set();
	for (let examined = 0; examined < 8 && pending.length; examined++) {
		const error = pending.pop();
		if (!error || typeof error !== "object" || seen.has(error)) continue;
		seen.add(error);
		try {
			const code = error.code;
			if (code === "ENOSPC" || code === "EDQUOT") return true;
			if (pending.length < 8) pending.push(error.cause);
			if (error instanceof AggregateError && Array.isArray(error.errors)) pending.push(...error.errors.slice(0, Math.max(0, 8 - pending.length)));
		} catch { /* Malformed diagnostics must not affect error reporting. */ }
	}
	return false;
}

export function conversationMemoryError(stage = "unknown", cause) {
	const safeStage = storageFull(cause) ? "storage-full" : /^[a-z-]{1,48}$/.test(stage) ? stage : "unknown";
	return Object.assign(new Error("CONVERSATION_MEMORY_UNAVAILABLE: conversation history could not be restored safely (" + safeStage + ")"), {
		code: "CONVERSATION_MEMORY_UNAVAILABLE",
		memoryStage: safeStage,
	});
}

function memoryFailure(error, stage) {
	const failure = conversationMemoryError(stage, error);
	return failure.memoryStage !== "storage-full" && error?.code === "CONVERSATION_MEMORY_UNAVAILABLE" && error.memoryStage !== "unknown" ? error : failure;
}

function samePath(left, right) {
	return process.platform === "win32" ? left.toLowerCase() === right.toLowerCase() : left === right;
}

function rootConversation(header, cwd) {
	return header && SESSION_ID.test(header.id) && header.cwd === cwd && header.origin !== "subagent"
		&& header.parentSession === undefined && Number.isSafeInteger(header.createdAt) && header.createdAt >= 0;
}

/** A per-user pointer into DSH's durable logs; no transcript or generated summary is duplicated. */
export function createConversationMemory({ home, cwd, persistence }) {
	if (typeof home !== "string" || !isAbsolute(home)) throw conversationMemoryError("configuration-home");
	if (typeof cwd !== "string" || !isAbsolute(cwd)) throw conversationMemoryError("configuration-workspace");
	if (typeof persistence?.stat !== "function" || typeof persistence?.list !== "function") throw conversationMemoryError("configuration-persistence");
	const homePath = resolve(home);
	const sessionsPath = join(homePath, "sessions");
	const checkpointPath = join(sessionsPath, CHECKPOINT);

	async function checkedDirectory(path) {
		const info = await lstat(path);
		if (!info.isDirectory() || info.isSymbolicLink() || !samePath(await realpath(path), path)) throw conversationMemoryError();
		return info;
	}

	async function checkedPinnedDirectory(path, directory, expected) {
		const pinned = await directory.stat();
		const current = await checkedDirectory(path);
		const owner = process.geteuid();
		if (!pinned.isDirectory() || pinned.uid !== owner || current.uid !== owner
			|| current.dev !== pinned.dev || current.ino !== pinned.ino
			|| (expected && (expected.dev !== pinned.dev || expected.ino !== pinned.ino))) throw conversationMemoryError();
		return pinned;
	}

	async function preparedDirectory(path, anchoredPath = path) {
		const expected = await checkedDirectory(path);
		// O_PATH can pin a sealed directory even when owner read/search bits are missing.
		const handle = await open(anchoredPath, (constants.O_PATH ?? 0o10000000) | constants.O_DIRECTORY | constants.O_NOFOLLOW);
		try {
			const info = await checkedPinnedDirectory(path, handle, expected);
			if ((info.mode & 0o700) !== 0o700) {
				// O_PATH cannot fchmod. This proc entry targets the held inode, never a
				// replaceable user path. Repair only our own directory, without recursion.
				await chmod(`/proc/self/fd/${handle.fd}`, 0o700);
				const repaired = await checkedPinnedDirectory(path, handle, expected);
				if ((repaired.mode & 0o700) !== 0o700) throw conversationMemoryError();
			}
			return handle;
		} catch (error) {
			await handle.close();
			throw error;
		}
	}

	async function directory() {
		let homeDirectory;
		let sessionsDirectory;
		try {
			if (process.platform === "linux") homeDirectory = await preparedDirectory(homePath);
			else await checkedDirectory(homePath);
			const anchoredSessions = homeDirectory ? `/proc/self/fd/${homeDirectory.fd}/sessions` : sessionsPath;
			try { await checkedDirectory(sessionsPath); }
			catch (error) {
				if (error.code !== "ENOENT") throw error;
				if (homeDirectory) await checkedPinnedDirectory(homePath, homeDirectory);
				try { await mkdir(anchoredSessions, { mode: 0o700 }); }
				catch (creationError) { if (creationError.code !== "EEXIST") throw creationError; }
			}
			if (homeDirectory) {
				sessionsDirectory = await preparedDirectory(sessionsPath, anchoredSessions);
				await checkedPinnedDirectory(homePath, homeDirectory);
				await checkedPinnedDirectory(sessionsPath, sessionsDirectory);
			} else await checkedDirectory(sessionsPath);
		} finally {
			try { await sessionsDirectory?.close(); }
			finally { await homeDirectory?.close(); }
		}
	}

	async function readCheckpoint() {
		let file;
		try {
			const entry = await lstat(checkpointPath);
			if (entry.isSymbolicLink() || !entry.isFile() || entry.size > 1024) throw conversationMemoryError();
			file = await open(checkpointPath, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
			const info = await file.stat();
			if (!info.isFile() || info.size > 1024) throw conversationMemoryError();
			const value = JSON.parse(await file.readFile("utf8"));
			if (!value || typeof value !== "object" || Array.isArray(value) || value.version !== 1
				|| !SESSION_ID.test(value.sessionId) || Object.keys(value).sort().join(",") !== "sessionId,version") throw conversationMemoryError();
			return value.sessionId;
		} catch (error) {
			if (error.code === "ENOENT") return undefined;
			throw conversationMemoryError("unknown", error);
		} finally { await file?.close(); }
	}

	async function load() {
		let stage = "load-directory";
		try {
			await directory();
			stage = "load-checkpoint";
			const current = await readCheckpoint();
			if (current !== undefined) {
				stage = "load-checkpoint-target";
				const stored = await persistence.stat(current);
				if (!rootConversation(stored?.header, cwd) || stored.header.id !== current) throw conversationMemoryError();
				return current;
			}
			// Upgrade old installations by inspecting headers only. Never start blank when a known pointer is broken.
			stage = "load-legacy-headers";
			const snapshots = await persistence.list();
			if (!Array.isArray(snapshots)) throw conversationMemoryError();
			const candidates = snapshots.filter((entry) => rootConversation(entry?.header, cwd));
			candidates.sort((left, right) => right.header.createdAt - left.header.createdAt || right.header.id.localeCompare(left.header.id));
			if (!candidates.length && snapshots.some((entry) => SESSION_ID.test(entry?.header?.id) && entry.header.origin !== "subagent")) {
				throw conversationMemoryError();
			}
			return candidates[0]?.header.id;
		} catch (error) { throw memoryFailure(error, stage); }
	}

	async function save(sessionId) {
		let temporary;
		let file;
		let stage = "save-directory";
		try {
			if (!SESSION_ID.test(sessionId)) throw conversationMemoryError();
			await directory();
			stage = "save-session-header";
			const stored = await persistence.stat(sessionId);
			if (!rootConversation(stored?.header, cwd) || stored.header.id !== sessionId) throw conversationMemoryError();
			stage = "save-checkpoint-path";
			try {
				const current = await lstat(checkpointPath);
				if (current.isSymbolicLink() || !current.isFile()) throw conversationMemoryError();
			} catch (error) { if (error.code !== "ENOENT") throw error; }
			temporary = join(sessionsPath, ".telegram-current-" + randomUUID() + ".tmp");
			stage = "save-checkpoint-file";
			file = await open(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW || 0), 0o600);
			await file.writeFile(JSON.stringify({ version: 1, sessionId }) + "\n", "utf8");
			await file.sync();
			await file.close();
			file = undefined;
			await checkedDirectory(sessionsPath);
			stage = "save-checkpoint-rename";
			await rename(temporary, checkpointPath);
			temporary = undefined;
			// Persist the rename on the production filesystem before confirming preparation.
			if (process.platform !== "win32") {
				stage = "save-directory-sync";
				const parent = await open(sessionsPath, constants.O_RDONLY | (constants.O_DIRECTORY || 0));
				try { await parent.sync(); } finally { await parent.close(); }
			}
		} catch (error) { throw memoryFailure(error, stage); }
		finally {
			await file?.close().catch(() => {});
			if (temporary) await unlink(temporary).catch(() => {});
		}
	}

	return { load, save };
}
