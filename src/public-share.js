/** Recognize a public share URL by both provider and share route, never a whole host. */
export function parsePublicShare(value) {
	if (typeof value !== "string" || !value || value.length > 8192 || /[\s\u0000-\u001f\u007f\u200b-\u200f\u2060\ufeff{}]/u.test(value)) return undefined;
	let url;
	try { url = new URL(value); } catch { return undefined; }
	if (url.protocol !== "https:" || url.username || url.password || url.port || /[{}\[\]]/.test(url.pathname + url.search)) return undefined;
	const host = url.hostname.toLowerCase(), path = url.pathname;
	const id = "[a-zA-Z0-9_-]{4,200}";
	const route = pattern => new RegExp(pattern).test(path);
	let provider, keepHash = false;
	if (host === "drive.uc.cn" && route(`^/s/${id}/?$`)) provider = "uc";
	else if (/^(?:[a-z0-9-]+\.)?lanzou[a-z]?\.com$/.test(host) && route(`^/(?:s/)?${id}/?$`) && !/^\/(?:login|account|admin|upload|download|mydisk|api|settings)\/?$/i.test(path)) provider = "lanzou";
	else if (["pan.baidu.com", "yun.baidu.com"].includes(host) && (route(`^/s/${id}/?$`) || /^\/share\/init\/?$/.test(path) && /^[a-zA-Z0-9_-]{4,200}$/.test(url.searchParams.get("surl") ?? ""))) provider = "baidu";
	else if (host === "pan.quark.cn" && route(`^/s/${id}/?$`)) provider = "quark";
	else if (["www.aliyundrive.com", "aliyundrive.com", "www.alipan.com", "alipan.com"].includes(host) && route(`^/s/${id}/?$`)) provider = "aliyun";
	else if (["cloud.189.cn", "h5.cloud.189.cn"].includes(host) && (route(`^/t/${id}/?$`) || /^\/web\/share\/?$/.test(path) && /^[a-zA-Z0-9_-]{4,200}$/.test(url.searchParams.get("code") ?? ""))) provider = "tianyi";
	else if (["caiyun.139.com", "yun.139.com", "www.yun.139.com"].includes(host) && (/^\/(?:m|w)\/i\/?$/.test(path) && /^\?[a-zA-Z0-9_-]{4,200}(?:&|$)/.test(url.search) || /^\/shareweb\/?$/.test(path) && /^#\/(?:w|m)\/i\/[a-zA-Z0-9_-]{4,200}(?:[/?]|$)/.test(url.hash))) { provider = "mobile"; keepHash = true; }
	else if (["115.com", "115cdn.com", "anxia.com"].includes(host) && route(`^/s/${id}/?$`)) provider = "115";
	else if (/^(?:[a-z0-9-]+\.(?:mshare|share)\.)?123pan\.(?:cn|com)$|^(?:www\.)?123(?:pan\.(?:cn|com)|684\.com|865\.com|912\.com)$/.test(host) && route(`^/(?:123pan|s|ps)/${id}(?:\\.html)?/?$`)) provider = "123pan";
	else if (host === "drive.google.com" && (route(`^/file/d/${id}/(?:view|preview)?/?$`) || route(`^/(?:drive/(?:u/[0-9]+/)?)?folders/${id}/?$`) || /^\/(?:open|uc)$/.test(path) && /^[a-zA-Z0-9_-]{4,200}$/.test(url.searchParams.get("id") ?? ""))) provider = "google";
	else if (host === "1drv.ms" && route("^/(?:[a-z]/)?(?:s!|[a-zA-Z0-9_-])[a-zA-Z0-9_!.-]{4,250}/?$")) provider = "onedrive";
	else if (host === "onedrive.live.com" && /^\/(?:redir|embed|download)?\/?$/.test(path) && /^(?:[a-fA-F0-9]+!\d+|[a-zA-Z0-9_-]{8,})$/.test(url.searchParams.get("resid") ?? url.searchParams.get("id") ?? "")) provider = "onedrive";
	else if (["www.dropbox.com", "dropbox.com"].includes(host) && route(`^/(?:s/${id}/[^/]+|sh/${id}/${id}(?:/[^/]+)?|scl/(?:fi|fo)/${id}/[^/]+)/?$`)) provider = "dropbox";
	else if (["mega.nz", "www.mega.nz"].includes(host) && route(`^/(?:file|folder)/${id}/?$`) && /^#[a-zA-Z0-9_-]{8,200}$/.test(url.hash)) { provider = "mega"; keepHash = true; }
	if (!provider) return undefined;
	if (!keepHash) url.hash = "";
	return { provider, url: url.href };
}
