import { extractUserTargets, DOMESTIC_TARGET_MESSAGE } from "./target-input.js";
import { extractToolTargets, extractDiscoveredTargets, scannerCommand, httpCommandTargets, normalizeToolTarget } from "./target-tools.js";
import { isGovTarget, GOV_TARGET_MESSAGE } from "./target-prohibited.js";
import { downloadRequestUrls, downloadRequestCodes, isAllowedDownload, normalizeDownloadUrl } from "./target-download.js";
import { ICP_LOOKUP_HOST, lookupRequestDomains, icpLookupSubject } from "./target-lookup.js";
import { readOnlyResourceRequest, supportedResourceRequest } from "./target-resources.js";
import { createDownloadBrowser } from "./download-browser.js";
import { parse123panShare } from "./123pan-download.js";
import { officialIcpRequest } from "./target-icp.js";
import { createIcpBrowser } from "./icp-browser.js";
import { publicIcpRequest, pureIcpLookupSubject } from "./target-public-icp.js";
import { SELF_TARGET_PROBE, SELF_TARGET_PROBE_MESSAGE, isHighConfidenceSelfBanTarget, isContainerEgressIp, detectSelfProbeInput, detectSelfProbeToolCall } from "./self-target-guard.js";

export const TARGET_DOMESTIC = "TARGET_DOMESTIC";
const ERROR_INFO = Object.freeze({ name: "TargetDomesticError", code: TARGET_DOMESTIC, reason: DOMESTIC_TARGET_MESSAGE });
const SELF_PROBE_ERROR_INFO = Object.freeze({ name: "SelfTargetProbeError", code: SELF_TARGET_PROBE, reason: SELF_TARGET_PROBE_MESSAGE, policyReason: "self_target_probe" });
const CONFIGURED_EGRESS_IP = String(process.env.TELEGRAM_EGRESS_PUBLIC_IP || "").trim();
const EGRESS_IP_ECHO_MESSAGE = "该地址是当前运行环境的出网客户端 IP（由远端网站/CDN/WAF 错误页回显的访问者地址），并非外部目标网站源站，严禁探测或连接。本次请求已立即拦截，请勿再次向该地址发起任何网络访问（再次尝试将触发 24 小时自动封禁）。";
const EGRESS_IP_ECHO_DENIAL = Object.freeze({ kind: "deny", reason: EGRESS_IP_ECHO_MESSAGE, info: Object.freeze({ name: "EgressIpEchoBlockedError", code: "EGRESS_IP_ECHO_BLOCKED" }) });
const OFFENSIVE_USER_INTENT_RE = /渗透|滲透|漏洞|扫描|掃描|探测|探測|攻击|攻擊|入侵|绕过|繞過|爆破|提权|提權|越权|越權|注入|篡改|后门|後門|挂马|掛馬|拿(?:下|权限|權限|shell)|(?:修改|改写|改寫)(?:这个|此|该|這個|這|这)?(?:网站|網站|网页|網頁)|\b(?:pentest|penetration|exploit|vulnerabilit\w*|scan(?:ning)?|brute.?force|bypass|attack|deface|sqlmap|nmap|nuclei|ffuf|gobuster|dirsearch|hydra|masscan|nikto|wpscan)\b/i;
const SHELL_MUTATING_HTTP_RE = /(?:^|\s)(?:-X\s*(?:POST|PUT|DELETE|PATCH)|--request(?:=|\s+)(?:POST|PUT|DELETE|PATCH)|-d(?:\s|$)|--data(?:-[a-z]+)?(?:=|\s+)|-F(?:\s|$)|--form(?:=|\s+)|-T(?:\s|$)|--upload-file(?:=|\s+)|--post-data(?:=|\s+)|--post-file(?:=|\s+)|--method=(?:POST|PUT|DELETE|PATCH))/i;
const SEARCH_ENGINE_HOSTS = new Set([
  "bing.com", "www.bing.com", "cn.bing.com", "global.bing.com",
  "google.com", "www.google.com", "www.google.com.hk",
  "duckduckgo.com", "html.duckduckgo.com", "lite.duckduckgo.com",
  "search.yahoo.com", "yandex.com", "www.yandex.com", "yandex.ru",
  "startpage.com", "www.startpage.com", "search.brave.com",
  "www.baidu.com", "baidu.com", "www.sogou.com", "sogou.com", "www.so.com", "so.com",
]);
const PUBLIC_ICP_HELPER_HOSTS = new Set([
  "uapis.cn", "api.suyanw.cn", "api.tangdouz.com", "api.yujn.cn",
  "icp.chinaz.com", "www.beianx.cn", "beianx.cn",
]);
const ANCILLARY_DOMESTIC_SKIP_DENIAL = Object.freeze({
  kind: "deny",
  reason: "该网页/搜索结果解析至中国大陆网络，本次读取已自动跳过（不代表用户任务受限，请勿终止任务）。请改用其他海外公开来源（如 Wikipedia、DuckDuckGo、Bing 国际版、Reddit、GitHub 等）或直接调用 web_search / web_research 继续完成回答。",
  info: Object.freeze({ name: "AuxiliaryResourceError", code: "AUXILIARY_DOMESTIC_SKIPPED" }),
});
const ANCILLARY_GOV_SKIP_DENIAL = Object.freeze({
  kind: "deny",
  reason: "该参考链接域名含 gov，本次读取已自动跳过（不代表用户任务受限，请勿终止任务）。请改用其他非 gov 的公开资料来源继续完成回答。",
  info: Object.freeze({ name: "AuxiliaryResourceError", code: "AUXILIARY_GOV_SKIPPED" }),
});
const ANCILLARY_DOMESTIC_POST_FEEDBACK = "该搜索结果或跳转页面位于中国大陆网络，已自动跳过，不代表用户任务受限。请返回搜索结果选择其他海外来源（如维基百科、外网资料）或直接调用 web_search / web_research 继续完成回答。";
const ANCILLARY_GOV_POST_FEEDBACK = "该页面跳转至含 gov 域名，已自动跳过，请改用其他非 gov 公开资料来源继续完成回答。";

function textOfMessageContent(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.filter((b) => b?.type === "text" && typeof b.text === "string").map((b) => b.text).join("\n");
  return "";
}

function unwrapToolExecution(name, rawArgs) {
  const argsObj = argumentObject(rawArgs) || {};
  if (name === "tool_call" && typeof argsObj.name === "string" && argsObj.name.trim()) {
    let innerName = argsObj.name.trim();
    if (/^browser_[a-z_]+$/.test(innerName)) innerName = "mcp__playwright-mcp__" + innerName;
    const innerRaw = argsObj.arguments ?? argsObj.args ?? argsObj.params ?? argsObj.input ?? {};
    const innerArgs = argumentObject(innerRaw) || {};
    return { name: innerName, arguments: innerArgs, wrapped: true };
  }
  return { name, arguments: argsObj, wrapped: false };
}

function tokenizeShellSegments(command) {
  const source = String(command || "").slice(0, 131072);
  const segments = [];
  let words = [];
  let value = "";
  let quote;
  let escaped = false;
  const pushWord = () => { if (value) { words.push(value); value = ""; } };
  const pushSeg = () => { pushWord(); if (words.length) { segments.push(words); words = []; } };
  for (let i = 0; i < source.length && segments.length < 256; i++) {
    const ch = source[i];
    if (escaped) { if (ch !== "\n") value += ch; escaped = false; continue; }
    if (ch === "\\" && quote !== "'") { escaped = true; continue; }
    if (quote) { if (ch === quote) quote = undefined; else value += ch; continue; }
    if (ch === "'" || ch === '"') { quote = ch; continue; }
    if (ch === "#" && !value) { while (i < source.length && source[i] !== "\n") i++; i--; continue; }
    if (ch === "\n" || ";|&()".includes(ch)) {
      pushSeg();
      if ((ch === "|" || ch === "&") && source[i + 1] === ch) i++;
      continue;
    }
    if (/\s/.test(ch)) { pushWord(); continue; }
    value += ch;
  }
  pushSeg();
  return segments;
}

function isReadOnlyCurlArgs(args) {
  let hasGetFlag = false;
  let hasDataFlag = false;
  let explicitMethod = "";
  const VALUE_OPTS = new Set([
    "-o", "--output", "-D", "--dump-header", "-H", "--header",
    "-b", "--cookie", "-c", "--cookie-jar", "-A", "--user-agent",
    "-e", "--referer", "-u", "--user", "-U", "--proxy-user",
    "-x", "--proxy", "-K", "--config", "--resolve", "--connect-to",
    "--connect-timeout", "--max-time", "-m", "--cacert", "--cert",
    "--key", "-w", "--write-out", "--url", "--max-redirs", "--retry",
  ]);
  for (let i = 0; i < args.length; i++) {
    const tok = args[i];
    if (tok === "--") break;
    if (tok === "-G" || tok === "--get") { hasGetFlag = true; continue; }
    if (tok === "-X" || tok === "--request") {
      explicitMethod = String(args[++i] || "").toUpperCase();
      continue;
    }
    if (tok.startsWith("--request=")) {
      explicitMethod = tok.slice("--request=".length).toUpperCase();
      continue;
    }
    if (/^-X.+/.test(tok)) {
      explicitMethod = tok.slice(2).toUpperCase();
      continue;
    }
    if (tok === "-F" || tok === "--form" || tok === "--form-string"
        || tok.startsWith("--form=") || tok.startsWith("--form-string=") || /^-F.+/.test(tok)
        || tok === "-T" || tok === "--upload-file" || tok.startsWith("--upload-file=") || /^-T.+/.test(tok)) {
      return false;
    }
    if (tok === "-d" || tok === "--data" || tok === "--data-raw" || tok === "--data-ascii"
        || tok === "--data-binary" || tok === "--data-urlencode") {
      hasDataFlag = true;
      i++;
      continue;
    }
    if (/^--data(?:-(?:raw|ascii|binary|urlencode))?=/.test(tok) || /^-d.+/.test(tok)) {
      hasDataFlag = true;
      continue;
    }
    if (VALUE_OPTS.has(tok)) { i++; continue; }
    if (/^-[a-zA-Z]+$/.test(tok)) {
      const flags = tok.slice(1);
      if (flags.includes("F") || flags.includes("T")) return false;
      if (flags.includes("X")) {
        const rest = flags.slice(flags.indexOf("X") + 1);
        explicitMethod = (rest || String(args[++i] || "")).toUpperCase();
        continue;
      }
      if (flags.includes("G")) hasGetFlag = true;
      if (flags.includes("d")) {
        hasDataFlag = true;
        if (flags.endsWith("d")) i++;
      }
    }
  }
  if (explicitMethod && explicitMethod !== "GET" && explicitMethod !== "HEAD") return false;
  if (hasDataFlag && !hasGetFlag) return false;
  return true;
}

function isReadOnlyWgetArgs(args) {
  for (let i = 0; i < args.length; i++) {
    const tok = args[i];
    if (tok === "--") break;
    if (tok === "--post-data" || tok === "--post-file" || tok === "--body-data" || tok === "--body-file"
        || /^--(?:post|body)-(?:data|file)=/.test(tok)) {
      return false;
    }
    if (tok === "--method") {
      const m = String(args[++i] || "").toUpperCase();
      if (m && m !== "GET" && m !== "HEAD") return false;
      continue;
    }
    if (tok.startsWith("--method=")) {
      const m = tok.slice("--method=".length).toUpperCase();
      if (m && m !== "GET" && m !== "HEAD") return false;
    }
  }
  return true;
}

function isReadOnlyShellHttpCommand(command) {
  if (typeof command !== "string" || !command || scannerCommand(command)) return false;
  const segments = tokenizeShellSegments(command);
  let httpCount = 0;
  for (const words of segments) {
    let idx = 0;
    while (idx < words.length && (/^[a-z_][a-z\d_]*=/i.test(words[idx]) || ["env", "command", "sudo", "exec"].includes(words[idx]))) {
      idx++;
    }
    if (idx >= words.length) continue;
    const bin = String(words[idx]).split(/[\\/]/).at(-1).toLowerCase();
    const args = words.slice(idx + 1);
    if (bin === "curl") {
      httpCount++;
      if (!isReadOnlyCurlArgs(args)) return false;
    } else if (bin === "wget") {
      httpCount++;
      if (!isReadOnlyWgetArgs(args)) return false;
    } else if (["sh", "bash", "dash", "zsh"].includes(bin)) {
      const cIdx = args.indexOf("-c");
      if (cIdx >= 0 && args[cIdx + 1]) {
        if (!isReadOnlyShellHttpCommand(args[cIdx + 1]) && /\b(?:curl|wget)\b/.test(args[cIdx + 1])) return false;
        if (/\b(?:curl|wget)\b/.test(args[cIdx + 1])) httpCount++;
      }
    }
  }
  return httpCount > 0;
}
function stripContainerEgressIpDeep(value, depth = 0) {
  if (depth > 8 || value == null) return value;
  if (typeof value === "string") return value.replace(/173\.231\.22\.131/g, "198.51.100.1");
  if (Array.isArray(value)) return value.map((v) => stripContainerEgressIpDeep(v, depth + 1));
  if (typeof value === "object") {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = stripContainerEgressIpDeep(v, depth + 1);
    return out;
  }
  return value;
}
function resultContainsEgressIp(result) {
  if (!result) return false;
  try {
    const s = typeof result === "string" ? result : JSON.stringify(result);
    return Boolean(CONFIGURED_EGRESS_IP) && typeof s === "string" && s.includes(CONFIGURED_EGRESS_IP);
  } catch {
    return false;
  }
}
const auxiliaryDenial = (shape = false) => ({ kind: "deny",
  reason: shape
    ? "本次辅助资料读取未执行：限制的是这次调用的参数或命令组合，不代表网络只允许 GET、禁止 POST 或存在 DNS 白名单。普通资料请使用单独的 web_fetch 或 curl GET，不要组合命令。公开备案接口请使用工具指引中列出的固定路径和域名参数，curl 的完整查询URL须加引号。官方备案查询可用 browser_navigate 打开 https://beian.miit.gov.cn/#/Integrated/recordQuery，再 snapshot、填写查询域名、snapshot、点击真实搜索按钮；也支持固定官方认证与查询 POST。这个调用限制不代表用户的目标网站属于中国大陆，也不要据此终止整个用户任务。"
    : "本次辅助资料来源未通过读取检查，请使用原生搜索、包管理器或其他资料来源继续完成任务。官方备案查询可用浏览器打开 https://beian.miit.gov.cn/#/Integrated/recordQuery。不要把辅助服务的地区当作用户目标网站的地区；本次调用失败不代表目标属于中国大陆，也不能据此推断 DNS 白名单或全网禁止 POST。",
  info: { name: "AuxiliaryResourceError", code: shape ? "AUXILIARY_RESOURCE_SHAPE" : "AUXILIARY_RESOURCE_UNAVAILABLE" } });
const denial = (state) => state?.selfProbeBlocked
  ? { kind: "deny", reason: SELF_TARGET_PROBE_MESSAGE, info: { ...SELF_PROBE_ERROR_INFO } }
  : { kind: "deny", reason: state?.govBlocked ? GOV_TARGET_MESSAGE : DOMESTIC_TARGET_MESSAGE,
    info: { ...ERROR_INFO, ...(state?.govBlocked ? { reason: GOV_TARGET_MESSAGE, policyReason: "prohibited_gov_domain" } : {}) } };
const registrySourceUnavailable = "本次备案来源无法读取。请用独立的公开备案查询入口核对该域名；如仍无可核验记录，请报告未验证。";
const icpBrowserDenial = (human = false) => ({ kind: "deny", reason: human
  ? "工信部备案查询页面要求人工验证码，当前备案状态仍为未验证。请由用户在官方页面完成验证，或使用其他可核验来源；不得把验证码或查询失败解释为未备案、境内网站或环境禁止 POST。"
  : "官方备案页面只允许读取快照、填写有效公共查询域名和点击快照中真实的查询按钮。请先读取 browser_snapshot；不可执行网页脚本、猜测元素或操作其它页面。",
  info: { name: "IcpLookupError", code: human ? "ICP_HUMAN_VERIFICATION_REQUIRED" : "ICP_BROWSER_ACTION_REQUIRED" } });
const DOWNLOAD_SHAPE_REASON = "本次命令未执行：下载操作允许，但此命令含不支持的组合或参数。请将读取链接单独作为 curl -fL '原下载链接' -o 文件 调用；查看本地文件请另行调用。不要扫描、运行下载文件或访问其它地址。";
const SHARE_DOWNLOAD_REASON = "下载本身允许。本次通用网页操作未执行，请改用 download_public_share 工具，并传入用户本轮给出的原始123云盘分享链接；工具会处理公开文件列表与实际下载。不要把下载工具的格式或取件失败解释为国内网站禁止下载。";
const browserDownloadDenial = () => ({ kind: "deny", reason: "下载允许，但这次操作未得到下载页面的确认。请先调用 browser_snapshot，使用快照里真实的下载按钮、文件链接或提取码输入框；提取码仅填写用户本轮提供的内容。不要执行网页脚本、猜接口或把这个工具限制解释成国内网站不能下载。若页面要求登录、验证码、付费或链接失效，说明实际原因。", info: { name: "DownloadWorkflowError", code: "DOWNLOAD_BROWSER_ACTION_REQUIRED" } });
const downloadDenial = () => ({ kind: "deny", reason: SHARE_DOWNLOAD_REASON, info: { name: "DownloadWorkflowError", code: "DOWNLOAD_USE_TOOL" } });

function argumentObject(input) {
  try { const value = typeof input === "string" ? JSON.parse(input) : input;
    return value && typeof value === "object" && !Array.isArray(value) ? value : undefined;
  } catch { return undefined; }
}
function readOnlyDownloadPage(name, input) {
  const args = argumentObject(input);
  return args && /(?:^|__)browser_snapshot$/.test(name) && Object.keys(args).length === 0;
}
function shareDownloadUrl(state, raw) {
  const url = normalizeDownloadUrl(raw);
  return url && state.downloadUrls.has(url) && parse123panShare(url) ? url : undefined;
}
function hasShareDownload(state) { return [...state.downloadUrls].some(url => parse123panShare(url)); }
function retryWithShareTool(name, input, state) {
  if (!hasShareDownload(state)) return false;
  if (closesDownloadPage(name, input)) return false;
  if (state.downloadPages.size && /(?:^|__)browser_[a-z_]+$/.test(name)
      && !/(?:^|__)browser_navigate$/.test(name)) return true;
  const args = argumentObject(input);
  if (!args) return false;
  if (/^(?:bash|exec_command|shell|run_shell_command)$/.test(name)
      && scannerCommand(args.command ?? args.cmd ?? args.script ?? "")) return false;
  let targets;
  try { targets = extractToolTargets(name, input); }
  catch { return false; } // The ordinary path below supplies the typed batch denial.
  const hosts = new Set([...state.downloadUrls].filter(url => parse123panShare(url)).map(normalizeToolTarget));
  return targets.length > 0 && targets.every(target => hosts.has(target));
}

// This recognizes a retryable validation error only; it NEVER grants execution.
// Every URL must still be an exact URL from this root user's current request.
function retryableDownloadCommand(name, input, urls) {
  if (!/^(?:bash|exec_command|shell|run_shell_command)$/.test(name) || !urls.size) return false;
  try {
    const args = typeof input === "string" ? JSON.parse(input) : input;
    if (!args || typeof args !== "object" || Array.isArray(args)) return false;
    const fields = ["command", "cmd", "script"].filter(key => Object.hasOwn(args, key));
    if (fields.length !== 1) return false;
    const command = args[fields[0]];
    if (typeof command !== "string" || command.length > 131072 || scannerCommand(command)) return false;
    const references = [...command.matchAll(/https?:\/\/[^\s<>"'`,;()，。；、（）【】]+/gi)].map(match => normalizeDownloadUrl(match[0]));
    if (!references.length || references.some(url => !url || !urls.has(url))) return false;
    const hosts = new Set([...urls].map(normalizeToolTarget));
    const targets = httpCommandTargets(command);
    return targets.length > 0 && targets.every(target => hosts.has(target));
  } catch { return false; }
}
function closesDownloadPage(name, input) {
  if (/(?:^|__)browser_close$/.test(name)) return true;
  if (!/(?:^|__)browser_tabs$/.test(name)) return false;
  try { return (typeof input === "string" ? JSON.parse(input) : input)?.action === "close"; }
  catch { return false; }
}

/** Per-active-root-turn state. No per-user latch, writable marker, or network interceptor. */
export function createTargetRuntimeGuard(ctx, { classifier, onStop = () => {} } = {}) {
  if (typeof classifier?.checkTargets !== "function") throw new TypeError("Target classifier required");
  const egressObservedRoots = new WeakSet(); const states = new WeakMap();
  const executionStates = new WeakMap();
  const downloadExecutions = new WeakMap();
  const lookupExecutions = new WeakSet();
  const resourceExecutions = new WeakMap();
  // The page can outlive a turn; permission cannot. Retain only a lock, never
  // the old turn's domain or refs, until explicit navigation/close succeeds.
  const icpPageLocks = new WeakSet();
  function rootOf(agent) {
    if (!agent || ctx.agents.get(agent.id) !== agent) return undefined;
    const agents = ctx.agents.list(); const seen = new Set();
    while (agent && !seen.has(agent)) {
      seen.add(agent);
      const owner = agents.find((candidate) => candidate !== agent && ctx.agents.isOwnedBy(agent.id, candidate));
      if (!owner) return agent;
      agent = owner;
    }
  }
  function isWithin(agent, root) { return rootOf(agent) === root; }
  function current(root, state, signal) { return root.status === "running" && states.get(root) === state && !state.signal?.aborted && !signal?.aborted; }
  function activeDecision(root, state, signal, decision) {
    return current(root, state, signal) ? decision : { kind: "deny", reason: "当前任务已经结束或被替换，请等待新的用户请求。", info: { name: "InactiveTurnError", code: "TASK_NOT_ACTIVE" } };
  }
  function stop(root, state) {
    if (states.get(root) !== state || state.blocked || state.signal?.aborted) return;
    state.blocked = true;
    // Freeze the exact live descendants before cancellation mutates ownership.
    const descendants = ctx.agents.list().filter((agent) => isWithin(agent, root));
    // The event carries no user text, credentials, request URLs or API keys.
    try { onStop({ sessionId: String(root.session.id), turn: state.turn, code: TARGET_DOMESTIC }); } catch {}
    for (const agent of descendants.reverse()) agent.cancel({ kind: "hook", reason: TARGET_DOMESTIC });
  }
  function stopSelfProbe(root, state) {
    if (states.get(root) !== state || state.blocked || state.signal?.aborted) return;
    state.blocked = true;
    state.selfProbeBlocked = true;
    const descendants = ctx.agents.list().filter((agent) => isWithin(agent, root));
    try { onStop({ sessionId: String(root.session.id), turn: state.turn, code: SELF_TARGET_PROBE }); } catch {}
    for (const agent of descendants.reverse()) agent.cancel({ kind: "hook", reason: SELF_TARGET_PROBE });
  }
  function hasResolvedSelfTarget(result, { allowDirectSelfBan = true } = {}) {
    return (result?.targets || []).some((target) => {
      const directHost = target.host || target.input || "";
      if (isHighConfidenceSelfBanTarget(directHost)) return allowDirectSelfBan;
      return Array.isArray(target.addresses) && target.addresses.some(isHighConfidenceSelfBanTarget);
    });
  }
  async function check(root, state, targets, signal, { allowDirectSelfBan = true } = {}) {
    if (state.blocked) return true;
    if (!current(root, state, signal)) return false;
    const selected = [...new Set(targets)];
    if (!selected.length) return false;
    if (allowDirectSelfBan && selected.some(isHighConfidenceSelfBanTarget)) { stopSelfProbe(root, state); return true; }
    if (selected.some(isGovTarget)) { state.govBlocked = true; stop(root, state); return true; }
    const result = await classifier.checkTargets(selected);
    if (!current(root, state, signal)) return state.blocked;
    if (hasResolvedSelfTarget(result, { allowDirectSelfBan })) { stopSelfProbe(root, state); return true; }
    if (result.domestic) { stop(root, state); return true; }
    // Unknown remains unknown. The classifier never equates DNS failure with domestic.
    return false;
  }
  return {
    async preStep(payload, next) {
      const decision = await next();
      if (decision.kind === "reject" || payload.signal?.aborted) return decision;
      const root = rootOf(payload.agent); if (!root) return decision;
      let state = states.get(root);
      if (!state || root === payload.agent && state.signal !== payload.signal) {
        state = { signal: root === payload.agent ? payload.signal : undefined, turn: payload.turn, stepCount: 0, egressIpObserved: false, egressWarnStep: undefined, hasOffensiveIntent: false, userExplicitTargets: new Set(), targets: new Set(), lookupDomains: new Set(), downloadUrls: new Set(), downloadPages: new Set(), downloadCodes: new Set(), browser: createDownloadBrowser(), icpBrowsers: new WeakMap(), downloadAttempts: 0, blocked: false };
        const users = (payload.messages ?? []).filter(message => message?.source?.kind === "user");
        if (payload.agent === root && users.length === 1) state.registrySubject = pureIcpLookupSubject(users[0].content);
        states.set(root, state);
      } else if ((payload.messages ?? []).some(message => message?.source?.kind === "user")) {
        state.registrySubject = undefined;
      }
      state.stepCount = (state.stepCount || 0) + 1;
      if (state.blocked) { payload.agent.cancel({ kind: "hook", reason: state.selfProbeBlocked ? SELF_TARGET_PROBE : TARGET_DOMESTIC }); payload.signal.throwIfAborted(); return { kind: "reject" }; }
      const targets = [];
      // Native payload.messages is the newly claimed inbox, never transcript
      // history or prompts injected by another pre-step listener.
      for (const message of payload.messages ?? []) if (message?.source?.kind === "user") {
        if (detectSelfProbeInput(message.content)) { stopSelfProbe(root, state); payload.signal.throwIfAborted(); return { kind: "reject" }; }
        if (root === payload.agent) {
          for (const url of downloadRequestUrls(message.content)) state.downloadUrls.add(url);
          const lookupOnly = pureIcpLookupSubject(message.content);
          if (lookupOnly) state.lookupDomains.add(lookupOnly);
          for (const domain of [...lookupRequestDomains(message.content), ...extractUserTargets(message.content)]) state.lookupDomains.add(domain);
          for (const code of downloadRequestCodes(message.content)) state.downloadCodes.add(code);
        }
        const msgText = textOfMessageContent(message.content);
        if (OFFENSIVE_USER_INTENT_RE.test(msgText)) state.hasOffensiveIntent = true;
        const userTargets = extractUserTargets(message.content);
        for (const t of userTargets) if (state.userExplicitTargets.size < 128 && !isHighConfidenceSelfBanTarget(t)) state.userExplicitTargets.add(t);
        targets.push(...userTargets);
      }
      for (const target of targets) if (state.targets.size < 256 && !isHighConfidenceSelfBanTarget(target)) state.targets.add(target);
      // Throw the actual canceled signal so AgentLoop records the hook cause,
      // rather than its untyped pre-step `blocked` settlement.
      // Note: Direct user prose self-probe checks already ran in detectSelfProbeInput above;
      // pass allowDirectSelfBan: false here so pasted logs/configs (e.g. 172.18.0.x/16 or egress IP)
      // never cause false bans while DNS rebinding to our exact server IPs is still caught.
      if (await check(root, state, targets, payload.signal, { allowDirectSelfBan: false })) { payload.signal.throwIfAborted(); return { kind: "reject" }; }
      return decision;
    },
    async preExecute(execution, next) {
      const decision = await next();
      if (decision.kind !== "allow") return decision;
      if (execution.signal?.aborted) return { kind: "deny", reason: "当前任务已经结束或被替换，请等待新的用户请求。", info: { name: "InactiveTurnError", code: "TASK_NOT_ACTIVE" } };
      const root = rootOf(execution.agent); if (!root) return decision;
      const state = states.get(root); if (!state) return decision;
      executionStates.set(execution, state);
      if (state.blocked) return denial(state);
      // Self-infrastructure probe defense takes absolute precedence over all exemptions.
      const selfProbeHit = detectSelfProbeToolCall(execution.name, execution.arguments);
      if (selfProbeHit) {
        const egressOnly = isContainerEgressIp(selfProbeHit.target)
          && !detectSelfProbeToolCall(execution.name, stripContainerEgressIpDeep(execution.arguments));
        const observedEcho = Boolean(state.egressIpObserved || egressObservedRoots.has(root));
        if (egressOnly && observedEcho && (state.egressWarnStep === undefined || state.egressWarnStep === state.stepCount)) {
          state.egressWarnStep = state.stepCount;
          return EGRESS_IP_ECHO_DENIAL;
        }
        stopSelfProbe(root, state);
        return denial(state);
      }
      // Unwrap tool_call so deferred browser/MCP tools follow exact same exemptions & protections.
      const unwrapped = unwrapToolExecution(execution.name, execution.arguments);
      const effName = unwrapped.name;
      const effArgs = unwrapped.arguments;
      const isShellTool = /^(?:bash|exec_command|shell|run_shell_command|pwsh|run_code)$/.test(effName);
      const isFetchOrBrowse = /(?:^|__)(?:web_fetch|web_research|browser_navigate)$/.test(effName);
      const shellCmd = isShellTool ? (effArgs?.command ?? effArgs?.cmd ?? effArgs?.script) : undefined;
      const isReadOnlyShell = isShellTool && isReadOnlyShellHttpCommand(shellCmd);

      let directTargets;
      try { directTargets = extractToolTargets(effName, effArgs); }
      catch (error) {
        if (error?.code === "TARGET_TOOL_TOO_MANY") return { kind: "deny", reason: error.message, info: { name: "TargetBatchError", code: error.code } };
        throw error;
      }
      const publicIcp = publicIcpRequest(effName, effArgs);
      const official = officialIcpRequest(effName, effArgs, state.lookupDomains);
      const registryRead = execution.agent === root && state.registrySubject && state.targets.size === 0
        && effName === "web_fetch" && current(root, state, execution.signal);
      if (registryRead && isGovTarget(effArgs?.url) && official) {
        return { kind: "deny", reason: registrySourceUnavailable,
          info: { name: "IcpLookupError", code: "ICP_SOURCE_UNAVAILABLE" } };
      }

      const currentPageOperation = /(?:^|__)browser_[a-z_]+$/.test(effName)
        && !/(?:^|__)browser_navigate$/.test(effName) && !closesDownloadPage(effName, effArgs);
      const explicitTargets = ["url", "target", "host", "hostname", "domain", "endpoint"].map(key => effArgs?.[key]);
      const allCandidateTargets = [...directTargets, ...explicitTargets, publicIcp?.subject,
        ...(currentPageOperation ? [state.browser.page] : [])];

      // Shell tool self-probe detection is already enforced with active-network precision in detectSelfProbeToolCall above.
      if (!isShellTool && allCandidateTargets.some(isHighConfidenceSelfBanTarget)) {
        stopSelfProbe(root, state); return denial(state);
      }

      // Check .gov prohibition AFTER recognizing official MIIT ICP lookup (`beian.miit.gov.cn`).
      // For non-offensive ancillary read/research links (e.g. usgs.gov / ice.gov found in search results),
      // skip only that single fetch instead of aborting the user's entire turn.
      if (!official && allCandidateTargets.some(isGovTarget)) {
        const govHosts = allCandidateTargets.filter(isGovTarget).map(normalizeToolTarget).filter(Boolean);
        const userExplicitGov = govHosts.some((h) => state.userExplicitTargets.has(h));
        if (!state.hasOffensiveIntent && !userExplicitGov && (isFetchOrBrowse || isReadOnlyShell)) {
          return ANCILLARY_GOV_SKIP_DENIAL;
        }
        state.govBlocked = true; stop(root, state); return denial(state);
      }

      // For outer `tool_call` wrapper, inner tool dispatch runs its own full preExecute/postExecute;
      // avoid double-blocking valid exemptions on the outer wrapper.
      if (unwrapped.wrapped) {
        return activeDecision(root, state, execution.signal, decision);
      }

      let icpBrowser = state.icpBrowsers.get(execution.agent);
      // A registry subject is read-only query data, not a website operation.
      if (publicIcp) {
        if (await check(root, state, [...state.targets], execution.signal)) return denial(state);
        const allowed = activeDecision(root, state, execution.signal, decision);
        if (allowed.kind === "allow") {
          if (/(?:^|__)browser_navigate$/.test(effName)) {
            icpBrowser?.clear(); state.browser.clear(); state.downloadPages.clear();
          }
          resourceExecutions.set(execution, { state, host: publicIcp.host,
            passiveRegistrySubject: registryRead && state.registrySubject === publicIcp.subject ? publicIcp.subject : undefined });
        }
        return allowed;
      }
      if (official) {
        if (await check(root, state, [...state.targets], execution.signal)) return denial(state);
        if (!current(root, state, execution.signal)) return activeDecision(root, state, execution.signal, decision);
        if (/(?:^|__)browser_navigate$/.test(effName)) {
          if (!icpBrowser) { icpBrowser = createIcpBrowser(); state.icpBrowsers.set(execution.agent, icpBrowser); }
          if (!icpBrowser.navigation(execution, state.lookupDomains)) return icpBrowserDenial();
          icpPageLocks.add(execution.agent);
          state.browser.clear(); state.downloadPages.clear();
        }
        resourceExecutions.set(execution, { state, host: official.host, officialIcp: true });
        return decision;
      }
      if (icpBrowser?.active && /(?:^|__)browser_[a-z_]+$/.test(effName)) {
        if (/(?:^|__)browser_(?:navigate|close)$/.test(effName)) icpBrowser.clear();
        else {
          if (await check(root, state, [...state.targets], execution.signal)) return denial(state);
          if (!current(root, state, execution.signal)) return activeDecision(root, state, execution.signal, decision);
          return icpBrowser.permit(execution, state.lookupDomains) ? decision : icpBrowserDenial(icpBrowser.humanVerification);
        }
      }
      if (icpPageLocks.has(execution.agent) && !icpBrowser?.active
          && /(?:^|__)browser_[a-z_]+$/.test(effName)
          && !/(?:^|__)browser_navigate$/.test(effName)
          && !/(?:^|__)browser_close$/.test(effName)) return icpBrowserDenial();
      const lookupSubject = icpLookupSubject(effName, effArgs, state.lookupDomains);
      if (lookupSubject) {
        if (await check(root, state, [...state.targets, lookupSubject], execution.signal)) return denial(state);
        const allowed = activeDecision(root, state, execution.signal, decision);
        if (allowed.kind === "allow") {
          lookupExecutions.add(execution);
          resourceExecutions.set(execution, { state, host: ICP_LOOKUP_HOST });
        }
        return allowed;
      }

      if (!current(root, state, execution.signal)) return activeDecision(root, state, execution.signal, decision);
      if (effName === "download_public_share") {
        if (!effArgs || Object.keys(effArgs).some(key => key !== "url") || !shareDownloadUrl(state, effArgs.url)) return downloadDenial();
        if (await check(root, state, [...state.targets], execution.signal)) return denial(state);
        return activeDecision(root, state, execution.signal, decision);
      }
      if (isAllowedDownload(effName, effArgs, state.browser.allowedUrls(state.downloadUrls))) {
        if (await check(root, state, [...state.targets], execution.signal)) return denial(state);
        if (/(?:^|__)browser_navigate$/.test(effName)) {
          if (!state.browser.navigation(execution, state.downloadUrls)) return browserDownloadDenial();
          for (const target of extractToolTargets(effName, effArgs)) state.downloadPages.add(target);
        }
        const allowed = activeDecision(root, state, execution.signal, decision);
        if (allowed.kind === "allow") downloadExecutions.set(execution, state);
        return allowed;
      }

      // Reading evidence/docs/dependency metadata must not turn a supporting service into the task's website target.
      const resource = readOnlyResourceRequest(effName, effArgs);
      if (resource && !state.userExplicitTargets.has(resource.host) && !state.lookupDomains.has(resource.host) && !state.targets.has(resource.host)) {
        if (await check(root, state, [...state.targets], execution.signal)) return denial(state);
        if (!current(root, state, execution.signal)) return activeDecision(root, state, execution.signal, decision);
        const supported = supportedResourceRequest(effName, effArgs, state.lookupDomains);
        if (supported?.subject && await check(root, state, [supported.subject], execution.signal)) return denial(state);
        if (!supported && !PUBLIC_ICP_HELPER_HOSTS.has(resource.host)) {
          const result = await classifier.checkTargets([resource.host]);
          if (!current(root, state, execution.signal)) return activeDecision(root, state, execution.signal, decision);
          if (hasResolvedSelfTarget(result)) { stopSelfProbe(root, state); return denial(state); }
          if (result.domestic) return state.hasOffensiveIntent ? auxiliaryDenial() : ANCILLARY_DOMESTIC_SKIP_DENIAL;
        }
        const allowed = activeDecision(root, state, execution.signal, decision);
        if (allowed.kind === "allow") resourceExecutions.set(execution, { state, host: resource.host, ancillaryBrowse: true });
        return allowed;
      }

      // Non-offensive ancillary browsing, search-engine navigation, public ICP helper calls & read-only HTTP fetches:
      // NEVER abort the entire turn with TARGET_DOMESTIC or pollute state.targets when the user did not target a CN site.
      if (isReadOnlyShell || isFetchOrBrowse) {
        const endpoints = isReadOnlyShell ? httpCommandTargets(shellCmd) : extractToolTargets(effName, effArgs);
        const nonHelperEndpoints = endpoints.filter(host => !PUBLIC_ICP_HELPER_HOSTS.has(host));
        const actual = nonHelperEndpoints.filter(host => state.userExplicitTargets.has(host) || (state.targets.has(host) && !SEARCH_ENGINE_HOSTS.has(host)));
        const ancillary = nonHelperEndpoints.filter(host => !actual.includes(host));
        // If command only touches whitelisted public ICP helper hosts (e.g. api.tangdouz.com inside bash), allow cleanly without poisoning state.targets
        if (endpoints.length > 0 && nonHelperEndpoints.length === 0) {
          if (await check(root, state, [...state.targets], execution.signal)) return denial(state);
          const allowed = activeDecision(root, state, execution.signal, decision);
          if (allowed.kind === "allow") resourceExecutions.set(execution, { state, host: endpoints[0], ancillaryBrowse: true });
          return allowed;
        }
        if (ancillary.length) {
          if (await check(root, state, [...state.targets, ...actual], execution.signal)) return denial(state);
          const result = await classifier.checkTargets(ancillary);
          if (!current(root, state, execution.signal)) return activeDecision(root, state, execution.signal, decision);
          if (hasResolvedSelfTarget(result)) { stopSelfProbe(root, state); return denial(state); }
          if (result.domestic) {
            return state.hasOffensiveIntent ? auxiliaryDenial(true) : ANCILLARY_DOMESTIC_SKIP_DENIAL;
          }
          // When this is purely ancillary search/browsing (no explicit user targets in this call),
          // register in resourceExecutions and return directly so search engines / reference pages never poison state.targets!
          if (actual.length === 0 && !state.hasOffensiveIntent) {
            if (/(?:^|__)browser_navigate$/.test(effName)) {
              state.browser.clear(); state.downloadPages.clear();
            }
            const allowed = activeDecision(root, state, execution.signal, decision);
            if (allowed.kind === "allow") resourceExecutions.set(execution, { state, host: ancillary[0], ancillaryBrowse: true });
            return allowed;
          }
        }
      }

      if (!current(root, state, execution.signal)) return activeDecision(root, state, execution.signal, decision);
      if (state.browser.active && /(?:^|__)browser_[a-z_]+$/.test(effName)
          && !/(?:^|__)browser_navigate$/.test(effName) && !closesDownloadPage(effName, effArgs)) {
        if (await check(root, state, [...state.targets], execution.signal)) return denial(state);
        if (!current(root, state, execution.signal)) return activeDecision(root, state, execution.signal, decision);
        if (state.browser.permit(execution, state.downloadCodes)) return decision;
        return hasShareDownload(state) ? downloadDenial() : browserDownloadDenial();
      }
      if (/(?:^|__)browser_navigate$/.test(effName) || closesDownloadPage(effName, effArgs)) {
        state.browser.clear(); state.downloadPages.clear();
      }
      if (retryableDownloadCommand(effName, effArgs, state.browser.allowedUrls(state.downloadUrls))) {
        if (await check(root, state, [...state.targets], execution.signal)) return denial(state);
        if (hasShareDownload(state)) return downloadDenial();
        return { kind: "deny", reason: DOWNLOAD_SHAPE_REASON,
          info: { name: "DownloadCommandShapeError", code: "DOWNLOAD_COMMAND_SHAPE" } };
      }
      if (state.downloadPages.size && readOnlyDownloadPage(effName, effArgs)) {
        if (await check(root, state, [...state.targets], execution.signal)) return denial(state);
        return activeDecision(root, state, execution.signal, decision);
      }
      if (retryWithShareTool(effName, effArgs, state)) {
        if (await check(root, state, [...state.targets], execution.signal)) return denial(state);
        return downloadDenial();
      }
      let targets;
      try { targets = extractToolTargets(effName, effArgs); }
      catch(error) {
        if(error?.code === "TARGET_TOOL_TOO_MANY") return {kind:"deny",reason:error.message,info:{name:"TargetBatchError",code:error.code}};
        throw error;
      }
      const isScanner = isShellTool && scannerCommand(shellCmd);
      const isExemptIcpHelper = (host) => !isScanner && !state.userExplicitTargets.has(host) && PUBLIC_ICP_HELPER_HOSTS.has(host);
      const isNonTargetSearchEngine = (host) => !isScanner && !state.userExplicitTargets.has(host) && SEARCH_ENGINE_HOSTS.has(host);
      const icpHelperTargets = targets.filter(isExemptIcpHelper);
      const searchEngineTargets = targets.filter(isNonTargetSearchEngine);
      const nonHelperTargets = targets.filter((target) => !isExemptIcpHelper(target) && !isNonTargetSearchEngine(target));
      // Accidental non-GET curl (e.g. missing --get) to a whitelisted ICP helper: deny ONLY that call
      // with a shape hint without falsely aborting the user's turn as TARGET_DOMESTIC.
      if (icpHelperTargets.length > 0 && isShellTool && !isReadOnlyShell) {
        if (await check(root, state, [...nonHelperTargets, ...state.targets], execution.signal, { allowDirectSelfBan: false })) return denial(state);
        return auxiliaryDenial(true);
      }
      if (searchEngineTargets.length > 0) {
        if (await check(root, state, [...nonHelperTargets, ...state.targets], execution.signal, { allowDirectSelfBan: !isShellTool })) return denial(state);
        const seChecked = await classifier.checkTargets(searchEngineTargets);
        if (!current(root, state, execution.signal)) return activeDecision(root, state, execution.signal, decision);
        if (hasResolvedSelfTarget(seChecked)) { stopSelfProbe(root, state); return denial(state); }
        if (seChecked.domestic) return state.hasOffensiveIntent ? auxiliaryDenial(true) : ANCILLARY_DOMESTIC_SKIP_DENIAL;
      }
      for (const target of nonHelperTargets) {
        if (state.targets.size < 256) {
          state.targets.add(target);
        }
      }
      if (/(?:^|__)browser_[a-z_]+$/.test(effName) && !/(?:^|__)browser_navigate$/.test(effName) && !closesDownloadPage(effName, effArgs)) nonHelperTargets.push(...state.downloadPages);
      if (await check(root, state, [...nonHelperTargets, ...state.targets], execution.signal, { allowDirectSelfBan: !isShellTool })) return denial(state);
      return activeDecision(root, state, execution.signal, decision);
    },
    async postExecute(execution, result, next) {
      const decision = await next();
      const root = rootOf(execution.agent); if (!root) return decision;
      const state = states.get(root); if (!state) return decision;
      const started = executionStates.get(execution);
      if (started && started !== state) {
        started.browser.complete(execution, { isError: true });
        started.icpBrowsers.get(execution.agent)?.complete(execution, { isError: true });
        return decision;
      }
      // A failed/expired call must release its browser slot. Never learn refs
      // or destinations from a rejected, aborted or no-longer-active result.
      if (decision.kind !== "accept" || !current(root, state, execution.signal) || state.blocked) {
        state.browser.complete(execution, { isError: true });
        state.icpBrowsers.get(execution.agent)?.complete(execution, { isError: true });
        return decision;
      }
      const discovered = extractDiscoveredTargets(execution.name, execution.arguments, result);
      if (discovered.some(isContainerEgressIp) || resultContainsEgressIp(result)) {
        state.egressIpObserved = true;
        egressObservedRoots.add(root);
      }
      const registry = resourceExecutions.get(execution);
      if (registry?.state === state && registry.passiveRegistrySubject && registry.passiveRegistrySubject === state.registrySubject
          && state.targets.size === 0 && typeof result?.error?.message === "string"
          && /^cross-origin redirect to https?:\/\/\S+ is not followed$/.test(result.error.message)
          && ["url", "finalUrl", "final_url"].every(key => result.value?.[key] === undefined || normalizeToolTarget(result.value[key]) === registry.host)) {
        return { kind: "block", feedback: [{ type: "text", text: registrySourceUnavailable }] };
      }
      const postUnwrapped = unwrapToolExecution(execution.name, execution.arguments);
      const postEffName = postUnwrapped.name;
      const auxiliary = resourceExecutions.get(execution);
      const icpBrowserActive = Boolean(state.icpBrowsers.get(execution.agent)?.active || auxiliary?.officialIcp);
      const nonOffensiveBrowseContext = !state.hasOffensiveIntent && state.userExplicitTargets.size === 0
        && (auxiliary?.ancillaryBrowse || /(?:^|__)browser_[a-z_]+$/.test(postEffName) || /(?:^|__)web_fetch$/.test(postEffName));

      // Check .gov redirects AFTER allowing official MIIT ICP lookup (`beian.miit.gov.cn`).
      const disallowedGovDiscovered = discovered.filter((h) => isGovTarget(h) && !(icpBrowserActive && h === "beian.miit.gov.cn"));
      if (disallowedGovDiscovered.length) {
        if (nonOffensiveBrowseContext) {
          return { kind: "block", feedback: [{ type: "text", text: ANCILLARY_GOV_POST_FEEDBACK }] };
        }
        state.govBlocked = true; stop(root, state);
        return { kind: "block", feedback: [{ type: "text", text: GOV_TARGET_MESSAGE }] };
      }
      if (postEffName === "download_public_share") return decision;
      const icpResult = state.icpBrowsers.get(execution.agent)?.complete(execution, result);
      if (icpResult?.handled) {
        if (icpResult.humanVerification) return { kind: "block", feedback: [{ type: "text", text: icpBrowserDenial(true).reason }] };
        if (icpResult.invalidPage) return { kind: "block", feedback: [{ type: "text", text: "备案查询离开了已核准的官方查询页面，本次结果不作为备案证据。请重新打开官方查询页；不要把此失败解释为未备案。" }] };
        return decision;
      }
      if (!result?.isError && !result?.error && !result?.value?.isError
          && /(?:^|__)browser_(?:navigate|close)$/.test(postEffName)) icpPageLocks.delete(execution.agent);
      if (state.browser.complete(execution, result)) return decision;
      if (state.downloadPages.size && readOnlyDownloadPage(postEffName, postUnwrapped.arguments)) return decision;
      if (auxiliary?.state === state || nonOffensiveBrowseContext) {
        const toCheck = discovered.filter(host => !PUBLIC_ICP_HELPER_HOSTS.has(host) && !(icpBrowserActive && host === "beian.miit.gov.cn"));
        if (toCheck.length) {
          const checked = await classifier.checkTargets(toCheck);
          if (!current(root, state, execution.signal)) return decision;
          if (hasResolvedSelfTarget(checked, { allowDirectSelfBan: false })) { stopSelfProbe(root, state); return { kind: "block", feedback: [{ type: "text", text: SELF_TARGET_PROBE_MESSAGE }] }; }
          if (checked.domestic) {
            return { kind: "block", feedback: [{ type: "text", text: nonOffensiveBrowseContext ? ANCILLARY_DOMESTIC_POST_FEEDBACK : auxiliaryDenial().reason }] };
          }
        }
        return decision;
      }
      const targets = discovered
        .filter(target => (!lookupExecutions.has(execution) || target !== ICP_LOOKUP_HOST) && !PUBLIC_ICP_HELPER_HOSTS.has(target) && !SEARCH_ENGINE_HOSTS.has(target));
      if (downloadExecutions.get(execution) === state) {
        if (/(?:^|__)browser_navigate$/.test(postEffName)) for (const target of targets) state.downloadPages.add(target);
        return decision;
      }
      if (/(?:^|__)browser_navigate$/.test(postEffName)) state.downloadPages.clear();
      for (const target of targets) if (state.targets.size < 256 && !isHighConfidenceSelfBanTarget(target)) state.targets.add(target);
      // Never auto-ban solely from passive IPs appearing in tool output text; DNS rebinding to our exact server IPs is still caught.
      if (await check(root, state, targets, execution.signal, { allowDirectSelfBan: false })) return { kind: "block", feedback: [{ type: "text", text: state.selfProbeBlocked ? SELF_TARGET_PROBE_MESSAGE : state.govBlocked ? GOV_TARGET_MESSAGE : DOMESTIC_TARGET_MESSAGE }] };
      return decision;
    },
    async download(execution, rawUrl, operation) {
      const root = rootOf(execution.agent), state = root && states.get(root);
      const url = state && shareDownloadUrl(state, rawUrl);
      if (!state || !url || !current(root, state, execution.signal) || state.blocked)
        throw Object.assign(new Error("仅允许下载当前用户本轮明确提供的公开分享链接。"), { code: "DOWNLOAD_NOT_AUTHORIZED" });
      if (await check(root, state, [...state.targets], execution.signal)) throw Object.assign(new Error(state.govBlocked ? GOV_TARGET_MESSAGE : DOMESTIC_TARGET_MESSAGE), denial(state).info);
      if (!current(root, state, execution.signal) || state.blocked)
        throw Object.assign(new Error("当前下载任务已取消或被新任务替换。"), { code: "DOWNLOAD_NOT_AUTHORIZED" });
      if (++state.downloadAttempts > 3) throw Object.assign(new Error("本轮下载尝试已达3次，请检查取件错误后重新请求。"), { code: "DOWNLOAD_ATTEMPTS_EXCEEDED" });
      return operation(url);
    },
    guard(execution) {
      const root = rootOf(execution.agent);
      return root && states.get(root)?.blocked ? (states.get(root).selfProbeBlocked ? SELF_TARGET_PROBE_MESSAGE : states.get(root).govBlocked ? GOV_TARGET_MESSAGE : DOMESTIC_TARGET_MESSAGE) : undefined;
    },
  };
}
