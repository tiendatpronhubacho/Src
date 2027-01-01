import { officialIcpPage } from "./target-icp.js";
import { publicIcpSubject } from "./target-public-icp.js";

const REF = /^[a-zA-Z][a-zA-Z0-9_-]{0,79}$/;
const QUERY_FIELD = /域名|单位名称|主办单位|备案号|domain/i;
const QUERY_BUTTON = /^(?:搜索|查询|查詢|备案查询|備案查詢|查备案|search|query)$/i;
const FORBIDDEN = /登录|登入|注册|注销|删除|修改|新增|提交备案|滑块|验证码|人机|captcha|verify|login|delete/i;
const own = (args, keys) => args && typeof args === "object" && !Array.isArray(args) && Object.keys(args).every(key => keys.includes(key));
const action = name => typeof name === "string" ? name.split("__").at(-1).match(/^browser_([a-z_]+)$/)?.[1] : undefined;
const argsOf = value => { try { return typeof value === "string" ? JSON.parse(value) : value; } catch { return undefined; } };
const referenceOf = args => Object.hasOwn(args, "ref") && Object.hasOwn(args, "target") ? undefined : args.ref ?? args.target;
const description = value => value === undefined || typeof value === "string" && value.length <= 2048;

function responseText(result) {
  return (Array.isArray(result?.content) ? result.content : [])
    .filter(block => block?.type === "text" && typeof block.text === "string").map(block => block.text).join("\n");
}
function metadataPage(text) {
  const prefix = text.split(/^- Page Snapshot:|^### (?:Snapshot|Page Snapshot)/m)[0].replace(/```[\s\S]*?```/g, "");
  return prefix.match(/^- Page URL:\s*(https?:\/\/\S+)\s*$/m)?.[1];
}
function snapshot(text) {
  const marker = /^- Page Snapshot:|^### (?:Snapshot|Page Snapshot)/m.exec(text);
  return marker ? /^\s*```(?:yaml)?\s*\n([\s\S]*?)\n```/.exec(text.slice(marker.index + marker[0].length))?.[1] ?? "" : "";
}

// One browser capability per agent and per live root turn. A provider URL is
// evidence infrastructure only: it never becomes an authorized scan target.
export function createIcpBrowser() {
  let active = false, page, epoch = 0, busy = false, steps = 0, filled = false, human = false;
  const refs = new Map(), pending = new WeakMap();
  function clear() { active = false; page = undefined; refs.clear(); epoch++; busy = false; filled = false; human = false; }
  function begin(execution, kind, url = page) {
    busy = true; pending.set(execution, { epoch: ++epoch, kind, page: url }); refs.clear(); steps++; return true;
  }
  function navigation(execution, subjects) {
    const args = argsOf(execution.arguments), request = own(args, ["url"]) && officialIcpPage(args.url);
    if (action(execution.name) !== "navigate" || !request || busy || steps >= 30) return false;
    clear(); active = true; page = request.url;
    return begin(execution, "navigate", request.url);
  }
  function permit(execution, subjects) {
    const name = action(execution.name), args = argsOf(execution.arguments);
    if (!active || busy || steps >= 30 || !args || typeof args !== "object") return false;
    if (name === "snapshot" && own(args, ["target", "depth", "boxes"])
      && (args.target === undefined || typeof args.target === "string" && REF.test(args.target) && refs.has(args.target))
      && (args.depth === undefined || Number.isInteger(args.depth) && args.depth >= 1 && args.depth <= 100)
      && (args.boxes === undefined || typeof args.boxes === "boolean")) return begin(execution, "read");
    if (name === "wait_for" && own(args, ["time", "text", "textGone"])
      && (args.time === undefined || Number.isFinite(args.time) && args.time >= 0 && args.time <= 10)
      && [args.text, args.textGone].every(v => v === undefined || typeof v === "string" && v.length <= 200)) return begin(execution, "read");
    if (human) return false;
    // New Playwright uses target (which can normally be a selector); the
    // exception accepts exact observed refs only, never selectors or both keys.
    const reference = referenceOf(args);
    const ref = typeof reference === "string" && REF.test(reference) ? refs.get(reference) : undefined;
    if (name === "type" && own(args, ["element", "ref", "target", "text", "submit", "slowly"])
      && description(args.element) && ref === "subject" && publicIcpSubject(args.text)
      && (args.submit === undefined || args.submit === false)
      && (args.slowly === undefined || typeof args.slowly === "boolean")) {
      filled = true; return begin(execution, "type");
    }
    if (name === "fill_form" && own(args, ["fields"]) && Array.isArray(args.fields) && args.fields.length === 1) {
      const field = args.fields[0];
      const reference = own(field, ["element", "name", "type", "ref", "target", "value"]) && referenceOf(field);
      if (field?.type === "textbox" && description(field.name) && description(field.element)
        && typeof reference === "string" && REF.test(reference)
        && refs.get(reference) === "subject" && publicIcpSubject(field.value)) {
        filled = true; return begin(execution, "type");
      }
    }
    if (name === "click" && own(args, ["element", "ref", "target", "button", "doubleClick", "modifiers"])
      && description(args.element) && ref === "query" && filled && (args.button === undefined || args.button === "left")
      && (args.doubleClick === undefined || args.doubleClick === false)
      && (args.modifiers === undefined || Array.isArray(args.modifiers) && args.modifiers.length === 0)) return begin(execution, "query");
    return false;
  }
  function complete(execution, result) {
    const entry = pending.get(execution);
    if (!entry) return undefined;
    pending.delete(execution);
    if (entry.epoch !== epoch) return { handled: true };
    busy = false; refs.clear();
    if (result?.isError || result?.error || result?.value?.isError) { filled = false; return { handled: true }; }
    const text = responseText(result);
    if (text.length > 262144) { clear(); return { handled: true, invalidPage: true }; }
    const observed = result?.value?.pageUrl ?? result?.value?.page_url ?? result?.value?.finalUrl ?? metadataPage(text);
    const request = officialIcpPage(observed ?? (entry.kind === "navigate" ? undefined : entry.page));
    if (!request) { clear(); return { handled: true, invalidPage: true }; }
    page = request.url;
    const tree = snapshot(text), entries = [];
    // The official index also exposes an unrelated SMS-recovery form. Its
    // "短信验证码" field is not a challenge blocking the public query.
    human = /(?:向右)?拖动.{0,20}(?:滑块|拼图|验证)|滑块.{0,12}(?:验证|拼图)|请(?:先|完成|进行).{0,8}(?:人机|安全|验证码)验证|verify you are human|complete the captcha/i.test(tree);
    if (human) return { handled: true, humanVerification: true };
    for (const line of tree.split(/\r?\n/).slice(0, 4096)) {
      const match = /^\s*- (button|textbox|searchbox|generic) (?:"((?:[^"\\]|\\.)*)"\s*)?(?:\[[^\]]*\]\s*)*\[ref=([a-zA-Z][a-zA-Z0-9_-]{0,79})\](.*)$/.exec(line);
      if (match && !/\[disabled\]/.test(line)) entries.push({ role: match[1], label: (match[2] ?? match[4].match(/:\s*(.*)$/)?.[1] ?? "").replace(/\\"/g, '"'), ref: match[3], clickable: /\[cursor=pointer\]/.test(line) });
    }
    const fields = entries.filter(item => ["textbox", "searchbox"].includes(item.role));
    for (const item of entries.slice(0, 256)) {
      if (FORBIDDEN.test(item.label)) continue;
      if (["textbox", "searchbox"].includes(item.role)
        && (QUERY_FIELD.test(item.label) || !item.label && fields.length === 1 && /备案|域名/.test(tree))) refs.set(item.ref, "subject");
      else if ((item.role === "button" || item.role === "generic" && item.clickable)
        && QUERY_BUTTON.test(item.label.replace(/[\uE000-\uF8FF]/g, "").trim())) refs.set(item.ref, "query");
    }
    return { handled: true };
  }
  return { navigation, permit, complete, clear,
    get active() { return active; }, get humanVerification() { return human; },
  };
}
