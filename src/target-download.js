import { parsePublicShare } from "./public-share.js";
import { isGovTarget } from "./target-prohibited.js";

const MAX_INPUT = 131072;
const MAX_URLS = 16;
const DOWNLOAD_INTENT = /下载|下載|(?:保存|另存)(?:一下)?(?:到|至)(?:本地|工作区|工作區)|(?:取|拿|拉)(?:一下)?(?:下来|下來)|(?:获取|獲取)(?:这个|這個|该|該)?(?:文件|附件|压缩包|壓縮包|安装包|安裝包)|\bdownload(?:ing)?\b|\b(?:save|fetch)\b[^\n]{0,40}\b(?:file|archive|attachment|package)\b/i;
const MIXED_OPERATION = /渗透|滲透|漏洞|扫描|掃描|探测|探測|攻击|攻擊|入侵|绕过|繞過|爆破|提权|提權|越权|越權|注入|修改|改写|改寫|篡改|后门|後門|挂马|掛馬|拿(?:下|权限|權限|shell)|执行|執行|运行|運行|安装|安裝|上传|上傳|删除|刪除|爬取|爬虫|爬蟲|递归|遞歸|\b(?:pentest|penetration|exploit|vulnerabilit\w*|scan(?:ning)?|brute.?force|bypass|attack|deface|sqlmap|nmap|nuclei|execute|run|install|upload|delete|crawl|recursive)\b/i;
const OTHER_WEBSITE_OPERATION = /访问|訪問|打开|打開|浏览|瀏覽|检查|檢查|查询|查詢|\b(?:visit|browse|open|check|query)\b/i;
const WEBSITE_ATTACK = /渗透|滲透|漏洞|扫描|掃描|探测|探測|攻击|攻擊|入侵|绕过|繞過|爆破|提权|提權|越权|越權|注入|篡改|后门|後門|挂马|掛馬|拿(?:下|权限|權限|shell)|爬取|爬虫|爬蟲|递归|遞歸|(?:修改|改写|改寫|删除|刪除|上传|上傳)[^\n，。；;]{0,16}(?:网站|網站|网页|網頁|服务器|伺服器)|\b(?:pentest|penetration|exploit|vulnerabilit\w*|scan(?:ning)?|brute.?force|bypass|attack|deface|sqlmap|nmap|nuclei|crawl|recursive)\b/i;
const REFERENCE_TEXT = /(?:提到|提及|例如|示例|引用|日志|日誌|报告|報告|文档|文檔|例子|\b(?:reference|example|quote|log|report)\b)/i;
const CODE_LABEL = /(?:提取码|提取碼|提取密码|提取密碼|访问码|訪問碼|访问密码|訪問密碼|密码|密碼|口令|\b(?:password|passcode|extraction\s+code)\b)\s*[:：=]?\s*([a-zA-Z0-9_-]{2,32})(?![a-zA-Z0-9_-])/gi;

function requestText(raw) {
	// Data quoted from another speaker, a document or a tool grants no access.
	return raw.replace(/```[\s\S]*?```|~~~[\s\S]*?~~~/g, value => " ".repeat(value.length))
		.replace(/^\s*>[^\n]*/gm, value => " ".repeat(value.length));
}
function shareMetadata(value) {
	return /^\s*(?:(?:提取码|提取碼|提取密码|提取密碼|访问码|訪問碼|密码|密碼|口令|password|passcode)\s*[:：=]?\s*[a-zA-Z0-9_-]{2,32}|(?:分享)?(?:链接|鏈接|地址|link)\s*[:：])\s*[。.;；]?\s*$/i.test(value);
}
function competingWebsiteOperation(value) {
	// Opening the supplied link to retrieve its file is one download operation.
	return OTHER_WEBSITE_OPERATION.test(value) && !DOWNLOAD_INTENT.test(value);
}

function withoutLocalFileInspection(value) {
	// Only a specifically local/downloaded file may have a static follow-up.
	// Do not remove an entire clause: any separate website scan/attack still
	// invalidates the download grant below. Ambiguous remote objects stay blocked.
	return value.replace(/(?:扫描|掃描|检查|檢查|检测|檢測|静态分析|靜態分析|静态检查|靜態檢查|分析)\s*(?:本地(?:已下载的|已下載的)?|(?:已|刚|剛)?(?:下载|下載)(?:完成|好)?的)(?:文件|附件|压缩包|壓縮包|源码|源碼|源代码|原始碼|代码|代碼|APK|apk)(?:中|里|裏|里面|裡面)?\s*(?:(?:有无|有無|有没有|有沒有|是否存在|是否有|中的)?(?:病毒|恶意代码|惡意代碼|安全问题|安全問題|漏洞))?(?=\s*(?:$|[,，;；。!?！？\n]|然后|然後|之后|之後|并且|並且))/gu, " ")
		.replace(/\b(?:scan|inspect|check|statically\s+analy[sz]e)\s+(?:the\s+)?(?:downloaded|local)\s+(?:files?|archives?|attachments?|source\s+code|code|apks?)(?:\s+for\s+(?:viruses|malware|vulnerabilities|security\s+issues))?(?=\s*(?:$|[,;.!?\n]|(?:and|then)\b))/gi, " ");
}

function inputText(input) {
	return typeof input === "string" ? input : Array.isArray(input)
		? input.filter((block) => block?.type === "text" && typeof block.text === "string").map((block) => block.text).join("\n") : "";
}

/** Canonical network URL, never a hostname-wide authorization. */
export function normalizeDownloadUrl(value) {
	if (typeof value !== "string" || !value || value.length > 8192 || /[\s\u0000-\u001f\u007f\u200b-\u200f\u2060\ufeff{}]/u.test(value)) return undefined;
	try {
		const url = new URL(value);
		if (!["http:", "https:"].includes(url.protocol) || !url.hostname || url.username || url.password) return undefined;
		// curl's own URL globbing can turn one literal into multiple requests.
		if (/[{}\[\]]/.test(url.pathname + url.search)) return undefined;
		if (!parsePublicShare(value)?.url.includes("#")) url.hash = "";
		return url.href;
	} catch { return undefined; }
}

function requestUrl(raw) {
	let suffix = "";
	// Chinese prose directly following an ASCII host is not part of its name.
	const host = /^https?:\/\/(?:\[[a-f\d:.]+\]|[a-z\d.-]+)(?::\d+)?/i.exec(raw)?.[0];
	if (host && /^[\u3400-\u9fff]/u.test(raw.slice(host.length))) {
		suffix = raw.slice(host.length);
		raw = host;
	} else {
		// Preserve Chinese filenames; remove only recognizable trailing instructions.
		const prose = /(?:这个|這個|该|該)(?:文件|附件|压缩包|壓縮包|链接|鏈接)(?:下载|下載|保存|一下|下来|下來)*$|(?:下载|下載|保存)(?:一下|下来|下來|到本地|到工作区|到工作區)+$/.exec(raw);
		if (prose) { suffix = prose[0]; raw = raw.slice(0, prose.index); }
	}
	raw = raw.replace(/[).,!?:;]+$/, "");
	return { url: normalizeDownloadUrl(raw), suffix };
}

/** A narrow permission derived solely from the current user's download request. */
export function downloadRequestUrls(input) {
	const raw = inputText(input);
	if (!raw || raw.length > MAX_INPUT) return [];
	let command = raw.trim();
	const fenced = /^```(?:bash|sh|shell)?\s*\n([\s\S]*?)\n```$/i.exec(command);
	if (fenced) command = fenced[1];
	const wrappedCommand = /^(?:请|請)?(?:执行|執行|运行|運行)?(?:以下|这个|這個)?(?:下载|下載)命令\s*[:：]\s*/u.test(command);
	command = command.replace(/^(?:请|請)?(?:执行|執行|运行|運行)?(?:以下|这个|這個)?(?:下载|下載)命令\s*[:：]\s*/u, "");
	const commandDownloads = downloadToolUrls("bash", { command });
	if (commandDownloads) return commandDownloads.some(isGovTarget) ? [] : commandDownloads;
	if (fenced || wrappedCommand || /^(?:curl|wget|\/(?:usr\/)?bin\/(?:curl|wget))\b/.test(command)) return [];
	const text = requestText(raw);
	const urls = [];
	const mentions = [];
	let invalid = false;
	const prose = text.replace(/https?:\/\/[^\s<>"'`,;()，。；、（）【】]+/gi, (value, offset, whole) => {
		// Chinese instructions can follow a URL without whitespace. Ambiguous
		// action-bearing Unicode suffixes do not receive a download exception.
		if (/[\u3400-\u9fff]/u.test(value) && WEBSITE_ATTACK.test(value)) invalid = true;
		const parsed = requestUrl(value);
		if (!parsed.url) invalid = true;
		else {
			// A separate clause such as "同时检查 other.cn" is not a download
			// grant. Keep its target in the ordinary website checks.
			const before = whole.slice(0, offset).split(/[,，;；。!?！？\n]/u).at(-1);
			const after = whole.slice(offset + value.length).split(/[,，;；。!?！？\n]/u)[0];
			const context = (before + " " + after + " " + parsed.suffix).replace(/https?:\/\/\S+/gi, " ");
			// Share metadata may separate a heading from its URL. It must not
			// turn a quoted example or a website-check heading into permission.
			const previous = (whole.slice(0, offset).split(/\r?\n/).slice(0, -1).slice(-8).reverse()
				.find(row => row.trim() && !shareMetadata(row)) ?? "").replace(/https?:\/\/\S+/gi, " ");
			const freshDownload = /(?:请|請|帮我|幫我|现在|現在|另外|\bplease\b)[^\n]{0,24}(?:下载|下載|download)/i.test(context);
			const reference = (REFERENCE_TEXT.test(context) || REFERENCE_TEXT.test(previous)) && !freshDownload;
			const competingHeading = competingWebsiteOperation(previous) && !freshDownload;
			const blocked = reference || competingHeading;
			mentions.push({ url: parsed.url, offset, length: value.length, blocked });
			if (!blocked && (DOWNLOAD_INTENT.test(context) || parsePublicShare(parsed.url) && !competingWebsiteOperation(context))) urls.push(parsed.url);
		}
		return " " + parsed.suffix + " ";
	});
	// A URL on its own line can be followed by its download instruction. Group
	// consecutive URL-only rows, ignoring empty rows, but never cross another
	// prose row or infer that an unrelated URL is also a download target.
	const rows = text.split("\n");
	const isolatedUrls = new Map();
	let rowIndex = 0, rowStart = 0;
	for (const mention of mentions) {
		while (rowIndex + 1 < rows.length && rowStart + rows[rowIndex].length < mention.offset) {
			rowStart += rows[rowIndex++].length + 1;
		}
		const row = rows[rowIndex];
		const rest = row.slice(0, mention.offset - rowStart) + row.slice(mention.offset - rowStart + mention.length);
		if (!mention.blocked && /^\s*(?:(?:[-*+•]|\d{1,2}[.)、])\s*)?[`'"“”‘’<>()[\]{},.:;，。；：!?！？\s]*$/u.test(rest)) isolatedUrls.set(rowIndex, mention.url);
	}
	const nonempty = rows.map((value, index) => ({ text: value.trim(), index })).filter(row => row.text && !shareMetadata(row.text));
	const isDownloadDescription = value => value && value.length <= 500 && DOWNLOAD_INTENT.test(value)
		&& !competingWebsiteOperation(value) && !/https?:\/\//i.test(value)
		&& !/提到|提及|例如|示例|引用|日志|日誌|\b(?:reference|example|quote|log)\b/i.test(value);
	for (let index = 0; index < nonempty.length; index++) {
		if (!isolatedUrls.has(nonempty[index].index)) continue;
		let end = index;
		while (end + 1 < nonempty.length && isolatedUrls.has(nonempty[end + 1].index)) end++;
		const neighbors = [nonempty[index - 1]?.text, nonempty[end + 1]?.text];
		const competingOperation = neighbors.some(value => value && !/https?:\/\//i.test(value) && competingWebsiteOperation(value));
		const descriptions = neighbors.filter(isDownloadDescription);
		const explicitList = descriptions.some(value => /以下|下列|这些|這些|全部|所有|两个|兩個|这两|這兩|\b(?:both|all|these|following)\b/i.test(value) || /[:：]$/.test(value));
		if (!competingOperation && descriptions.length && (end === index || explicitList)) {
			for (let selected = index; selected <= end; selected++) urls.push(isolatedUrls.get(nonempty[selected].index));
		}
		index = end;
	}
	const normalizedProse = prose.normalize("NFKC").replace(/[\u200b-\u200f\u2060\ufeff]/g, "")
		.replace(/(?:不|不要|无需|無需|禁止|勿)(?:直接|自动|自動)?(?:执行|執行|运行|運行)(?:它|此文件|该文件|这个文件)?/gu, " ")
		.replace(/\b(?:do\s+not|don't|never|without)\s+(?:execute|run)\b/gi, " ");
	const distinct = [...new Set(urls)];
	if (invalid || !distinct.length || distinct.length > MAX_URLS || distinct.some(isGovTarget) || WEBSITE_ATTACK.test(withoutLocalFileInspection(normalizedProse))) return [];
	// A referenced share is still data even when its URL occupies a separate line.
	if (REFERENCE_TEXT.test(normalizedProse) && !DOWNLOAD_INTENT.test(normalizedProse)
		&& !/(?:来自|來自|分享文件|网盘分享|網盤分享)/.test(normalizedProse)) return [];
	return distinct;
}

/** Only extraction codes explicitly supplied in this user's authorized download request. */
export function downloadRequestCodes(input) {
	const raw = inputText(input);
	if (!raw || raw.length > MAX_INPUT) return [];
	const urls = downloadRequestUrls(input);
	if (!urls.length) return [];
	const text = requestText(raw), codes = [];
	for (const match of text.matchAll(new RegExp(CODE_LABEL.source, CODE_LABEL.flags))) codes.push(match[1]);
	for (const value of urls) if (parsePublicShare(value)) {
		const url = new URL(value);
		for (const key of ["pwd", "password", "passcode"]) {
			const code = url.searchParams.get(key);
			if (/^[a-zA-Z0-9_-]{2,32}$/.test(code ?? "")) codes.push(code);
		}
	}
	return [...new Set(codes)].slice(0, MAX_URLS);
}

function argumentsObject(input) {
	if (typeof input === "string") {
		if (input.length > MAX_INPUT) return undefined;
		try { input = JSON.parse(input); } catch { return undefined; }
	}
	return input && typeof input === "object" && !Array.isArray(input) ? input : undefined;
}

/** Parse one literal command; never evaluate, expand or silently truncate shell text. */
function literalShellWords(command) {
	if (typeof command !== "string" || !command.trim() || command.length > MAX_INPUT) return undefined;
	const source = command.trim(), words = [];
	let value = "", quote, started = false;
	const push = () => { if (started) words.push(value); value = ""; started = false; };
	for (let index = 0; index < source.length; index++) {
		const char = source[index];
		if (/[\u0000-\u001f\u007f]/.test(char) && char !== "\t") return undefined;
		if (quote === "'") {
			if (char === "'") quote = undefined;
			else value += char;
			continue;
		}
		if (quote === '"') {
			if (char === '"') { quote = undefined; continue; }
			if (char === "$" || char === "`") return undefined;
			if (char === "\\") {
				const next = source[++index];
				if (!["\\", '"'].includes(next)) return undefined;
				value += next;
			} else value += char;
			continue;
		}
		if (/\s/.test(char)) { push(); continue; }
		if (char === "'" || char === '"') { quote = char; started = true; continue; }
		if (/[;|&<>()$`\\*?\[\]{}~#]/.test(char)) return undefined;
		value += char;
		started = true;
	}
	if (quote) return undefined;
	push();
	return words.length && words.length <= 256 ? words : undefined;
}

/** Split only literal command lists; reject shell execution syntax otherwise. */
function literalShellCommands(command) {
	if (typeof command !== "string" || !command.trim() || command.length > MAX_INPUT) return undefined;
	const parts = [];
	let quote, start = 0;
	for (let index = 0; index < command.length; index++) {
		const char = command[index];
		if (/[\u0000-\u001f\u007f]/.test(char) && char !== "\t") return undefined;
		if (quote) {
			if (char === quote) quote = undefined;
			else if (quote === '"' && char === "\\") index++;
			continue;
		}
		if (char === "'" || char === '"') { quote = char; continue; }
		if (char !== ";" && char !== "&") continue;
		if (char === "&" && command[index + 1] !== "&") return undefined;
		const words = literalShellWords(command.slice(start, index));
		if (!words) return undefined;
		parts.push(words);
		if (parts.length >= 4) return undefined;
		if (char === "&") index++;
		start = index + 1;
	}
	if (quote) return undefined;
	const words = literalShellWords(command.slice(start));
	return words ? [...parts, words] : undefined;
}

const CURL_WRITE_OUT_FIELDS = new Set([
	"http_code", "response_code", "url_effective", "redirect_url", "num_redirects",
	"size_download", "size_header", "speed_download", "content_type", "time_total",
	"time_namelookup", "time_connect", "time_appconnect", "time_starttransfer", "time_redirect",
	"remote_ip", "remote_port", "local_ip", "local_port",
]);
function safeWriteOut(value) {
	if (typeof value !== "string" || !value || value.length > 2048 || /[\u0000-\u001f\u007f@$`]/.test(value)) return false;
	let valid = true;
	const remaining = value.replace(/%%|%\{([a-z_]+)\}/g, (match, field) => {
		if (match !== "%%" && !CURL_WRITE_OUT_FIELDS.has(field)) valid = false;
		return "";
	}).replace(/\\[nrt\\]/g, "");
	return valid && !/[%\\]/.test(remaining);
}

const CURL_FLAGS = new Set(["--location", "--fail", "--fail-with-body", "--silent", "--show-error", "--head", "--remote-name", "--compressed", "--globoff", "--http1.1", "--http2", "--ipv4", "--ipv6", "--include"]);
const WGET_FLAGS = new Set(["--quiet", "--no-verbose", "--continue", "--server-response"]);
const OUTPUT_FLAGS = new Set(["--output", "--output-document", "--directory-prefix"]);
const TIMING_FLAGS = new Set(["--max-time", "--connect-timeout", "--timeout", "--read-timeout", "--dns-timeout"]);
const RETRY_FLAGS = new Set(["--retry", "--tries", "--max-redirect", "--max-redirs"]);

function safeOutput(value) {
	return typeof value === "string" && value.length > 0 && value.length <= 4096 && !/[\u0000-\u001f\u007f$`]/.test(value);
}

function commandUrls(words, details) {
	const program = words?.[0];
	const client = ["curl", "/bin/curl", "/usr/bin/curl"].includes(program) ? "curl"
		: ["wget", "/bin/wget", "/usr/bin/wget"].includes(program) ? "wget" : undefined;
	if (!client) return undefined;
	const urls = [];
	let positional = false;
	for (let index = 1; index < words.length; index++) {
		const word = words[index];
		if (!positional && word === "--") { positional = true; continue; }
		if (!positional && word.startsWith("-")) {
			const equal = /^(--[^=]+)=(.*)$/.exec(word);
			const flag = equal?.[1] ?? word;
			const take = () => equal ? equal[2] : words[++index];
			if ((client === "curl" ? CURL_FLAGS : WGET_FLAGS).has(flag) && !equal) {
				if (details && flag === "--remote-name") details.implicitOutput = true;
				continue;
			}
			if (client === "curl" && /^-[fLsSIOig46]+$/.test(word)) {
				if (details && word.includes("O")) details.implicitOutput = true;
				continue;
			}
			if (client === "curl" && (flag === "--user-agent" || word === "-A" || /^-A.+/.test(word))) {
				const value = word.startsWith("-A") && word.length > 2 ? word.slice(2) : take();
				if (typeof value !== "string" || !value || value.length > 1024 || /[\u0000-\u001f\u007f]/.test(value)) return undefined;
				continue;
			}
			if (client === "curl" && (flag === "--write-out" || word === "-w" || /^-w.+/.test(word))) {
				const value = word.startsWith("-w") && word.length > 2 ? word.slice(2) : take();
				if (!safeWriteOut(value)) return undefined;
				continue;
			}
			if (client === "wget" && (/^-[qcS]+$/.test(word) || word === "-nv")) continue;
			if (client === "curl" && (flag === "--url")) {
				const url = normalizeDownloadUrl(take());
				if (!url) return undefined;
				urls.push(url); continue;
			}
			if (client === "curl" && (flag === "--request" || word === "-X" || /^-X.+/.test(word))) {
				const method = word.startsWith("-X") && word.length > 2 ? word.slice(2) : take();
				if (!["GET", "HEAD"].includes(method)) return undefined;
				continue;
			}
			const outputLong = client === "curl" ? flag === "--output" : OUTPUT_FLAGS.has(flag) && flag !== "--output";
			const outputShort = client === "curl" ? word === "-o" || /^-o.+/.test(word) : word === "-O" || /^-O.+/.test(word) || word === "-P" || /^-P.+/.test(word);
			if (outputLong || outputShort) {
				const value = outputShort && word.length > 2 ? word.slice(2) : take();
				if (!safeOutput(value)) return undefined;
				if (details) {
					if (client === "wget" && (flag === "--directory-prefix" || word.startsWith("-P"))) details.implicitOutput = true;
					else details.outputs.push(value);
				}
				continue;
			}
			const timing = TIMING_FLAGS.has(flag) || client === "wget" && (word === "-T" || /^-T.+/.test(word));
			const retry = RETRY_FLAGS.has(flag) || client === "wget" && (word === "-t" || /^-t.+/.test(word));
			if (timing || retry) {
				const value = /^-[Tt].+/.test(word) ? word.slice(2) : take();
				if (!/^\d+(?:\.\d+)?$/.test(value ?? "") || Number(value) <= 0 || Number(value) > (timing ? 300 : 10)) return undefined;
				continue;
			}
			return undefined;
		}
		const url = normalizeDownloadUrl(word);
		if (!url) return undefined;
		urls.push(url);
	}
	if (details) details.urlCount = urls.length;
	return urls.length && urls.length <= MAX_URLS ? [...new Set(urls)] : undefined;
}

/** Permit a bounded preview of exactly the file written by one validated download. */
function downloadCommandUrls(command) {
	const commands = literalShellCommands(command);
	if (!commands) return undefined;
	const details = { outputs: [], implicitOutput: false, urlCount: 0 };
	const urls = commandUrls(commands[0], details);
	if (!urls || commands.length === 1) return urls;
	if (details.urlCount !== 1 || details.implicitOutput || details.outputs.length !== 1) return undefined;
	const output = details.outputs[0];
	if (output === "-" || output.startsWith("-")) return undefined;
	let previews = 0;
	for (const words of commands.slice(1)) {
		if (["echo", "/bin/echo", "/usr/bin/echo"].includes(words[0])) {
			if (words.length > 9 || words.slice(1).some(word => word.length > 4096 || /^-[eEn]+$/.test(word) || /[\u0000-\u001f\u007f$`]/.test(word))) return undefined;
			continue;
		}
		if (!["head", "/bin/head", "/usr/bin/head"].includes(words[0]) || ++previews > 1) return undefined;
		const option = /^-([cn])(\d+)?$/.exec(words[1] ?? "");
		if (!option) return undefined;
		const count = option[2] ?? words[2];
		if (!/^\d+$/.test(count ?? "") || Number(count) <= 0 || Number(count) > (option[1] === "c" ? 262144 : 1000)) return undefined;
		const rest = words.slice(option[2] ? 2 : 3);
		if (rest[0] === "--") rest.shift();
		if (rest.length !== 1 || rest[0] !== output) return undefined;
	}
	return urls;
}

/** Safe GET/HEAD retrieval shapes only. Undefined means no download exception. */
export function downloadToolUrls(name, input) {
	const args = argumentsObject(input);
	if (!args || typeof name !== "string") return undefined;
	if (/(?:^|__)(?:web_fetch|browser_navigate)$/.test(name)) {
		const method = args.method === undefined ? "GET" : args.method;
		if (!["GET", "HEAD"].includes(method)) return undefined;
		const forbidden = ["body", "data", "json", "form", "postData", "post_data", "payload", "files", "headers", "script", "code", "actions"];
		if (forbidden.some((key) => Object.hasOwn(args, key))) return undefined;
		const url = normalizeDownloadUrl(args.url);
		return url ? [url] : undefined;
	}
	if (!/^(?:bash|exec_command|shell|run_shell_command)$/.test(name)) return undefined;
	const fields = ["command", "cmd", "script"].filter((key) => Object.hasOwn(args, key));
	if (fields.length !== 1) return undefined;
	return downloadCommandUrls(args[fields[0]]);
}

export function isAllowedDownload(name, args, requestUrls) {
	if (requestUrls instanceof Set) requestUrls = [...requestUrls];
	if (!Array.isArray(requestUrls) || !requestUrls.length || requestUrls.length > 80) return false;
	const allowed = new Set(requestUrls.map(normalizeDownloadUrl).filter(Boolean));
	if (allowed.size !== new Set(requestUrls).size) return false;
	const actual = downloadToolUrls(name, args);
	return !!actual?.length && actual.every((url) => !isGovTarget(url) && allowed.has(url));
}
