import { normalizeDownloadUrl } from "./target-download.js";
import { parsePublicShare } from "./public-share.js";

// A turn-scoped capability derived from actual browser snapshots. Model-written
// element descriptions, guessed refs, arbitrary scripts and whole domains never
// confer permission. Any provider can use its normal, visible download flow.
const DOWNLOAD = /下载|下載|download|保存到(?:电脑|電腦|本地)|普通下载|普通下載/i;
const FILE = /\.(?:apk|aab|zip|7z|rar|tar|gz|bz2|xz|pdf|docx?|xlsx?|pptx?|txt|md|csv|json|mp[34]|mkv|avi|png|jpe?g|webp|iso|exe|dmg|deb|rpm)(?:$|[\s"'（(])/i;
const EXTRACTION = /提取码|提取碼|访问码|訪問碼|访问密码|訪問密碼|分享密码|分享密碼|取件码|取件碼|\b(?:extraction|access|share)\s*(?:code|password)\b/i;
const SUBMIT = /^(?:提取(?:文件)?|提取码确认|提取碼確認|查看(?:文件)?|查看分享|获取文件|獲取文件|确认|確認|确定|確定|提交|继续|繼續|访问文件|訪問文件|进入分享|進入分享|访问|訪問|打开|打開|open|submit|continue|confirm|access|extract)$/i;
const FORBIDDEN = /登录|登入|登錄|注册|註冊|验证码|驗證碼|人机|人機|滑块|滑塊|拼图|拼圖|支付|付款|购买|購買|会员|會員|充值|删除|刪除|上传|上傳|举报|舉報|安装|安裝|启动|啟動|客户端|客戶端|保存到.*(?:网盘|雲盤|云盘)|转存|轉存|广告|廣告|\b(?:login|sign.?in|register|captcha|verify|purchase|subscribe|payment|upload|delete|install|launch|client|advertisement)\b/i;
const REF = /^[a-zA-Z][a-zA-Z0-9_-]{0,79}$/;
const isBrowser = name => /(?:^|__)browser_[a-z_]+$/.test(name);
const action = name => typeof name === "string" ? name.split("__").at(-1).match(/^browser_([a-z_]+)$/)?.[1] : undefined;
const ownKeys = (args, keys) => args && typeof args === "object" && !Array.isArray(args) && Object.keys(args).every(key => keys.includes(key));

function argumentsOf(value) { try { return typeof value === "string" ? JSON.parse(value) : value; } catch { return undefined; } }

function texts(result) {
  const blocks = Array.isArray(result?.content) ? result.content : [];
  return blocks.filter(block => block?.type === "text" && typeof block.text === "string").map(block => block.text).join("\n");
}

function usableUrl(raw, base) {
  let url;
  try { url = new URL(raw, base); } catch { return undefined; }
  const normalized = normalizeDownloadUrl(url.href);
  const host = url.hostname.toLowerCase();
  if (!normalized || url.port && !["80", "443"].includes(url.port)
      || host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local")
      || host.startsWith("[") || /^(?:0|10|127|169\.254|192\.168|172\.(?:1[6-9]|2\d|3[01]))(?:\.|$)/.test(host)) return undefined;
  return normalized;
}

function observedPage(text, fallback) {
  // Page metadata precedes the fenced accessibility tree. A title or body
  // containing "Page URL" cannot select a different tab or grant a URL.
  const prefix = text.split(/^- Page Snapshot:|^### (?:Snapshot|Page Snapshot)/m)[0];
  const clean = prefix.replace(/```[\s\S]*?```/g, "");
  const value = clean.match(/^- Page URL:\s*(https?:\/\/\S+)\s*$/m)?.[1];
  return value ? usableUrl(value) : fallback;
}

function snapshot(text) {
  const marker = /^- Page Snapshot:|^### (?:Snapshot|Page Snapshot)/m.exec(text);
  if (!marker) return "";
  const tail = text.slice(marker.index + marker[0].length);
  return /^\s*```(?:yaml)?\s*\n([\s\S]*?)\n```/.exec(tail)?.[1] ?? "";
}

export function createDownloadBrowser() {
  let active = false, page, shareOrigin, epoch = 0, busy = false, steps = 0;
  let refs = new Map(), filledCode = false;
  const links = new Set(), pending = new WeakMap();
  function clear() { active = false; page = undefined; shareOrigin = undefined; refs.clear(); links.clear(); filledCode = false; epoch++; busy = false; }
  function allowedUrls(original) { return new Set([...original, ...links]); }
  function begin(execution, kind, fallback) {
    busy = true;
    pending.set(execution, { epoch: ++epoch, kind, fallback });
    refs.clear();
    return true;
  }
  function navigation(execution, original) {
    if (action(execution.name) !== "navigate") return false;
    const args = argumentsOf(execution.arguments);
    const url = usableUrl(args?.url);
    if (!url || !allowedUrls(original).has(url) || busy || steps >= 40) return false;
    if (!active || original.has(url)) { links.clear(); filledCode = false; shareOrigin = parsePublicShare(url) ? new URL(url).origin : undefined; }
    active = true; page = url; steps++;
    return begin(execution, "navigate", url);
  }
  function permit(execution, codes) {
    if (!active || !isBrowser(execution.name)) return false;
    const name = action(execution.name), args = argumentsOf(execution.arguments);
    if (busy || steps >= 40 || !args || typeof args !== "object") return false;
    if (name === "snapshot" && ownKeys(args, [])) { steps++; return begin(execution, "read", page); }
    if (name === "wait_for" && ownKeys(args, ["time", "text", "textGone"])
        && (args.time === undefined || Number.isFinite(args.time) && args.time >= 0 && args.time <= 10)
        && [args.text, args.textGone].every(v => v === undefined || typeof v === "string" && v.length <= 200)) {
      steps++; return begin(execution, "read", page);
    }
    const ref = typeof args.ref === "string" && REF.test(args.ref) ? refs.get(args.ref) : undefined;
    if (name === "click" && ownKeys(args, ["element", "ref", "button", "doubleClick", "modifiers"])
        && (args.button === undefined || args.button === "left")
        && (args.doubleClick === undefined || args.doubleClick === false)
        && (args.modifiers === undefined || Array.isArray(args.modifiers) && !args.modifiers.length)
        && (ref?.kind === "download" || ref?.kind === "submit" && filledCode)) {
      steps++; return begin(execution, "click", page);
    }
    if (name === "type" && ownKeys(args, ["element", "ref", "text", "submit", "slowly"])
        && ref?.kind === "code" && typeof args.text === "string" && codes.has(args.text)
        && (args.submit === undefined || typeof args.submit === "boolean")
        && (args.slowly === undefined || typeof args.slowly === "boolean")) {
      filledCode = true; steps++; return begin(execution, "type", page);
    }
    return false;
  }
  function complete(execution, result) {
    const entry = pending.get(execution);
    if (!entry) return false;
    pending.delete(execution);
    if (entry.epoch !== epoch) return true;
    busy = false; refs.clear();
    if (result?.isError || result?.error || result?.value?.isError) return true;
    const text = texts(result);
    if (text.length > 262144) return true;
    page = observedPage(text, entry.fallback);
    if (!page) { clear(); return true; }
    const tree = snapshot(text), entries = [];
    for (const line of tree.split(/\r?\n/).slice(0, 4096)) {
      const match = /^(\s*)- (button|link|textbox|searchbox|generic|checkbox) (?:"((?:[^"\\]|\\.)*)"\s*)?(?:\[[^\]]*\]\s*)*\[ref=([a-zA-Z][a-zA-Z0-9_-]{0,79})\](.*)$/.exec(line);
      if (match) {
        const label = (match[3] ?? match[5].match(/:\s*(.*)$/)?.[1] ?? "").replace(/\\"/g, '"');
        entries.push({ role: match[2], label, ref: match[4], indent: match[1].length, disabled: /\[disabled\]/.test(line), clickable: /\[cursor=pointer\]/.test(line) });
      } else {
        const link = /^(\s*)- \/url:\s*(\S+)\s*$/.exec(line), last = entries.at(-1);
        if (link && last?.role === "link" && link[1].length > last.indent) {
          last.url = usableUrl(link[2], page); last.invalidUrl = !last.url;
        }
      }
    }
    const sameShare = shareOrigin && new URL(page).origin === shareOrigin;
    const extractionPage = (EXTRACTION.test(tree) || sameShare && /输入密码|輸入密碼|获取.{0,30}的文件|提取文件/.test(tree))
      && !/验证码|驗證碼|人机|人機|captcha/.test(tree);
    const accountForm = entries.some(item => ["textbox", "searchbox"].includes(item.role)
      && /手机号|手機號|手机号码|邮箱|郵箱|用户名|用戶名|账号|帳號|电子邮件|\b(?:email|username|account|phone)\b/i.test(item.label));
    for (const item of entries.slice(0, 256)) {
      if (item.disabled || item.invalidUrl || FORBIDDEN.test(item.label)) continue;
      if (["textbox", "searchbox"].includes(item.role) && !accountForm && extractionPage
          && (EXTRACTION.test(item.label) || /^(?:密码|密碼|(?:请|請)?输入密码|(?:请|請)?輸入密碼|password)?$/i.test(item.label))) {
        refs.set(item.ref, { kind: "code" });
      } else if ((["button", "link"].includes(item.role) || item.role === "generic" && item.clickable) && (DOWNLOAD.test(item.label) || FILE.test(item.label))) {
        refs.set(item.ref, { kind: "download" });
        if (item.url && links.size < 64) links.add(item.url);
      } else if ((["button", "link"].includes(item.role) || item.role === "generic" && item.clickable) && extractionPage && SUBMIT.test(item.label)) {
        refs.set(item.ref, { kind: "submit" });
      }
    }
    return true;
  }
  return { navigation, permit, complete, clear, allowedUrls,
    get active() { return active; },
    get page() { return page; },
    hasPending(execution) { return pending.has(execution); },
  };
}
