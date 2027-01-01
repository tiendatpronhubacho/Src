// Restricted-container diagnostics. Never prints credentials, URLs, IPs or paths.
import { spawn, spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, statfs } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const write = (entry) => process.stdout.write(JSON.stringify(entry) + "\n");
function redact(value) {
	return String(value ?? "")
		.replace(/https?:\/\/[^\s'"<>]+/gi, "[url]")
		.replace(/(?:Bearer\s+)?[A-Za-z0-9_-]{30,}/g, "[redacted]")
		.replace(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g, "[ip]")
		.replace(/\b(?:[a-f0-9]{1,4}:){2,}[a-f0-9:]*\b/gi, "[ip]")
		.replace(/(?:[A-Za-z]:[\\/]|\/)[^\s'"(),;<>]*/g, "[path]")
		.replace(/[\r\n\t\x00-\x1f\x7f]+/g, " ")
		.slice(0, 220);
}
function category(error) {
	const message = String(error?.message ?? error ?? "");
	if (/crashpad/i.test(message)) return "browser-crashpad";
	if (/certificate|ERR_CERT/i.test(message)) return "certificate";
	if (/ENOMEM|out of memory|memory access out|allocation failed|WebAssembly.*memory/i.test(message)) return "memory";
	if (/permission denied|EACCES|EPERM/i.test(message)) return "permission";
	if (/EROFS|read.only/i.test(message)) return "readonly-filesystem";
	if (/ENOSPC|no space/i.test(message)) return "disk-space";
	if (/ENOENT|cannot find|not found|No such file/i.test(message)) return "missing-file";
	if (/timeout|timed out/i.test(message)) return "timeout";
	if (/EAGAIN|pthread_create|Resource temporarily unavailable/i.test(message)) return "process-limit";
	if (/SIGTRAP|SIGSEGV|Target.*closed|browser.*closed/i.test(message)) return "browser-exited";
	if (/unsupported|unavailable/i.test(message)) return "unsupported-runtime";
	return "operation-failed";
}
function errorEntry(stage, error) {
	return { stage, ok: false, category: category(error), detail: redact(error?.message ?? error), ...(error?.cause ? { cause: redact(error.cause.message ?? error.cause) } : {}) };
}
async function probe(stage, operation) {
	const started = performance.now();
	try { const extra = await operation(); write({ stage, ok: true, elapsedMs: Math.round(performance.now() - started), ...(extra && typeof extra === "object" ? extra : {}) }); return true; }
	catch (error) { write({ ...errorEntry(stage, error), elapsedMs: Math.round(performance.now() - started) }); return false; }
}
async function officeChild(folder, appRoot) {
	const require = createRequire(join(appRoot, "package.json"));
	let kit, converter;
	if (!await probe("office-import", async () => { kit = await import(pathToFileURL(require.resolve("@deepseek-ai/libreoffice-kit"))); })) return;
	if (!await probe("office-discover", async () => { const runtime = await kit.discoverRuntime(); return { wasm: runtime.backend === "wasm", native: runtime.backend === "native" }; })) return;
	if (!await probe("office-converter", async () => {
		converter = await kit.createConverter({ timeoutMs: 45_000, maxInputBytes: 1_048_576, maxOutputBytes: 10_485_760, fontDirectories: ["/usr/share/fonts/truetype/liberation", "/usr/share/fonts/truetype/liberation2"], fontMetadataCacheDirectory: join(folder, "font-cache"), maxLoadedFontBytes: 33_554_432, maxFontFiles: 1000 });
	})) return;
	try {
		await probe("office-docx-render", async () => { await converter.render({ inputPath: join(folder, "probe.docx"), outputPath: join(folder, "doc.pdf") }); const output = await readFile(join(folder, "doc.pdf")); if (output.subarray(0, 5).toString() !== "%PDF-") throw Error("Invalid PDF header"); return { bytes: output.length }; });
		await probe("office-xlsx-recalculate", async () => { await converter.recalculate({ inputPath: join(folder, "probe.xlsx"), outputPath: join(folder, "recalculated.xlsx") }); const test = spawnSync("/opt/python/bin/python", ["-c", "from openpyxl import load_workbook; import sys; assert load_workbook(sys.argv[1],data_only=True).active['A3'].value == 3", join(folder, "recalculated.xlsx")], { stdio: "ignore", timeout: 15_000 }); if (test.status !== 0) throw Error("Recalculated workbook value mismatch"); });
		await probe("office-xlsx-render", async () => { await converter.render({ inputPath: join(folder, "probe.xlsx"), outputPath: join(folder, "sheet.pdf") }); const output = await readFile(join(folder, "sheet.pdf")); if (output.subarray(0, 5).toString() !== "%PDF-") throw Error("Invalid PDF header"); return { bytes: output.length }; });
	} finally { await probe("office-dispose", () => converter.dispose()); }
}

if (process.argv[2] === "--office-child") {
	await officeChild(process.argv[3], process.argv[4]);
} else {
	const appRoot = resolve(process.env.TOOLS_APP_ROOT ?? "/app");
	const workspace = resolve(process.env.SMOKE_WORKSPACE ?? "/user/workspace");
	const require = createRequire(join(appRoot, "package.json"));
	let scratch, browser;
	try {
		scratch = await mkdtemp(join(workspace, ".tools-debug-"));
		write({ stage: "runtime", ok: true, linux: process.platform === "linux", unprivileged: process.getuid?.() !== 0, nodeMajor: Number(process.versions.node.split(".")[0]) });
		for (const [stage, path] of [["memory-limit", "/sys/fs/cgroup/memory.max"], ["pids-limit", "/sys/fs/cgroup/pids.max"]]) await probe(stage, async () => { const content = (await readFile(path, "utf8")).trim(); return { limit: /^\d+$/.test(content) ? Number(content) : 0 }; });
		for (const [stage, path] of [["tmp-capacity", "/tmp"], ["shm-capacity", "/dev/shm"]]) await probe(stage, async () => { const result = await statfs(path); return { totalBytes: result.blocks * result.bsize, availableBytes: result.bavail * result.bsize }; });
		let chromium;
		await probe("browser-import", async () => { const playwright = await import(pathToFileURL(require.resolve("playwright"))); chromium = playwright.chromium ?? playwright.default?.chromium; if (typeof chromium?.launch !== "function") throw new Error("Chromium runtime is unavailable"); });
		let launched = chromium && await probe("browser-launch", async () => { browser = await chromium.launch({ executablePath: "/usr/bin/chromium", headless: true, chromiumSandbox: false, args: ["--disable-dev-shm-usage"], timeout: 30_000 }); });
		if (chromium && !launched) {
			await mkdir(join(scratch, "xdg-config"), { recursive: true });
			await mkdir(join(scratch, "xdg-cache"), { recursive: true });
			launched = await probe("browser-launch-writable-cache", async () => { browser = await chromium.launch({ executablePath: "/usr/bin/chromium", headless: true, chromiumSandbox: false, args: ["--disable-dev-shm-usage", "--disable-crash-reporter", "--disable-breakpad"], env: { ...process.env, XDG_CONFIG_HOME: join(scratch, "xdg-config"), XDG_CACHE_HOME: join(scratch, "xdg-cache") }, timeout: 30_000 }); });
		}
		if (launched) {
			let context, page;
			const ready = await probe("browser-context", async () => { context = await browser.newContext(); page = await context.newPage(); });
			if (ready) {
				await probe("browser-navigation", async () => { const response = await page.goto("https://example.com", { waitUntil: "domcontentloaded", timeout: 30_000 }); return { responseOk: response?.ok() === true }; });
				await probe("browser-screenshot", async () => ({ bytes: (await page.screenshot({ path: join(scratch, "browser.png"), timeout: 15_000 })).length }));
				await probe("browser-pdf", async () => ({ bytes: (await page.pdf({ path: join(scratch, "browser.pdf"), format: "A4", timeout: 15_000 })).length }));
			}
			await probe("browser-close", () => browser.close()); browser = undefined;
		}
		const files = spawnSync("/opt/python/bin/python", ["-c", "from pathlib import Path; from docx import Document; from openpyxl import Workbook; import sys; p=Path(sys.argv[1]); d=Document(); d.styles['Normal'].font.name='Liberation Sans'; d.add_paragraph('Smoke probe'); d.save(p/'probe.docx'); w=Workbook(); s=w.active; s['A1']=1; s['A2']=2; s['A3']='=SUM(A1:A2)'; w.save(p/'probe.xlsx')", scratch], { stdio: "ignore", timeout: 30_000 });
		write({ stage: "office-inputs", ok: files.status === 0 });
		if (files.status === 0) await new Promise((finish) => {
			const child = spawn(process.execPath, [fileURLToPath(import.meta.url), "--office-child", scratch, appRoot], { cwd: workspace, stdio: ["ignore", "pipe", "pipe"] });
			let buffer = "", stderr = "", done = false, timedOut = false;
			const timer = setTimeout(() => { timedOut = true; child.kill("SIGKILL"); }, 155_000);
			child.stdout.on("data", (chunk) => { buffer += chunk.toString(); let newline; while ((newline = buffer.indexOf("\n")) !== -1) { const line = buffer.slice(0, newline); buffer = buffer.slice(newline + 1); try { const entry = JSON.parse(line); if (/^office-[a-z-]+$/.test(entry.stage) && typeof entry.ok === "boolean") { if (entry.detail) entry.detail = redact(entry.detail); if (entry.cause) entry.cause = redact(entry.cause); write(entry); } } catch {} } if (buffer.length > 10_000) buffer = ""; });
			child.stderr.on("data", (chunk) => { if (stderr.length < 4096) stderr += chunk.toString(); });
			const complete = (entry) => { if (done) return; done = true; clearTimeout(timer); write(entry); finish(); };
			child.once("error", (error) => complete(errorEntry("office-child", error)));
			child.once("close", (code, signal) => complete({ stage: "office-child", ok: code === 0, timedOut, exitCode: Number.isInteger(code) ? code : -1, signal: ["SIGKILL", "SIGSEGV", "SIGABRT", "SIGTRAP"].includes(signal) ? signal : "", ...(stderr ? { detail: redact(stderr) } : {}) }));
		});
		await probe("memory-events", async () => { const content = await readFile("/sys/fs/cgroup/memory.events", "utf8"); const counts = Object.fromEntries(content.trim().split("\n").map((line) => line.split(/\s+/))); return { oom: Number(counts.oom) || 0, oomKilled: Number(counts.oom_kill) || 0, limitReached: Number(counts.max) || 0 }; });
	} catch (error) { write(errorEntry("diagnostic", error)); process.exitCode = 1; }
	finally { await browser?.close().catch(() => {}); if (scratch) await rm(scratch, { recursive: true, force: true }).catch(() => {}); }
}
