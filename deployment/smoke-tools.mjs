// Run inside the real restricted tools container. Only booleans/counts are printed.
import { spawn } from "node:child_process";
import { mkdtemp, writeFile, readFile, rm, access, open } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { createRequire } from "node:module";
import { connect } from "node:net";

const appRoot = resolve(process.env.TOOLS_APP_ROOT ?? "/app");
const workspace = resolve(process.env.SMOKE_WORKSPACE ?? "/user/workspace");
const require = createRequire(join(appRoot, "package.json"));
const results = {};
let scratch;
const record = (key, value) => { results[key] = value === true || value === false ? value : Number(value) || 0; process.stdout.write(JSON.stringify({ [key]: results[key] }) + "\n"); };
async function check(key, operation) { try { record(key, await operation() === true); } catch { record(key, false); } }
async function exists(path) { try { await access(path); return true; } catch { return false; } }
function command(program, args, { timeoutMs = 30_000, env } = {}) {
	return new Promise((resolveCommand) => {
		let child;
		const chunks = [];
		let total = 0;
		let completed = false;
		const finish = (ok) => { if (completed) return; completed = true; clearTimeout(timer); resolveCommand({ ok, output: Buffer.concat(chunks, total).toString("utf8") }); };
		const timer = setTimeout(() => { child?.kill("SIGKILL"); finish(false); }, timeoutMs);
		try { child = spawn(program, args, { cwd: workspace, env: env ?? process.env, stdio: ["ignore", "pipe", "ignore"] }); }
		catch { finish(false); return; }
		child.stdout.on("data", (chunk) => { if (total + chunk.length <= 1_048_576) { chunks.push(chunk); total += chunk.length; } else { child.kill("SIGKILL"); finish(false); } });
		child.once("error", () => finish(false));
		child.once("close", (code) => finish(code === 0));
	});
}
async function imageHeader(path, header) { const file = await open(path, "r"); try { const buffer = Buffer.alloc(header.length); const { bytesRead } = await file.read(buffer, 0, buffer.length, 0); return bytesRead === header.length && buffer.equals(header); } finally { await file.close(); } }
async function cannotConnect(host, port) {
	return new Promise((resolveConnection) => {
		let settled = false;
		const socket = connect({ host, port });
		const timer = setTimeout(() => finish(true), 1500);
		const finish = (blocked) => { if (settled) return; settled = true; clearTimeout(timer); socket.destroy(); resolveConnection(blocked); };
		socket.once("connect", () => finish(false)); socket.once("error", () => finish(true));
	});
}

await check("linuxRuntime", async () => process.platform === "linux");
await check("unprivilegedRuntime", async () => typeof process.getuid === "function" && process.getuid() !== 0);
await check("scopedCredentialOnly", async () => !process.env.TELEGRAM_BOT_TOKEN && !process.env.TELEGRAM_SYSTEM_PROMPT_FILE && !process.env.DEEPSEEK_API_KEY && !process.env.SSH_AUTH_SOCK && (!process.env.TELEGRAM_LLM_API_KEY || /^[a-f0-9]{64}$/.test(process.env.TELEGRAM_LLM_API_KEY)));
await check("hostSecretsNotMounted", async () => !(await Promise.all(["/etc/deepseeknb/bot.env", "/var/lib/deepseeknb", "/root/.ssh", "/var/run/docker.sock", "/run/docker.sock"].map(exists))).some(Boolean));
await check("rootFilesystemReadOnly", async () => {
	const mountInfo = await readFile("/proc/self/mountinfo", "utf8");
	const root = mountInfo.split("\n").map((line) => line.split(" ")).find((fields) => fields[4] === "/");
	return root?.[5]?.split(",").includes("ro") === true;
});
await check("applicationReadOnly", async () => {
	const path = join(appRoot, ".smoke-write-check-" + Date.now());
	try { await writeFile(path, "probe", { flag: "wx" }); await rm(path); return false; } catch (error) { return ["EROFS", "EACCES", "EPERM"].includes(error?.code); }
});
await check("workspaceWritable", async () => { scratch = await mkdtemp(join(workspace, ".tools-smoke-")); await writeFile(join(scratch, "node.txt"), "probe", { flag: "wx" }); return await readFile(join(scratch, "node.txt"), "utf8") === "probe"; });

if (scratch) {
	await check("bashReadWrite", async () => (await command("/bin/bash", ["-c", 'printf smoke > "$1/bash.txt"; test "$(cat "$1/bash.txt")" = smoke', "smoke", scratch])).ok);
	await check("pythonAndOfficeCreation", async () => (await command("/opt/python/bin/python", ["-c", `from pathlib import Path
import sys
from docx import Document
from docx.shared import Pt
from openpyxl import Workbook
p=Path(sys.argv[1]); (p/'python.txt').write_text('probe'); assert (p/'python.txt').read_text() == 'probe'
d=Document(); d.styles['Normal'].font.name='Liberation Sans'; d.styles['Normal'].font.size=Pt(12); d.add_paragraph('Smoke probe'); d.save(p/'probe.docx')
w=Workbook(); s=w.active; s.title='Probe'; s['A1']=1; s['A2']=2; s['A3']='=SUM(A1:A2)'; w.save(p/'probe.xlsx')`, scratch])).ok);
	await check("publicCurl", async () => (await command("/usr/bin/curl", ["--silent", "--fail", "--location", "--max-time", "15", "--output", "/dev/null", "https://example.com"], { timeoutMs: 18_000 })).ok);
	await check("publicSearch", async () => {
		const { PublicHtmlSearchProvider } = await import(pathToFileURL(join(appRoot, "src", "telegram-public-web-search.js")));
		const response = await new PublicHtmlSearchProvider().search({ query: "Python official documentation", maxResults: 3 }, AbortSignal.timeout(30_000));
		record("publicSearchSources", response.sources.length);
		return response.sources.length > 0 && response.sources.every((source) => source.url.startsWith("https://") || source.url.startsWith("http://"));
	});
	let browser;
	await check("browserNavigationAndScreenshot", async () => {
		const playwright = await import(pathToFileURL(require.resolve("playwright")));
		const chromium = playwright.chromium ?? playwright.default?.chromium;
		if (typeof chromium?.launch !== "function") throw new Error("Chromium runtime is unavailable");
		browser = await chromium.launch({ executablePath: "/usr/bin/chromium", headless: true, chromiumSandbox: false, args: ["--disable-dev-shm-usage"] });
		const context = await browser.newContext();
		const page = await context.newPage();
		const response = await page.goto("https://example.com", { waitUntil: "domcontentloaded", timeout: 30_000 });
		const screenshot = await page.screenshot({ path: join(scratch, "browser.png"), timeout: 15_000 });
		record("browserScreenshotBytes", screenshot.length);
		const pdf = await page.pdf({ path: join(scratch, "browser.pdf"), format: "A4" });
		record("browserPdfBytes", pdf.length);
		return response?.ok() === true && screenshot.length > 100 && pdf.subarray(0, 5).toString() === "%PDF-" && (await page.title()).includes("Example");
	});
	await browser?.close().catch(() => {});
	await check("ocrAvailable", async () => (await command("/usr/bin/tesseract", ["--version"])).ok);
	await check("ocrActualImage", async () => {
		const path = join(scratch, "ocr.png");
		const image = await command("/opt/python/bin/python", ["-c", `from pathlib import Path
import sys
from PIL import Image, ImageDraw, ImageFont
fonts=[Path('/usr/share/fonts/truetype')/folder/'LiberationSans-Regular.ttf' for folder in ('liberation', 'liberation2')]
font=ImageFont.truetype(str(next(path for path in fonts if path.is_file())), 64)
image=Image.new('RGB', (900, 160), 'white')
ImageDraw.Draw(image).text((40, 40), 'Example Domain', font=font, fill='black')
image.save(sys.argv[1], format='PNG', dpi=(300, 300))`, path]);
		if (!image.ok || !await imageHeader(path, Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return false;
		const result = await command("/usr/bin/tesseract", [path, "stdout", "--psm", "6"]);
		return result.ok && /example\s+domain/i.test(result.output);
	});
	await check("ffmpegActualImage", async () => {
		const path = join(scratch, "ffmpeg.png");
		const result = await command("/usr/bin/ffmpeg", ["-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "color=c=white:s=64x64:r=1", "-frames:v", "1", "-threads", "1", path]);
		return result.ok && await imageHeader(path, Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
	});
	await check("nmapAvailable", async () => (await command("/usr/bin/nmap", ["--version"])).ok);
	await check("pdfUtilitiesAvailable", async () => (await command("/usr/bin/pdftotext", ["-v"])).ok);
	await check("mediaDownloaderAvailable", async () => (await command("/opt/python/bin/yt-dlp", ["--version"])).ok);

	// The exact bundled Kit is tested in a child. Captured diagnostics are never printed.
	const officeKeys = ["officeKitAvailable", "officeKitDocumentPdf", "officeKitRecalculation", "officeKitSpreadsheetPdf"];
	const officeProbe = `import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { join } from 'node:path';
import { open } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
const folder=process.argv[1], app=process.argv[2];
const require=createRequire(join(app,'package.json'));
const out={officeKitAvailable:false,officeKitDocumentPdf:false,officeKitRecalculation:false,officeKitSpreadsheetPdf:false};
let converter;
const validPdf=async path=>{const fd=await open(path,'r');try{const b=Buffer.alloc(5);await fd.read(b,0,5,0);return b.toString()==='%PDF-';}finally{await fd.close();}};
try { const kit=await import(pathToFileURL(require.resolve('@deepseek-ai/libreoffice-kit'))); const runtime=await kit.discoverRuntime(); out.officeKitAvailable=runtime.backend==='wasm'||runtime.backend==='native';console.log(JSON.stringify(out));
converter=await kit.createConverter({timeoutMs:45000,maxInputBytes:1048576,maxOutputBytes:10485760,fontDirectories:['/usr/share/fonts/truetype/liberation','/usr/share/fonts/truetype/liberation2'],fontMetadataCacheDirectory:join(folder,'font-cache'),maxLoadedFontBytes:33554432,maxFontFiles:1000});
try{await converter.render({inputPath:join(folder,'probe.docx'),outputPath:join(folder,'kit-doc.pdf')});out.officeKitDocumentPdf=await validPdf(join(folder,'kit-doc.pdf'));}catch{}console.log(JSON.stringify(out));
try{await converter.recalculate({inputPath:join(folder,'probe.xlsx'),outputPath:join(folder,'recalculated.xlsx')});const result=spawnSync('/opt/python/bin/python',['-c',"from openpyxl import load_workbook; import sys; assert load_workbook(sys.argv[1],data_only=True).active['A3'].value == 3",join(folder,'recalculated.xlsx')],{stdio:'ignore',timeout:15000});out.officeKitRecalculation=result.status===0;}catch{}console.log(JSON.stringify(out));
try{await converter.render({inputPath:join(folder,'probe.xlsx'),outputPath:join(folder,'kit-sheet.pdf')});out.officeKitSpreadsheetPdf=await validPdf(join(folder,'kit-sheet.pdf'));}catch{}console.log(JSON.stringify(out));
}catch{}finally{await converter?.dispose().catch(()=>{});}
console.log(JSON.stringify(out));`;
	const office = await command(process.execPath, ["--input-type=module", "-e", officeProbe, scratch, appRoot], { timeoutMs: 155_000 });
	const officeResult = {};
	for (const line of office.output.trim().split("\n")) { try { const entry = JSON.parse(line); for (const key of officeKeys) if (typeof entry[key] === "boolean") officeResult[key] = entry[key]; } catch {} }
	for (const key of officeKeys) record(key, officeResult[key] === true);
}

await check("hostManagementBlocked", () => cannotConnect("host.docker.internal", 22));
await check("privateNetworkBlocked", () => cannotConnect("10.0.0.1", 80));
await check("metadataBlocked", () => cannotConnect("169.254.169.254", 80));
if (scratch) await rm(scratch, { recursive: true, force: true }).catch(() => {});
const checks = Object.values(results).filter((value) => typeof value === "boolean");
record("passedChecks", checks.filter(Boolean).length);
record("failedChecks", checks.filter((value) => !value).length);
process.exitCode = checks.every(Boolean) ? 0 : 1;
