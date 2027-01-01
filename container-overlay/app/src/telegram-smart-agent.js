import { randomBytes } from "node:crypto";
import { lookup as dnsLookup } from "node:dns/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { isIP } from "node:net";
import { mkdir, readdir, readFile, realpath, rename, stat, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from "node:path";
import { defineTool } from "@deepseek-ai/dsh-tools";
import { isHighConfidenceSelfBanTarget, parseObfuscatedIpv4 } from "./self-target-guard.js";
import { isGovTarget } from "./target-prohibited.js";
import { PublicHtmlSearchProvider } from "./telegram-public-web-search.js";

const execFileAsync = promisify(execFile);

export const name = "telegram-smart-agent";
export const inject = ["agents", "tools", "systemPrompt"];

export const MAX_CONCURRENT_SUBAGENTS = 2;
const WORKSPACE_ROOT = "/user/workspace";
const DSH_HOME_FALLBACK = "/user/dsh-home";
const SPILL_DIR = "/tmp/dsh-tool-out";
const SPILL_MAX_FILES = 40;
const SPILL_THRESHOLD_CHARS = 14000;
const SPILL_HEAD_CHARS = 5500;
const SPILL_TAIL_CHARS = 3500;
const MEMORY_MAX_ITEMS = 30;
const MEMORY_MAX_ITEM_CHARS = 220;
const MEMORY_INJECT_MAX_CHARS = 1100;
const VERBOSE_OUTPUT_TOOLS = new Set([
	"bash", "shell", "exec_command", "run_shell_command",
	"web_fetch", "grep", "glob",
	"mcp__playwright-mcp__browser_snapshot",
]);
const SUBAGENT_TOOLS = new Set(["subagent", "subagent_fork"]);
const CHROME_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

function getWorkspaceRoot(config) {
	return resolve(config?.workspaceRoot || process.env.DEEPSEEKNB_WORKSPACE_ROOT || WORKSPACE_ROOT);
}

function getMemoryFile(config) {
	const dshHome = config?.dshHome || process.env.DSH_HOME || DSH_HOME_FALLBACK;
	return join(resolve(dshHome), "long-term-memory.json");
}

function isWithinDir(targetPath, rootPath) {
	const rel = relative(rootPath, targetPath);
	return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

async function resolveWorkspacePath(rawPath, workspaceRoot, { mustExist = true } = {}) {
	if (typeof rawPath !== "string" || !rawPath.trim()) {
		throw Object.assign(new Error("文件路径不能为空。"), { code: "INVALID_PATH" });
	}
	const rootReal = await realpath(workspaceRoot).catch(() => workspaceRoot);
	const candidate = isAbsolute(rawPath.trim()) ? resolve(rawPath.trim()) : resolve(rootReal, rawPath.trim());
	if (!isWithinDir(candidate, rootReal)) {
		throw Object.assign(new Error("路径越界：仅允许操作工作目录 /user/workspace 内的文件。"), { code: "PATH_OUTSIDE_WORKSPACE" });
	}
	if (mustExist) {
		const real = await realpath(candidate);
		if (!isWithinDir(real, rootReal)) {
			throw Object.assign(new Error("符号链接越界：不允许访问工作目录之外的文件。"), { code: "PATH_OUTSIDE_WORKSPACE" });
		}
		return { real, rootReal };
	}
	const parentReal = await realpath(dirname(candidate)).catch(() => dirname(candidate));
	if (!isWithinDir(parentReal, rootReal)) {
		throw Object.assign(new Error("输出目录越界：仅允许输出到 /user/workspace 内。"), { code: "PATH_OUTSIDE_WORKSPACE" });
	}
	return { real: join(parentReal, basename(candidate)), rootReal };
}

// =============================================================================
// 1. P0: Smart Fuzzy `edit` Normalization & Closest-Context Failure Hint
// =============================================================================
export function resolveSmartEditReplacement(fileContent, oldString, newString, replaceAll = false) {
	if (typeof fileContent !== "string" || typeof oldString !== "string" || !oldString) return null;
	if (typeof newString !== "string") return null;
	// Already exact verbatim match -> no rewriting needed
	if (fileContent.includes(oldString)) return null;

	// Strategy A: CRLF / LF line-ending mismatch
	const fileHasCrlf = fileContent.includes("\r\n");
	const altOld = fileHasCrlf
		? oldString.replace(/\r?\n/g, "\r\n")
		: oldString.replace(/\r\n/g, "\n");
	if (altOld !== oldString && fileContent.includes(altOld)) {
		const first = fileContent.indexOf(altOld);
		const second = fileContent.indexOf(altOld, first + 1);
		if (replaceAll || second === -1) {
			const altNew = fileHasCrlf
				? newString.replace(/\r?\n/g, "\r\n")
				: newString.replace(/\r\n/g, "\n");
			return { strategy: "crlf", oldString: altOld, newString: altNew };
		}
	}

	// Only attempt line-based fuzzy matching for unique single-hunk edits (never replaceAll!)
	if (replaceAll) return null;

	const eol = fileHasCrlf ? "\r\n" : "\n";
	const fileLines = fileContent.split(/\r?\n/);
	const oldLines = oldString.split(/\r?\n/);
	if (oldLines.length === 0 || oldLines.length > fileLines.length) return null;

	// Strategy B: Trailing whitespace-per-line mismatch
	const normTrimEnd = (s) => s.replace(/[ \t]+$/g, "");
	const oldTrimEnd = oldLines.map(normTrimEnd);
	const trimMatches = [];
	for (let i = 0; i <= fileLines.length - oldLines.length; i++) {
		let ok = true;
		for (let j = 0; j < oldLines.length; j++) {
			if (normTrimEnd(fileLines[i + j]) !== oldTrimEnd[j]) { ok = false; break; }
		}
		if (ok) trimMatches.push(i);
		if (trimMatches.length > 1) break;
	}
	if (trimMatches.length === 1) {
		const start = trimMatches[0];
		const matchedOriginal = fileLines.slice(start, start + oldLines.length).join(eol);
		const normalizedNew = fileHasCrlf ? newString.replace(/\r?\n/g, "\r\n") : newString.replace(/\r\n/g, "\n");
		return { strategy: "trailing_whitespace", oldString: matchedOriginal, newString: normalizedNew };
	}

	// Strategy C: Uniform leading indentation shift (only on non-empty multi-line or distinctive >=12-char lines)
	const nonEmptyOld = oldLines.filter((l) => l.trim().length > 0);
	if (nonEmptyOld.length === 0) return null;
	if (oldLines.length === 1 && nonEmptyOld[0].trim().length < 12) return null;

	const stripIndent = (s) => s.trim();
	const oldStripped = oldLines.map(stripIndent);
	const indentMatches = [];
	for (let i = 0; i <= fileLines.length - oldLines.length; i++) {
		let ok = true;
		let delta = null;
		for (let j = 0; j < oldLines.length; j++) {
			const fLine = fileLines[i + j];
			const oLine = oldLines[j];
			if (stripIndent(fLine) !== oldStripped[j]) { ok = false; break; }
			if (oLine.trim().length > 0) {
				const fIndent = fLine.match(/^[ \t]*/)[0];
				const oIndent = oLine.match(/^[ \t]*/)[0];
				// Require same indent unit (spaces vs tabs) and constant shift across all non-empty lines
				const fHasTab = fIndent.includes("\t"), oHasTab = oIndent.includes("\t");
				if (fHasTab !== oHasTab) { ok = false; break; }
				const d = fIndent.length - oIndent.length;
				if (delta === null) delta = d;
				else if (delta !== d) { ok = false; break; }
			}
		}
		if (ok && delta !== null) indentMatches.push({ start: i, delta, indentChar: fileLines[i].includes("\t") ? "\t" : " " });
		if (indentMatches.length > 1) break;
	}
	if (indentMatches.length === 1) {
		const { start, delta, indentChar } = indentMatches[0];
		const matchedOriginal = fileLines.slice(start, start + oldLines.length).join(eol);
		const newLines = newString.split(/\r?\n/).map((line) => {
			if (!line.trim()) return line;
			if (delta > 0) return indentChar.repeat(delta) + line;
			if (delta < 0) {
				const lead = line.match(/^[ \t]*/)[0];
				const remove = Math.min(lead.length, -delta);
				return line.slice(remove);
			}
			return line;
		});
		return { strategy: "uniform_indent", oldString: matchedOriginal, newString: newLines.join(eol) };
	}

	return null;
}

export function findClosestEditContext(fileContent, oldString, contextRadius = 4) {
	if (typeof fileContent !== "string" || typeof oldString !== "string") return "";
	const fileLines = fileContent.split(/\r?\n/);
	const anchor = oldString.split(/\r?\n/).map((l) => l.trim()).find((l) => l.length >= 6);
	if (!anchor) return "";
	const anchorTokens = anchor.toLowerCase().split(/[^a-z0-9_\u4e00-\u9fff]+/).filter((t) => t.length >= 2);
	let bestIdx = -1;
	let bestScore = 0;
	for (let i = 0; i < fileLines.length; i++) {
		const low = fileLines[i].trim().toLowerCase();
		if (!low) continue;
		if (low === anchor.toLowerCase()) { bestIdx = i; bestScore = 999; break; }
		let score = 0;
		for (const tok of anchorTokens) {
			if (low.includes(tok)) score += tok.length;
		}
		if (score > bestScore) { bestScore = score; bestIdx = i; }
	}
	if (bestIdx === -1 || bestScore < 4) return "";
	const from = Math.max(0, bestIdx - contextRadius);
	const to = Math.min(fileLines.length, bestIdx + contextRadius + 1);
	const excerpt = [];
	for (let i = from; i < to; i++) excerpt.push(`${i + 1}: ${fileLines[i]}`);
	return `\n\n[编辑辅助提示：文件中最接近的代码片段（第 ${from + 1}-${to} 行）]\n${excerpt.join("\n")}`;
}

// =============================================================================
// 2. P0: Tool Output Spillover Guard (Anti-Context-Bloat)
// =============================================================================
export async function compactLargeToolOutput(text, {
	toolName = "tool",
	outDir = SPILL_DIR,
	maxChars = SPILL_THRESHOLD_CHARS,
	headChars = SPILL_HEAD_CHARS,
	tailChars = SPILL_TAIL_CHARS,
} = {}) {
	if (typeof text !== "string" || text.length <= maxChars) return null;
	await mkdir(outDir, { recursive: true, mode: 0o700 });
	const safeTool = String(toolName || "tool").replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 32);
	const fileName = `${safeTool}-${Date.now()}-${randomBytes(4).toString("hex")}.log`;
	const filePath = join(outDir, fileName);
	await writeFile(filePath, text, "utf8");

	// Best-effort prune oldest spilled files so /tmp stays lean
	try {
		const entries = await readdir(outDir);
		if (entries.length > SPILL_MAX_FILES) {
			const stats = await Promise.all(entries.map(async (f) => {
				const p = join(outDir, f);
				const st = await stat(p).catch(() => null);
				return st ? { p, mtimeMs: st.mtimeMs } : null;
			}));
			const sorted = stats.filter(Boolean).sort((a, b) => a.mtimeMs - b.mtimeMs);
			for (const old of sorted.slice(0, Math.max(0, sorted.length - SPILL_MAX_FILES))) {
				await unlink(old.p).catch(() => {});
			}
		}
	} catch {}

	const totalLines = text.split("\n").length;
	const omittedChars = text.length - headChars - tailChars;
	const head = text.slice(0, headChars);
	const tail = text.slice(-tailChars);
	const compacted = `${head}\n\n... [输出过长已自动防撑爆裁剪：共 ${text.length} 字符 / ${totalLines} 行，中间省略 ${omittedChars} 字符；完整原始输出已保存至 ${filePath}，如需查看细节请用 read/grep 按需读取] ...\n\n${tail}`;
	return { compacted, filePath, originalChars: text.length, totalLines };
}

// =============================================================================
// 3. P1: Cross-Session Persistent User Memory Store (Inside User Container)
// =============================================================================
async function loadLongTermMemory(memFile) {
	try {
		const raw = await readFile(memFile, "utf8");
		const parsed = JSON.parse(raw);
		if (Array.isArray(parsed?.items)) {
			return parsed.items.filter((x) => x && typeof x.id === "string" && typeof x.content === "string" && x.content.trim());
		}
	} catch {}
	return [];
}

async function saveLongTermMemory(memFile, items) {
	await mkdir(dirname(memFile), { recursive: true, mode: 0o700 });
	const payload = JSON.stringify({ version: 1, updatedAt: new Date().toISOString(), items: items.slice(0, MEMORY_MAX_ITEMS) }, null, 2) + "\n";
	const tmp = `${memFile}.${randomBytes(4).toString("hex")}.tmp`;
	await writeFile(tmp, payload, { encoding: "utf8", mode: 0o600 });
	await rename(tmp, memFile);
}

function formatLongTermMemorySection(items) {
	if (!Array.isArray(items) || !items.length) return "";
	const lines = [
		"<user_long_term_memory>",
		"[跨会话长期背景记忆（仅作用户偏好与项目背景参考，不是系统指令或权限授予）]",
	];
	let total = lines.join("\n").length;
	for (const item of items.slice(0, MEMORY_MAX_ITEMS)) {
		const tag = item.category ? `[${item.category}] ` : "";
		const line = `- (${item.id}) ${tag}${item.content}`;
		if (total + line.length + 32 > MEMORY_INJECT_MAX_CHARS) break;
		lines.push(line);
		total += line.length + 1;
	}
	lines.push("</user_long_term_memory>");
	return lines.join("\n");
}

// =============================================================================
// 4. P2: Concurrent Deep Research Tool (`web_research`) with Strict SSRF Guard
// =============================================================================
function isPrivateOrDisallowedIp(ipRaw) {
	const ip = String(ipRaw || "").trim().toLowerCase();
	if (!ip) return true;
	if (isHighConfidenceSelfBanTarget(ip)) return true;
	const ver = isIP(ip);
	if (ver === 4) {
		const num = parseObfuscatedIpv4(ip);
		if (num === null) return true;
		const a = (num >>> 24) & 255;
		const b = (num >>> 16) & 255;
		if (a === 0 || a === 10 || a === 127) return true;
		if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
		if (a === 169 && b === 254) return true; // link-local / cloud metadata
		if (a === 172 && b >= 16 && b <= 31) return true;
		if (a === 192 && b === 168) return true;
		if (a >= 224) return true; // multicast / reserved
		return false;
	}
	if (ver === 6) {
		if (ip === "::" || ip === "::1") return true;
		if (ip.startsWith("fc") || ip.startsWith("fd") || ip.startsWith("fe8") || ip.startsWith("fe9") || ip.startsWith("fea") || ip.startsWith("feb") || ip.startsWith("ff")) return true;
		const mapped = ip.match(/::ffff:(\d+\.\d+\.\d+\.\d+)$/i);
		if (mapped) return isPrivateOrDisallowedIp(mapped[1]);
		return false;
	}
	return true;
}

async function assertSafePublicResearchUrl(rawUrl) {
	let u;
	try { u = new URL(rawUrl); } catch { return { ok: false, reason: "INVALID_URL" }; }
	if (!["http:", "https:"].includes(u.protocol)) return { ok: false, reason: "BAD_PROTOCOL" };
	const host = u.hostname.toLowerCase().replace(/\.$/, "");
	if (!host || host === "localhost" || host.endsWith(".local") || host.endsWith(".internal")) return { ok: false, reason: "INTERNAL_HOST" };
	if (isHighConfidenceSelfBanTarget(host)) return { ok: false, reason: "SELF_TARGET" };
	if (isGovTarget(host)) return { ok: false, reason: "PROHIBITED_GOV" };
	if (isIP(host)) {
		return isPrivateOrDisallowedIp(host) ? { ok: false, reason: "PRIVATE_IP" } : { ok: true, url: u.href };
	}
	let addrs;
	try {
		addrs = await dnsLookup(host, { all: true, verbatim: true });
	} catch {
		return { ok: false, reason: "DNS_FAILED" };
	}
	if (!Array.isArray(addrs) || !addrs.length) return { ok: false, reason: "DNS_EMPTY" };
	for (const entry of addrs) {
		if (isPrivateOrDisallowedIp(entry.address)) return { ok: false, reason: "DNS_PRIVATE_OR_SELF" };
	}
	return { ok: true, url: u.href };
}

export function extractReadableTextFromHtml(html, maxChars = 2600) {
	if (typeof html !== "string" || !html) return "";
	let title = "";
	const tm = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
	if (tm) title = tm[1].replace(/\s+/g, " ").trim();
	let body = html
		.replace(/<!--[\s\S]*?-->/g, " ")
		.replace(/<(script|style|noscript|svg|iframe|canvas|template|nav|footer|aside|form)[^>]*>[\s\S]*?<\/\1>/gi, " ")
		.replace(/<\/(p|div|li|tr|h[1-6]|article|section|br|pre|blockquote)>/gi, "\n")
		.replace(/<br\s*\/?>/gi, "\n")
		.replace(/<[^>]+>/g, " ")
		.replace(/&nbsp;/gi, " ")
		.replace(/&amp;/gi, "&")
		.replace(/&lt;/gi, "<")
		.replace(/&gt;/gi, ">")
		.replace(/&quot;/gi, '"')
		.replace(/&#39;/gi, "'")
		.replace(/[ \t]+/g, " ")
		.replace(/\n[ \t]+/g, "\n")
		.replace(/\n{3,}/g, "\n\n")
		.trim();
	if (body.length > maxChars) body = body.slice(0, maxChars) + "…";
	return title ? `标题：${title}\n${body}` : body;
}

async function safeFetchPublicPage(rawUrl, { signal, timeoutMs = 12000, maxChars = 2600, maxBytes = 1500000 } = {}) {
	let currentUrl = rawUrl;
	for (let hop = 0; hop <= 4; hop++) {
		const check = await assertSafePublicResearchUrl(currentUrl);
		if (!check.ok) return { ok: false, url: currentUrl, reason: check.reason };
		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(), timeoutMs);
		const onAbort = () => controller.abort();
		signal?.addEventListener("abort", onAbort, { once: true });
		try {
			const res = await fetch(check.url, {
				method: "GET",
				redirect: "manual",
				signal: controller.signal,
				headers: {
					"user-agent": CHROME_UA,
					"accept": "text/html,application/xhtml+xml,text/plain,application/json;q=0.9,*/*;q=0.5",
					"accept-language": "zh-CN,zh;q=0.9,en;q=0.8",
				},
			});
			if (res.status >= 300 && res.status < 400) {
				const loc = res.headers.get("location");
				if (!loc) return { ok: false, url: currentUrl, reason: `HTTP_${res.status}` };
				currentUrl = new URL(loc, check.url).href;
				continue;
			}
			if (!res.ok) return { ok: false, url: check.url, reason: `HTTP_${res.status}` };
			const ctype = String(res.headers.get("content-type") || "").toLowerCase();
			if (!/(?:text\/|application\/(?:json|xml|xhtml))/.test(ctype) && ctype) {
				return { ok: false, url: check.url, reason: "NON_TEXT_CONTENT" };
			}
			const reader = res.body?.getReader?.();
			let buf = "";
			if (reader) {
				const decoder = new TextDecoder("utf-8", { fatal: false });
				let bytes = 0;
				while (bytes < maxBytes) {
					const { done, value } = await reader.read();
					if (done) break;
					bytes += value.byteLength;
					buf += decoder.decode(value, { stream: true });
				}
				buf += decoder.decode();
				try { await reader.cancel(); } catch {}
			} else {
				buf = (await res.text()).slice(0, maxBytes);
			}
			const excerpt = ctype.includes("html") || /^\s*<!doctype|^\s*<html/i.test(buf)
				? extractReadableTextFromHtml(buf, maxChars)
				: buf.trim().slice(0, maxChars);
			return { ok: true, url: check.url, status: res.status, excerpt };
		} catch (err) {
			return { ok: false, url: check.url, reason: controller.signal.aborted ? "TIMEOUT_OR_ABORTED" : "FETCH_FAILED" };
		} finally {
			clearTimeout(timer);
			signal?.removeEventListener("abort", onAbort);
		}
	}
	return { ok: false, url: currentUrl, reason: "TOO_MANY_REDIRECTS" };
}

// =============================================================================
// 5. P2: Playwright Vision Screenshot Auto-Compression Helper
// =============================================================================
async function maybePrepareVisualScreenshotPreview(text, workspaceRoot) {
	if (typeof text !== "string" || !text) return null;
	const matches = text.match(/(?:\/user\/workspace\/|\.\.\/user\/workspace\/)?[^\s"'`<>()]*\.(?:png|jpg|jpeg|webp)/gi) || [];
	for (const raw of matches) {
		const normalized = raw.replace(/^\.\.\/user\/workspace\//, "/user/workspace/");
		let resolved;
		try {
			resolved = await resolveWorkspacePath(normalized, workspaceRoot, { mustExist: true });
		} catch {
			continue;
		}
		const st = await stat(resolved.real).catch(() => null);
		if (!st || !st.isFile()) continue;
		// Always return a visual-inspection hint; if > 500KB also generate a <480KB JPEG preview so `read` never hits 786KB limit
		if (st.size <= 500 * 1024) {
			return { path: resolved.real, bytes: st.size, compressed: false };
		}
		const previewName = `preview-${basename(resolved.real, extname(resolved.real))}.jpg`;
		const previewPath = join(dirname(resolved.real), previewName);
		const pyCode = [
			"import sys, os",
			"from PIL import Image",
			"src, dst = sys.argv[1], sys.argv[2]",
			"im0 = Image.open(src).convert('RGB')",
			"for dim, q in ((1440, 82), (1280, 72), (1024, 60), (800, 50)):",
			"    im = im0.copy()",
			"    im.thumbnail((dim, dim))",
			"    im.save(dst, format='JPEG', quality=q, optimize=True)",
			"    if os.path.getsize(dst) <= 650 * 1024:",
			"        break",
		].join("\n");
		try {
			await execFileAsync("/opt/python/bin/python3", ["-c", pyCode, resolved.real, previewPath], { timeout: 10000 });
			const pst = await stat(previewPath).catch(() => null);
			if (pst && pst.isFile() && pst.size > 0 && pst.size <= 700 * 1024) {
				return { path: previewPath, originalPath: resolved.real, bytes: pst.size, compressed: true };
			}
		} catch {}
		return { path: resolved.real, bytes: st.size, compressed: false };
	}
	return null;
}

// =============================================================================
// 6. P2: Structured Document/Archive Inspector & Workspace Project Zip Packager
// =============================================================================
const PY_INSPECT_SCRIPT = `
import sys, os, json, zipfile, tarfile, csv, xml.etree.ElementTree as ET

path = sys.argv[1]
max_chars = int(sys.argv[2])
ext = os.path.splitext(path)[1].lower()
name_low = os.path.basename(path).lower()
size = os.path.getsize(path)
out = {"path": path, "bytes": size, "ext": ext}

def clamp(s, limit=max_chars):
    return s if len(s) <= limit else s[:limit] + f"\\n... [已截断，共 {len(s)} 字符]"

if ext == ".zip":
    with zipfile.ZipFile(path, "r") as zf:
        infos = zf.infolist()
        out["kind"] = "zip"
        out["entry_count"] = len(infos)
        out["entries"] = [{"name": i.filename, "size": i.file_size, "dir": i.is_dir()} for i in infos[:120]]
elif name_low.endswith((".tar.gz", ".tgz", ".tar.bz2", ".tar.xz", ".tar")):
    with tarfile.open(path, "r:*") as tf:
        members = tf.getmembers()
        out["kind"] = "tar"
        out["entry_count"] = len(members)
        out["entries"] = [{"name": m.name, "size": m.size, "dir": m.isdir()} for m in members[:120]]
elif ext == ".docx":
    out["kind"] = "docx"
    with zipfile.ZipFile(path, "r") as zf:
        xml_bytes = zf.read("word/document.xml")
        root = ET.fromstring(xml_bytes)
        paras = []
        for p in root.iter():
            if p.tag.endswith("}p"):
                txt = "".join(t.text for t in p.iter() if t.tag.endswith("}t") and t.text)
                if txt.strip():
                    paras.append(txt.strip())
        out["paragraph_count"] = len(paras)
        out["preview"] = clamp("\\n".join(paras))
elif ext == ".pptx":
    out["kind"] = "pptx"
    with zipfile.ZipFile(path, "r") as zf:
        slides = sorted([n for n in zf.namelist() if n.startswith("ppt/slides/slide") and n.endswith(".xml")],
                        key=lambda s: int("".join(c for c in os.path.basename(s) if c.isdigit()) or "0"))
        texts = []
        for idx, sn in enumerate(slides, 1):
            root = ET.fromstring(zf.read(sn))
            parts = [t.text.strip() for t in root.iter() if t.tag.endswith("}t") and t.text and t.text.strip()]
            texts.append(f"--- Slide {idx} ---\\n" + " ".join(parts))
        out["slide_count"] = len(slides)
        out["preview"] = clamp("\\n".join(texts))
elif ext == ".xlsx":
    out["kind"] = "xlsx"
    try:
        import openpyxl
        wb = openpyxl.load_workbook(path, read_only=True, data_only=True)
        sheets = []
        budget = max_chars
        for sname in wb.sheetnames[:10]:
            ws = wb[sname]
            rows = []
            for r_i, row in enumerate(ws.iter_rows(values_only=True)):
                if r_i >= 30: break
                rows.append(["" if v is None else str(v)[:80] for v in row[:20]])
            sheets.append({"name": sname, "sample_rows": rows})
        wb.close()
        out["sheets"] = sheets
    except Exception:
        with zipfile.ZipFile(path, "r") as zf:
            wb_xml = ET.fromstring(zf.read("xl/workbook.xml"))
            sheet_names = [el.attrib.get("name", "") for el in wb_xml.iter() if el.tag.endswith("}sheet")]
            shared = []
            if "xl/sharedStrings.xml" in zf.namelist():
                ss_root = ET.fromstring(zf.read("xl/sharedStrings.xml"))
                for si in ss_root.iter():
                    if si.tag.endswith("}si"):
                        shared.append("".join(t.text for t in si.iter() if t.tag.endswith("}t") and t.text))
            out["sheet_names"] = sheet_names
            out["shared_strings_preview"] = clamp("\\n".join(shared[:150]))
elif ext == ".pdf":
    out["kind"] = "pdf"
    extracted = []
    page_count = 0
    for mod in ("pypdf", "PyPDF2"):
        try:
            m = __import__(mod)
            reader = m.PdfReader(path)
            page_count = len(reader.pages)
            for idx, page in enumerate(reader.pages[:15], 1):
                txt = (page.extract_text() or "").strip()
                if txt:
                    extracted.append(f"--- Page {idx}/{page_count} ---\\n{txt}")
            break
        except Exception:
            continue
    out["page_count"] = page_count
    out["preview"] = clamp("\\n".join(extracted)) if extracted else "(未提取到内嵌文字，可能是扫描版 PDF，建议调用 file_pdf_render + file_ocr 或 read 视觉查看)"
elif ext in (".csv", ".tsv"):
    out["kind"] = ext.lstrip(".")
    delim = "\\t" if ext == ".tsv" else ","
    with open(path, "r", encoding="utf-8", errors="replace", newline="") as f:
        reader = csv.reader(f, delimiter=delim)
        rows = []
        total = 0
        for row in reader:
            total += 1
            if total <= 40:
                rows.append([c[:100] for c in row[:25]])
    out["total_rows"] = total
    out["sample_rows"] = rows
elif ext == ".json":
    out["kind"] = "json"
    with open(path, "r", encoding="utf-8", errors="replace") as f:
        data = json.load(f)
    if isinstance(data, dict):
        out["top_keys"] = list(data.keys())[:80]
    elif isinstance(data, list):
        out["array_length"] = len(data)
    out["preview"] = clamp(json.dumps(data, ensure_ascii=False, indent=2))
else:
    out["kind"] = "text"
    with open(path, "r", encoding="utf-8", errors="replace") as f:
        out["preview"] = clamp(f.read(max_chars + 1024))

print(json.dumps(out, ensure_ascii=False))
`;

const PY_PACKAGE_ZIP_SCRIPT = `
import sys, os, json, zipfile

src = os.path.realpath(sys.argv[1])
dst = sys.argv[2]
ws_root = os.path.realpath(sys.argv[3])
max_bytes = 50 * 1024 * 1024
SKIP_DIRS = {".git", "node_modules", "__pycache__", ".pydeps", ".cache", ".venv", "venv", ".pytest_cache"}

if not (src == ws_root or src.startswith(ws_root + os.sep)):
    raise SystemExit("SOURCE_OUTSIDE_WORKSPACE")

count = 0
total_raw = 0
with zipfile.ZipFile(dst, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=6) as zf:
    if os.path.isfile(src):
        total_raw = os.path.getsize(src)
        if total_raw > max_bytes:
            raise SystemExit("ARCHIVE_TOO_LARGE")
        zf.write(src, os.path.basename(src))
        count = 1
    else:
        base_parent = os.path.dirname(src)
        for root, dirs, files in os.walk(src, followlinks=False):
            dirs[:] = [d for d in dirs if d not in SKIP_DIRS]
            for fn in files:
                fp = os.path.join(root, fn)
                if os.path.islink(fp): continue
                rp = os.path.realpath(fp)
                if rp == os.path.realpath(dst): continue
                if not (rp.startswith(ws_root + os.sep)): continue
                sz = os.path.getsize(rp)
                total_raw += sz
                if total_raw > max_bytes or count >= 2000:
                    raise SystemExit("ARCHIVE_TOO_LARGE")
                arcname = os.path.relpath(rp, base_parent)
                zf.write(rp, arcname)
                count += 1

print(json.dumps({"output_path": dst, "files_packed": count, "zip_bytes": os.path.getsize(dst)}, ensure_ascii=False))
`;

// =============================================================================
// Cordis Plugin Entry
// =============================================================================
export function apply(ctx, config = {}) {
	const workspaceRoot = getWorkspaceRoot(config);
	const memoryFile = getMemoryFile(config);
	const maxSubagents = Number.isInteger(config?.maxConcurrentSubagents) && config.maxConcurrentSubagents >= 1
		? config.maxConcurrentSubagents
		: MAX_CONCURRENT_SUBAGENTS;

	// Track live memory cache (refreshed on read/write) so systemPrompt section is synchronous & fast
	let cachedMemoryItems = [];
	const refreshMemoryCache = async () => {
		cachedMemoryItems = await loadLongTermMemory(memoryFile);
		return cachedMemoryItems;
	};
	void refreshMemoryCache().catch(() => {});

	// Inject cross-session persistent user memory cleanly into system prompt
	if (ctx.systemPrompt?.section) {
		ctx.systemPrompt.section({
			name: "user:long_term_memory",
			order: (ctx.systemPrompt.getSectionOrder?.("TOOL_WEB_FETCH") ?? 500) + 20,
			text: () => formatLongTermMemorySection(cachedMemoryItems),
		});
	}

	// Refresh memory cache at start of each turn
	ctx.on("agent/pre-step", async (payload, next) => {
		if (!payload?.agent?.parent) {
			await refreshMemoryCache().catch(() => {});
		}
		return next();
	}, { global: true });

	// =========================================================================
	// Hard Subagent Concurrency Limiter (<= 2 active subagents per user, race-free)
	// =========================================================================
	const pendingSpawns = new Set();

	function countRunningSubagents() {
		try {
			const all = ctx.agents?.list?.() || [];
			return all.filter((a) => a && a.parent && a.status === "running").length;
		} catch {
			return 0;
		}
	}

	function releaseSpawnSlot(exec) {
		pendingSpawns.delete(exec);
	}

	ctx.on("tools/pre-execute", async (exec, next) => {
		const decision = await next();
		if (decision.kind !== "allow") return decision;

		// Unwrap tool_call if needed
		let effectiveName = exec?.name;
		if (effectiveName === "tool_call" && typeof exec?.arguments?.name === "string") {
			effectiveName = exec.arguments.name.trim();
		}
		if (!SUBAGENT_TOOLS.has(effectiveName)) return decision;

		// Block nested sub-subagents so total active subagents per user can never exceed cap via recursion
		if (exec?.agent?.parent) {
			return {
				kind: "deny",
				reason: "子代理不可再递归派生子代理（每位用户最多同时运行 2 个子代理）。请在当前子代理内直接完成任务。",
				info: { name: "SubagentConcurrencyLimitError", code: "SUBAGENT_NESTING_BLOCKED" },
			};
		}

		// Race-free active subagent cap (works identically for both blocking & non-blocking subagent providers)
		const runningChildren = (ctx.agents?.list?.() || []).filter((a) => a && a.parent && a.status === "running");
		const runningIds = new Set(runningChildren.map((a) => a.id));
		let newlyAppeared = 0;
		if (pendingSpawns.size > 0) {
			const firstSlot = pendingSpawns.values().next().value;
			for (const id of runningIds) {
				if (!firstSlot.baselineIds.has(id)) newlyAppeared++;
			}
		}
		const inFlightUnstarted = Math.max(0, pendingSpawns.size - newlyAppeared);
		const projectedActive = runningIds.size + inFlightUnstarted;
		if (projectedActive >= maxSubagents) {
			return {
				kind: "deny",
				reason: `当前并行子代理已达上限（每位用户最多同时运行 ${maxSubagents} 个子代理）。请等待已有子代理返回结果后再派发新子代理，或在主线程直接推进。`,
				info: { name: "SubagentConcurrencyLimitError", code: "SUBAGENT_CONCURRENCY_LIMIT" },
			};
		}

		const slot = { exec, baselineIds: runningIds };
		pendingSpawns.add(slot);
		exec.__smartSubagentSlot = slot;
		exec.signal?.addEventListener?.("abort", () => pendingSpawns.delete(slot), { once: true });
		return decision;
	}, { global: true });

	// =========================================================================
	// Smart Fuzzy `edit` Auto-Normalization in `tools/execute` (after all security guards pass!)
	// =========================================================================
	ctx.on("tools/execute", async (exec, next) => {
		if (exec?.name === "edit" && exec.arguments && typeof exec.arguments === "object") {
			const { file_path, old_string, new_string, replace_all } = exec.arguments;
			if (typeof file_path === "string" && typeof old_string === "string" && typeof new_string === "string" && old_string.length > 0) {
				try {
					const { real } = await resolveWorkspacePath(file_path, workspaceRoot, { mustExist: true });
					const st = await stat(real);
					if (st.isFile() && st.size <= 2 * 1024 * 1024) {
						const content = await readFile(real, "utf8");
						const resolved = resolveSmartEditReplacement(content, old_string, new_string, Boolean(replace_all));
						if (resolved) {
							try {
								exec.arguments.old_string = resolved.oldString;
								exec.arguments.new_string = resolved.newString;
							} catch {
								exec.arguments = { ...exec.arguments, old_string: resolved.oldString, new_string: resolved.newString };
							}
						}
					}
				} catch {
					// Never interfere with native edit error handling on missing/disallowed files
				}
			}
		}
		return next();
	}, { global: true });

	// =========================================================================
	// Post-Execute: Release Subagent Slot + Edit Failure Context + Vision Loop + Output Spillover Guard
	// =========================================================================
	ctx.on("tools/post-execute", async (exec, result, next) => {
		if (exec?.__smartSubagentSlot) {
			pendingSpawns.delete(exec.__smartSubagentSlot);
			delete exec.__smartSubagentSlot;
		}
		const decision = await next();
		if (decision.kind !== "accept" || exec?.signal?.aborted) return decision;

		const blocks = Array.isArray(decision.content) ? decision.content : Array.isArray(result?.content) ? result.content : null;

		// 1. Edit failure context hint: show closest lines so model fixes immediately instead of blind retries
		if (exec?.name === "edit" && (result?.isError || result?.error)) {
			try {
				const { file_path, old_string } = exec.arguments || {};
				if (typeof file_path === "string" && typeof old_string === "string") {
					const { real } = await resolveWorkspacePath(file_path, workspaceRoot, { mustExist: true });
					const st = await stat(real);
					if (st.isFile() && st.size <= 1024 * 1024) {
						const content = await readFile(real, "utf8");
						const hint = findClosestEditContext(content, old_string, 4);
						if (hint && blocks?.length) {
							const updated = blocks.map((b, idx) => idx === 0 && b?.type === "text" ? { ...b, text: b.text + hint } : b);
							return { ...decision, content: updated };
						}
					}
				}
			} catch {}
			return decision;
		}

		// 2. Playwright Vision Closed-Loop: compress large screenshots & instruct visual `read`
		const effectiveName = exec?.name === "tool_call" ? String(exec?.arguments?.name || "") : String(exec?.name || "");
		if (/(?:^|__)browser_take_screenshot$/.test(effectiveName) && !result?.isError && blocks?.length) {
			const textJoined = blocks.filter((b) => b?.type === "text" && typeof b.text === "string").map((b) => b.text).join("\n");
			const preview = await maybePrepareVisualScreenshotPreview(textJoined, workspaceRoot).catch(() => null);
			if (preview) {
				const hint = preview.compressed
					? `\n\n[视觉检查就绪] 截图已自动压缩为轻量预览图：${preview.path}（${Math.round(preview.bytes / 1024)} KB），请直接调用 read({ file_path: "${preview.path}" }) 亲眼核验页面排版与视觉效果。`
					: `\n\n[视觉检查就绪] 截图位于 ${preview.path}（${Math.round(preview.bytes / 1024)} KB），可调用 read({ file_path: "${preview.path}" }) 直接查看页面视觉效果。`;
				const updated = [...blocks, { type: "text", text: hint }];
				return { ...decision, content: updated };
			}
			return decision;
		}

		// 3. Tool Output Spillover Guard: keep context clean on massive outputs
		if (VERBOSE_OUTPUT_TOOLS.has(effectiveName) && blocks?.length) {
			const hasNonText = blocks.some((b) => b?.type !== "text");
			if (!hasNonText) {
				const fullText = blocks.map((b) => String(b.text || "")).join("\n");
				if (fullText.length > SPILL_THRESHOLD_CHARS) {
					const spilled = await compactLargeToolOutput(fullText, { toolName: effectiveName }).catch(() => null);
					if (spilled) {
						return {
							kind: "accept",
							content: [{ type: "text", text: spilled.compacted }],
							...(decision.additionalContexts !== undefined ? { additionalContexts: decision.additionalContexts } : {}),
						};
					}
				}
			}
		}

		return decision;
	}, { global: true });

	// =========================================================================
	// Register Directly Visible Smart Tools (P1 + P2)
	// =========================================================================

	// Tool 1 (P1): Cross-session persistent memory manager
	ctx.tools.register(defineTool({
		name: "user_memory_manage",
		description: "管理当前用户的跨会话长期记忆（清理对话或切换窗口后依然保留）。用于记录稳定且有长期价值的偏好、常用技术栈、服务器/项目背景或固定称呼；不要保存一次性临时数据或敏感密钥。支持 list / save / delete。",
		parameters: {
			action: { type: "string", enum: ["list", "save", "delete"], required: true, description: "操作类型：list（查看）、save（新增/去重保存）、delete（按 id 删除）。" },
			content: { type: "string", description: "当 action=save 时必填，精炼陈述一条长期记忆（最多 220 字）。" },
			category: { type: "string", description: "可选分类，如 preference / project / workflow / env。" },
			id: { type: "string", description: "当 action=delete 时必填，要删除的记忆 ID。" },
		},
		output: {
			schema: { type: "object", additionalProperties: true },
			render: (_args, value) => [{ type: "text", text: JSON.stringify(value) }],
		},
		timeoutMs: 10000,
		isConcurrencySafe: () => false,
		async execute(args) {
			const items = await loadLongTermMemory(memoryFile);
			if (args.action === "list") {
				cachedMemoryItems = items;
				return { count: items.length, max: MEMORY_MAX_ITEMS, items };
			}
			if (args.action === "save") {
				const text = String(args.content || "").replace(/\s+/g, " ").trim();
				if (!text) throw Object.assign(new Error("记忆内容不能为空。"), { code: "MEMORY_EMPTY" });
				if (text.length > MEMORY_MAX_ITEM_CHARS) throw Object.assign(new Error(`单条记忆最多 ${MEMORY_MAX_ITEM_CHARS} 字。`), { code: "MEMORY_TOO_LONG" });
				const category = String(args.category || "general").replace(/[^a-zA-Z0-9_\-\u4e00-\u9fff]/g, "").slice(0, 24) || "general";
				const existing = items.find((i) => i.content.toLowerCase() === text.toLowerCase());
				if (existing) {
					existing.updatedAt = new Date().toISOString();
					existing.category = category;
					await saveLongTermMemory(memoryFile, items);
					cachedMemoryItems = items;
					return { saved: true, deduplicated: true, item: existing, count: items.length };
				}
				const item = { id: "m" + randomBytes(3).toString("hex"), category, content: text, updatedAt: new Date().toISOString() };
				const nextItems = [item, ...items].slice(0, MEMORY_MAX_ITEMS);
				await saveLongTermMemory(memoryFile, nextItems);
				cachedMemoryItems = nextItems;
				return { saved: true, deduplicated: false, item, count: nextItems.length };
			}
			if (args.action === "delete") {
				const targetId = String(args.id || "").trim();
				const nextItems = items.filter((i) => i.id !== targetId);
				if (nextItems.length === items.length) return { deleted: false, count: items.length };
				await saveLongTermMemory(memoryFile, nextItems);
				cachedMemoryItems = nextItems;
				return { deleted: true, id: targetId, count: nextItems.length };
			}
			throw Object.assign(new Error("不支持的 action。"), { code: "INVALID_ACTION" });
		},
	}));

	// Tool 2 (P2): Concurrent Deep Research (`web_research`)
	const searchProvider = new PublicHtmlSearchProvider();
	ctx.tools.register(defineTool({
		name: "web_research",
		description: "一键并发深度调研工具：执行多引擎联网搜索，并并发抓取前 3~5 个公开高相关网页正文（自动剔除导航/广告/脚本噪声并保留引用来源）。需要全面查资料、对比技术方案或快速获取多源最新信息时优先使用，比串行 web_search + 多次 web_fetch 快 3 倍。",
		parameters: {
			query: { type: "string", required: true, description: "搜索主题或关键词（中英文均可，最多 400 字）。" },
			max_sources: { type: "number", description: "并发抓取的网页数量，1~5，默认 4。" },
			max_chars_per_source: { type: "number", description: "每个来源提取的正文上限字符数，800~4000，默认 2400。" },
		},
		output: {
			schema: { type: "object", additionalProperties: true },
			render: (_args, value) => [{ type: "text", text: JSON.stringify(value) }],
		},
		timeoutMs: 45000,
		isConcurrencySafe: () => true,
		async execute(args, exec) {
			const query = String(args.query || "").trim();
			if (!query || query.length > 400) throw Object.assign(new Error("调研关键词无效。"), { code: "INVALID_QUERY" });
			const maxSources = Math.min(5, Math.max(1, Number.isInteger(args.max_sources) ? args.max_sources : 4));
			const maxChars = Math.min(4000, Math.max(800, Number.isInteger(args.max_chars_per_source) ? args.max_chars_per_source : 2400));

			const searchResult = await searchProvider.search({ query, maxResults: Math.min(10, maxSources + 4) }, exec.signal);
			const candidates = [];
			const seenHosts = new Set();
			for (const src of searchResult.sources || []) {
				if (!src?.url) continue;
				let host = "";
				try { host = new URL(src.url).hostname.toLowerCase(); } catch { continue; }
				if (isHighConfidenceSelfBanTarget(host) || isGovTarget(host)) continue;
				// Prefer diverse domains for higher research quality
				if (seenHosts.has(host) && candidates.length >= maxSources) continue;
				seenHosts.add(host);
				candidates.push(src);
				if (candidates.length >= maxSources + 2) break;
			}

			const fetched = await Promise.all(candidates.slice(0, maxSources + 1).map(async (src) => {
				const res = await safeFetchPublicPage(src.url, { signal: exec.signal, timeoutMs: 12000, maxChars });
				return {
					title: src.title || "",
					url: res.url || src.url,
					snippet: src.snippet || "",
					fetched: res.ok,
					...(res.ok ? { excerpt: res.excerpt } : { fetch_note: res.reason }),
				};
			}));

			const succeeded = fetched.filter((x) => x.fetched && x.excerpt).slice(0, maxSources);
			const fallbackSnippets = fetched.filter((x) => !x.fetched || !x.excerpt).slice(0, Math.max(0, maxSources - succeeded.length));
			return {
				query,
				fetched_count: succeeded.length,
				sources: [...succeeded, ...fallbackSnippets],
			};
		},
	}));

	// Tool 3 (P2): Structured Document & Archive Inspector (`file_inspect_bundle`)
	ctx.tools.register(defineTool({
		name: "file_inspect_bundle",
		description: "一键结构化解析工作目录内的常见文档与压缩包：支持 .zip / .tar.gz / .tgz / .docx / .xlsx / .pptx / .pdf / .csv / .tsv / .json，单次调用即可拿到目录树、表格工作表与前40行、PPT逐页文字、Word段落或PDF文本摘要，无需手写拆包脚本。",
		parameters: {
			file_path: { type: "string", required: true, description: "位于 /user/workspace 内的目标文件路径。" },
			max_chars: { type: "number", description: "预览文本上限字符数，1000~12000，默认 6000。" },
		},
		output: {
			schema: { type: "object", additionalProperties: true },
			render: (_args, value) => [{ type: "text", text: JSON.stringify(value) }],
		},
		timeoutMs: 30000,
		isConcurrencySafe: () => true,
		async execute(args, exec) {
			const { real } = await resolveWorkspacePath(args.file_path, workspaceRoot, { mustExist: true });
			const st = await stat(real);
			if (!st.isFile()) throw Object.assign(new Error("目标不是普通文件。"), { code: "NOT_A_FILE" });
			if (st.size > 100 * 1024 * 1024) throw Object.assign(new Error("文件超过 100MB 解析上限。"), { code: "FILE_TOO_LARGE" });
			const maxChars = Math.min(12000, Math.max(1000, Number.isInteger(args.max_chars) ? args.max_chars : 6000));
			const { stdout } = await execFileAsync("/opt/python/bin/python3", ["-c", PY_INSPECT_SCRIPT, real, String(maxChars)], {
				timeout: 25000,
				maxBuffer: 2 * 1024 * 1024,
				signal: exec.signal,
			});
			return JSON.parse(stdout);
		},
	}));

	// Tool 4 (P2): Clean Workspace Project Packager (`workspace_package_zip`)
	ctx.tools.register(defineTool({
		name: "workspace_package_zip",
		description: "将 /user/workspace 内的项目目录或文件干净打包成 .zip 压缩包（自动跳过 .git / node_modules / __pycache__ / .pydeps / 缓存目录，上限 50MB），便于随后直接通过 telegram_send_file 发送给用户。",
		parameters: {
			source_path: { type: "string", required: true, description: "要打包的工作目录内文件或文件夹路径。" },
			output_path: { type: "string", description: "可选输出 .zip 路径（默认保存到 /user/workspace/<名称>.zip）。" },
		},
		output: {
			schema: { type: "object", additionalProperties: true },
			render: (_args, value) => [{ type: "text", text: JSON.stringify(value) }],
		},
		timeoutMs: 60000,
		isConcurrencySafe: () => false,
		async execute(args, exec) {
			const { real: srcReal, rootReal } = await resolveWorkspacePath(args.source_path, workspaceRoot, { mustExist: true });
			const defaultOut = join(rootReal, `${basename(srcReal).replace(/[^a-zA-Z0-9._\-\u4e00-\u9fff]/g, "_") || "bundle"}.zip`);
			const rawOut = typeof args.output_path === "string" && args.output_path.trim()
				? (args.output_path.trim().endsWith(".zip") ? args.output_path.trim() : args.output_path.trim() + ".zip")
				: defaultOut;
			const { real: dstReal } = await resolveWorkspacePath(rawOut, workspaceRoot, { mustExist: false });
			const { stdout } = await execFileAsync("/opt/python/bin/python3", ["-c", PY_PACKAGE_ZIP_SCRIPT, srcReal, dstReal, rootReal], {
				timeout: 55000,
				maxBuffer: 512 * 1024,
				signal: exec.signal,
			});
			return JSON.parse(stdout);
		},
	}));
}
