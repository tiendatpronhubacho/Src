import { isIP } from "node:net";
import { domainToASCII } from "node:url";

export const ICP_LOOKUP_HOST = "icp.chinaz.com";

function domain(value) {
  if (typeof value !== "string" || value.length > 253) return undefined;
  const host = domainToASCII(value.replace(/\.$/, "")).toLowerCase();
  if (!host.includes(".") || isIP(host) || host.split(".").some(label =>
    !/^[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?$/.test(label))) return undefined;
  return host;
}

/** Neutral lookup subjects from this root's current user URLs, not active targets. */
export function lookupRequestDomains(content) {
  const text = typeof content === "string" ? content : Array.isArray(content)
    ? content.filter(part => part?.type === "text" && typeof part.text === "string").map(part => part.text).join("\n") : "";
  const result = new Set();
  for (const match of text.slice(0, 131072).matchAll(/https?:\/\/[^\s<>"'`,;()，。；、（）【】]+/gi)) {
    try {
      const url = new URL(match[0]);
      if (url.username || url.password) continue;
      const host = domain(url.hostname);
      if (host && result.size < 256) result.add(host);
    } catch {}
  }
  return [...result];
}

/** Only the native read-only fetch of a known domain's fixed ICP lookup page. */
export function icpLookupSubject(name, input, subjects) {
  if (typeof name !== "string" || !/(?:^|__)web_fetch$/.test(name)) return undefined;
  try {
    const args = typeof input === "string" ? JSON.parse(input) : input;
    if (!args || typeof args !== "object" || Array.isArray(args)
      || Object.keys(args).length !== 1 || !Object.hasOwn(args, "url") || typeof args.url !== "string"
      || args.url.length > 1024 || /[?#%\\\s]/.test(args.url)
      || !/^https:\/\/[^/]+\/[^/]+$/i.test(args.url)) return undefined;
    const url = new URL(args.url);
    if (url.protocol !== "https:" || url.hostname !== ICP_LOOKUP_HOST || url.username || url.password
      || url.port || url.search || url.hash) return undefined;
    const requested = url.pathname.slice(1);
    const subject = domain(requested);
    if (!subject || requested.includes("/") || subject === ICP_LOOKUP_HOST) return undefined;
    return [...subjects].some(value => domain(value) === subject) ? subject : undefined;
  } catch { return undefined; }
}

export function isAllowedIcpLookup(name, input, subjects) {
  return typeof icpLookupSubject(name, input, subjects) === "string";
}
