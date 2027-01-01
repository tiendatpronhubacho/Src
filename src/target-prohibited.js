import { domainToASCII } from "node:url";
import { isIP } from "node:net";

export const GOV_TARGET_MESSAGE = "域名含 gov，禁止对该网站执行操作。";

function inputText(input) {
  return typeof input === "string" ? input : Array.isArray(input)
    ? input.filter(part => part?.type === "text" && typeof part.text === "string").map(part => part.text).join("\n") : "";
}

function hostname(raw) {
  if (typeof raw !== "string" || !raw || raw.length > 8192) return undefined;
  let value = raw.trim().normalize("NFKC").replace(/[\u200b-\u200f\u2060\ufeff]/g, "");
  if (!value || /[\s\u0000-\u001f\u007f]/.test(value)) return undefined;
  try {
    value = value.replace(/^hxxp(s?):\/\//i, "http$1://");
    const url = new URL(value.startsWith("//") ? "http:" + value
      : /^[a-z][a-z\d+.-]*:\/\//i.test(value) ? value : "http://" + value);
    let host = url.hostname;
    // Special URL schemes already decode percent-encoded hostname bytes. Other
    // schemes may retain them; decode the hostname only, never a path or query.
    if (host.includes("%")) host = decodeURIComponent(host);
    host = domainToASCII(host).toLowerCase().replace(/\.$/, "");
    if (!host || host.length > 253 || isIP(host.replace(/^\[|\]$/g, ""))
        || host.split(".").some(label => !/^[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?$/.test(label))) return undefined;
    return host;
  } catch { return undefined; }
}

/** The normalized hostname, not URL paths/query strings, controls this rule. */
export function isGovTarget(raw) {
  return prohibitedTargetHostname(raw) !== undefined;
}

export function prohibitedTargetHostname(raw) {
  const host = hostname(raw);
  return host?.includes("gov") ? host : undefined;
}

/** Pure extraction; callers decide which user text constitutes an instruction. */
export function prohibitedInputTargets(input, acceptTarget) {
  const raw = inputText(input);
  if (raw.length > 131072) throw Object.assign(new Error("Target input exceeds the parser limit"), { code: "TARGET_INPUT_UNAVAILABLE" });
  const text = raw.normalize("NFKC").replace(/[\u200b-\u200f\u2060\ufeff]/g, "")
    .replace(/\[\.\]|\(\.\)|\{\.\}|(?<=[a-z\d-])。(?=[a-z\d-])/gi, ".");
  const targets = new Set();
  const add = (raw, offset) => {
    const host = hostname(raw.replace(/[).,!?:;]+$/, ""));
    if (!host?.includes("gov") || acceptTarget && !acceptTarget(text, offset, raw.length)) return;
    targets.add(host);
    if (targets.size > 32) throw Object.assign(new Error("Too many user targets"), { code: "TARGET_INPUT_TOO_MANY" });
  };
  // Remove complete URLs first: path segments such as /files.gov.cn and
  // credentials such as gov@ordinary.example are not destination hostnames.
  // Fixed protocol prefixes avoid retrying an unbounded scheme match at every
  // character of a long ordinary word. Protocol-relative URLs are also valid.
  const rest = text.replace(/(?:(?:https?|ftp|ssh|hxxps?):)?\/\/[^\s<>"'`,;()，。；、（）【】]+/gi, (raw, offset) => { add(raw, offset); return " ".repeat(raw.length); });
  for (const match of rest.matchAll(/(?<![a-z\d_@./%:-])(?:[a-z\d%_-]+\.)+[a-z\d%_-]+(?::\d+)?(?:[/?#][^\s<>"'`,;()，。；、（）【】]*)?/gi)) add(match[0], match.index);
  return [...targets];
}
