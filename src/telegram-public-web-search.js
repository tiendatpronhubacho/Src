import { decodeHTML } from "entities";
import { HttpFetchProvider } from "@deepseek-ai/dsh-web-fetch-http";
import { WebError } from "@deepseek-ai/dsh-web";
import { isSelfInfrastructureTarget } from "./self-target-guard.js";

export const name = "telegram-public-web-search";
export const inject = ["web"];
export const PUBLIC_SEARCH_PROVIDER_ID = "telegram-public-html";

const BROWSER_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

const SEARCH_ENGINES = Object.freeze([
	{ id: "bing", url: "https://www.bing.com/search", params: { setlang: "zh-Hans" } },
	{ id: "duckduckgo_lite", url: "https://lite.duckduckgo.com/lite/", params: {} },
	{ id: "bing_rss", url: "https://www.bing.com/search", params: { format: "rss" } },
	{ id: "duckduckgo", url: "https://html.duckduckgo.com/html/", params: {} },
]);
const MAX_HTML_CHARS = 512_000;

function plainText(value, maxChars = 1200) {
	return decodeHTML(String(value).replace(/<!--[^]*?-->/g, " ").replace(/<(script|style)\b[^>]*>[^]*?<\/\1\s*>/gi, " ").replace(/<[^>]*>/g, " "))
		.replace(/\s+/gu, " ").trim().slice(0, maxChars);
}

function attribute(tag, name) {
	const match = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, "i").exec(tag);
	return match ? decodeHTML(match[1] ?? match[2] ?? match[3]) : undefined;
}

function hasClass(tag, className) {
	return attribute(tag, "class")?.split(/\s+/u).includes(className) ?? false;
}

// Detect Bing bot-bait generic Microsoft homepage / Office / Windows promo links returned to bots
function isMicrosoftBaitUrl(href, query = "") {
	try {
		const u = new URL(href);
		const host = u.hostname.toLowerCase();
		const isMsPromoHost = host === "www.microsoft.com" || host === "microsoft.com" || host === "go.microsoft.com";
		if (!isMsPromoHost) return false;
		// Allow Microsoft results when user is actually searching for Microsoft/Windows/Office/Azure/VSCode
		if (/\b(?:microsoft|windows|office|azure|excel|word|outlook|teams|xbox|vscode|dotnet|copilot|surface)\b|微软|办公/i.test(query)) {
			return false;
		}
		if (u.searchParams.has("msockid")) return true;
		if (/^\/(?:en-us|zh-cn)?\/?(?:microsoft-365|windows|surface|store)?\/?$/i.test(u.pathname)) return true;
	} catch {}
	return false;
}

function safeResultUrl(raw, engine, query = "") {
	let target;
	try {
		target = new URL(raw, engine.startsWith("bing") ? "https://www.bing.com" : "https://duckduckgo.com");
		if (engine.startsWith("duckduckgo") && /(^|\.)duckduckgo\.com$/i.test(target.hostname)) {
			const redirected = target.searchParams.get("uddg");
			if (!redirected) return undefined;
			target = new URL(redirected);
		}
		if (engine.startsWith("bing") && /(^|\.)bing\.com$/i.test(target.hostname)) {
			const redirected = target.searchParams.get("u");
			if (!redirected?.startsWith("a1") || !/^[A-Za-z0-9_-]+$/.test(redirected.slice(2))) return undefined;
			target = new URL(Buffer.from(redirected.slice(2), "base64url").toString("utf8"));
		}
	} catch { return undefined; }
	if (!["https:", "http:"].includes(target.protocol) || target.username || target.password) return undefined;
	if (/^(?:localhost|127(?:\.\d+){3}|0\.0\.0\.0|\[?::1\]?|169\.254\.\d+\.\d+|10(?:\.\d+){3}|192\.168\.\d+\.\d+|172\.(?:1[6-9]|2\d|3[01])\.\d+\.\d+)$/i.test(target.hostname)) return undefined;
	if (/\.(?:localhost|local|internal)$/i.test(target.hostname)) return undefined;
	if (isSelfInfrastructureTarget(target.hostname)) return undefined;
	if (/^(?:.*\.)?(?:duckduckgo\.com|bing\.com)$/i.test(target.hostname)) return undefined;
	target.hash = "";
	// Strip tracking msockid param from Bing links
	if (target.searchParams.has("msockid")) target.searchParams.delete("msockid");
	if (isMicrosoftBaitUrl(target.href, query)) return undefined;
	return target.href;
}

function snippetFrom(html, classNames) {
	for (const match of html.matchAll(/<(a|div|span|td|p)\b([^>]*)>([^]*?)<\/\1\s*>/gi)) {
		if (classNames.some((className) => hasClass(match[2], className))) return plainText(match[3]);
	}
	return undefined;
}

/** Parse only recognizable result rows; an unexpected or bot-bait page never becomes invented results. */
export function parsePublicSearchHtml(engine, html, maxResults = 8, query = "") {
	if (!["duckduckgo", "duckduckgo_lite", "bing", "bing_rss"].includes(engine)) {
		throw new WebError("Unknown public search engine", "WEB_SEARCH_INVALID_ENGINE");
	}
	if (typeof html !== "string" || html.length > MAX_HTML_CHARS) {
		throw new WebError("Public search response exceeds the parsing limit", "WEB_SEARCH_RESPONSE_INVALID");
	}
	if (/(?:id|class|action)\s*=\s*["'][^"']*(?:anomaly|challenge-form|b_captcha|captcha-container)|<title[^>]*>[^<]*(?:verify|captcha|access denied)|unfortunately,?\s+bots\s+use\s+DuckDuckGo|verify\s+(?:that\s+)?you(?:'re|\s+are)\s+(?:a\s+)?human/i.test(html)) {
		throw new WebError("Public search requires a human verification challenge", "WEB_SEARCH_CHALLENGE");
	}
	const sources = [];
	const seen = new Set();
	const add = (href, title, snippet) => {
		const url = safeResultUrl(href, engine, query);
		const text = plainText(title, 400);
		if (!url || !text || seen.has(url)) return;
		seen.add(url);
		sources.push({ url, title: text, ...(snippet ? { snippet } : {}) });
	};
	if (engine === "duckduckgo" || engine === "duckduckgo_lite") {
		const anchors = [...html.matchAll(/<a\b([^>]*)>([^]*?)<\/a\s*>/gi)]
			.filter((match) => hasClass(match[1], "result__a") || hasClass(match[1], "result-link"));
		for (let i = 0; i < anchors.length; i++) {
			const match = anchors[i];
			const href = attribute(match[1], "href");
			if (!href) continue;
			const following = html.slice(match.index + match[0].length, anchors[i + 1]?.index ?? html.length);
			add(href, match[2], snippetFrom(following, ["result__snippet", "result-snippet"]));
		}
	} else if (engine === "bing_rss") {
		for (const item of html.matchAll(/<item>([^]*?)<\/item>/gi)) {
			const title = /<title>(?:<!\[CDATA\[)?([^]*?)(?:\]\]>)?<\/title>/i.exec(item[1])?.[1];
			const link = /<link>(?:<!\[CDATA\[)?([^]*?)(?:\]\]>)?<\/link>/i.exec(item[1])?.[1];
			const desc = /<description>(?:<!\[CDATA\[)?([^]*?)(?:\]\]>)?<\/description>/i.exec(item[1])?.[1];
			if (link && title) add(link.trim(), title, desc ? plainText(desc) : undefined);
		}
	} else {
		for (const row of html.matchAll(/<li\b([^>]*)>([^]*?)<\/li\s*>/gi)) {
			if (!hasClass(row[1], "b_algo")) continue;
			const heading = /<h2\b[^>]*>[^]*?<a\b([^>]*)>([^]*?)<\/a\s*>/i.exec(row[2]);
			const href = heading && attribute(heading[1], "href");
			if (!href) continue;
			const snippet = /<p\b[^>]*>([^]*?)<\/p\s*>/i.exec(row[2])
				?? /<div\b[^>]*class=["'][^"']*b_caption[^"']*["'][^>]*>([^]*?)<\/div\s*>/i.exec(row[2]);
			add(href, heading[2], snippet ? plainText(snippet[1]) : undefined);
		}
	}
	if (!sources.length) {
		if (/no\s+(?:more\s+)?results(?:\s+found)?|there\s+are\s+no\s+results|没有找到|未找到相关结果|找不到结果/i.test(plainText(html))) {
			return { sources: [], truncated: false, content: "The public search engine reported no results." };
		}
		throw new WebError("Public search returned no recognizable result rows; the page may be blocked or its format changed", "WEB_SEARCH_RESPONSE_INVALID");
	}
	return { sources: sources.slice(0, maxResults), truncated: sources.length > maxResults };
}

export class PublicHtmlSearchProvider {
	id = PUBLIC_SEARCH_PROVIDER_ID;
	constructor({ fetchProvider, timeoutMs = 12_000 } = {}) {
		this.fetchProvider = fetchProvider ?? new HttpFetchProvider({
			maxResponseBytes: MAX_HTML_CHARS * 2,
			maxBodyChars: MAX_HTML_CHARS,
			timeoutMs,
			maxRedirects: 5,
			userAgent: BROWSER_UA,
		});
	}
	available() { return this.fetchProvider.available(); }
	async search({ query, maxResults = 8 }, signal) {
		if (typeof query !== "string" || !query.trim() || query.length > 1000 || !Number.isInteger(maxResults) || maxResults < 1 || maxResults > 20) {
			throw new WebError("Search query or result limit is invalid", "WEB_SEARCH_INVALID_REQUEST");
		}
		const trimmedQuery = query.trim();
		const failures = [];
		for (const engine of SEARCH_ENGINES) {
			if (signal?.aborted) throw new WebError("Public search was cancelled", "WEB_ABORTED");
			try {
				const url = new URL(engine.url);
				url.searchParams.set("q", trimmedQuery);
				for (const [k, v] of Object.entries(engine.params || {})) url.searchParams.set(k, v);
				const result = await this.fetchProvider.fetch({ url: url.href }, signal);
				if (signal?.aborted) throw new WebError("Public search was cancelled", "WEB_ABORTED");
				if (result.statusCode !== 200) throw new WebError(`Public search returned HTTP ${result.statusCode}`, "WEB_SEARCH_HTTP_ERROR");
				if (!["html", "text"].includes(result.body?.kind) || !result.body?.content) {
					throw new WebError("Public search returned an incomplete page", "WEB_SEARCH_RESPONSE_INVALID");
				}
				const parsed = parsePublicSearchHtml(engine.id, result.body.content, maxResults, trimmedQuery);
				// If an engine returned 0 sources (e.g. bot-bait filtered out), keep trying fallback engines before giving up
				if (parsed.sources.length > 0) return parsed;
				failures.push(`${engine.id}: EMPTY`);
			} catch (error) {
				if (signal?.aborted || error?.code === "WEB_ABORTED") throw new WebError("Public search was cancelled", "WEB_ABORTED");
				failures.push(`${engine.id}: ${/^[A-Z_]+$/.test(error?.code) ? error.code : "WEB_PROVIDER_ERROR"}`);
			}
		}
		throw new WebError(`Public search is unavailable (${failures.join("; ")}). Try web_fetch on a known public URL or browser navigation; do not invent search results.`, "WEB_SEARCH_UNAVAILABLE");
	}
}

export function apply(ctx) {
	ctx.web.registerSearchProvider(new PublicHtmlSearchProvider());
}
