import { isIP } from "node:net";
import { domainToASCII } from "node:url";
import { icpLookupSubject } from "./target-lookup.js";

const MAX_INPUT = 131072;
const SHELL_TOOLS = new Set(["bash", "exec_command", "shell", "run_shell_command"]);

function argumentsObject(input) {
  try {
    if (typeof input === "string") {
      if (input.length > MAX_INPUT) return undefined;
      input = JSON.parse(input);
    }
    return input && typeof input === "object" && !Array.isArray(input) ? input : undefined;
  } catch { return undefined; }
}

function canonicalDomain(value) {
  if (typeof value !== "string" || value.length > 253) return undefined;
  const host = domainToASCII(value.replace(/\.$/, "")).toLowerCase();
  if (isIP(host) || !host.includes(".") || host.split(".").some(part =>
    !/^[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?$/.test(part))) return undefined;
  return host;
}

/** A literal word parser, never a shell expansion or a parser of command lists. */
function literalWords(command) {
  if (typeof command !== "string" || !command.trim() || command.length > MAX_INPUT
    || /[\u0000-\u001f\u007f;$`\\|&<>(){}\[\]*]/.test(command)) return undefined;
  const words = [];
  let word = "", quote, started = false;
  for (const char of command.trim()) {
    if (quote) {
      if (char === quote) quote = undefined;
      else word += char;
      started = true;
    } else if (char === "?") return undefined;
    else if (char === "'" || char === '"') {
      quote = char; started = true;
    } else if (/\s/.test(char)) {
      if (started) words.push(word);
      word = ""; started = false;
    } else { word += char; started = true; }
  }
  if (quote) return undefined;
  if (started) words.push(word);
  return words.length && words.length <= 16 ? words : undefined;
}

function curlUrl(command) {
  const words = literalWords(command);
  if (!words || words[0] !== "curl") return undefined;
  let url;
  const timeouts = new Set();
  const valueFlags = new Set(["-H", "--header", "-A", "--user-agent", "-e", "--referer", "-o", "--output", "-w", "--write-out", "--max-redirs", "--retry"]);
  for (let index = 1; index < words.length; index++) {
    const word = words[index];
    if (/^-[fsSLIk4]+$/.test(word) || /^--(?:silent|show-error|fail|location|compressed|head|ipv4|insecure)$/.test(word)) continue;
    if (valueFlags.has(word)) {
      if (index + 1 >= words.length) return undefined;
      index += 1;
      continue;
    }
    if (/^--(?:header|user-agent|referer|output|write-out|max-redirs|retry)=/.test(word)) continue;
    const timeout = /^(--max-time|--connect-timeout|-m)(?:=(\d+))?$/.exec(word);
    if (timeout) {
      if (timeouts.has(timeout[1])) return undefined;
      timeouts.add(timeout[1]);
      const value = timeout[2] ?? words[++index];
      if (!/^\d{1,3}$/.test(value ?? "") || Number(value) < 1 || Number(value) > 300) return undefined;
      continue;
    }
    if (url || !/^https?:\/\//i.test(word)) return undefined;
    url = word;
  }
  return url;
}

function networkUrl(raw) {
  if (typeof raw !== "string" || !raw || raw.length > 8192
    || /[\s\u0000-\u001f\u007f#\\]/u.test(raw)
    || !/^https?:\/\/[^/]+(?:\/.*)?$/i.test(raw)) return undefined;
  // Do not silently resolve traversal or encoded separators into a different
  // endpoint; descriptors below are for literal resource paths only.
  if (/(?:^|\/)\.{1,2}(?:\/|$)/.test(raw.replace(/^https?:\/\/[^/]+/i, ""))
    || /%(?:0[0-9a-f]|1[0-9a-f]|2[ef]|5c|7f)/i.test(raw)) return undefined;
  try {
    const url = new URL(raw);
    if (!["http:", "https:"].includes(url.protocol) || !url.hostname || url.username || url.password
      || url.hash) return undefined;
    const host = canonicalDomain(url.hostname);
    if (!host) return undefined;
    return { url: url.href, host };
  } catch { return undefined; }
}

/** Describe one uncredentialed GET only. This does not grant target access. */
export function readOnlyResourceRequest(name, input) {
  if (typeof name !== "string") return undefined;
  const args = argumentsObject(input);
  if (!args) return undefined;
  let raw;
  if (/(?:^|__)web_fetch$/.test(name)) {
    if (Object.keys(args).length !== 1 || !Object.hasOwn(args, "url")) return undefined;
    raw = args.url;
  } else if (SHELL_TOOLS.has(name)) {
    const fields = ["command", "cmd", "script"].filter(key => Object.hasOwn(args, key));
    if (fields.length !== 1 || Object.keys(args).length !== 1) return undefined;
    raw = curlUrl(args[fields[0]]);
  } else return undefined;
  return networkUrl(raw);
}

function matchedSubject(raw, subjects) {
  const host = canonicalDomain(raw);
  if (!host || raw !== host) return undefined;
  try { return [...subjects].some(value => canonicalDomain(value) === host) ? host : undefined; }
  catch { return undefined; }
}

/** Fixed public metadata/documentation requests; no provider-wide exemption. */
export function supportedResourceRequest(name, input, subjects = new Set()) {
  const request = readOnlyResourceRequest(name, input);
  if (!request) return undefined;
  const url = new URL(request.url);
  if (url.protocol !== "https:" || url.hostname !== request.host || /%/.test(url.pathname)) return undefined;
  const path = url.pathname;
  if (request.host === "icp.chinaz.com") {
    const subject = icpLookupSubject("web_fetch", { url: request.url }, subjects);
    return subject ? { ...request, subject } : undefined;
  }
  if (request.host === "rdap.cnnic.cn") {
    const match = /^\/rdap\/domain\/([^/]+)$/.exec(path);
    const rawSubject = path === "/v1/domain" ? url.searchParams.get("name") : !url.search && match?.[1];
    const subject = rawSubject && matchedSubject(rawSubject, subjects);
    return subject && subject !== request.host ? { ...request, subject } : undefined;
  }
  if (request.host === "www.beianx.cn") {
    const match = /^\/search\/([^/]+)$/.exec(path);
    const subject = match && matchedSubject(match[1], subjects);
    return subject && subject !== request.host ? { ...request, subject } : undefined;
  }
  if (request.host === "registry.npmmirror.com") {
    const packagePart = "[a-z0-9][a-z0-9._-]*";
    const packagePath = new RegExp(`^/(?:${packagePart}|@${packagePart}/${packagePart})$`);
    return path.length <= 216 && packagePath.test(path) ? request : undefined;
  }
  if (request.host === "pypi.tuna.tsinghua.edu.cn") {
    return /^\/simple\/[a-z0-9](?:[a-z0-9._-]*[a-z0-9])?\/$/i.test(path) && path.length <= 224 ? request : undefined;
  }
  if (request.host === "developer.aliyun.com") return /^\/article\/\d{1,20}$/.test(path) ? request : undefined;
  if (request.host === "help.aliyun.com") return /^\/zh\/(?:[a-z0-9_-]+\/)*[a-z0-9_.-]+\/?$/i.test(path) ? request : undefined;
  return undefined;
}
