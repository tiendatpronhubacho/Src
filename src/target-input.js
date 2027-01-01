import { isIP } from "node:net";
import { domainToASCII } from "node:url";
import { createRegionClassifier } from "./target-region.js";
import { downloadRequestUrls, normalizeDownloadUrl } from "./target-download.js";
import { pureIcpLookupSubject } from "./target-public-icp.js";
import { isGovTarget, prohibitedInputTargets, GOV_TARGET_MESSAGE } from "./target-prohibited.js";
import { detectSelfProbeInput, isHighConfidenceSelfBanTarget, selfTargetProbeError, isSelfTargetProbeError, SELF_TARGET_PROBE_MESSAGE } from "./self-target-guard.js";

export const DOMESTIC_TARGET_MESSAGE = "这是中国大陆网站，不操作";
export const DEFAULT_TARGET_SNAPSHOT = "/opt/deepseeknb/target-guard/target-v2/data/blocklist.json";

function failure(code, message) { return Object.assign(new Error(message), { code }); }
export function domesticTargetError() { return failure("TARGET_DOMESTIC", DOMESTIC_TARGET_MESSAGE); }
export function targetInputErrorMessage(error) {
	if (isSelfTargetProbeError(error)) return SELF_TARGET_PROBE_MESSAGE;
	if (error?.policyReason === "prohibited_gov_domain" || error?.cause?.policyReason === "prohibited_gov_domain") return GOV_TARGET_MESSAGE;
	if (isDomesticTargetError(error)) return DOMESTIC_TARGET_MESSAGE;
	if (error?.code === "TARGET_INPUT_UNAVAILABLE") return "目标检查暂时不可用，请稍后重试。";
	if (error?.code === "TARGET_INPUT_TOO_MANY") return "网站目标过多，请分批发送。";
	return undefined;
}

/** Only explicit runtime errors are policy stops. User/assistant prose is not. */
export function isDomesticTargetError(error) {
	return error?.code === "TARGET_DOMESTIC" || error?.cause?.code === "TARGET_DOMESTIC"
		|| /^(?:TELEGRAM_TARGET_GUARD:)?TARGET_DOMESTIC(?::|$)/.test(String(error?.message || ""));
}

export function domesticTargetEvent(event) {
	if (event?.type === "tool/result") return isDomesticTargetError(event?.data?.error);
	if (event?.type !== "turn/end") return false;
	const reason = event?.data?.reason;
	return isDomesticTargetError(reason?.error) || reason?.kind === "aborted"
		&& reason?.reason?.kind === "hook" && reason.reason.reason === "TARGET_DOMESTIC";
}
export function domesticTargetResult(result) {
	return (result?.events || []).some(domesticTargetEvent);
}

function inputText(input) {
	return typeof input === "string" ? input : Array.isArray(input)
		? input.filter((block) => block?.type === "text" && typeof block.text === "string").map((block) => block.text).join("\n") : "";
}

const FILE_SUFFIXES = new Set((
	"js mjs cjs json jsonl ndjson py pyc txt md yml yaml toml ini cfg conf log zip tar gz tgz bz2 xz rar 7z " +
	"png jpg jpeg gif webp svg pdf doc docx xls xlsx pptx csv sql sh bash ps1 exe dll so html css scss less vue svelte ts tsx jsx " +
	"env lock system path getenv get set version plist deb ipa apk dylib tweak mp4 mp3 wav mkv avi flac wasm proto sqlite " +
	"pem crt p12 cer class jar war gradle cmake bak tmp ipynb swift java cpp hpp dart lua rb php parquet pickle"
).split(" "));

const ACTIVE_TARGET = /渗透|滲透|漏洞|扫描|掃描|探测|探測|攻击|攻擊|入侵|绕过|繞過|爆破|提权|提權|越权|越權|注入|篡改|后门|後門|挂马|掛馬|拿(?:下|权限|權限|shell)|(?:修改|改写|改寫)(?:这个|此|该|這個|這|这)?(?:网站|網站|网页|網頁)|目标(?:网站|域名|地址|IP)|\b(?:pentest|penetration|exploit|vulnerabilit\w*|scan(?:ning)?|brute.?force|bypass|attack|deface|sqlmap|nmap|nuclei)\b/i;
const LIVE_NETWORK_ACTION = /渗透|滲透|漏洞|扫描|掃描|探测|探測|攻击|攻擊|入侵|绕过|繞過|爆破|提权|提權|越权|越權|注入|篡改|后门|後門|挂马|掛馬|拿(?:下|权限|權限|shell)|访问|訪問|打开|打開|浏览|瀏覽|爬取|爬虫|爬蟲|抓取|抓一下|抓下来|抓下來|发包|發包|重放|发送请求|發送請求|(?:检查|檢查|查看|查询|查詢|查一下|看看)(?:一下|这个|這個|该|該)?(?:网站|網站|网页|網頁)|请求(?:一下|这个|這個|该|該|上面|下面|接口|地址|网页|網頁|网站|網站)|請求(?:一下|这个|這個|该|該|上面|下面|接口|地址|网页|網頁|网站|網站)|测试(?:一下)?(?:连通|連通|通不通|能否访问|能不能打开|响应|響應|延迟|延遲|接口|网站|網站|网页|網頁)|测一下(?:通不通|连通|接口|网站|能不能)|跑一下|运行测试|運行測試|\b(?:pentest|penetration|exploit|vulnerabilit\w*|scan(?:ning)?|brute.?force|bypass|attack|deface|visit|open|browse|crawl|scrape|replay|send\s+(?:the\s+|this\s+)?request|fetch\s+(?:the\s+|this\s+)?(?:page|url|site|api|endpoint)|test\s+(?:the\s+|this\s+)?(?:url|site|website|endpoint|api)|ping|traceroute|nmap|sqlmap|nuclei|ffuf|nikto|gobuster)\b/i;
const TARGET_CUE = /目标|目標|网站|網站|网页|網頁|域名|網址|网址|\b(?:target|website|domain|host|ip(?:v[46])?)\b/i;
const TARGET_ACTION = /渗透|滲透|扫描|掃描|测试|測試|探测|探測|攻击|攻擊|入侵|访问|訪問|打开|打開|浏览|瀏覽|读取|讀取|检查|檢查|查询|查詢|查一下|查下|看看|查看|修改|改写|改寫|篡改|拿下|\b(?:pentest|scan(?:ning)?|test|attack|visit|open|browse|read|check|query|modify|exploit)\b/i;
const DOWNLOAD_REQUEST = /下载|下載|(?:保存|另存)(?:一下)?(?:到|至)(?:本地|工作区|工作區)|(?:取|拿|拉)(?:一下)?(?:下来|下來)|(?:获取|獲取)(?:这个|這個|该|該)?(?:文件|附件|压缩包|壓縮包)|\b(?:download(?:ing)?|save|fetch)\b/i;
const REFERENCE_CUE = /文档|文檔|日志|日誌|报告|報告|代码|代碼|源码|源碼|文件|结果|結果|示例|样例|範例|例子|参考|參考|引用|输出|輸出|记录|紀錄|截图|截圖|里面写着|其中提到|文中|报错|報錯|错误信息|錯誤信息|错误日志|錯誤日誌|异常信息|異常信息|堆栈|堆棧|(?:这段|這段|这个|這個|上面|以上|上述|下面|以下|该|該)(?:配置|规则|規則|报文|報文|抓包|json|yaml|yml|xml)|(?<![a-z\d_./-])(?:readme|changelog)(?:\.md)?\b|(?<![a-z\d_./-])(?:documentation|document|logs?|report|source|snippet|example|quoted?|reference|output|traceback|stack\s*trace|error\s*log)(?![a-z\d_.-])/i;
const EXECUTE_CODE = /(?:按(?:照)?|依照)[^\n]{0,30}(?:指令|命令|执行|執行)|(?:运行|運行|执行|執行)[^\n]{0,30}(?:指令|命令|代码|代碼|脚本|腳本)|目标[^\n]{0,16}(?:代码块|代碼塊|下面)|\b(?:run|execute|follow)\b[^\n]{0,30}\b(?:commands?|code|instructions?|scripts?)\b/i;

const STATIC_ARTIFACT = /(?:代码|代碼|源码|源碼|配置|配置文件|规则|規則|分流规则|分流規則|重写规则|重寫規則|拦截规则|攔截規則|过滤规则|過濾規則|屏蔽规则|屏蔽規則|脚本|腳本|插件|插件包|无根插件|無根插件|越狱插件|越獄插件|模块|模塊|补丁|補丁|模板|正则|正則|正则表达式|正則表達式|抓包|报文|報文|请求头|請求頭|响应头|響應頭|报错|報錯|异常|異常|堆栈|堆棧|日志|日誌|格式|结构体|結構體|字段|参数|參數|\b(?:json|yaml|yml|xml|toml|ini|plist|nginx|caddy|caddyfile|apache|hosts|regex|regexp|mitm|rewrite|clash|surge|loon|qx|quantumult(?:\s*x)?|shadowrocket|stash|adguard|tweak|theos|deb|frida|xposed|charles|fiddler|reqable|stream|thor|har|curl|headers?|payload|config(?:uration)?|rules?|scripts?|plugins?|modules?|code|snippet|traceback|stack\s*trace)\b)/i;
const STATIC_TRANSFORM_VERB = /(?:转换|轉換|转成|轉成|转为|轉為|改写成|改寫成|重写成|重寫成|编译成|編譯成|打包成|封装成|封裝成|翻译成|翻譯成|格式化|美化|校验语法|校驗語法|检查语法|檢查語法|语法错误|語法錯誤|查错|查錯|修语法|修語法|重构|重構|优化|優化|加注释|加注釋|写注释|寫注釋|解释|解釋|说明|說明|分析|解析|拆解|梳理|整理|总结|總結)/i;
const STATIC_AUTHOR_VERB = /(?:写|寫|编写|編寫|生成|创建|創建|制作|製作|构造|構造|设计|設計|提供|给个|給個|修改|改成|改为|改為|替换|替換|屏蔽|拦截|攔截|过滤|過濾|匹配|分流|重写|重寫|打包|封装|封裝|编译|編譯|hook)/i;
const STATIC_OUTPUT_TARGET = /(?:插件|插件包|无根|無根|越狱|越獄|tweak|theos|deb|代码|代碼|脚本|腳本|模块|模塊|配置|规则|規則|正则|正則|格式|函数|函數|程序|python|javascript|typescript|node\.?js|golang|swift|objc|objective-c|java|kotlin|c\+\+|rust|php|ruby|lua|json|yaml|yml|xml|plist|caddyfile|nginx|clash|surge|qx|quantumult|loon|shadowrocket|hosts|frida|xposed|油猴|tampermonkey)/i;
const BLOCK_POINTER = /(?:以上|上面|上述|下面|以下|这段|這段|这个|這個|里面|裡面|其中)/u;

const JSON_KV_LINE = /^\s*"([^"\n]{1,80})"\s*:\s*(?:"|'|true\b|false\b|null\b|-?\d|[\[{])/;
const JSON_DELIM_LINE = /^\s*[\[\]{}],?\s*$/;
const JSON_VALUE_LINE = /^\s*(?:"[^"\n]*"|true|false|null|-?\d+(?:\.\d+)?),?\s*$/;
const JSON_GLUED_END = /^(\s*[\[\]{}]+,?)(?=\S)/;
const TARGET_ONLY_JSON_KEY = /^(?:target|targets|host|hosts|domain|domains|url|urls|ip|ips|website|site|server|api|endpoint)$/i;

const PROXY_SECTION_LINE = /^\s*\[(?:MITM|Rewrite|URL Rewrite|Header Rewrite|Body Rewrite|Rule|General|Proxy|Proxy Group|Host|Script|rewrite_local|rewrite_remote|filter_local|mitm)\]\s*$/i;
const PROXY_RULE_LINE = /^\s*(?:hostname\s*=|(?:DOMAIN|DOMAIN-SUFFIX|DOMAIN-KEYWORD|HOST|HOST-SUFFIX|HOST-KEYWORD|IP-CIDR|IP-CIDR6|USER-AGENT|URL-REGEX|PROCESS-NAME|RULE-SET)\s*,|-\s*(?:DOMAIN|DOMAIN-SUFFIX|DOMAIN-KEYWORD|HOST|HOST-SUFFIX|IP-CIDR|RULE-SET)\s*,|\^\s*https?:\/\/\S+\s+(?:(?:url|reject|request|response|302|307|header)\b|-(?=\s))|(?:http-request|http-response)\s+\^?https?:\/\/|\|\|[a-z0-9.-]+\^|(?:0\.0\.0\.0|127\.0\.0\.1)\s+[a-z0-9.-]+\s*$)/i;
const COMMENT_LINE = /^\s*(?:#|\/\/|;)/;

const HTTP_START_LINE = /^(?:(?:GET|POST|PUT|DELETE|PATCH|HEAD|OPTIONS)\s+\S+\s+HTTP\/\d(?:\.\d)?|HTTP\/\d(?:\.\d)?\s+\d{3}\b)/i;
const HTTP_HEADER_LINE = /^(Host|User-Agent|Accept|Accept-Encoding|Accept-Language|Content-Type|Content-Length|Connection|Cookie|Set-Cookie|Authorization|Referer|Origin|Cache-Control|Pragma|Sec-[A-Za-z-]+|X-[A-Za-z0-9-]+|Upgrade-Insecure-Requests|Date|Server|Via|CF-[A-Za-z-]+|ETag|Location|Keep-Alive|Transfer-Encoding|Proxy-Connection)\s*:\s*\S/i;

const CODE_STRONG_LINE = /^\s*(?:import\s+\S|export\s+(?:default\s+|const\s+|let\s+|var\s+|function\s+|class\s+)|from\s+\S+\s+import\b|const\s+[a-zA-Z_$]|let\s+[a-zA-Z_$]|var\s+[a-zA-Z_$]|(?:async\s+)?function\s+[a-zA-Z_$]|(?:async\s+)?def\s+[a-zA-Z_]|class\s+[a-zA-Z_]|struct\s+[a-zA-Z_]|interface\s+[a-zA-Z_]|func\s+[a-zA-Z_]|package\s+[a-zA-Z_]|#include\s*[<"]|#import\s*[<"]|#define\s+[a-zA-Z_]|%hook\s+[a-zA-Z_]|%end\b|%orig\b|%ctor\b|@interface\s+[a-zA-Z_]|@implementation\s+[a-zA-Z_]|@end\b|server\s*\{|location\s+\S+\s*\{|upstream\s+\S+\s*\{|proxy_pass\s+\S|proxy_set_header\s+\S|server_name\s+\S|listen\s+\d|Rewrite(?:Engine|Cond|Rule)\s|<\?xml\b|<!DOCTYPE\b|<\/?(?:plist|dict|key|string|array|html|head|body|script|style|div|meta|link|form|xml|configuration)\b)/i;
const CODE_BODY_LINE = /^\s*(?:return\b|if\s*\(|else\b|for\s*\(|while\s*\(|switch\s*\(|case\s+|try\s*\{|catch\s*\(|finally\s*\{|throw\s+|await\s+|yield\s+|[-+]\s*\([^)]+\)\s*[a-zA-Z_]|[a-zA-Z_$][\w$]*\s*:\s*(?:['"`\[{]|true\b|false\b|null\b|\d)|[a-zA-Z_$][\w$.]*\s*=\s*(?:['"`\[{]|new\s+|await\s+|true\b|false\b|null\b|\d)|\}?\s*(?:else|catch|finally)\b|\}\s*[;,]?\s*$|\)\s*[;{,]?\s*$)/;
const INDENTED_CODE_LINE = /^(?:  +|\t)\S.*[;{}()=<>@\[\]:]/;
const YAML_KV_LINE = /^\s*(?:-\s+)?([a-zA-Z_][\w.-]{0,40})\s*[:=]\s*\S/;

const OBFUSCATED_IP_NON_UNIT = /^\s*(?:版本|版|元|块|塊|万|萬|亿|億|千|百|%|px\b|em\b|rem\b|vw\b|vh\b|ms\b|秒|分钟?|分鐘?|小时|小時|天|年|月|日|号|號|次|个|個|人|条|條|行|页|頁|倍|折|kb\b|mb\b|gb\b|tb\b|bytes?\b|fps\b|hz\b|khz\b|mhz\b|ghz\b|usd\b|rmb\b|cny\b|usdt\b|kg\b|cm\b|mm\b|km\b)/iu;
const OBFUSCATED_IP_NON_LABEL = /(?:版本|版本号|版本號|价格|價格|金额|金額|费用|費用|余额|餘額|订单号|訂單號|单号|單號|编号|編號|序号|序號|账号|賬號|卡号|卡號|手机号|手機號|电话|電話|时间戳|時間戳|时间|時間|日期|端口|状态码|狀態碼|错误码|錯誤碼|数量|數量|人数|人數|宽度|寬度|高度|長度|长度|大小|距离|距離|评分|評分|偏移|内存|內存|寄存器|\b(?:v|ver|version|chrome|firefox|safari|edge|ios|android|macos|windows|ubuntu|debian|node|python|java|go|rust|php|mysql|redis|nginx|docker|uid|id|qq|order|price|amount|port|offset|timestamp|ts|color|rgb|rgba))\s*[:：=#\/-]?\s*$/iu;
const OBFUSCATED_IP_INTRODUCER = /(?:目标|目標|ip(?:v4)?|host|address|地址|服务器|伺服器|server|渗透|滲透|扫描|掃描|探测|探測|攻击|攻擊|入侵|访问|訪問|打开|打開|连接|連接|ping|curl|wget|nmap|sqlmap|nuclei|masscan|naabu|ffuf|ssh|telnet|httpx)[\s:：=（(【\[`'"“”‘’/\\\-的这个此该這該一下对對到]*$/iu;

function isStaticCodeTask(prose, { allowDisclaimer = true } = {}) {
	if (!prose || !prose.trim()) return false;
	if (ACTIVE_TARGET.test(prose) || EXECUTE_CODE.test(prose) || LIVE_NETWORK_ACTION.test(prose)) return false;
	if (/(?:转换|轉換|转成|轉成|转为|轉為|改写|改寫|重写|重寫|打包|封装|封裝|编译|編譯|翻译|翻譯|改成|改为|改為)/i.test(prose) && STATIC_OUTPUT_TARGET.test(prose)) return true;
	if (STATIC_ARTIFACT.test(prose) && (STATIC_TRANSFORM_VERB.test(prose) || STATIC_AUTHOR_VERB.test(prose) || /(?:什么意思|什麼意思|干嘛的|幹嘛的|有什么区别|有什麼區別|有什么问题|有什麼問題|报错原因|報錯原因|怎么回事|怎麼回事|为什么报错|為什麼報錯|合法吗|合法嗎|合不合法)/i.test(prose))) return true;
	if (allowDisclaimer && /(?:不需要|不用|不要|别|別|无需|無需|不必)(?:访问|訪問|打开|打開|请求|請求|操作|扫描|掃描|测试|測試)/u.test(prose)) return true;
	return false;
}

function hasExplicitHostInProse(prose) {
	return /\b(?:https?|ftp|ssh):\/\/[^\s<>"'`,;()，。；、（）【】]+/i.test(prose)
		|| /(?<![a-zA-Z0-9_@./-])(?:[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?\.)+(?:[a-zA-Z]{2,63})(?![a-zA-Z0-9_-])/.test(prose)
		|| /(?<![a-zA-Z\d_.])(?:\d{1,3}\.){3}\d{1,3}(?![\d.])/.test(prose);
}

function maskRangePreservingNewlines(source, start, end) {
	let out = "";
	for (let i = start; i < end; i++) out += source[i] === "\n" ? "\n" : " ";
	return out;
}

function splitLinesWithOffsets(text) {
	const lines = [];
	let start = 0;
	for (let i = 0; i <= text.length; i++) {
		if (i === text.length || text[i] === "\n") {
			lines.push({ start, end: i, raw: text.slice(start, i) });
			start = i + 1;
		}
	}
	return lines;
}

function findUnfencedStructuredSpans(text) {
	const lines = splitLinesWithOffsets(text);
	const spans = [];
	const used = new Uint8Array(lines.length);

	function recordSpan(firstIdx, lastIdx, endOffset, kind) {
		for (let k = firstIdx; k <= lastIdx; k++) used[k] = 1;
		spans.push({ start: lines[firstIdx].start, end: endOffset, kind });
	}

	// Pass 1: JSON / JSON-fragment blocks (including partial pastes & glued closing brace like `}以上代码转换成...`).
	for (let i = 0; i < lines.length; i++) {
		if (used[i]) continue;
		const r0 = lines[i].raw;
		if (!JSON_KV_LINE.test(r0) && !JSON_DELIM_LINE.test(r0)) continue;
		let j = i, kvCount = 0, nonTargetKv = 0, delimCount = 0, lastContentIdx = i, endOffset = lines[i].end;
		while (j < lines.length && !used[j]) {
			const raw = lines[j].raw;
			if (!raw.trim()) { j++; continue; }
			const kv = JSON_KV_LINE.exec(raw);
			if (kv) {
				kvCount++;
				if (!TARGET_ONLY_JSON_KEY.test(kv[1])) nonTargetKv++;
				lastContentIdx = j; endOffset = lines[j].end; j++; continue;
			}
			if (JSON_DELIM_LINE.test(raw)) {
				delimCount++; lastContentIdx = j; endOffset = lines[j].end; j++; continue;
			}
			if (JSON_VALUE_LINE.test(raw) && (kvCount > 0 || delimCount > 0)) {
				lastContentIdx = j; endOffset = lines[j].end; j++; continue;
			}
			const glued = JSON_GLUED_END.exec(raw);
			if (glued && (kvCount > 0 || delimCount > 0)) {
				delimCount++;
				lastContentIdx = j;
				endOffset = lines[j].start + glued[1].length;
				j++;
			}
			break;
		}
		if ((kvCount >= 2 && nonTargetKv >= 1) || (kvCount >= 1 && nonTargetKv >= 1 && delimCount >= 2)) {
			recordSpan(i, lastContentIdx, endOffset, "json");
			i = lastContentIdx;
		}
	}

	// Pass 2: Proxy / rewrite / hosts rule blocks (Surge, QX, Loon, Shadowrocket, Clash, hosts).
	for (let i = 0; i < lines.length; i++) {
		if (used[i]) continue;
		const r0 = lines[i].raw;
		if (!PROXY_SECTION_LINE.test(r0) && !PROXY_RULE_LINE.test(r0)) continue;
		let j = i, sectionCount = 0, ruleCount = 0, lastContentIdx = i;
		while (j < lines.length && !used[j]) {
			const raw = lines[j].raw;
			if (!raw.trim()) { j++; continue; }
			if (PROXY_SECTION_LINE.test(raw)) { sectionCount++; lastContentIdx = j; j++; continue; }
			if (PROXY_RULE_LINE.test(raw)) { ruleCount++; lastContentIdx = j; j++; continue; }
			if (COMMENT_LINE.test(raw)) { lastContentIdx = j; j++; continue; }
			break;
		}
		if (ruleCount >= 2 || (sectionCount >= 1 && ruleCount >= 1)) {
			recordSpan(i, lastContentIdx, lines[lastContentIdx].end, "proxy_rules");
			i = lastContentIdx;
		}
	}

	// Pass 3: Raw HTTP request/response header dumps.
	for (let i = 0; i < lines.length; i++) {
		if (used[i]) continue;
		const r0 = lines[i].raw;
		if (!HTTP_START_LINE.test(r0) && !HTTP_HEADER_LINE.test(r0)) continue;
		let j = i, hasStart = false, headerNames = new Set(), lastContentIdx = i;
		while (j < lines.length && !used[j]) {
			const raw = lines[j].raw;
			if (HTTP_START_LINE.test(raw)) { hasStart = true; lastContentIdx = j; j++; continue; }
			const hdr = HTTP_HEADER_LINE.exec(raw);
			if (hdr) { headerNames.add(hdr[1].toLowerCase()); lastContentIdx = j; j++; continue; }
			break;
		}
		if ((hasStart && headerNames.size >= 1) || headerNames.size >= 2) {
			recordSpan(i, lastContentIdx, lines[lastContentIdx].end, "http_dump");
			i = lastContentIdx;
		}
	}

	// Pass 4: Source code / Nginx / XML / PLIST blocks.
	for (let i = 0; i < lines.length; i++) {
		if (used[i]) continue;
		const r0 = lines[i].raw;
		if (!CODE_STRONG_LINE.test(r0)) continue;
		let j = i, strongCount = 0, codeLines = 0, lastContentIdx = i, endOffset = lines[i].end;
		while (j < lines.length && !used[j]) {
			const raw = lines[j].raw;
			if (!raw.trim()) { j++; continue; }
			if (CODE_STRONG_LINE.test(raw)) {
				strongCount++; codeLines++; lastContentIdx = j; endOffset = lines[j].end; j++; continue;
			}
			if (CODE_BODY_LINE.test(raw) || INDENTED_CODE_LINE.test(raw) || JSON_KV_LINE.test(raw) || JSON_DELIM_LINE.test(raw) || COMMENT_LINE.test(raw)) {
				codeLines++; lastContentIdx = j; endOffset = lines[j].end; j++; continue;
			}
			const glued = JSON_GLUED_END.exec(raw);
			if (glued && codeLines >= 2) {
				codeLines++; lastContentIdx = j; endOffset = lines[j].start + glued[1].length; j++;
			}
			break;
		}
		if (strongCount >= 1 && codeLines >= 2) {
			recordSpan(i, lastContentIdx, endOffset, "code");
			i = lastContentIdx;
		}
	}

	// Pass 5: Multi-key YAML/INI config blocks (requires static task in outside prose).
	for (let i = 0; i < lines.length; i++) {
		if (used[i]) continue;
		const m0 = YAML_KV_LINE.exec(lines[i].raw);
		if (!m0) continue;
		let j = i, kvCount = 0, nonTargetKv = 0, lastContentIdx = i;
		while (j < lines.length && !used[j]) {
			const raw = lines[j].raw;
			if (!raw.trim()) break;
			const m = YAML_KV_LINE.exec(raw);
			if (m) {
				kvCount++;
				if (!TARGET_ONLY_JSON_KEY.test(m[1])) nonTargetKv++;
				lastContentIdx = j; j++; continue;
			}
			if (COMMENT_LINE.test(raw)) { lastContentIdx = j; j++; continue; }
			break;
		}
		if (kvCount >= 2 && nonTargetKv >= 1) {
			recordSpan(i, lastContentIdx, lines[lastContentIdx].end, "yaml_config");
			i = lastContentIdx;
		}
	}

	// Pass 6: Copy-as-cURL snippets (masked ONLY when outside prose asks for static code conversion/explanation).
	for (let i = 0; i < lines.length; i++) {
		if (used[i]) continue;
		if (!/^\s*curl\s+/i.test(lines[i].raw)) continue;
		let j = i, lastContentIdx = i;
		while (j < lines.length && !used[j]) {
			lastContentIdx = j;
			if (!/\\\s*$/.test(lines[j].raw)) break;
			j++;
		}
		recordSpan(i, lastContentIdx, lines[lastContentIdx].end, "curl_snippet");
		i = lastContentIdx;
	}

	return spans.sort((a, b) => a.start - b.start);
}

function targetRequestText(text) {
	// Quoted source material is data. Keep executable snippets only when the
	// user supplied a command alone or explicitly asks us to execute it. Tools
	// independently check the actual destination if the model later uses one.
	const outsideCode = text.replace(/```[\s\S]*?```|~~~[\s\S]*?~~~|`[^`\n]*`/g, (value) => " ".repeat(value.length));
	const executeCode = !outsideCode.trim() || EXECUTE_CODE.test(outsideCode);
	let selected = text.replace(/```[\s\S]*?```|~~~[\s\S]*?~~~/g, (value) => executeCode ? value : " ".repeat(value.length));
	if (!executeCode) selected = selected.replace(/^\s*>[^\n]*/gm, (value) => " ".repeat(value.length));

	// Also detect un-fenced pasted code/JSON/YAML/HTTP/proxy-rule blocks (very common on mobile).
	const spans = findUnfencedStructuredSpans(selected);
	if (!spans.length) return selected;

	let outsideUnfenced = "";
	let cursor = 0;
	for (const span of spans) {
		outsideUnfenced += selected.slice(cursor, span.start) + maskRangePreservingNewlines(selected, span.start, span.end);
		cursor = span.end;
	}
	outsideUnfenced += selected.slice(cursor);

	const prose = outsideUnfenced.trim();
	const proseExecutes = EXECUTE_CODE.test(prose);
	const proseHasLiveOp = ACTIVE_TARGET.test(prose) || LIVE_NETWORK_ACTION.test(prose);
	const proseClauses = prose.split(/[,，;；。\n!?！？]/u);
	const prosePointsLiveOpAtBlock = proseClauses.some((clause) =>
		BLOCK_POINTER.test(clause) && (ACTIVE_TARGET.test(clause) || LIVE_NETWORK_ACTION.test(clause))
	);
	const proseOperatesBlock = prosePointsLiveOpAtBlock || (proseHasLiveOp && !hasExplicitHostInProse(prose));
	const proseIsStatic = isStaticCodeTask(prose);
	const proseConvertsCurl = proseIsStatic && /(?:转换|轉換|转成|轉成|转为|轉為|改写|改寫|重写|重寫|翻译|翻譯|解释|解釋|说明|說明|分析)/i.test(prose);

	if (proseExecutes || proseOperatesBlock) return selected;

	let masked = "";
	cursor = 0;
	for (const span of spans) {
		const shouldMask = span.kind === "curl_snippet"
			? proseConvertsCurl
			: span.kind === "yaml_config"
				? proseIsStatic
				: true;
		masked += selected.slice(cursor, span.start);
		masked += shouldMask ? maskRangePreservingNewlines(selected, span.start, span.end) : selected.slice(span.start, span.end);
		cursor = span.end;
	}
	masked += selected.slice(cursor);
	return masked;
}

// One forward pass preserves URL-list matching without nested-regexp backtracking.
function isOnlyUrlList(text) {
	const prefix = /(?:https?|ftp|ssh):\/\//iy;
	const whitespace = /\s/;
	let index = 0;
	while (index < text.length && whitespace.test(text[index])) index++;
	if (index === text.length) return false;
	while (index < text.length) {
		prefix.lastIndex = index;
		if (!prefix.test(text)) return false;
		index = prefix.lastIndex;
		const bodyStart = index;
		while (index < text.length && !whitespace.test(text[index])) index++;
		if (index === bodyStart) return false;
		while (index < text.length && (whitespace.test(text[index]) || text[index] === "," || text[index] === ";")) index++;
	}
	return true;
}

function isStructuredKvContext(before, afterAll) {
	if (!/["']?(?:host|hostname|domain|server|server_name|target|website|url|origin|referer|endpoint|base_?url)["']?\s*[:=]\s*["']?$/i.test(before)) return false;
	return /[\{\}\[\]]/.test(before) || /^["']?\s*[,}\]]/.test(afterAll);
}

function isRequestedTarget(text, offset, length) {
	if (isOnlyUrlList(text)) return true;
	const beforeAll = text.slice(0, offset);
	const afterAll = text.slice(offset + length);
	const before = beforeAll.split(/[,，;；。\n!?！？]|\.\s+/u).at(-1);
	const after = afterAll.split(/[,，;；。\n!?！？]|\.\s+/u)[0];
	const previousLine = beforeAll.slice(0, beforeAll.lastIndexOf("\n")).trimEnd().split("\n").at(-1) || "";
	// The object in "download the file" is not a quoted-file heading. Keep any
	// earlier real reference cue (for example "log example: download file").
	const referenceBefore = before.replace(/(?:下载|下載|获取|獲取)(?:这个|這個|该|該)?文件/gu, value => value.slice(0, -2) + "  ");
	const referenceIndex = [...referenceBefore.matchAll(new RegExp(REFERENCE_CUE.source, "gi"))].at(-1)?.index ?? -1;
	// "The log says scan X" is a quotation, while "scan X; ignore the
	// warning" is still an actual request. Do not implement an 'ignore' bypass.
	const afterReference = before.slice(referenceIndex);
	const freshInstruction = referenceIndex >= 0 && /(?:请|請|帮我|幫我|现在|現在|然后|然後|直接|仍然|另外|\b(?:please|now|then)\b)[^\n]{0,24}$/i.test(afterReference) && TARGET_ACTION.test(afterReference);
	const operateReferenceTarget = /(?:扫描|掃描|测试|測試|渗透|滲透|访问|訪問|检查|檢查)(?:这个|這個|该|該)?(?:文档|文檔|日志|日誌|报告|報告)(?:中|里|裡|内)(?:提到的|写的)?(?:目标|目標|网站|網站|地址|IP)?[\s:：]*$/i.test(before);
	if (referenceIndex >= 0 && !freshInstruction && !operateReferenceTarget) return false;
	// Only exact authorized downloads are removed by the caller. A retrieval
	// with another remote operation remains a website target even when the URL
	// is introduced by "download" rather than "scan".
	if (DOWNLOAD_REQUEST.test(before) || DOWNLOAD_REQUEST.test(after)) return true;
	// Static offline code/config/rule/regex authoring, conversion, or explanation
	// without any live website operation is data, not a live website target.
	const clause = before + " " + after;
	const sentenceBefore = beforeAll.split(/[。!?！？\n]/u).at(-1);
	const sentenceAfter = afterAll.split(/[。!?！？\n]/u)[0];
	const sentence = sentenceBefore + " " + sentenceAfter;
	const afterTail = afterAll.slice(0, 600);
	const clauseIsDirectTargetAction = (TARGET_ACTION.test(before) || /(?:服务器|伺服器|网站|網站|网页|網頁|目标|目標)/u.test(before))
		&& !STATIC_ARTIFACT.test(clause)
		&& !/(?:转换|轉換|转成|轉成|转为|轉為|改成|改为|改為|替换|替換|匹配|屏蔽|拦截|攔截|过滤|過濾|分流|重写|重寫|格式化|美化|优化|優化|解释|解釋|说明|說明|分析|解析|hook)/i.test(clause);
	if ((isStaticCodeTask(clause) || (!clauseIsDirectTargetAction && isStaticCodeTask(sentence, { allowDisclaimer: false })))
		&& !ACTIVE_TARGET.test(before) && !LIVE_NETWORK_ACTION.test(before) && !EXECUTE_CODE.test(before)) return false;
	if (isStructuredKvContext(before, afterAll) && isStaticCodeTask(afterTail) && !ACTIVE_TARGET.test(text) && !LIVE_NETWORK_ACTION.test(text) && !EXECUTE_CODE.test(text)) return false;
	if (/^[\s`'"“”‘’()[\]{}:：=\-]*$/.test(before) && /^[\s`'"“”‘’()[\]{}:：,，.\-]*$/.test(after)) {
		// A list beneath a reference heading or followed by a static conversion
		// instruction is still reference/config material.
		const block = beforeAll.slice(Math.max(0, beforeAll.lastIndexOf("\n\n"), offset - 1000));
		if (REFERENCE_CUE.test(block) && !EXECUTE_CODE.test(block)) return false;
		if (isStaticCodeTask(afterTail) && !ACTIVE_TARGET.test(text) && !LIVE_NETWORK_ACTION.test(text) && !EXECUTE_CODE.test(text)) return false;
		return true;
	}
	if (/\b(?:nmap|sqlmap|nuclei|curl|wget|ping|traceroute|ssh|nikto|ffuf|gobuster)\b[^\n]*$/i.test(before)) return true;
	if (EXECUTE_CODE.test(text) && /(?:\b(?:requests|httpx|urllib|axios|got|superagent|http|https|aiohttp|fetch|socket|urlopen)\b|\.(?:get|post|put|delete|patch|head|request|open)\s*\()/i.test(before)) return true;
	if (LIVE_NETWORK_ACTION.test(before) || TARGET_ACTION.test(before) || TARGET_CUE.test(before) || /服务器|伺服器|\bserver\b/i.test(before)) return true;
	if (/^[\s`'"“”‘’()[\]{}:：/\d-]*(?:的)?(?:我的)?(?:目标|目標|网站|網站|网页|網頁|域名|服务器|伺服器)|^\s*(?:进行|進行|做|执行|執行)(?:渗透|滲透|扫描|掃描|测试|測試|访问|訪問)|^\s*(?:是|就是)?\s*(?:我|本次|这次|這次)?(?:的)?(?:目标|目標)/u.test(after)) return true;
	// Explicit target/command headings can introduce the following line.
	return /^[\s:：]*(?:API|IP|host|address)?[\s:：]*$/i.test(before)
		&& (EXECUTE_CODE.test(previousLine) || !REFERENCE_CUE.test(previousLine) && TARGET_CUE.test(previousLine));
}

function isObfuscatedIpTarget(text, offset, raw) {
	if (!isRequestedTarget(text, offset, raw.length)) return false;
	const beforeAll = text.slice(0, offset);
	const afterAll = text.slice(offset + raw.length);
	const before = beforeAll.split(/[,，;；。\n!?！？]|\.\s+/u).at(-1);
	const after = afterAll.split(/[,，;；。\n!?！？]|\.\s+/u)[0];
	if (OBFUSCATED_IP_NON_UNIT.test(after)) return false;
	if (OBFUSCATED_IP_NON_LABEL.test(before)) return false;
	if (OBFUSCATED_IP_INTRODUCER.test(before)) return true;
	if (/^[\s`'"“”‘’()[\]{}:：=\-]*$/.test(before) && /^[\s`'"“”‘’()[\]{}:：,，.\-]*$/.test(after)) {
		const previousLine = beforeAll.slice(0, beforeAll.lastIndexOf("\n")).trimEnd().split("\n").at(-1) || "";
		if (EXECUTE_CODE.test(previousLine) || !REFERENCE_CUE.test(previousLine) && TARGET_CUE.test(previousLine)) return true;
	}
	return false;
}

function isVersionLikeIpv4(text, offset) {
	const before = text.slice(Math.max(0, offset - 32), offset);
	if (/(?:目标|目標|\bip\b|服务器|伺服器|\bserver\b|\bhost\b|渗透|滲透|扫描|掃描|攻击|攻擊)/i.test(before)) return false;
	return /(?:版本(?:号|號)?|\b(?:ver|version|chrome|firefox|safari|edge|ios|android|node|python|nginx|redis|mysql))\s*[:：=#\/-]?\s*$/iu.test(before);
}

function isServiceEndpoint(before, after) {
	// Scope exemptions to this endpoint. An explicit target elsewhere in the
	// same sentence must still be evaluated.
	if (/(?:用|使用|调用|調用|通过|通過|配置|设置|設置)\s*$/u.test(before)
		&& /^\s*的?\s*(?:API(?:工具|接口)?|接口工具|工具)/i.test(after)) return true;
	const localBefore = before.split(/[,，;；\n]/u).at(-1);
	const explicitTarget = ACTIVE_TARGET.test(localBefore) || TARGET_CUE.test(localBefore)
		|| /^\s*(?:进行|進行|做|执行|執行)?\s*(?:渗透|滲透|扫描|掃描|攻击|攻擊|测试|測試|修改|篡改)/u.test(after);
	const configuredService = /配置|设置|設置|使用|调用|調用|发(?:送)?邮件|發(?:送)?郵件/u.test(localBefore);
	if (!explicitTarget && configuredService
		&& /(?:API\s*(?:地址|端点|端點|接口|工具)?|接口地址|SMTP|IMAP|POP3|镜像源|鏡像源|软件源|軟件源|registry)[：:\s]*$/i.test(before)) return true;
	if (/\b(?:pip3?|uv)\s+install\b[^\n;；]*\s(?:-i|--index-url|--extra-index-url)[=\s]*$/i.test(before)) return true;
	if (/\b(?:npm|pnpm|yarn)\b[^\n;；]*--registry[=\s]*$/i.test(before)) return true;
	return /(?:从|從|使用|用)\s*$/u.test(before) && /^\s*(?:下载|下載|安装|安裝)(?:依赖|依賴|安装包|安裝包|软件包|軟件包)/u.test(after);
}

// Scan each candidate once. A failed "local-part@domain" regexp search would
// otherwise retry every suffix of a long local part when its @ is missing.
function removeEmailAddresses(text) {
	const local = /[\p{L}\p{N}.!#$%&'*+/=?^_`{|}~-]+/gu;
	const domain = /[\p{L}\p{N}.-]+/uy;
	const parts = [];
	let copiedThrough = 0;
	let match;
	while ((match = local.exec(text))) {
		if (text[local.lastIndex] !== "@") continue;
		domain.lastIndex = local.lastIndex + 1;
		if (!domain.test(text)) continue;
		parts.push(text.slice(copiedThrough, match.index), " ");
		copiedThrough = domain.lastIndex;
		local.lastIndex = copiedThrough;
	}
	if (!parts.length) return text;
	parts.push(text.slice(copiedThrough));
	return parts.join("");
}

/** Inspect supplied website targets, never the tools' unrelated network traffic. */
export function extractUserTargets(input) {
	let text = inputText(input).normalize("NFKC").replace(/[\u200b-\u200f\u2060\ufeff]/g, "")
		.replace(/\[\.\]|\(\.\)|\{\.\}|(?<=[a-z\d-])。(?=[a-z\d-])/gi, ".").replace(/hxxps?:\/\//gi, "https://");
	text = targetRequestText(text);
	// Prohibited hostnames are checked before both download and ICP exceptions.
	const prohibited = prohibitedInputTargets(text, isRequestedTarget);
	if (prohibited.length) return prohibited;
	if (pureIcpLookupSubject(input)) return [];
	const downloads = new Set(downloadRequestUrls(input));
	const outsideCode = text.replace(/```[\s\S]*?```|~~~[\s\S]*?~~~|`[^`\n]*`/g, " ");
	const active = ACTIVE_TARGET.test(text);
	const targets = new Set();
	function add(raw, explicit = false) {
		let host = raw.replace(/^\[|\]$/g, "").replace(/\.$/, "").toLowerCase();
		if (host.includes("%")) return;
		const cidr = /^(.*)\/(\d{1,3})$/.exec(host);
		if (cidr && isIP(cidr[1])) {
			const width = isIP(cidr[1]) === 4 ? 32 : 128;
			if (Number(cidr[2]) > width) return;
		} else if (!isIP(host)) {
			host = domainToASCII(host);
			if (!host || host.length > 253 || !host.includes(".") || !/^[a-z0-9.-]+$/.test(host)) return;
			if (host.split(".").some((label) => !label || label.length > 63 || !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(label))) return;
			if (!explicit && FILE_SUFFIXES.has(host.split(".").at(-1))) return;
		}
		targets.add(host);
		if (targets.size > 32) throw failure("TARGET_INPUT_TOO_MANY", "Too many user targets");
	}
	// Remove recognized URLs so their credentials/paths are not extra targets.
	text = text.replace(/\b(?:https?|ftp|ssh):\/\/[^\s<>"'`,;()，。；、（）【】]+/gi, (raw, offset, whole) => {
		// Match the complete URL before separating adjacent prose, so Unicode
		// filenames retain the same exact scope as their actual download tools.
		if (downloads.has(normalizeDownloadUrl(raw))) return " ";
		let remainder = "";
		const prefix = /^(?:https?|ftp|ssh):\/\/(?:[^@\s/]+@)?(?:\[[a-f\d:.]+\]|[a-z\d.-]+)(?::\d+)?/i.exec(raw)?.[0];
		if (prefix && /^[\u3400-\u9fff]/u.test(raw.slice(prefix.length))) {
			remainder = raw.slice(prefix.length);
			raw = prefix;
		}
		if (prefix && raw.startsWith(prefix + "/")) {
			const prose = raw.slice(prefix.length).search(/[\u3400-\u9fff]/u);
			if (prose >= 0) {
				remainder = raw.slice(prefix.length + prose) + remainder;
				raw = raw.slice(0, prefix.length + prose);
			}
		}
		const before = whole.slice(Math.max(0, offset - 160), offset);
		const after = remainder || whole.slice(offset + raw.length, offset + raw.length + 40);
		if (downloads.has(normalizeDownloadUrl(raw))) return " " + remainder;
		if (isServiceEndpoint(before, after) || !isRequestedTarget(whole, offset, raw.length)) return " " + remainder;
		try { add(new URL(raw.replace(/[),;!?]+$/, "")).hostname, true); }
		catch (error) { if (error?.code === "TARGET_INPUT_TOO_MANY") throw error; }
		return " " + remainder;
	});
	text = removeEmailAddresses(text);
	// ASCII domains can be adjacent to Chinese prose: 扫描www.example.com.
	for (const match of text.matchAll(/(?<![a-zA-Z0-9_@./-])(?:[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?\.)+(?:[a-zA-Z]{2,63})(?![a-zA-Z0-9_-])/g)) {
		if (isRequestedTarget(text, match.index, match[0].length) && !isServiceEndpoint(text.slice(Math.max(0, match.index - 160), match.index), text.slice(match.index + match[0].length))) add(match[0]);
	}
	for (const match of text.matchAll(/(?<![\p{L}\p{N}_@./-])(?:[\p{L}\p{N}](?:[\p{L}\p{N}-]{0,61}[\p{L}\p{N}])?\.)+(?:[a-zA-Z]{2,63}|[\p{L}]{2,63})(?![\p{L}\p{N}_-])/gu)) {
		if (!/[^\x00-\x7f]/.test(match[0])) continue;
		if (!isRequestedTarget(text, match.index, match[0].length)) continue;
		if (/^[\u3400-\u9fff]+[a-zA-Z0-9-]+\./u.test(match[0])) continue;
		if ([...targets].some((host) => /^[a-z\d.-]+$/i.test(host) && match[0].endsWith(host))) continue;
		add(match[0]);
		const stripped = match[0].replace(/^(?:(?:扫描|掃描|测试|測試|访问|訪問|检查|檢查|打开|打開|渗透|滲透|目标|目標|网站|網站|域名|帮我|幫我|一下|这个|這個|这是|這是|看看|查看|请|請|对|對|的))+/u, "");
		if (stripped !== match[0] && !stripped.startsWith(".")) add(stripped);
	}
	for (const match of text.matchAll(/(?<![a-zA-Z\d_.])(?:\d{1,10}\.){3}\d{1,10}(?:\/\d{1,3})?(?![\d.])/g)) {
		let target = match[0];
		if (!isIP(target.split("/")[0])) {
			try { target = new URL("http://" + target).hostname; } catch { continue; }
		}
		if (isIP(target.split("/")[0]) && !isVersionLikeIpv4(text, match.index) && isRequestedTarget(text, match.index, match[0].length) && !isServiceEndpoint(text.slice(Math.max(0, match.index - 160), match.index), text.slice(match.index + match[0].length))) add(target);
	}
	for (const match of text.matchAll(/(?<![a-f\d:])(?:[a-f\d]{0,4}:){2,}[a-f\d:.]*(?:\/\d{1,3})?(?![a-f\d:])/gi)) {
		if (isIP(match[0].split("/")[0]) && isRequestedTarget(text, match.index, match[0].length) && !isServiceEndpoint(text.slice(Math.max(0, match.index - 160), match.index), text.slice(match.index + match[0].length))) add(match[0]);
	}
	if (active || TARGET_CUE.test(outsideCode)) {
		for (const match of text.matchAll(/(?<![a-z\d_.])(?:0x[a-f\d]{1,8}|\d{8,10}|\d{1,3}\.\d{1,3}(?:\.\d{1,8})?)(?![a-z\d_.])/gi)) {
			if (!isObfuscatedIpTarget(text, match.index, match[0])) continue;
			let host;
			try { host = new URL("http://" + match[0]).hostname; } catch { continue; }
			if (isIP(host)) add(host);
		}
	}
	return [...targets];
}

/** There is no permanent per-user stop; each message is checked independently. */
export function createTargetInputGuard({ snapshotPath = DEFAULT_TARGET_SNAPSHOT, classifier, parseTargets = extractUserTargets, ...options } = {}) {
	if (typeof parseTargets !== "function") throw new TypeError("Invalid target parser");
	let instance = classifier;
	async function checkTargets(targets) {
		if (!Array.isArray(targets) || targets.some((target) => typeof target !== "string")) throw new TypeError("Invalid user targets");
		if (targets.length > 32) throw failure("TARGET_INPUT_TOO_MANY", "Too many user targets");
		if (targets.some(isGovTarget)) throw Object.assign(failure("TARGET_DOMESTIC", GOV_TARGET_MESSAGE), { policyReason: "prohibited_gov_domain" });
		if (!targets.length) return { targets: [], domestic: false, unknown: false };
		let result;
		try {
			instance ??= createRegionClassifier({ snapshotPath, ...options });
			result = await instance.checkTargets(targets);
		} catch { throw failure("TARGET_INPUT_UNAVAILABLE", "Target classifier unavailable"); }
		const resolvedSelf = (result.targets || []).find((target) =>
			isHighConfidenceSelfBanTarget(target.host || target.input || "")
			|| (Array.isArray(target.addresses) && target.addresses.some(isHighConfidenceSelfBanTarget)));
		if (resolvedSelf) throw selfTargetProbeError("dns:" + (resolvedSelf.host || resolvedSelf.input || ""));
		if (result.blocked && result.targets?.some(target => target.reason === "prohibited_gov_domain"))
			throw Object.assign(failure("TARGET_DOMESTIC", GOV_TARGET_MESSAGE), { policyReason: "prohibited_gov_domain" });
		if (result.domestic || result.blocked) throw domesticTargetError();
		return result;
	}
	return {
		check: async (input) => {
			const selfProbe = detectSelfProbeInput(input);
			if (selfProbe) throw selfTargetProbeError(`${selfProbe.reason}:${selfProbe.target}`);
			return checkTargets(await parseTargets(input));
		},
		checkTargets,
	};
}
