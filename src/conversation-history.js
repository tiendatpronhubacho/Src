import { constants } from "node:fs";
import { chmod, lstat, open, readdir, realpath, rm, rmdir, unlink } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { opaqueUserKey } from "./core.js";

function unsafePath() {
	return Object.assign(new Error("Conversation history path is unsafe"), { code: "CONVERSATION_HISTORY_UNSAFE_PATH" });
}

function comparablePath(path) {
	const absolute = resolve(path);
	return process.platform === "win32" ? absolute.toLowerCase() : absolute;
}

function isWithin(path, root) {
	const remainder = relative(comparablePath(root), comparablePath(path));
	return remainder !== "" && remainder !== ".." && !remainder.startsWith(".." + sep) && !isAbsolute(remainder);
}

async function verifiedDirectory(path, userRoot) {
	let info;
	try { info = await lstat(path); }
	catch (error) {
		if (error.code === "ENOENT") return undefined;
		if (error.code === "ENOTDIR") throw unsafePath();
		throw error;
	}
	if (info.isSymbolicLink() || !info.isDirectory()) throw unsafePath();
	const actual = await realpath(path);
	if (comparablePath(actual) !== comparablePath(path) || (userRoot && !isWithin(actual, userRoot))) throw unsafePath();
	return actual;
}

const descriptorPrefixes = new WeakMap();
// Node does not expose O_PATH on every supported Linux release. These helpers
// are used only by removePinnedLinuxHistory, never by the non-Linux fallback.
const LINUX_O_PATH = constants.O_PATH ?? 0o10000000;
function descriptorPath(directory, name = "") {
	let prefix = descriptorPrefixes.get(directory);
	if (!prefix) {
		const path = `/proc/self/fd/${directory.fd}`;
		prefix = { path, bytes: Buffer.from(path + "/") };
		descriptorPrefixes.set(directory, prefix);
	}
	if (Buffer.isBuffer(name)) return Buffer.concat([prefix.bytes, name]);
	return prefix.path + (name ? "/" + name : "");
}

export async function retryNonemptyRemoval(action, { signal, attempts = 5, wait = delay } = {}) {
	for (let attempt = 0; attempt < attempts; attempt++) {
		signal?.throwIfAborted();
		try { return await action(); }
		catch (error) {
			if (error?.code !== "ENOTEMPTY" || attempt + 1 === attempts) throw error;
			await wait(25 * (attempt + 1), undefined, { signal });
		}
	}
}

async function assertDirectoryEntry(parent, name, directory) {
	const current = await lstat(descriptorPath(parent, name));
	const pinned = await directory.stat();
	if (current.isSymbolicLink() || !current.isDirectory() || current.dev !== pinned.dev || current.ino !== pinned.ino) throw unsafePath();
}

async function openOwnedDirectory(parent, name, device, owner) {
	let directory;
	try {
		// Pin unreadable directories before inspecting ownership or restoring
		// traversal permissions. O_RDONLY would reject mode 000 before that check.
		directory = await open(descriptorPath(parent, name), LINUX_O_PATH | constants.O_DIRECTORY | constants.O_NOFOLLOW);
		const info = await directory.stat();
		if (!info.isDirectory() || info.dev !== device || info.uid !== owner) throw unsafePath();
		await assertDirectoryEntry(parent, name, directory);
		return directory;
	} catch (error) {
		await directory?.close();
		if (error.code === "ENOENT") return undefined;
		if (["ELOOP", "ENOTDIR"].includes(error.code)) throw unsafePath();
		throw error;
	}
}

async function prepareOwnedDirectory(directory, device, owner, signal, parent, name) {
	signal?.throwIfAborted();
	const info = await directory.stat();
	if (!info.isDirectory() || info.dev !== device || info.uid !== owner) throw unsafePath();
	await assertDirectoryEntry(parent, name, directory);
	// Tools can leave directories sealed as 0555, 0400 or even 0000. Only add
	// owner rwx on the verified directory inode; never alter files or other bits.
	if ((info.mode & 0o700) !== 0o700) {
		signal?.throwIfAborted();
		// fchmod(O_PATH) is EBADF. This proc path names our still-open descriptor,
		// not a user-controlled pathname or symlink. Keep it open through verify.
		await chmod(descriptorPath(directory), (info.mode & 0o7777) | 0o700);
		const readable = await open(descriptorPath(directory), constants.O_RDONLY | constants.O_DIRECTORY);
		try {
			const repaired = await readable.stat();
			if (!repaired.isDirectory() || repaired.dev !== info.dev || repaired.ino !== info.ino
				|| repaired.uid !== owner || (repaired.mode & 0o700) !== 0o700) throw unsafePath();
		} finally { await readable.close(); }
		await assertDirectoryEntry(parent, name, directory);
	}
}

async function prepareOwnedDirectories(directory, device, owner, signal, parent, name) {
	await prepareOwnedDirectory(directory, device, owner, signal, parent, name);
	for (const entry of await readdir(descriptorPath(directory), { withFileTypes: true, encoding: "buffer" })) {
		signal?.throwIfAborted();
		if (!entry.isDirectory()) continue;
		const child = await openOwnedDirectory(directory, entry.name, device, owner);
		if (!child) continue;
		try { await prepareOwnedDirectories(child, device, owner, signal, directory, entry.name); }
		finally { await child.close(); }
	}
}

async function removeOwnedDirectoryContents(directory, device, owner, signal) {
	signal?.throwIfAborted();
	const info = await directory.stat();
	if (!info.isDirectory() || info.dev !== device || info.uid !== owner) throw unsafePath();
	const entries = await readdir(descriptorPath(directory), { withFileTypes: true, encoding: "buffer" });
	const files = entries.filter((entry) => !entry.isDirectory());
	for (let offset = 0; offset < files.length; offset += 4) {
		signal?.throwIfAborted();
		// Keep every unlink on this pinned directory. Drain each batch even on
		// failure so work cannot outlive the directory FD or the storage lease.
		const results = await Promise.allSettled(files.slice(offset, offset + 4).map((entry) =>
			unlink(descriptorPath(directory, entry.name))));
		const failed = results.find((result) => result.status === "rejected" && result.reason?.code !== "ENOENT");
		if (failed) throw failed.reason;
	}
	for (const entry of entries) {
		if (!entry.isDirectory()) continue;
		signal?.throwIfAborted();
		const child = await openOwnedDirectory(directory, entry.name, device, owner);
		if (!child) continue;
		try {
			await removeOwnedDirectoryContents(child, device, owner, signal);
			signal?.throwIfAborted();
			await assertDirectoryEntry(directory, entry.name, child);
			await rmdir(descriptorPath(directory, entry.name));
		} finally { await child.close(); }
	}
}

async function removeVerifiedDirectoryContents(path, userRoot, signal) {
	signal?.throwIfAborted();
	const directory = await verifiedDirectory(path, userRoot);
	if (!directory) return;
	for (const entry of await readdir(directory, { withFileTypes: true })) {
		signal?.throwIfAborted();
		const target = join(directory, entry.name);
		let info;
		try { info = await lstat(target); }
		catch (error) { if (error.code === "ENOENT") continue; throw error; }
		if (info.isSymbolicLink()) {
			await unlink(target);
			continue;
		}
		if (info.isDirectory()) {
			const child = await verifiedDirectory(target, userRoot);
			if (!child) continue;
			await removeVerifiedDirectoryContents(child, userRoot, signal);
			signal?.throwIfAborted();
			if (comparablePath(await realpath(target)) !== comparablePath(child)) throw unsafePath();
			await rmdir(target);
		} else {
			await unlink(target);
		}
	}
}

async function removePinnedLinuxHistory(root, signal) {
	const info = await root.stat();
	const owner = process.geteuid();
	if (!info.isDirectory() || info.uid !== owner) throw unsafePath();
	const held = [];
	const targets = [];
	const removalParents = [];
	async function hold(parent, name) {
		signal?.throwIfAborted();
		const directory = await openOwnedDirectory(parent, name, info.dev, owner);
		if (directory) held.push(directory);
		return directory;
	}
	try {
		const workspace = await hold(root, "workspace");
		if (workspace) targets.push({ parent: root, name: "workspace", directory: workspace, preserveDirectory: true });
		const home = await hold(root, "dsh-home");
		if (home) {
			const sessions = await hold(home, "sessions");
			if (sessions) {
				targets.push({ parent: home, name: "sessions", directory: sessions });
				removalParents.push({ parent: root, name: "dsh-home", directory: home });
			}
			const storages = await hold(home, "storages");
			const cache = storages && await hold(storages, "session_projcache");
			if (cache) {
				targets.push({ parent: storages, name: "session_projcache", directory: cache });
				removalParents.push({ parent: home, name: "storages", directory: storages });
			}
		}
		// Pin and validate every fixed target before the first chmod or deletion.
		// The reset controller closes and serializes this user's runtime before
		// entering the storage lease; descriptors keep traversal on that volume.
		// Removing sessions/cache also needs write+execute on their parents.
		// Repair only these pinned owned parent inodes, never unrelated home data.
		for (const { parent, name, directory } of removalParents) await prepareOwnedDirectory(directory, info.dev, owner, signal, parent, name);
		for (const { parent, name, directory } of targets) await prepareOwnedDirectories(directory, info.dev, owner, signal, parent, name);
		for (const { parent, name, directory, preserveDirectory } of targets) {
			let prepared = true;
			await retryNonemptyRemoval(async () => {
				signal?.throwIfAborted();
				await assertDirectoryEntry(parent, name, directory);
				// The initial full-tree validation already prepared every target.
				// Repeat preparation only after a concurrent ENOTEMPTY retry.
				if (!prepared) await prepareOwnedDirectories(directory, info.dev, owner, signal, parent, name);
				prepared = false;
				await removeOwnedDirectoryContents(directory, info.dev, owner, signal);
				signal?.throwIfAborted();
				await assertDirectoryEntry(parent, name, directory);
				if (!preserveDirectory) await rmdir(descriptorPath(parent, name));
				else if ((await readdir(descriptorPath(directory))).length) {
					throw Object.assign(new Error("Workspace was repopulated during reset"), { code: "ENOTEMPTY" });
				}
			}, { signal });
		}
		signal?.throwIfAborted();
	} finally { for (const directory of held.reverse()) await directory.close(); }
}

export async function removeConversationHistory(dataDir, userId, { signal, withStorage } = {}) {
	if (typeof dataDir !== "string" || !dataDir.trim() || !/^[1-9]\d*$/.test(String(userId)) || !Number.isSafeInteger(Number(userId))) throw unsafePath();
	signal?.throwIfAborted();
	if (withStorage !== undefined) {
		if (typeof withStorage !== "function") throw unsafePath();
		return withStorage(opaqueUserKey(userId), (leaseSignal) => removeConversationHistory(dataDir, userId, { signal: leaseSignal }), { signal });
	}
	const dataRoot = resolve(dataDir);
	const users = resolve(dataRoot, "users");
	const userRoot = resolve(users, opaqueUserKey(userId));
	const home = resolve(userRoot, "dsh-home");
	const storages = resolve(home, "storages");
	const workspace = resolve(userRoot, "workspace");
	const targets = [resolve(home, "sessions"), resolve(storages, "session_projcache"), workspace];
	if (!isWithin(userRoot, users) || targets.some((target) => !isWithin(target, userRoot))) throw unsafePath();
	for (const directory of [dataRoot, users, userRoot]) {
		signal?.throwIfAborted();
		if (!await verifiedDirectory(directory)) return;
	}
	const realUserRoot = await realpath(userRoot);
	let pinned;
	try {
		signal?.throwIfAborted();
		if (process.platform === "linux") {
			// Pin the mounted filesystem even if its broker connection is lost.
			// The descriptor also anchors deletion across mount namespace changes.
			pinned = await open(userRoot, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
			const info = await pinned.stat();
			const current = await lstat(userRoot);
			if (!info.isDirectory() || current.isSymbolicLink() || current.dev !== info.dev || current.ino !== info.ino) throw unsafePath();
			await verifiedDirectory(userRoot);
			await removePinnedLinuxHistory(pinned, signal);
			return;
		}
		const realHome = await verifiedDirectory(home, realUserRoot);
		const removable = [];
		if (realHome && await verifiedDirectory(targets[0], realUserRoot)) removable.push(targets[0]);
		const realStorages = realHome && await verifiedDirectory(storages, realUserRoot);
		if (realStorages && await verifiedDirectory(targets[1], realUserRoot)) removable.push(targets[1]);
		const realWorkspace = await verifiedDirectory(workspace, realUserRoot);
		// Validate every target before removing history or workspace contents.
		for (const target of removable) {
			signal?.throwIfAborted();
			if (!isWithin(resolve(target), userRoot)) throw unsafePath();
			await verifiedDirectory(target, realUserRoot);
			signal?.throwIfAborted();
			const anchored = pinned ? `/proc/self/fd/${pinned.fd}/${relative(userRoot, target)}` : target;
			await rm(anchored, { recursive: true, force: true });
		}
		if (realWorkspace) await removeVerifiedDirectoryContents(realWorkspace, realUserRoot, signal);
		signal?.throwIfAborted();
	} finally { await pinned?.close(); }
}
