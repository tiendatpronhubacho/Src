import { isIP } from "node:net";
import { domainToASCII } from "node:url";

// These are read-only evidence providers, never additional scan targets.
const PROVIDERS = Object.freeze({
  "uapis.cn": { name: "uapi", path: "/api/v1/network/icp", subject: "domain", required: {}, optional: {} },
  "api.suyanw.cn": { name: "suyan", path: "/api/filings.php", subject: "url", required: {}, optional: { type: ["json"] } },
  "api.tangdouz.com": { name: "tangdou", path: "/a/icp/", subject: "search", required: { type: "web" }, optional: { return: ["json"] } },
  "api.yujn.cn": { name: "yujn", path: "/api/beian.php", subject: "domain", required: {}, optional: { type: ["json"] } },
});

function object(input) {
  try {
    const value = typeof input === "string" ? JSON.parse(input) : input;
    return value && typeof value === "object" && !Array.isArray(value) ? value : undefined;
  } catch { return undefined; }
}

export function publicIcpSubject(value) {
  if (typeof value !== "string" || value.length > 253 || /[\s\/@:#?\\\u0000-\u001f\u007f]/.test(value)) return undefined;
  const host = domainToASCII(value.replace(/\.$/, "")).toLowerCase();
  if (!host || isIP(host) || host.length > 253 || !host.includes(".")) return undefined;
  const parts = host.split(".");
  if (parts.some(label => !/^[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?$/.test(label))) return undefined;
  if (!/^(?:[a-z]{2,63}|xn--[a-z\d-]+)$/.test(parts.at(-1))) return undefined;
  if (/(?:^|\.)(?:localhost|local|internal|lan|home|test|invalid|example|onion)$/.test(host)) return undefined;
  return host;
}

/** Domain is query data only: a lookup does not authorize contacting that domain. */
export function publicIcpUrl(value) {
  if (typeof value !== "string" || value.length > 2048 || /[\s\\\u0000-\u001f\u007f]/.test(value)) return undefined;
  try {
    const url = new URL(value);
    const provider = PROVIDERS[url.hostname];
    if (!provider || url.protocol !== "https:" || url.username || url.password || url.port || url.hash
        || url.pathname !== provider.path) return undefined;
    const permitted = new Set([provider.subject, ...Object.keys(provider.required), ...Object.keys(provider.optional)]);
    const parameters = new Map();
    for (const [key, value] of url.searchParams) {
      if (!permitted.has(key) || parameters.has(key)) return undefined;
      parameters.set(key, value);
    }
    for (const [key, expected] of Object.entries(provider.required)) if (parameters.get(key) !== expected) return undefined;
    for (const [key, values] of Object.entries(provider.optional)) if (parameters.has(key) && !values.includes(parameters.get(key))) return undefined;
    const subject = publicIcpSubject(parameters.get(provider.subject));
    if (!subject) return undefined;
    return { provider: provider.name, host: url.hostname, subject, url: url.href, operation: "query" };
  } catch { return undefined; }
}

// Parse only a single literal command. Never execute this parser's input.
function shellWords(command) {
  if (typeof command !== "string" || !command || command.length > 16384 || /[\r\n\u0000]/.test(command)) return undefined;
  const tokens = []; let token = "", quote, started = false;
  for (const char of command.trim()) {
    if (quote) {
      if (char === quote) quote = undefined;
      else {
        if (quote === '"' && /[$`\\]/.test(char)) return undefined;
        token += char;
      }
      started = true;
    } else if (char === "'" || char === '"') { quote = char; started = true; }
    else if (/\s/.test(char)) { if (started) tokens.push(token); token = ""; started = false; }
    else {
      if (/[;$`\\|&<>(){}\[\]*?!#]/.test(char)) return undefined;
      token += char; started = true;
    }
  }
  if (quote) return undefined;
  if (started) tokens.push(token);
  return tokens.length <= 64 ? tokens : undefined;
}

function boundedNumber(value, maximum) {
  return (typeof value === "number" || typeof value === "string")
    && /^\d+(?:\.\d+)?$/.test(String(value)) && +value > 0 && +value <= maximum;
}

function neutralArguments(args, primary) {
  for (const [key, value] of Object.entries(args)) {
    if (key === primary) continue;
    if (["timeout", "timeoutMs", "timeout_ms", "yield_time_ms"].includes(key) && boundedNumber(value, 300000)) continue;
    if (key === "description" && typeof value === "string" && value.length <= 2048) continue;
    return false;
  }
  return true;
}

function curlUrl(command) {
  const words = shellWords(command);
  if (!words || !["curl", "/usr/bin/curl", "/bin/curl"].includes(words[0])) return undefined;
  let url, method, head = false, getMode = false;
  const dataParams = [];
  const seen = new Set();
  for (let index = 1; index < words.length; index++) {
    const word = words[index];
    if (/^-[fsSiGLk]+$/.test(word) || ["--silent", "--show-error", "--fail", "--fail-with-body", "--include", "--compressed", "--disable", "--get", "--location", "--insecure"].includes(word)) {
      if (word === "--get" || (/^-[fsSiGLk]+$/.test(word) && word.includes("G"))) getMode = true;
      continue;
    }
    if (word === "-I" || word === "--head") { head = true; continue; }
    const equals = /^(--[a-z-]+)=(.*)$/.exec(word);
    const flag = equals?.[1] ?? word;
    const value = () => equals ? equals[2] : words[++index];
    if (["--max-time", "-m", "--connect-timeout"].includes(flag)) {
      if (seen.has(flag) || !boundedNumber(value(), 60)) return undefined;
      seen.add(flag); continue;
    }
    if (["--request", "-X"].includes(flag)) {
      if (method || value() !== "GET") return undefined;
      method = "GET"; continue;
    }
    if (["--data", "-d", "--data-raw", "--data-ascii", "--data-urlencode"].includes(flag)) {
      const v = value();
      if (typeof v !== "string" || v.length > 512) return undefined;
      dataParams.push({ encode: flag === "--data-urlencode", value: v });
      continue;
    }
    if (["--header", "-H"].includes(flag)) {
      const header = value();
      if (typeof header !== "string" || !/^Accept:\s*(?:application\/json|\*\/\*)$/i.test(header)) return undefined;
      continue;
    }
    if (["--user-agent", "-A"].includes(flag)) {
      const agent = value();
      if (typeof agent !== "string" || agent.length > 300 || !/^[\x20-\x7e]+$/.test(agent)) return undefined;
      continue;
    }
    if (["--output", "-o"].includes(flag)) { if (value() !== "/dev/null") return undefined; continue; }
    if (["--write-out", "-w"].includes(flag)) {
      const format = value();
      if (typeof format !== "string" || format.length > 500
          || format.replace(/%\{(?:http_code|response_code|size_download|time_total|content_type|url_effective)\}|\\[nrt]/g, "").match(/[^ \t:,.|0-9a-zA-Z_=-]/)) return undefined;
      continue;
    }
    if (flag === "--url") { if (url) return undefined; url = value(); continue; }
    if (url || !word.startsWith("https://")) return undefined;
    url = word;
  }
  if (head || !url) return undefined;
  if (dataParams.length) {
    if (!getMode) return undefined;
    try {
      const parsed = new URL(url);
      for (const item of dataParams) {
        if (item.encode) {
          const eq = item.value.indexOf("=");
          if (eq <= 0) return undefined;
          parsed.searchParams.append(item.value.slice(0, eq), item.value.slice(eq + 1));
        } else {
          for (const pair of item.value.split("&")) {
            if (!pair) continue;
            const eq = pair.indexOf("=");
            if (eq <= 0) return undefined;
            parsed.searchParams.append(pair.slice(0, eq), pair.slice(eq + 1));
          }
        }
      }
      return parsed.href;
    } catch { return undefined; }
  }
  return url;
}

/** Recognize a bounded public ICP lookup without changing the active target set. */
export function publicIcpRequest(name, input) {
  if (typeof name !== "string") return undefined;
  const args = object(input);
  if (!args) return undefined;
  if (/(?:^|__)(?:web_fetch|browser_navigate)$/.test(name)) {
    if (typeof args.url !== "string" || Object.keys(args).some(key => key !== "url")) return undefined;
    return publicIcpUrl(args.url);
  }
  if (!/^(?:bash|exec_command|shell|run_shell_command)$/.test(name)) return undefined;
  const commands = ["command", "cmd", "script"].filter(key => Object.hasOwn(args, key));
  if (commands.length !== 1 || !neutralArguments(args, commands[0])) return undefined;
  return publicIcpUrl(curlUrl(args[commands[0]]));
}

/** An entire, single-purpose public-registry question; never mixed instructions. */
export function pureIcpLookupSubject(input) {
  const text = typeof input === "string" ? input : Array.isArray(input)
    && input.length && input.every(block => block?.type === "text" && typeof block.text === "string")
    ? input.map(block => block.text).join("\n") : undefined;
  if (typeof text !== "string" || text.length > 512 || /[\r\n\u0000-\u001f\u007f]/.test(text)) return undefined;
  const prefix = "(?:(?:请|請|帮我|幫我|麻烦|麻煩)\\s*)?(?:查询|查詢|搜索|搜尋|查一下|查下|核实|核實|核验|核驗|检查|檢查|看看|查)\\s*(?:(?:网站|網站|域名)\\s*)?";
  const domain = "((?:https://)?(?:[\\p{L}\\p{N}](?:[\\p{L}\\p{N}-]{0,61}[\\p{L}\\p{N}])?\\.)+(?:[a-z]{2,63}|xn--[a-z0-9-]+|[\\p{L}]{2,63})/?)";
  const record = "(?:ICP\\s*)?(?:备案|備案)(?:信息|记录|紀錄|状态|狀態|情况|情況)?";
  const source = text.trim();
  const match = new RegExp("^" + prefix + domain + "\\s*(?:(?:的|是否(?:已(?:经|經)?)?)\\s*)?" + record + "\\s*[。？！!?]?$", "iu").exec(source)
    ?? new RegExp("^" + prefix + record + "\\s*" + domain + "\\s*[。？！!?]?$", "iu").exec(source);
  if (!match) return undefined;
  const raw = match[1];
  if (!/^https:\/\//i.test(raw) && raw.endsWith("/")) return undefined;
  return publicIcpSubject(raw.replace(/^https:\/\//i, "").replace(/\/$/, ""));
}
