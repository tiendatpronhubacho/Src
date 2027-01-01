import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { constants, existsSync } from "node:fs";
import { mkdir, open, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fetchTelegramAttachment } from "./telegram-download.js";

const DEFAULT_PYTHON = "/opt/deepseeknb/stt/venv/bin/python";
const DEFAULT_WORKER = "/opt/deepseeknb/stt/worker.py";
const MAX_VOICE_BYTES = 15 * 1024 * 1024;
const MAX_VOICE_DURATION_S = 180;
const REQUEST_TIMEOUT_MS = 35_000;
const STARTUP_TIMEOUT_MS = 30_000;
const IDLE_TIMEOUT_MS = 15 * 60 * 1000;

export function createVoiceSttService({
	pythonPath = DEFAULT_PYTHON,
	workerPath = DEFAULT_WORKER,
	scratchDir = join(tmpdir(), "deepseeknb-stt"),
	requestTimeoutMs = REQUEST_TIMEOUT_MS,
	idleTimeoutMs = IDLE_TIMEOUT_MS,
	onError = () => {},
} = {}) {
	let child = null;
	let readyPromise = null;
	let buffer = "";
	let idleTimer = null;
	let closed = false;
	const pending = new Map();
	let queueTail = Promise.resolve();

	function available() {
		return !closed && existsSync(pythonPath) && existsSync(workerPath);
	}

	function resetIdle() {
		if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
		if (child && idleTimeoutMs > 0 && pending.size === 0) {
			idleTimer = setTimeout(() => {
				if (pending.size === 0) killWorker();
			}, idleTimeoutMs);
			idleTimer.unref?.();
		}
	}

	function failAll(reason) {
		const err = Object.assign(new Error(reason), { code: "STT_WORKER_FAILED" });
		for (const [id, item] of pending) {
			clearTimeout(item.timer);
			item.reject(err);
			pending.delete(id);
		}
	}

	function killWorker() {
		if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
		const proc = child;
		child = null;
		readyPromise = null;
		buffer = "";
		if (proc && !proc.killed) {
			try { proc.kill("SIGTERM"); } catch {}
		}
	}

	function ensureWorker() {
		if (closed) return Promise.reject(Object.assign(new Error("STT service closed"), { code: "STT_CLOSED" }));
		if (!available()) return Promise.reject(Object.assign(new Error("STT engine unavailable"), { code: "STT_UNAVAILABLE" }));
		if (readyPromise && child && !child.killed) return readyPromise;

		readyPromise = new Promise((resolveReady, rejectReady) => {
			let settled = false;
			const proc = spawn(pythonPath, [workerPath], {
				stdio: ["pipe", "pipe", "pipe"],
				env: {
					PATH: process.env.PATH || "/usr/bin:/bin",
					HOME: "/tmp",
					STT_MODEL_DIR: "/opt/deepseeknb/stt/models",
					STT_MODEL_NAME: "small",
					STT_CPU_THREADS: "8",
				},
			});
			child = proc;
			buffer = "";
			const startTimer = setTimeout(() => {
				if (!settled) {
					settled = true;
					killWorker();
					rejectReady(Object.assign(new Error("STT worker startup timed out"), { code: "STT_STARTUP_TIMEOUT" }));
				}
			}, STARTUP_TIMEOUT_MS);
			startTimer.unref?.();

			proc.stdout.setEncoding("utf8");
			proc.stdout.on("data", (chunk) => {
				buffer += chunk;
				let idx;
				while ((idx = buffer.indexOf("\n")) !== -1) {
					const line = buffer.slice(0, idx).trim();
					buffer = buffer.slice(idx + 1);
					if (!line) continue;
					let msg;
					try { msg = JSON.parse(line); } catch { continue; }
					if (msg.ready === true && !settled) {
						settled = true;
						clearTimeout(startTimer);
						resolveReady(proc);
						resetIdle();
						continue;
					}
					const entry = msg.id ? pending.get(msg.id) : null;
					if (entry) {
						pending.delete(msg.id);
						clearTimeout(entry.timer);
						resetIdle();
						if (msg.ok) entry.resolve(msg);
						else entry.reject(Object.assign(new Error(msg.error || "STT failed"), { code: "STT_TRANSCRIBE_FAILED" }));
					}
				}
			});
			proc.on("error", (err) => {
				clearTimeout(startTimer);
				if (!settled) { settled = true; rejectReady(err); }
				if (child === proc) { child = null; readyPromise = null; }
				failAll("STT worker process error");
				onError(err);
			});
			proc.on("exit", () => {
				clearTimeout(startTimer);
				if (!settled) {
					settled = true;
					rejectReady(Object.assign(new Error("STT worker exited before ready"), { code: "STT_EXITED" }));
				}
				if (child === proc) { child = null; readyPromise = null; }
				failAll("STT worker exited");
			});
		});
		return readyPromise;
	}

	function transcribeFile(filePath, { signal } = {}) {
		const task = queueTail.then(async () => {
			signal?.throwIfAborted();
			const proc = await ensureWorker();
			signal?.throwIfAborted();
			if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
			const id = randomUUID();
			return new Promise((resolveTask, rejectTask) => {
				const onAbort = () => {
					pending.delete(id);
					clearTimeout(timer);
					resetIdle();
					rejectTask(new DOMException("STT cancelled", "AbortError"));
				};
				const timer = setTimeout(() => {
					pending.delete(id);
					signal?.removeEventListener("abort", onAbort);
					killWorker();
					rejectTask(Object.assign(new Error("STT transcription timed out"), { code: "STT_TIMEOUT" }));
				}, requestTimeoutMs);
				timer.unref?.();
				signal?.addEventListener("abort", onAbort, { once: true });
				pending.set(id, {
					timer,
					resolve: (val) => { signal?.removeEventListener("abort", onAbort); resolveTask(val); },
					reject: (err) => { signal?.removeEventListener("abort", onAbort); rejectTask(err); },
				});
				try {
					proc.stdin.write(JSON.stringify({ id, path: filePath }) + "\n");
				} catch (err) {
					pending.delete(id);
					clearTimeout(timer);
					signal?.removeEventListener("abort", onAbort);
					rejectTask(err);
				}
			});
		});
		queueTail = task.catch(() => {});
		return task;
	}

	/** Download a Telegram voice/audio message safely (supports both Local Bot API and HTTPS) and transcribe it. */
	async function transcribeTelegramAudio(ctx, { localFileRoot, signal } = {}) {
		const media = ctx.message?.voice || ctx.message?.audio;
		if (!media?.file_id) throw Object.assign(new Error("No audio media"), { code: "NO_AUDIO" });
		if (Number(media.duration) > MAX_VOICE_DURATION_S) {
			throw Object.assign(new Error("Voice too long"), { code: "VOICE_TOO_LONG" });
		}
		if (Number(media.file_size) > MAX_VOICE_BYTES) {
			throw Object.assign(new Error("Voice too large"), { code: "VOICE_TOO_LARGE" });
		}

		await mkdir(scratchDir, { recursive: true, mode: 0o700 });
		const ext = ctx.message?.voice ? ".ogg" : ".audio";
		const tempFile = join(scratchDir, `voice-${randomUUID()}${ext}`);
		try {
			const fileInfo = await ctx.telegram.getFile(media.file_id);
			signal?.throwIfAborted();
			let buf;
			if (localFileRoot && typeof fileInfo?.file_path === "string" && fileInfo.file_path.startsWith(resolve(localFileRoot) + "/")) {
				// Read directly from local Telegram Bot API storage (same confinement pattern as telegram-artifacts.js)
				const cleanPath = resolve(fileInfo.file_path);
				if (!cleanPath.startsWith(resolve(localFileRoot) + "/")) {
					throw Object.assign(new Error("Invalid local audio path"), { code: "INVALID_AUDIO_PATH" });
				}
				const handle = await open(cleanPath, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
				try {
					const st = await handle.stat();
					if (!st.isFile() || st.size > MAX_VOICE_BYTES) throw Object.assign(new Error("Audio size limit"), { code: "VOICE_TOO_LARGE" });
					buf = await handle.readFile();
				} finally { await handle.close(); }
			} else {
				const link = await ctx.telegram.getFileLink(media.file_id);
				const resp = await fetchTelegramAttachment(link.href || String(link), { signal });
				if (!resp.ok) throw Object.assign(new Error("Audio download failed"), { code: "AUDIO_DOWNLOAD_FAILED" });
				const chunks = [];
				let total = 0;
				for await (const chunk of resp.body) {
					signal?.throwIfAborted();
					total += chunk.byteLength;
					if (total > MAX_VOICE_BYTES) throw Object.assign(new Error("Audio size limit"), { code: "VOICE_TOO_LARGE" });
					chunks.push(Buffer.from(chunk));
				}
				buf = Buffer.concat(chunks);
			}
			await writeFile(tempFile, buf, { mode: 0o600 });
			return await transcribeFile(tempFile, { signal });
		} finally {
			await unlink(tempFile).catch(() => {});
		}
	}

	async function close() {
		closed = true;
		failAll("STT service shutting down");
		killWorker();
	}

	return Object.freeze({ available, transcribeFile, transcribeTelegramAudio, close, MAX_VOICE_BYTES, MAX_VOICE_DURATION_S });
}
