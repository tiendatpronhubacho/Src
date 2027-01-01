import { closeSync, fsyncSync, lstatSync, mkdirSync, openSync, readdirSync, rmdirSync } from "node:fs";
import { dirname, join } from "node:path";

function checkPrivateDirectory(directory) {
	const stat = lstatSync(directory);
	if (!stat.isDirectory() || (process.platform !== "win32" && (stat.uid !== process.geteuid() || (stat.mode & 0o077)))) {
		throw Object.assign(new Error("Unsafe conversation reset journal"), { code: "CONVERSATION_HISTORY_UNSAFE_PATH" });
	}
}

function syncDirectory(directory) {
	if (process.platform === "win32") return;
	const fd = openSync(directory, "r");
	try { fsyncSync(fd); } finally { closeSync(fd); }
}

// The bot owns this directory outside every runtime mount. Each empty child
// records one user's confirmed, unfinished reset and contains no chat data.
export function createConversationResetJournal(directory, userKey) {
	const pending = new Set();
	const validKey = /^[0-9a-f]{24}$/;
	function keyOf(userId) {
		const key = userKey(userId);
		if (typeof key !== "string" || !validKey.test(key)) throw new TypeError("Invalid reset journal key");
		return key;
	}
	let exists = true;
	try { checkPrivateDirectory(directory); }
	catch (error) { if (error.code !== "ENOENT") throw error; exists = false; }
	if (exists) {
		for (const key of readdirSync(directory)) {
			if (!validKey.test(key)) throw new Error("Invalid entry in conversation reset journal");
			checkPrivateDirectory(join(directory, key));
			pending.add(key);
		}
	}
	return {
		has(userId) { return pending.size > 0 && pending.has(keyOf(userId)); },
		mark(userId) {
			const key = keyOf(userId);
			mkdirSync(directory, { recursive: true, mode: 0o700 });
			checkPrivateDirectory(directory);
			syncDirectory(dirname(directory));
			const marker = join(directory, key);
			try { mkdirSync(marker, { mode: 0o700 }); }
			catch (error) { if (error.code !== "EEXIST") throw error; checkPrivateDirectory(marker); }
			syncDirectory(directory);
			pending.add(key);
		},
		complete(userId) {
			const key = keyOf(userId);
			checkPrivateDirectory(directory);
			rmdirSync(join(directory, key));
			syncDirectory(directory);
			pending.delete(key);
		},
	};
}
