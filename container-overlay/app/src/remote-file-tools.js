import { constants } from "node:fs";
import { open, mkdir, unlink } from "node:fs/promises";
import { createHash, randomBytes } from "node:crypto";

const MAX_FILE = 16 * 1024 * 1024;
const MAX_RESPONSE = 24 * 1024 * 1024;
const GATEWAY = "http://host.docker.internal:24082/process-file";
const DIR_FLAGS = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
const fail = (code) => Object.assign(new Error("文件处理未完成（" + code + "）；原文件保留。"), { code });
function live(signal) { if (signal?.aborted) throw fail("REQUEST_CANCELLED"); }
function components(path, workspaceRoot) {
	if (typeof path !== "string" || !path || path.length > 2048 || /[\\\x00-\x1f\x7f]/u.test(path)) throw fail("INVALID_FILE_PATH");
	if (path.startsWith(workspaceRoot + "/")) path = path.slice(workspaceRoot.length + 1);
	else if (path.startsWith("/")) throw fail("INVALID_FILE_PATH");
	const parts = path.split("/");
	if (parts.some((part) => !part || part === "." || part === ".." || Buffer.byteLength(part) > 255)) throw fail("INVALID_FILE_PATH");
	return parts;
}
const fdChild = (dir, name) => `/proc/self/fd/${dir.fd}/${name}`;
async function directory(absolute) {
	let dir = await open("/", DIR_FLAGS);
	try {
		for (const name of absolute.split("/").filter(Boolean)) {
			const child = await open(fdChild(dir, name), DIR_FLAGS); await dir.close(); dir = child;
		}
		return dir;
	} catch (error) { await dir.close(); throw error; }
}
async function parentDirectory(workspaceRoot, parts, create = false) {
	let dir = await directory(workspaceRoot);
	try {
		for (const name of parts.slice(0, -1)) {
			if (create) { try { await mkdir(fdChild(dir, name), { mode: 0o700 }); } catch (error) { if (error.code !== "EEXIST") throw error; } }
			const child = await open(fdChild(dir, name), DIR_FLAGS); await dir.close(); dir = child;
		}
		return dir;
	} catch (error) { await dir.close(); throw error; }
}
const MAX_GHIDRA_FILE = 200 * 1024 * 1024;
export async function readInput(filePath, { workspaceRoot = "/user/workspace", signal, maxBytes = MAX_FILE } = {}) {
	const limit = Number.isSafeInteger(maxBytes) && maxBytes >= 1 && maxBytes <= MAX_GHIDRA_FILE ? maxBytes : MAX_FILE;
	const parts = components(filePath, workspaceRoot); let dir, file;
	try {
		live(signal); dir = await parentDirectory(workspaceRoot, parts);
		file = await open(fdChild(dir, parts.at(-1)), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
		const info = await file.stat();
		if (!info.isFile() || info.size < 1 || info.size > limit) throw fail("INPUT_LIMIT");
		const chunks = []; let total = 0;
		for (;;) {
			live(signal); const buffer = Buffer.allocUnsafe(Math.min(1024 * 1024, limit - total + 1));
			const { bytesRead } = await file.read(buffer, 0, buffer.length, null);
			if (!bytesRead) break;
			total += bytesRead; if (total > limit) throw fail("INPUT_LIMIT"); chunks.push(buffer.subarray(0, bytesRead));
		}
		if (!total) throw fail("INPUT_LIMIT");
		return Buffer.concat(chunks, total);
	} finally { await Promise.allSettled([file?.close(), dir?.close()]); }
}
export async function writeOutput(filePath, bytes, { workspaceRoot = "/user/workspace", signal } = {}) {
	const parts = components(filePath, workspaceRoot); let dir, file, created = false;
	try {
		live(signal); dir = await parentDirectory(workspaceRoot, parts, true);
		file = await open(fdChild(dir, parts.at(-1)), constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600); created = true;
		await file.writeFile(bytes); live(signal);
		await file.close(); file = undefined;
		return workspaceRoot + "/" + parts.join("/");
	} catch (error) {
		if (created) { try { await unlink(fdChild(dir, parts.at(-1))); } catch {} }
		throw error;
	} finally { await Promise.allSettled([file?.close(), dir?.close()]); }
}
async function responseJson(response, signal) {
	const chunks = []; let size = 0;
	if (!response.body) throw fail("INVALID_TOOL_RESPONSE");
	for await (const chunk of response.body) { live(signal); size += chunk.length; if (size > MAX_RESPONSE) throw fail("OUTPUT_LIMIT"); chunks.push(chunk); }
	try { return JSON.parse(Buffer.concat(chunks, size)); } catch { throw fail("INVALID_TOOL_RESPONSE"); }
}
export function createRemoteFileExecution(operation, { fetchImpl = fetch, env = process.env, workspaceRoot = "/user/workspace" } = {}) {
	return async function execute(args, exec = {}) {
		const key = env.TELEGRAM_LLM_API_KEY;
		if (!/^[a-f0-9]{64}$/.test(key ?? "")) throw fail("FILE_GATEWAY_UNAVAILABLE");
		const controller = new AbortController();
		const abort = () => controller.abort();
		exec.signal?.addEventListener("abort", abort, { once: true });
		if (exec.signal?.aborted) abort();
		const timer = setTimeout(abort, 150000);
		try {
			const bytes = await readInput(args.file_path, { workspaceRoot, signal: controller.signal });
			const options = {};
			for (const name of { ocr: ["language", "psm"], pdf_render: ["page", "dpi"], image_resize: ["width", "height"] }[operation]) if (args[name] !== undefined) options[name] = args[name];
			const response = await fetchImpl(GATEWAY, { method: "POST", redirect: "error", headers: { "content-type": "application/json", authorization: "Bearer " + key }, signal: controller.signal,
				body: JSON.stringify({ operation, options, inputBase64: bytes.toString("base64"), inputSha256: createHash("sha256").update(bytes).digest("hex") }) });
			const result = await responseJson(response, controller.signal);
			if (!response.ok || result?.ok !== true) throw fail(/^[A-Z_]{1,64}$/.test(result?.code) ? result.code : "FILE_PROCESSING_FAILED");
			const expected = operation === "ocr" ? "result.txt" : "result.png";
			if (result.file !== expected || typeof result.outputBase64 !== "string" || result.outputBase64.length > Math.ceil(MAX_FILE / 3) * 4
				|| (result.outputBase64.length % 4 !== 0 || /[^A-Za-z0-9+/=]/.test(result.outputBase64))) throw fail("INVALID_TOOL_OUTPUT");
			const output = Buffer.from(result.outputBase64, "base64");
			if (output.toString("base64") !== result.outputBase64 || output.length > MAX_FILE || createHash("sha256").update(output).digest("hex") !== result.outputSha256) throw fail("OUTPUT_HASH_MISMATCH");
			const outputPath = args.output_path ?? ".processed/" + operation + "-" + randomBytes(8).toString("hex") + (operation === "ocr" ? ".txt" : ".png");
			const saved = await writeOutput(outputPath, output, { workspaceRoot, signal: controller.signal });
			return { output_path: saved, bytes: output.length };
		} catch (error) {
			if (controller.signal.aborted) throw fail("REQUEST_CANCELLED");
			if (/^[A-Z_]{1,64}$/.test(error?.code)) throw fail(error.code === "EEXIST" ? "OUTPUT_ALREADY_EXISTS" : error.code);
			throw fail("FILE_PROCESSING_FAILED");
		} finally { clearTimeout(timer); exec.signal?.removeEventListener("abort", abort); }
	};
}
export function registerRemoteFileTools(ctx, defineTool, dependencies = {}) {
	const common = { file_path: { type: "string", required: true, description: "当前用户工作目录中的输入文件路径，最多16 MiB。" }, output_path: { type: "string", description: "可选的工作目录输出路径；不覆盖已有文件，默认创建唯一文件。" } };
	const definitions = [
		["file_ocr", "ocr", "提取图片中的文字。处理中文/英文图片OCR时使用此工具，结果保存为UTF-8文本文件。单个输入最多16 MiB；每个用户最多同时运行2个文件处理任务。", { language: { type: "string", description: "chi_sim+eng（默认）、chi_sim或eng。" }, psm: { type: "number", description: "文字布局模式0–13，默认3。" } }],
		["file_pdf_render", "pdf_render", "将PDF指定的一页渲染成PNG图片。查看PDF页面或进行页面视觉检查时使用此工具；保持原PDF。单个输入最多16 MiB；每个用户最多同时运行2个文件处理任务。", { page: { type: "number", description: "页码，从1开始，默认1。" }, dpi: { type: "number", description: "36–150，默认120；最长边不超过4096像素。" } }],
		["file_image_resize", "image_resize", "将图片按最大宽高等比例缩小并保存为PNG，自动修正EXIF方向，保持原文件。缩小普通图片时使用此工具。单个输入最多16 MiB；每个用户最多同时运行2个文件处理任务。", { width: { type: "number", description: "最大宽度1–4096，默认2048。" }, height: { type: "number", description: "最大高度1–4096，默认2048。" } }],
	];
	for (const [name, operation, description, extra] of definitions) ctx.tools.register(defineTool({ name, description, parameters: { ...common, ...extra },
		output: { schema: { type: "object", additionalProperties: false, properties: { output_path: { type: "string", required: true }, bytes: { type: "number", required: true } } }, render: (_args, result) => [{ type: "text", text: JSON.stringify(result) }] },
		isConcurrencySafe: () => true, execute: createRemoteFileExecution(operation, dependencies) }));
}
