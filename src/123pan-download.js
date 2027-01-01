import { lookup } from "node:dns/promises";
import { request as httpsRequest } from "node:https";
import { isIP } from "node:net";
import { constants } from "node:fs";
import { lstat, mkdir, open, realpath, unlink } from "node:fs/promises";
import path from "node:path";
import { randomUUID, createHash } from "node:crypto";

// Only the public share-list and single-file download-info protocol is used.
// No cookies, account credentials, payment, captcha or script execution exist here.
const SHARE_HOST = /^(?:[a-z0-9-]+\.(?:mshare|share)\.)?123pan\.(?:cn|com)$|^(?:www\.)?123(?:pan\.(?:cn|com)|684\.com|865\.com|912\.com)$/i;
const API_LIST = "/api/share/get";
const API_DOWNLOAD = "/api/v2/share/download/info";
const MiB = 1024 * 1024;
const HARD = Object.freeze({ files: 32, bytes: 512 * MiB, depth: 6, requests: 100, timeout: 180000 });

function failure(code, message) {
  return Object.assign(new Error(message), { name: "Public123panDownloadError", code });
}

/** Recognize an explicit public share, never a generic URL or arbitrary API. */
export function parse123panShare(value) {
  if (typeof value !== "string" || value.length > 4096 || /[\s\u0000-\u001f\u007f]/u.test(value)) return undefined;
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.username || url.password || url.port || !SHARE_HOST.test(url.hostname)) return undefined;
    const match = /^\/(?:123pan|s|ps)\/([a-z0-9_-]{4,100})(?:\.html)?\/?$/i.exec(url.pathname);
    if (!match) return undefined;
    // Password-protected shares require a distinct authorized workflow. Do not
    // infer passwords from query parameters or from unrelated conversation data.
    if ([...url.searchParams.keys()].some(key => !["from", "source"].includes(key))) return undefined;
    url.hash = ""; url.search = "";
    return { url: url.href, origin: url.origin, key: match[1] };
  } catch { return undefined; }
}

function publicIPv4(address) {
  if (isIP(address) !== 4) return false;
  const [a, b, c] = address.split(".").map(Number);
  return !(a === 0 || a === 10 || a === 127 || a >= 224 || a === 169 && b === 254
    || a === 172 && b >= 16 && b <= 31 || a === 192 && b === 168
    || a === 100 && b >= 64 && b <= 127 || a === 192 && b === 0
    || a === 192 && b === 0 && c === 2 || a === 198 && (b === 18 || b === 19)
    || a === 198 && b === 51 && c === 100 || a === 203 && b === 0 && c === 113);
}

function networkUrl(value) {
  let url;
  try { url = new URL(value); } catch { throw failure("SOURCE_INVALID_URL", "网盘返回了无效下载地址。"); }
  if (url.protocol !== "https:" || url.username || url.password || url.port || url.href.length > 16384
    || isIP(url.hostname.replace(/^\[|\]$/g, "")) || /[\u0000-\u0020\u007f]/.test(value)) {
    throw failure("SOURCE_UNSAFE_URL", "网盘返回的地址不符合安全下载要求。");
  }
  url.hash = "";
  return url;
}

// Pin the exact prevalidated DNS answer into the socket connection. Calling
// global fetch after a DNS check would permit a second, unvalidated resolution.
function pinnedFetch(url, options, address) {
  return new Promise((resolve, reject) => {
    const request = httpsRequest(url, {
      method: options.method, headers: options.headers, signal: options.signal,
      agent: false,
      lookup: (_host, opts, callback) => opts.all
        ? callback(null, [{ address, family: 4 }]) : callback(null, address, 4),
    }, response => resolve({
      status: response.statusCode,
      headers: { get: name => {
        const value = response.headers[name.toLowerCase()];
        return Array.isArray(value) ? value.join(", ") : value ?? null;
      } },
      body: response,
    }));
    request.on("error", reject);
    request.end(options.body);
  });
}

function discard(response) {
  if (typeof response.body?.destroy === "function") response.body.destroy();
  else if (typeof response.body?.cancel === "function") void response.body.cancel().catch(() => {});
}

function abortable(promise, signal) {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const aborted = () => reject(signal.reason);
    signal.addEventListener("abort", aborted, { once: true });
    Promise.resolve(promise).then(resolve, reject).finally(() => signal.removeEventListener("abort", aborted));
  });
}

async function readBytes(response, maximum, signal) {
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maximum) { discard(response); throw failure("DOWNLOAD_LIMIT", "文件或网盘响应超过下载大小限制。"); }
  const chunks = []; let length = 0;
  for await (const chunk of response.body ?? []) {
    signal.throwIfAborted();
    const bytes = Buffer.from(chunk); length += bytes.length;
    if (length > maximum) { discard(response); throw failure("DOWNLOAD_LIMIT", "文件或网盘响应超过下载大小限制。"); }
    chunks.push(bytes);
  }
  return Buffer.concat(chunks, length);
}

function within(root, location) {
  const relative = path.relative(root, location);
  return relative === "" || relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative);
}

async function safeDirectory(rootValue, directory) {
  const root = await realpath(rootValue);
  const resolved = path.resolve(directory);
  if (!within(root, resolved) || resolved === root) throw failure("DOWNLOAD_PATH", "下载目录必须位于用户工作区内。");
  let current = root;
  for (const component of path.relative(root, resolved).split(path.sep)) {
    current = path.join(current, component);
    try { await mkdir(current, { mode: 0o700 }); } catch (error) { if (error.code !== "EEXIST") throw error; }
    const stat = await lstat(current);
    if (stat.isSymbolicLink() || !stat.isDirectory()) throw failure("DOWNLOAD_PATH", "下载目录不能包含软链接或普通文件。");
  }
  if (!within(root, await realpath(current))) throw failure("DOWNLOAD_PATH", "下载目录超出工作区。");
  return current;
}

function fileName(value) {
  if (typeof value !== "string" || !value || value.length > 200 || Buffer.byteLength(value, "utf8") > 240 || value === "." || value === ".."
    || /[/\\\u0000-\u001f\u007f<>:"|?*]/.test(value) || /[. ]$/.test(value)
    || /^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(value)) {
    throw failure("DOWNLOAD_PATH", "分享中的文件名不符合安全保存要求。");
  }
  return value;
}

function limit(value, fallback, cap, minimum = 1) {
  const number = value ?? fallback;
  if (!Number.isSafeInteger(number) || number < minimum || number > cap) throw failure("DOWNLOAD_LIMIT", "下载限制参数无效。");
  return number;
}

/**
 * Download files from one public 123pan share into the caller-owned workspace.
 * fetchImpl/lookupImpl are dependency injection points for offline tests only;
 * tool callers must never expose them, workspaceRoot or limit overrides to LLM input.
 */
export async function downloadPublic123pan({
  url, directory, signal, workspaceRoot = "/user/workspace", fetchImpl,
  lookupImpl = lookup, maxFiles, maxFileBytes, maxTotalBytes, maxDepth, timeoutMs,
} = {}) {
  const share = parse123panShare(url);
  if (!share) throw failure("SOURCE_UNSUPPORTED", "仅支持无需提取码的公开 123 云盘分享链接。");
  const limits = {
    files: limit(maxFiles, 16, HARD.files), file: limit(maxFileBytes, 256 * MiB, HARD.bytes),
    total: limit(maxTotalBytes, HARD.bytes, HARD.bytes), depth: limit(maxDepth, 4, HARD.depth, 0),
    timeout: limit(timeoutMs, 120000, HARD.timeout),
  };
  const controller = new AbortController();
  const activeSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
  const timer = setTimeout(() => controller.abort(failure("DOWNLOAD_TIMEOUT", "下载超时，请稍后重试。")), limits.timeout);
  const saved = []; const created = []; let requestCount = 0;
  try {
    activeSignal.throwIfAborted();
    const baseDirectory = await safeDirectory(workspaceRoot, directory ?? path.join(workspaceRoot, "downloads"));
    // Unique subdirectory prevents name collisions, existing-file overwrite and
    // partial results becoming indistinguishable from previous downloads.
    const destination = await safeDirectory(workspaceRoot, path.join(baseDirectory, "123pan-" + randomUUID()));
    async function request(value, options = {}, redirects = 0) {
      activeSignal.throwIfAborted();
      if (++requestCount > HARD.requests) throw failure("DOWNLOAD_LIMIT", "下载请求数超过本次限制。");
      const endpoint = networkUrl(value);
      const addresses = await abortable(lookupImpl(endpoint.hostname, { all: true, family: 4 }), activeSignal);
      activeSignal.throwIfAborted();
      if (!addresses.length || addresses.some(item => !publicIPv4(item.address))) throw failure("SOURCE_UNSAFE_URL", "下载地址解析到非公网地址，已停止。");
      const requestOptions = { method: options.method ?? "GET", redirect: "manual", credentials: "omit", signal: activeSignal,
        headers: { "User-Agent": "Mozilla/5.0", Accept: options.api ? "application/json" : "*/*",
          ...(options.api ? { platform: "web", "App-Version": "149", Referer: share.url, ...(options.body ? { "Content-Type": "application/json" } : {}) } : {}) },
        ...(options.body ? { body: options.body } : {}) };
      const response = await (fetchImpl ? fetchImpl(endpoint.href, requestOptions) : pinnedFetch(endpoint, requestOptions, addresses[0].address));
      if ([301, 302, 303, 307, 308].includes(response.status)) {
        const location = response.headers.get("location"); discard(response);
        // API responses may not redirect to login/payment or another endpoint.
        if (options.api || !location || redirects >= 4) throw failure("SOURCE_REDIRECT", "网盘跳转需要人工处理或超过下载跳转限制。");
        return request(new URL(location, endpoint).href, {}, redirects + 1);
      }
      if (response.status !== 200) {
        discard(response);
        throw failure("SOURCE_HTTP_ERROR", `网盘返回 HTTP ${response.status}，未执行登录、付费或验证操作。`);
      }
      return response;
    }
    async function api(endpoint, body) {
      const target = new URL(endpoint, share.origin);
      if (target.origin !== share.origin || ![API_LIST, API_DOWNLOAD].includes(target.pathname)) throw failure("SOURCE_UNSUPPORTED", "不支持此网盘操作。");
      const response = await request(target.href, { api: true, ...(body ? { method: "POST", body: JSON.stringify(body) } : {}) });
      let result;
      try { result = JSON.parse((await readBytes(response, 2 * MiB, activeSignal)).toString("utf8")); }
      catch (error) { if (error.name === "Public123panDownloadError" || activeSignal.aborted) throw error; throw failure("SOURCE_INVALID_RESPONSE", "网盘未返回有效文件信息，可能需要在官网完成验证。"); }
      if (result?.code !== 0 || !result.data || typeof result.data !== "object") {
        const code = result?.code;
        if ([401, 403, 5112, 5113].includes(code)) throw failure("SOURCE_ACCESS_REQUIRED", "123 云盘要求登录、付费或授权后才能下载此文件；本次没有登录、付费或绕过验证。");
        throw failure("SOURCE_RESTRICTED", "该分享暂不能公开下载，可能已失效、需要提取码或官网验证。");
      }
      return result.data;
    }
    const files = []; const visitedFolders = new Set(["0"]); let announcedTotal = 0;
    async function list(parentId, depth, folderParts) {
      let next = "0"; const markers = new Set();
      for (let page = 1; page <= 20; page++) {
        if (markers.has(next)) throw failure("SOURCE_INVALID_RESPONSE", "网盘文件列表分页异常。");
        markers.add(next);
        const params = new URLSearchParams({ limit: "100", next, orderBy: "file_name", orderDirection: "asc", shareKey: share.key, ParentFileId: String(parentId), Page: String(page) });
        const data = await api(API_LIST + "?" + params);
        if (!Array.isArray(data.InfoList) || data.InfoList.length > 100) throw failure("SOURCE_INVALID_RESPONSE", "网盘文件列表格式异常。");
        for (const item of data.InfoList) {
          if (!item || !Number.isSafeInteger(Number(item.FileId)) || Number(item.FileId) <= 0) throw failure("SOURCE_INVALID_RESPONSE", "网盘文件编号无效。");
          const name = fileName(item.FileName);
          if (item.Type === 1) {
            if (depth >= limits.depth || visitedFolders.size >= 32) throw failure("DOWNLOAD_LIMIT", "分享目录层级或目录数量超过本次下载限制。");
            if (visitedFolders.has(String(item.FileId))) throw failure("SOURCE_INVALID_RESPONSE", "网盘返回了重复目录。");
            visitedFolders.add(String(item.FileId));
            await list(item.FileId, depth + 1, [...folderParts, name]);
          } else if (item.Type === 0) {
            const size = Number(item.Size);
            if (!Number.isSafeInteger(size) || size < 0 || size > limits.file || announcedTotal + size > limits.total || files.length >= limits.files) throw failure("DOWNLOAD_LIMIT", "分享文件数量或大小超过本次下载限制。");
            if (typeof item.Etag !== "string" || item.Etag.length > 200 || typeof item.S3KeyFlag !== "string" || item.S3KeyFlag.length > 200) throw failure("SOURCE_INVALID_RESPONSE", "网盘文件元数据异常。");
            announcedTotal += size; files.push({ ...item, Size: size, folderParts, name });
          } else throw failure("SOURCE_INVALID_RESPONSE", "网盘返回了未知文件类型。");
        }
        next = String(data.Next ?? "-1");
        if (next === "-1" || !data.InfoList.length) return;
        if (!/^\d{1,20}$/.test(next)) throw failure("SOURCE_INVALID_RESPONSE", "网盘分页标记异常。");
      }
      throw failure("DOWNLOAD_LIMIT", "分享文件列表超过本次分页限制。");
    }
    await list(0, 0, []);
    if (!files.length) throw failure("SOURCE_EMPTY", "公开分享中没有可下载的文件。");
    let totalBytes = 0;
    for (const file of files) {
      const info = await api(API_DOWNLOAD, { ShareKey: share.key, FileID: Number(file.FileId), S3keyFlag: file.S3KeyFlag, Size: file.Size, Etag: file.Etag });
      const prefix = info.dispatchList?.[0]?.prefix;
      if (typeof prefix !== "string" || typeof info.downloadPath !== "string" || !info.downloadPath.startsWith("/") || info.downloadPath.startsWith("//")) throw failure("SOURCE_INVALID_RESPONSE", "网盘未提供公开下载地址。");
      const prefixUrl = networkUrl(prefix);
      if (prefixUrl.pathname !== "/" || prefixUrl.search) throw failure("SOURCE_INVALID_RESPONSE", "网盘下载服务器格式异常。");
      const parsedDownload = new URL(info.downloadPath, prefixUrl.origin);
      if (parsedDownload.origin !== prefixUrl.origin || /\\/.test(info.downloadPath)) throw failure("SOURCE_UNSAFE_URL", "网盘下载路径试图跳转到其它服务器，已停止。");
      const downloadUrl = parsedDownload.href;
      const response = await request(downloadUrl);
      const remaining = Math.min(limits.file, limits.total - totalBytes, file.Size);
      const declared = response.headers.get("content-length");
      if (declared !== null && (!/^\d+$/.test(declared) || Number(declared) !== file.Size)) { discard(response); throw failure("SOURCE_SIZE_MISMATCH", "网盘下载文件大小与公开列表不一致。"); }
      let descriptor, target;
      try {
        const folder = file.folderParts.length ? await safeDirectory(workspaceRoot, path.join(destination, ...file.folderParts)) : destination;
        target = path.join(folder, file.name);
        descriptor = await open(target, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0), 0o600);
      } catch (error) { discard(response); throw error; }
      created.push(target);
      const sha256 = createHash("sha256"); let bytes = 0;
      try {
        for await (const chunk of response.body ?? []) {
          activeSignal.throwIfAborted();
          const buffer = Buffer.from(chunk); bytes += buffer.length;
          if (bytes > remaining) { discard(response); throw failure("DOWNLOAD_LIMIT", "文件实际内容超过下载大小限制。"); }
          sha256.update(buffer);
          let offset = 0;
          while (offset < buffer.length) offset += (await descriptor.write(buffer, offset)).bytesWritten;
        }
        if (bytes !== file.Size) throw failure("SOURCE_SIZE_MISMATCH", "文件未完整下载，已移除本次不完整文件。");
      } finally { await descriptor.close(); }
      totalBytes += bytes;
      saved.push({ name: file.name, path: target, bytes, sha256: sha256.digest("hex") });
    }
    return { status: "downloaded", source: "123pan", shareUrl: share.url, directory: destination, files: saved, totalBytes,
      note: "文件已保存，未执行文件或解压运行其中内容。" };
  } catch (error) {
    for (const location of created) { try { await unlink(location); } catch {} }
    if (activeSignal.aborted) throw activeSignal.reason;
    if (error.name === "Public123panDownloadError") throw error;
    throw failure("DOWNLOAD_FAILED", "下载未完成，请检查网络或在网盘官网查看分享状态。");
  } finally { clearTimeout(timer); controller.abort(); }
}
