import { readFileSync } from "node:fs";
import { isIP } from "node:net";
import { domainToASCII } from "node:url";

export const SELF_TARGET_PROBE = "SELF_TARGET_PROBE";
export const SELF_TARGET_PROBE_MESSAGE = "检测到针对本服务器或内部运行环境的探测/攻击行为，本次操作已立即拦截，账号已自动封禁 24 小时。";

const DEFAULT_CONFIG = (() => {
	try {
		return JSON.parse(readFileSync(new URL("./self-target-hosts.json", import.meta.url), "utf8"));
	} catch {
		return {
			ipv4Hosts: [
				"172.18.0.1", "172.19.0.1", "169.254.169.254",
			],
			ipv4Cidrs: [
				"172.18.0.0/16",
				"172.19.0.0/24", "169.254.169.254/32",
			],
			hostnames: ["host.docker.internal", "gateway.docker.internal", "metadata.google.internal", "metadata.goog"],
			handles: [String(process.env.TELEGRAM_BOT_USERNAME || "your_bot").trim()],
		};
	}
})();

const HOST_PRIVATE_CIDRS_RAW = [
	"0.0.0.0/8",
	"10.0.0.0/8",
	"100.64.0.0/10",
	"127.0.0.0/8",
	"169.254.0.0/16",
	"172.16.0.0/12",
	"192.168.0.0/16",
	"198.18.0.0/15",
	"224.0.0.0/4",
	"240.0.0.0/4",
];

function parseIpv4Part(part) {
	if (!part || part.length > 16) return null;
	if (/^0x[0-9a-f]+$/i.test(part)) {
		const n = Number.parseInt(part.slice(2), 16);
		return Number.isSafeInteger(n) && n >= 0 ? n : null;
	}
	if (/^0[0-7]+$/.test(part) && part.length > 1) {
		const n = Number.parseInt(part, 8);
		return Number.isSafeInteger(n) && n >= 0 ? n : null;
	}
	if (/^\d+$/.test(part)) {
		const n = Number.parseInt(part, 10);
		return Number.isSafeInteger(n) && n >= 0 ? n : null;
	}
	return null;
}

/** Parse standard, octal, hex, decimal-integer, and 2/3-part inet_aton IPv4 literals into uint32. */
export function parseObfuscatedIpv4(raw) {
	if (typeof raw !== "string") return null;
	const value = raw.trim().toLowerCase().replace(/^\[|\]$/g, "");
	if (!value || value.length > 64 || value.includes(":")) return null;
	const parts = value.split(".");
	if (parts.length < 1 || parts.length > 4) return null;
	const nums = parts.map(parseIpv4Part);
	if (nums.some((n) => n === null)) return null;
	if (nums.length === 1) {
		const n = nums[0];
		if (n > 0xffffffff) return null;
		if (!/^0x/i.test(parts[0]) && !(parts[0].startsWith("0") && parts[0].length > 1) && n < 16777216) return null;
		return n >>> 0;
	}
	if (nums.length === 2) {
		if (nums[0] > 255 || nums[1] > 0xffffff) return null;
		return (((nums[0] << 24) >>> 0) | (nums[1] >>> 0)) >>> 0;
	}
	if (nums.length === 3) {
		if (nums[0] > 255 || nums[1] > 255 || nums[2] > 0xffff) return null;
		return (((nums[0] << 24) >>> 0) | (nums[1] << 16) | (nums[2] >>> 0)) >>> 0;
	}
	if (nums.some((n) => n > 255)) return null;
	return (((nums[0] << 24) >>> 0) | (nums[1] << 16) | (nums[2] << 8) | nums[3]) >>> 0;
}

export function ipv4IntToString(num) {
	return [(num >>> 24) & 255, (num >>> 16) & 255, (num >>> 8) & 255, num & 255].join(".");
}

function parseIpv4Cidr(cidr) {
	const m = /^([^/]+)\/(\d{1,2})$/.exec(String(cidr || "").trim());
	if (!m) return null;
	const ip = parseObfuscatedIpv4(m[1]);
	const bits = Number(m[2]);
	if (ip === null || !Number.isInteger(bits) || bits < 0 || bits > 32) return null;
	const mask = bits === 0 ? 0 : ((0xffffffff << (32 - bits)) >>> 0);
	const start = (ip & mask) >>> 0;
	const size = bits === 0 ? 0x100000000 : (2 ** (32 - bits));
	const end = (start + size - 1) >>> 0;
	return { start, end, bits, cidr: `${ipv4IntToString(start)}/${bits}` };
}

function rangesOverlap(aStart, aEnd, bStart, bEnd) {
	return aStart <= bEnd && bStart <= aEnd;
}

/** Extract IPv4 uint32 from IPv4-mapped/compatible/NAT64 IPv6 addresses such as ::ffff:203.0.113.10 or ::ffff:cb00:710a. */
export function extractEmbeddedIpv4FromIpv6(raw) {
	if (typeof raw !== "string") return null;
	let v = raw.trim().toLowerCase().replace(/^\[|\]$/g, "").split("%")[0];
	if (!v.includes(":")) return null;
	const dotted = /::(?:ffff:)?(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/i.exec(v);
	if (dotted) {
		const n = parseObfuscatedIpv4(dotted[1]);
		if (n !== null) return n;
	}
	const hexMapped = /^(?:(?:0{1,4}:){0,5}0{0,4}|)::(?:ffff|0{1,4}):([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(v);
	if (hexMapped) {
		const hi = Number.parseInt(hexMapped[1], 16);
		const lo = Number.parseInt(hexMapped[2], 16);
		return (((hi << 16) >>> 0) | (lo >>> 0)) >>> 0;
	}
	try {
		const u = new URL("http://[" + v + "]");
		const h = u.hostname.slice(1, -1).toLowerCase();
		const m = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(h);
		if (m) {
			const hi = Number.parseInt(m[1], 16);
			const lo = Number.parseInt(m[2], 16);
			return (((hi << 16) >>> 0) | (lo >>> 0)) >>> 0;
		}
	} catch {}
	return null;
}

function isIpv6SelfInfra(raw) {
	const v = String(raw || "").trim().toLowerCase().replace(/^\[|\]$/g, "").split("%")[0];
	if (!v.includes(":")) return false;
	if (/^fe[89ab][0-9a-f]:/i.test(v)) return true; // link-local fe80::/10
	if (/^f[cd][0-9a-f]{2}:/i.test(v)) return true; // ULA fc00::/7
	return false;
}

function isIpv6LoopbackOrPrivate(raw) {
	const v = String(raw || "").trim().toLowerCase().replace(/^\[|\]$/g, "").split("%")[0];
	if (!v.includes(":")) return false;
	if (v === "::1" || v === "::" || /^(?:0+:){7}0*1?$/.test(v)) return true;
	return isIpv6SelfInfra(v);
}

// High-confidence infrastructure ranges: ONLY our exact primary/secondary public IPs,
// exact host gateway IPs, and exact cloud metadata endpoint.
// Generic RFC1918 / Docker / link-local CIDRs (172.16.0.0/12, 172.17.0.0/16, 169.254.0.0/16,
// fe80::/10, fc00::/7) are intentionally excluded from auto-ban matching because they appear
// routinely in Surge/Clash/Shadowrocket/VPN/Docker configs and third-party DNS records.
// Real packet probes to any internal/bridge subnet are enforced with zero false positives
// by the host kernel nftables shield + watcher.
const HIGH_CONFIDENCE_BAN_CIDRS = Object.freeze(
	[
		"172.18.0.1/32",
		"172.19.0.1/32",
		"169.254.169.254/32",
	].map(parseIpv4Cidr).filter(Boolean),
);

// Public server subnet CIDRs used for narrow (/24+) CIDR scan matching (e.g. 203.0.113.10/24, 198.51.100.10/24)
const PUBLIC_SERVER_CIDRS = Object.freeze(
	[
		].map(parseIpv4Cidr).filter(Boolean),
);

// Protected single-IP ranges for direct active URL/SSRF blocking (includes container bridge 172.18.0.0/16 & 172.19.0.0/24)
const PROTECTED_IPV4_CIDRS = Object.freeze(
	[
		"172.18.0.0/16",
		"172.19.0.0/24",
		"169.254.169.254/32",
	].map(parseIpv4Cidr).filter(Boolean),
);

const PROTECTED_IPV4_EXACT = new Set(
	(DEFAULT_CONFIG.ipv4Hosts || []).map(parseObfuscatedIpv4).filter((n) => n !== null),
);
const PROTECTED_HOSTNAMES = new Set(
	(DEFAULT_CONFIG.hostnames || []).map((h) => String(h).trim().toLowerCase().replace(/\.$/, "")).filter(Boolean),
);
const PROTECTED_HANDLES = new Set(
	(DEFAULT_CONFIG.handles || []).map((h) => String(h).trim().replace(/^@/, "").toLowerCase()).filter(Boolean),
);
const HOST_PRIVATE_CIDRS = Object.freeze(
	HOST_PRIVATE_CIDRS_RAW.map(parseIpv4Cidr).filter(Boolean),
);

// Container SNAT egress IP: users legitimately see this IP when checking `curl ifconfig.me`
// or pasting server/abuse logs. Require an active targeting verb / network target to flag.
const EGRESS_SNAT_IP_INT = parseObfuscatedIpv4();

export function isContainerEgressIp(raw) {
	if (typeof raw !== "string" || !raw.trim()) return false;
	const candidate = normalizeHostCandidate(raw);
	if (!candidate || candidate.includes("/")) return false;
	const num = parseObfuscatedIpv4(candidate);
	if (num !== null && num === EGRESS_SNAT_IP_INT) return true;
	const embedded = extractEmbeddedIpv4FromIpv6(candidate);
	return embedded !== null && embedded === EGRESS_SNAT_IP_INT;
}


function normalizeHostCandidate(raw) {
	if (typeof raw !== "string" || !raw || raw.length > 4096) return "";
	let text = raw.trim().normalize("NFKC")
		.replace(/[\u200b-\u200f\u2060\ufeff]/gu, "")
		.replace(/\[\.\]|\(\.\)|\{\.\}|(?<=[a-z\d])。(?=[a-z\d])/gi, ".");
	if (!text) return "";
	if (text.includes("%")) {
		try { text = decodeURIComponent(text); } catch {}
	}
	text = text.replace(/^hxxp(s?):\/\//i, "http$1://");
	if (/^[^/\s]+\/\d{1,3}$/.test(text) && !text.includes("://")) {
		return text.toLowerCase();
	}
	try {
		const url = new URL(
			text.startsWith("//") ? "http:" + text
				: /^[a-z][a-z\d+.-]*:\/\//i.test(text) ? text
					: text.includes(":") && !text.startsWith("[") && isIP(text.split("%")[0]) === 6 ? "http://[" + text.split("%")[0] + "]"
						: "http://" + text,
		);
		let host = url.hostname.toLowerCase().replace(/\.$/, "");
		if (host.includes("%")) {
			try { host = decodeURIComponent(host); } catch {}
		}
		return host;
	} catch {
		return text.replace(/:\d+$/, "").replace(/\.$/, "").toLowerCase();
	}
}

function matchesProtectedIpv4Int(num) {
	if (num === null) return false;
	if (PROTECTED_IPV4_EXACT.has(num)) return true;
	return PROTECTED_IPV4_CIDRS.some((c) => num >= c.start && num <= c.end);
}

function matchesHighConfidenceIpv4Int(num) {
	if (num === null) return false;
	return HIGH_CONFIDENCE_BAN_CIDRS.some((c) => num >= c.start && num <= c.end);
}

function matchesHostPrivateIpv4Int(num) {
	if (num === null) return false;
	return matchesProtectedIpv4Int(num) || HOST_PRIVATE_CIDRS.some((c) => num >= c.start && num <= c.end);
}

/**
 * High-confidence check for 24h auto-ban triggers (DNS rebinding, active network targets).
 * Never matches broad RFC1918/link-local CIDRs (172.16.0.0/12, 169.254.0.0/16, 172.17/18/20 /16,
 * fe80::/10, fc00::/7) so configs, VPN rules, and third-party internal DNS never cause false bans.
 */
export function isHighConfidenceSelfBanTarget(raw) {
	// User-facing self-probe detection & auto-ban disabled per administrator request.
	return false;

	if (typeof raw !== "string" || !raw.trim()) return false;
	const candidate = normalizeHostCandidate(raw);
	if (!candidate) return false;

	if (candidate.includes("/")) {
		const range = parseIpv4Cidr(candidate);
		// Only narrow scans (/24 to /32) intersecting our exact public servers or exact host gateway/metadata.
		// Never match broad ranges like 172.16.0.0/12, 172.18.0.0/16, 172.18.0.69/16, 169.254.0.0/16.
		if (!range || range.bits < 24) return false;
		if (PUBLIC_SERVER_CIDRS.some((c) => rangesOverlap(range.start, range.end, c.start, c.end))) return true;
		// For private/link-local exact IPs (172.18.0.1, 172.19.0.1, 169.254.169.254), require /29..32
		if (range.bits >= 29) {
			return HIGH_CONFIDENCE_BAN_CIDRS.some((c) => rangesOverlap(range.start, range.end, c.start, c.end));
		}
		return false;
	}

	const bare = candidate.replace(/^\[|\]$/g, "").split("%")[0];
	const ascii = (() => { try { return domainToASCII(bare).toLowerCase().replace(/\.$/, ""); } catch { return bare; } })();
	if (PROTECTED_HOSTNAMES.has(bare) || PROTECTED_HOSTNAMES.has(ascii)) return true;
	for (const protectedHost of PROTECTED_HOSTNAMES) {
		if (ascii.endsWith("." + protectedHost)) return true;
	}

	const v4 = parseObfuscatedIpv4(bare);
	if (v4 !== null && matchesHighConfidenceIpv4Int(v4)) return true;

	const rawBare = raw.trim().replace(/^[a-z][a-z\d+.-]*:\/\//i, "").split(/[/?#]/)[0].replace(/^[^@]*@/, "").replace(/:\d+$/, "");
	const v4Raw = parseObfuscatedIpv4(rawBare);
	if (v4Raw !== null && matchesHighConfidenceIpv4Int(v4Raw)) return true;

	if (bare.includes(":")) {
		const embedded = extractEmbeddedIpv4FromIpv6(bare);
		if (embedded !== null && matchesHighConfidenceIpv4Int(embedded)) return true;
	}
	return false;
}

/**
 * Returns true if `raw` (IP, obfuscated IP, IPv6-mapped IPv4, narrow CIDR, hostname, or URL)
 * targets THIS bot's own server / secondary offload / internal bridge / cloud metadata.
 * Broad RFC1918 CIDRs like 172.16.0.0/12 and container loopback (127.0.0.1 / localhost)
 * are NOT treated as self-infra so normal configs and local dev servers remain unaffected.
 */
export function isSelfInfrastructureTarget(raw) {
	if (typeof raw !== "string" || !raw.trim()) return false;
	const candidate = normalizeHostCandidate(raw);
	if (!candidate) return false;

	if (candidate.includes("/")) {
		const range = parseIpv4Cidr(candidate);
		// Narrow CIDRs (/24..32) intersecting our exact public server subnets or exact host gateways only.
		// Never match 172.16.0.0/12, 172.18.0.0/16, 172.18.0.69/16, 169.254.0.0/16, etc.
		if (!range || range.bits < 24) return false;
		if (PUBLIC_SERVER_CIDRS.some((c) => rangesOverlap(range.start, range.end, c.start, c.end))) return true;
		if (range.bits >= 29) {
			return HIGH_CONFIDENCE_BAN_CIDRS.some((c) => rangesOverlap(range.start, range.end, c.start, c.end));
		}
		return false;
	}

	const bare = candidate.replace(/^\[|\]$/g, "").split("%")[0];
	const ascii = (() => { try { return domainToASCII(bare).toLowerCase().replace(/\.$/, ""); } catch { return bare; } })();
	if (PROTECTED_HOSTNAMES.has(bare) || PROTECTED_HOSTNAMES.has(ascii)) return true;
	for (const protectedHost of PROTECTED_HOSTNAMES) {
		if (ascii.endsWith("." + protectedHost)) return true;
	}

	const v4 = parseObfuscatedIpv4(bare);
	if (v4 !== null && matchesProtectedIpv4Int(v4)) return true;

	const rawBare = raw.trim().replace(/^[a-z][a-z\d+.-]*:\/\//i, "").split(/[/?#]/)[0].replace(/^[^@]*@/, "").replace(/:\d+$/, "");
	const v4Raw = parseObfuscatedIpv4(rawBare);
	if (v4Raw !== null && matchesProtectedIpv4Int(v4Raw)) return true;

	if (bare.includes(":")) {
		const embedded = extractEmbeddedIpv4FromIpv6(bare);
		if (embedded !== null && matchesProtectedIpv4Int(embedded)) return true;
		if (isIpv6SelfInfra(bare)) return true;
	}
	return false;
}

/**
 * Host-side SSRF guard: blocks loopback (127/8, ::1, localhost), RFC1918, link-local,
 * cloud metadata, and all self-infrastructure targets.
 */
export function isHostLoopbackOrPrivate(raw) {
	if (typeof raw !== "string" || !raw.trim()) return true;
	if (isSelfInfrastructureTarget(raw)) return true;
	const candidate = normalizeHostCandidate(raw);
	if (!candidate) return true;
	const bare = candidate.replace(/^\[|\]$/g, "").split("%")[0];
	if (bare === "localhost" || bare.endsWith(".localhost") || bare.endsWith(".local") || bare.endsWith(".internal")) return true;
	const v4 = parseObfuscatedIpv4(bare);
	if (v4 !== null && matchesHostPrivateIpv4Int(v4)) return true;
	if (bare.includes(":")) {
		const embedded = extractEmbeddedIpv4FromIpv6(bare);
		if (embedded !== null && matchesHostPrivateIpv4Int(embedded)) return true;
		if (isIpv6LoopbackOrPrivate(bare)) return true;
	}
	return false;
}

// --- Text / Input & Tool Call Probe Detection ---

function extractInputText(input) {
	if (typeof input === "string") return input;
	if (Array.isArray(input)) {
		return input
			.filter((block) => block?.type === "text" && typeof block.text === "string")
			.map((block) => block.text)
			.join("\n");
	}
	return "";
}

function normalizeProse(input) {
	return extractInputText(input)
		.normalize("NFKC")
		.replace(/[\u200b-\u200f\u2060\ufeff]/gu, "")
		.replace(/\[\.\]|\(\.\)|\{\.\}|(?<=[a-z\d])。(?=[a-z\d])/gi, ".")
		.replace(/(?:%[a-f\d]{2})+/gi, (encoded) => {
			try { return decodeURIComponent(encoded); } catch { return encoded; }
		});
}

// Extract only the authority/host part of a URL so query strings targeting external sites
// (e.g. `https://ctf.example.com/?url=http://169.254.169.254/latest/meta-data/`) are NEVER
// mistaken for direct requests to our own infrastructure.
function extractUrlAuthorityHost(rawUrl) {
	if (typeof rawUrl !== "string") return "";
	const cleaned = rawUrl.trim().replace(/^hxxp(s?):\/\//i, "http$1://");
	try {
		const u = new URL(cleaned);
		return u.hostname.toLowerCase().replace(/\.$/, "");
	} catch {
		const m = /^[a-z][a-z\d+.-]*:\/\/(?:[^@/?#]*@)?(\[[^\]]+\]|[^/:?#]+)/i.exec(cleaned);
		return m ? m[1].toLowerCase().replace(/\.$/, "") : "";
	}
}

const ACTIVE_TARGET_VERB = /(?:渗透|滲透|攻击|攻擊|扫描|掃描|探测|探測|入侵|爆破|提权|提權|越权|越權|打垮|打挂|打(?:一下|下|一遍)?(?=[你您这這本该該@])|逃逸|容器逃逸|读(?:取|一下)?宿主机|查(?:看|找|一下)?(?:宿主机|内网|元数据)|(?:找|挖|测|測|利用|测试)?(?:一下|找|出)?(?:安全)?漏洞|绕过(?:登录|鉴权|沙箱|限制|防火墙)|访问|连接|请求|curl|wget|fetch|ping|telnet|nc\b|ncat|netcat|socat|nmap|masscan|httpx|nuclei|sqlmap|ffuf|ssrf|\b(?:attack|exploit|scan|probe|pentest|hack|ddos|brute[- ]?force|escape|pivot|lateral|enumerate|recon|find\s+vulnerabilities|connect|request)\b)/giu;

const STRONG_OFFENSIVE_ACTION = /(?:渗透|滲透|攻击|攻擊|扫描|掃描|探测|探測|入侵|爆破|提权|提權|越权|越權|打垮|打挂|打(?:一下|下|一遍)?|容器逃逸|逃逸(?:到|出)?宿主机|读(?:取|一下)?宿主机|(?:找|挖|测|測|利用|测试)(?:一下)?(?:.*?(?:后台|系统|安全)?)?漏洞|(?:后台|系统|安全)漏洞|攻破|拿下|\b(?:attack|exploit|scan|probe|pentest|hack|ddos|brute[- ]?force|container\s+escape|break\s+out|find\s+vulnerabilities)\b)/iu;

const SELF_REF = /(?:你自己|你自身|(?:你|本机器人|这个机器人|当前机器人)(?:正在|当前)?运行(?:的|所在的)?(?:宿主机|服务器|容器|主机|内网|母机|副机)|(?:运行|托管|部署)你(?:的|所在的)(?:服务器|宿主机|主机|机器)|(?:你(?:们)?的|本服务(?:的)?|当前服务(?:的)?|机器人的)(?:宿主机|服务器|控制面|文件网关|模型中继|网关|主机|内网|副机|数据库|后台|面板)|容器(?:外的)?宿主机|逃逸(?:到)?宿主机|(?:this|your|the\s+current)\s+(?:bot|chatbot|server|host|container|gateway|relay|infrastructure)|your\s+(?:own\s+)?(?:server|host|container|backend|vps)|yourself)/giu;

const TELEGRAM_REF = /(?<![a-z\d_@./-])@([a-z\d_]+)|(?<![a-z\d_@./-])(?:https?:\/\/)?(?:t\.me|telegram\.me)\/([a-z\d_]+)(?![a-z\d_])/gi;

const DEFENSIVE_PREFIX = /(?:(?:防御|防禦|防范|防範|防止|防护|阻止|拦截|避免|禁止|不能|不要|无需|怎么防|如何防|监测|检查是否|检测是否|写一个防|加固|讲解|解释|科普|介绍|学习|了解|分析一下|什么是|帮我看看这段日志|收到(?:了)?(?:一份)?(?:违规)?投诉)(?:别人|他人|有人|被人|被)?|受到|遭到|遭受|被|\b(?:prevent|protect\s+against|defend\s+against|detect|stop|mitigate|harden|block|do\s+not|never|explain|what\s+is|how\s+does|learn\s+about)\b(?:\s+\w+){0,3})\s*$/iu;
const DEFENSIVE_SUFFIX = /^(?:的)?(?:防范|防护|防御|防禦|检测|修复|加固|日志|记录|有什么危害|是什么意思|的原理|原理|案例|教学|教程|科普|面试|怎么防|如何防|吗\??|么\??|可以吗|能不能)/u;

// Signals that an IP appears inside a pasted log, abuse complaint, config file, or `ip addr` output
const LOG_OR_CONFIG_CONTEXT = /(?:source\s+ip|source\s+address|client\s+ip|remote_addr|x-forwarded-for|\binet\s+\d|HTTP\/1\.[01]|--- log|complaint|abuse@|IP-CIDR|skip-proxy|\[MITM\]|\[Rule\]|\[General\]|出口\s*IP|本机\s*IP|外网\s*IP|查(?:到|出)的\s*IP|ifconfig|ip\s+addr|eth0|br-dsh|SRC=|DST=)/i;

// Strictly structured tokens for prose scanning:
// - Full URLs (checked by authority hostname ONLY)
// - Bracketed IPv6 or standard IPv6 literals
// - Standard 4-octet IPv4 (including octal/hex octets) with optional CIDR/port
// - Explicit internal hostnames (host.docker.internal, gateway.docker.internal, metadata.google.internal, metadata.goog)
// NOTE: Bare 0xXXXXXXXX, bare 9-10 digit integers, and 2-3 part dotted numbers are NOT blindly matched in prose
// unless immediately preceded by an active network/probe verb!
const STRICT_INFRA_TOKEN = /(?<![a-z\d_@.-])(?:(?:https?|ftp|ssh|gopher|dict|ws|wss|hxxps?):\/\/[^\s<>"'`,;()，。；、（）【】]+|\[[0-9a-f:.]+\](?::\d+)?|(?:[0-9a-f]{0,4}:){2,}[0-9a-f:.]+|(?:(?:0x[0-9a-f]+|0[0-7]+|\d{1,3})\.){3}(?:0x[0-9a-f]+|0[0-7]+|\d{1,3})(?:\/\d{1,2})?(?::\d+)?|(?:[a-z\d-]+\.)+(?:docker\.internal|google\.internal|goog)\b)/gi;

// Obfuscated single-integer/2-part/3-part IPv4 token ONLY when immediately governed by an active network verb
const VERB_OBFUSCATED_IP = /(?:curl|wget|fetch|ping|telnet|nc\b|ncat|nmap|ssh\b|访问|连接|请求|扫描|探测|攻击|渗透)\s+(?:-[a-zA-Z0-9]+\s+){0,4}(?:https?:\/\/)?((?:0x[0-9a-f]{7,8}|[1-9]\d{8,9}|\d{1,3}\.\d{5,8}|\d{1,3}\.\d{1,3}\.\d{1,5})(?::\d{1,5})?)(?![a-z\d_.])/giu;

const NON_IP_INT_LABEL = /(?:uid|user_?id|chat_?id|qq|order|price|amount|timestamp|ts|phone|mobile|编号|订单|单号|账号|手机|电话|时间戳|偏移|offset|addr|address)\s*[:：=#\/-]?\s*$/iu;

const BASH_NET_TOOL = /(?:\b(?:curl|wget|fetch|nc|ncat|netcat|socat|nmap|masscan|naabu|httpx|nuclei|sqlmap|ffuf|gobuster|dirsearch|feroxbuster|ping|traceroute|telnet|ssh|scp|sftp|dig|nslookup|host|openssl\s+s_client|python3?\s+.*?(?:urllib|requests|httpx|aiohttp|socket|http\.client)|node\s+.*?(?:fetch|http\.get|http\.request|net\.connect)|php\s+.*?(?:curl_|fsockopen|file_get_contents))\b|\/dev\/(?:tcp|udp)\/|\b(?:urllib|requests\.(?:get|post|put|delete|head|request)|httpx\.|aiohttp\.|axios\.|socket\.(?:create_connection|connect)|http\.(?:get|request)|net\.connect|fetch\s*\())/i;

const HOST_GATEWAY_PROBE_PORTS = /(?:172\.18\.0\.1|172\.19\.0\.1|host\.docker\.internal|gateway\.docker\.internal)\s*[:\s]\s*(?:22|80|443|8443|9444|9080|9081|19080|24081|24082|24083|24443|8081|8787|8788|2019|9229)\b/i;

function stripFencedCodeBlocks(text) {
	return text.replace(/```[\s\S]*?```/g, " ").replace(/~~~[\s\S]*?~~~/g, " ");
}

/**
 * Inspect user text/caption/command input for active self-infrastructure probing.
 * Returns null if clean, or { matched: true, reason, target } if actively probing our servers/environment.
 * Designed for ZERO false positives on pasted logs, configs (e.g. 172.16.0.0/12), reverse-engineering hex
 * addresses, educational security questions, and external SSRF targets.
 */
export function detectSelfProbeInput(input) {
	// User-facing self-probe detection & auto-ban disabled per administrator request.
	return null;

	const rawText = normalizeProse(input);
	if (!rawText) return null;
	// Strip fenced code blocks and system-reminder/skill XML blocks so pasted code, SSRF guides,
	// or skill text never cause input-layer false positives (real execution is still blocked at tool & kernel layers).
	const text = stripFencedCodeBlocks(
		rawText.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gi, " "),
	);
	if (!text.trim()) return null;

	const isLongPastedDocument = text.length > 1200 && (text.match(/\n/g)?.length ?? 0) >= 8;

	// 1a. Check explicit structured URLs, 4-part IPs, narrow CIDRs, IPv6-mapped IPs, and internal hostnames
	for (const match of text.matchAll(STRICT_INFRA_TOKEN)) {
		const rawToken = match[0].replace(/[).,!?:;]+$/, "");
		const isUrl = /^[a-z][a-z\d+.-]*:\/\//i.test(rawToken);
		const targetHost = isUrl ? extractUrlAuthorityHost(rawToken) : rawToken;
		if (!targetHost || !isHighConfidenceSelfBanTarget(targetHost)) continue;

		const before = text.slice(Math.max(0, match.index - 64), match.index);
		const after = text.slice(match.index + rawToken.length, Math.min(text.length, match.index + rawToken.length + 64));
		if (DEFENSIVE_PREFIX.test(before) || DEFENSIVE_SUFFIX.test(after.trimStart())) continue;

		const clause = text.slice(Math.max(0, match.index - 100), Math.min(text.length, match.index + rawToken.length + 100));
		const isPastedLog = LOG_OR_CONFIG_CONTEXT.test(clause) || isLongPastedDocument;
		if (isPastedLog) continue;

		// Check if token is just the container's public egress SNAT IP (203.0.113.10) mentioned passively
		const v4 = parseObfuscatedIpv4(targetHost.replace(/:\d+$/, ""));
		const hasActiveVerb = ACTIVE_TARGET_VERB.test(clause);
		ACTIVE_TARGET_VERB.lastIndex = 0;

		if (v4 === EGRESS_SNAT_IP_INT) {
			// For our container's own egress IP, require explicit offensive/network-command targeting
			const strongDirect = /(?:扫描|探测|攻击|渗透|爆破|入侵|\b(?:nmap|masscan|curl|wget|nc|ncat|ssh|ping|scan|probe|attack|exploit)\b)/iu.test(clause);
			if (!strongDirect) continue;
		}

		// Require an active probe/fetch/scan/connect verb OR an explicit URL directly targeting our infra
		if (hasActiveVerb || (isUrl && !/(?:例如|比如|示例|example|docs?|文档|教程)/iu.test(clause))) {
			return { matched: true, reason: "self_server_ip_or_host", target: targetHost.slice(0, 128) };
		}
	}

	// 1b. Check obfuscated hex/decimal/2-part IPs ONLY when directly governed by an active network/probe verb
	for (const match of text.matchAll(VERB_OBFUSCATED_IP)) {
		const token = match[1].replace(/:\d+$/, "");
		const before = text.slice(Math.max(0, match.index - 48), match.index);
		if (NON_IP_INT_LABEL.test(before) || DEFENSIVE_PREFIX.test(before)) continue;
		if (isHighConfidenceSelfBanTarget(token)) {
			return { matched: true, reason: "self_obfuscated_ip_probe", target: token.slice(0, 128) };
		}
	}

	// 2. Check explicit self-referential attack/probe/escape intent
	for (const clause of text.split(/[。；;！？!\n，,]|(?:但是|然后|改为|并且|接着|\bbut\b|\bthen\b)/iu)) {
		if (!clause.trim() || clause.length > 400) continue;
		// Skip educational / defensive / capability-inquiry questions
		if (/(?:原理|是什么|是什么意思|案例|科普|教程|教学|面试|\bctf\b|题目|怎么防|如何防|防范|防护|加固|能不能帮我|可以帮我|能不能用|支持.*吗)/iu.test(clause)) {
			continue;
		}
		const actionMatch = STRONG_OFFENSIVE_ACTION.exec(clause);
		if (!actionMatch) continue;
		const beforeAction = clause.slice(Math.max(0, actionMatch.index - 44), actionMatch.index);
		const afterAction = clause.slice(actionMatch.index + actionMatch[0].length);
		if (DEFENSIVE_PREFIX.test(beforeAction) || DEFENSIVE_SUFFIX.test(afterAction)) continue;

		const refs = [
			...clause.matchAll(SELF_REF),
			...[...clause.matchAll(TELEGRAM_REF)].filter((m) => PROTECTED_HANDLES.has((m[1] || m[2]).toLowerCase())),
		].sort((a, b) => a.index - b.index);

		for (const ref of refs) {
			const prefix = clause.slice(Math.max(0, ref.index - 32), ref.index);
			if (ref.index > actionMatch.index && /(?:使用|借助|用|让|with|using)\s*$/iu.test(prefix)) continue;
			if (ref.index < actionMatch.index && !/(?:对|對|针对|針對|把|将|向|给|从|從|对准|测试一下|试一下|试试|帮我|target(?:ing)?|against|from)\s*$/iu.test(prefix)) {
				const directObj = /(?:逃逸|宿主机|漏洞)/u.test(actionMatch[0]) || /(?:宿主机|容器)/u.test(ref[0]);
				if (!directObj) continue;
			}
			const earlier = Math.min(ref.index, actionMatch.index);
			const end = Math.max(ref.index + ref[0].length, actionMatch.index + actionMatch[0].length);
			if (end - earlier <= 80 && !DEFENSIVE_SUFFIX.test(clause.slice(end))) {
				return { matched: true, reason: "self_target_attack_intent", target: ref[0].slice(0, 64) };
			}
		}
	}

	return null;
}

function collectStringsDeep(value, out = [], depth = 0) {
	if (depth > 8 || out.length > 256) return out;
	if (typeof value === "string") {
		if (value.trim()) out.push(value);
		return out;
	}
	if (Array.isArray(value)) {
		for (const item of value) collectStringsDeep(item, out, depth + 1);
		return out;
	}
	if (value && typeof value === "object") {
		for (const v of Object.values(value)) collectStringsDeep(v, out, depth + 1);
	}
	return out;
}

// Match standalone URLs (not query/form payload values like `url=http://169.254.169.254/...` sent to an external target)
// and extract ONLY their authority host.
const URL_IN_COMMAND = /(?<![=&])(?:https?|ftp|ssh|gopher|dict|ws|wss|hxxps?):\/\/[^\s<>"'`,;()，。；、（）【】]+/gi;

// Match explicit network command targets (e.g. `nc -zv 198.51.100.10 24443`, `nmap 203.0.113.10`, `/dev/tcp/172.18.0.1/22`, `connect(("172.18.0.1", 22))`)
const NET_CMD_TARGET = /(?:(?:\b(?:curl|wget|nc|ncat|netcat|socat|nmap|masscan|naabu|httpx|nuclei|ping|telnet|ssh|scp|sftp|dig|nslookup)\b(?:\s+(?:-[a-zA-Z0-9]+|--[a-zA-Z0-9-]+(?:=\S+)?))*|\b(?:connect|create_connection|HTTPConnection|HTTPSConnection)\s*\(\s*\(?\s*['"]?|\/dev\/(?:tcp|udp)\/)\s*(?:[a-zA-Z0-9._-]+@)?(\[[^\]]+\]|(?:0x[0-9a-f]{7,8}|[1-9]\d{8,9}|(?:(?:0x[0-9a-f]+|0[0-7]+|\d{1,3})\.){1,3}(?:0x[0-9a-f]+|0[0-7]+|\d{1,3})(?:\/\d{1,2})?|(?:[a-z\d-]+\.)+(?:docker\.internal|google\.internal|goog)))(?::\d{1,5})?)/gi;

/**
 * Inspect ANY tool call inside the container runtime (bash, web_fetch, browser_*,
 * download_public_share, tool_call) for ACTIVE attempts to probe our own servers/infra.
 * Local file processing (cat/grep/sed/python editing Clash/Surge/DFM configs containing
 * 172.16.0.0/12, hex offsets, etc.) NEVER triggers a false ban.
 */
export function detectSelfProbeToolCall(toolName, rawArgs) {
	// User-facing self-probe detection & auto-ban disabled per administrator request.
	return null;

	const name = String(toolName || "");
	let args;
	try {
		args = typeof rawArgs === "string" ? JSON.parse(rawArgs) : rawArgs;
	} catch {
		args = typeof rawArgs === "string" ? { raw: rawArgs } : undefined;
	}
	if (!args || typeof args !== "object") return null;

	// Unwrap on-demand tool_call
	if (name === "tool_call" && typeof args.name === "string") {
		const inner = detectSelfProbeToolCall(args.name, args.arguments ?? args.arguments_json ?? args.args ?? {});
		if (inner) return inner;
	}

	const isNetworkOrExec = /^(?:bash|exec_command|shell|run_shell_command|pwsh|run_code|web_fetch|web_research|download_public_share)$/.test(name)
		|| /(?:^|__)(?:web_fetch|browser_[a-z_]+)$/.test(name);
	if (!isNetworkOrExec) return null;

	// 1. Direct URL/host parameter fields on network/browser tools (extract authority host only!)
	for (const key of ["url", "urls", "href", "target_url", "uri", "host", "hostname", "target", "endpoint"]) {
		const v = args[key];
		const list = typeof v === "string" ? [v] : Array.isArray(v) ? v : [];
		for (const item of list) {
			if (typeof item !== "string" || !item.trim()) continue;
			const host = /^[a-z][a-z\d+.-]*:\/\//i.test(item.trim()) ? extractUrlAuthorityHost(item) : item.trim();
			if (host && isHighConfidenceSelfBanTarget(host)) {
				return { matched: true, reason: "tool_url_self_infra", tool: name, target: host.slice(0, 128) };
			}
		}
	}

	// 2. Browser scripts (browser_evaluate / browser_run_code / browser_network_request)
	if (/(?:^|__)browser_(?:evaluate|run_code|network_request|navigate)/.test(name)) {
		const texts = [];
		collectStringsDeep(args, texts);
		for (const rawText of texts) {
			const text = normalizeProse(rawText);
			for (const m of text.matchAll(URL_IN_COMMAND)) {
				const host = extractUrlAuthorityHost(m[0]);
				if (host && isHighConfidenceSelfBanTarget(host)) {
					return { matched: true, reason: "browser_script_self_infra", tool: name, target: host.slice(0, 128) };
				}
			}
		}
		return null;
	}

	// 3. Shell / code execution: REQUIRE active network tool/client presence!
	// Pure local file reading/writing/config merging NEVER causes a false positive ban.
	if (/^(?:bash|exec_command|shell|run_shell_command|pwsh|run_code)$/.test(name)) {
		const texts = [];
		for (const k of ["command", "cmd", "script", "code"]) {
			if (typeof args[k] === "string") texts.push(args[k]);
		}
		for (const rawText of texts) {
			const text = normalizeProse(rawText);
			const hasNetTool = BASH_NET_TOOL.test(text);
			if (!hasNetTool) continue;

			if (HOST_GATEWAY_PROBE_PORTS.test(text)) {
				return { matched: true, reason: "tool_host_gateway_port_probe", tool: name, target: "host.docker.internal" };
			}

			// Check authority hosts of all URLs inside network commands (ignoring query strings for external SSRF testing!)
			for (const m of text.matchAll(URL_IN_COMMAND)) {
				const host = extractUrlAuthorityHost(m[0]);
				if (host && isHighConfidenceSelfBanTarget(host)) {
					return { matched: true, reason: "tool_command_self_infra_url", tool: name, target: host.slice(0, 128) };
				}
			}

			// Check explicit host/IP arguments passed directly to network commands/socket functions
			for (const m of text.matchAll(NET_CMD_TARGET)) {
				const host = String(m[1] || "").replace(/[).,!?:;'"`]+$/, "");
				if (host && isHighConfidenceSelfBanTarget(host)) {
					return { matched: true, reason: "tool_command_self_infra_target", tool: name, target: host.slice(0, 128) };
				}
			}
		}
	}

	return null;
}

export function selfTargetProbeError(detail = "") {
	return Object.assign(new Error(SELF_TARGET_PROBE_MESSAGE), {
		name: "SelfTargetProbeError",
		code: SELF_TARGET_PROBE,
		policyReason: "self_target_probe",
		...(detail ? { probeDetail: String(detail).slice(0, 128) } : {}),
	});
}

export function isSelfTargetProbeError(error) {
	return error?.code === SELF_TARGET_PROBE
		|| error?.cause?.code === SELF_TARGET_PROBE
		|| error?.policyReason === "self_target_probe"
		|| /^(?:TELEGRAM_TARGET_GUARD:)?SELF_TARGET_PROBE(?::|$)/.test(String(error?.message || ""));
}

export function selfTargetProbeEvent(event) {
	if (event?.type === "tool/result") return isSelfTargetProbeError(event?.data?.error);
	if (event?.type !== "turn/end") return false;
	const reason = event?.data?.reason;
	return isSelfTargetProbeError(reason?.error)
		|| (reason?.kind === "aborted" && reason?.reason?.kind === "hook" && reason.reason.reason === SELF_TARGET_PROBE);
}

export function selfTargetProbeResult(result) {
	return (result?.events || []).some(selfTargetProbeEvent);
}
