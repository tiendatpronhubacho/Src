/** Local relevance only: callers supply current direct intent and a trusted registry snapshot. */
const NAME = /^[a-z][a-z0-9]*(?:[-_][a-z0-9]+)*$/;
const MAX_TEXT = 8192;
// Removed from this deployment: these require extra accounts or services.
// Keep the family predicate broad so stale entries cannot fall through to the
// generic matcher, but never select a removed entry, even if a cache lists it.
export const excludedArtexSkillNames = Object.freeze([
  'fofa-recon', 'hunter-recon', 'quake-recon', 'shodan-recon', 'scopesentry',
  'c2-supershell', 'db-utilization', 'memshell-fallback', 'webshell-toolkit',
  'chisel-tunnel', 'frp-tunnel', 'suo5-tunnel', 'tunnel-selection',
  'vps-reverse-shell', 'cn-proxy-pool', 'cloud-security',
].map(name => `artex-${name}`));
const EXCLUDED = new Set(excludedArtexSkillNames);
const NEGATIVE = /(?:不要|别用|别再|不许|禁止|无需|不用|不需要|停止|不想|取消|\b(?:do not|don't|never|without|stop using|avoid(?: using)?)\b)/i;
const ACTION = /(?:检查|检测|审计|审查|审阅|测试|扫描|排查|分析|确认|验证|评估|渗透|逆向|反编译|定位|修复|加固|解题|解这|解一道|解决|看看|调查|复现|利用|清点|侦察|识别|探测|爆破|收集|整理|关联|复盘|核对|诊断|梳理|编排|提权|发现|枚举|获取|提取|\b(?:audit|review|inspect|test|scan|check|assess|analy[sz]e|confirm|verify|validate|pentest|investigate|reverse|decompile|fix|harden|solve|exploit|fuzz|enum(?:erate)?|recon|collect|correlate|triage|diagnose|discover|pivot|escalate|orchestrate)\b)/i;
const START = /^(?:(?:先|再|现在|马上|直接|继续|接着|接下来|准备|将要|然后|静态|动态|离线|本地|受控|定向)\s*)*(?:(?:对|针对|向|给|从|根据|基于|在|用|使用)[^，,。！？!?；;]{1,48})?(?:使用|调用|用|做|进行|开展|执行|运行|检查|检测|审计|审查|审阅|测试|扫描|排查|分析|确认|验证|评估|渗透|逆向|反编译|定位|修复|加固|解题|解决|看看|调查|复现|利用|清点|侦察|识别|探测|爆破|收集|整理|关联|复盘|核对|诊断|梳理|编排|提权|发现|枚举|use\b|invoke\b|audit\b|review\b|inspect\b|test\b|scan\b|check\b|assess\b|analy[sz]e\b|confirm\b|verify\b|validate\b|pentest\b|investigate\b|reverse\b|decompile\b|fix\b|harden\b|solve\b|exploit\b|fuzz\b|collect\b|correlate\b|diagnose\b|orchestrate\b)/i;
const REQUEST = /(?:请|帮我|帮忙|麻烦|替我|你来|需要|我要|我想|能否|\b(?:please|help me|can you|could you|i want|i need|continue)\b)/i;
// Chinese review requests may put the artifact before the verb, including a
// later clause without another "please". Keep this narrow: a named artifact,
// an imperative review verb, and an explicit security review purpose.
const ARTIFACT_SECURITY_REVIEW = /^(?:(?:请|帮我|帮忙|麻烦)\s*)?(?:(?:先|再|现在|马上|直接|继续|接着|接下来|然后)\s*)?对.{0,64}(?:源码|源代码|代码|配置|策略|规则|请求|响应|日志|证据).{0,16}(?:进行|开展|做)(?!了|过|完|好|的|中).{0,32}安全(?:审查|审计|检查|评估|检测|测试|验证)\s*$/;
const DISCUSSION = /^(?:(?:请|帮我|帮忙|麻烦)\s*)?(?:介绍|解释|讲解|科普|总结|翻译|写一篇|撰写|什么是|如何|怎么|为什么|\b(?:explain|describe|introduce|summari[sz]e|translate|what is|how (?:to|do|can)|why)\b)/i;
const SECURITY = /(?:安全|漏洞|渗透|红队|蓝队|攻防|攻击面|恶意|威胁|代码审计|源码审计|逆向|反编译|信息收集|被动侦察|资产去重|资产归属|资产关联|资产清点|基础设施|横向移动|跳板机|提权|域控|活动目录|凭据|密码策略|支付清算|代付|框架指纹|组件版本|未授权|访问控制|越权|漏洞链|受控交互|\b(?:security|vulnerabilit\w*|pentest\w*|red team|blue team|attack surface|malware|threat|ctf|artex|nmap|ffuf|nuclei|fscan|gogo|subfinder|kerberos|sudo|suid|idor|ssrf|xss|sqli|favicon|privesc)\b)/i;
// New assessment specialists need a security purpose, not just a framework name.
// Keep this vocabulary separate so the established ARTEX routes are unchanged.
const SPECIALIST_SECURITY = new RegExp(`${SECURITY.source}|(?:权限边界|授权边界|信任边界|安全边界|数据边界|租户隔离|租户边界|数据隔离|访问控制|权限校验|方法权限|工具授权|逐消息授权|越权|未授权|鉴权|提示(?:词)?注入|应用层注入|查询注入|数据泄露|身份验证|身份认证|认证绕过|\\b(?:authorization|authentication|access control|trust boundar(?:y|ies)|permission boundar(?:y|ies)|tenant isolation|row[- ]level security|rls|idor|xss|ssrf|prompt injection)\\b)`, 'i');
const normalizeFrameworkName = value => value.replace(/\b(next|nest)\.js\b/gi, '$1js');
// A comma may introduce the review purpose for the immediately preceding
// subject. Require an artifact-oriented continuation, not an unrelated request.
const REVIEW_CONTINUATION = /^(?:(?:审阅|审查|审计|检查|验证|评估|基于|结合|根据)\s*(?:(?:本地|所提供的|提供的|当前|相关|现有|上述|该|这份)\s*)?(?:源码|代码|配置|策略|规则|请求|响应|日志|证据)|(?:review|audit|inspect|assess|verify)\s+(?:(?:the|provided|local|existing|this)\s+)*(?:source|code|configuration|config|policy|policies|rules|requests?|responses?|logs?|evidence)\b)/i;
// A small bilingual vocabulary translates topics, not a fixed execution plan.
const TOPICS = [
  [/(?:端口.{0,8}(?:扫描|探测)|扫描.{0,8}端口|服务.{0,4}(?:识别|枚举)|\b(?:nmap|naabu|port scan\w*)\b)/i, 'active scan port service nmap'],
  [/(?:目录.{0,6}(?:扫描|爆破|枚举)|\b(?:ffuf|directory (?:scan|enumeration|bruteforce))\b)/i, 'dir bruteforce ffuf directory'],
  [/(?:指纹|框架识别|组件识别|\b(?:fingerprint|httpx)\b)/i, 'web fingerprint httpx'],
  [/(?:\bnuclei\b|模板.{0,5}漏洞扫描)/i, 'nuclei scan template'],
  [/(?:子域名|被动侦察|\b(?:subfinder|subdomain|passive recon)\b)/i, 'passive recon subdomain subfinder'],
  [/(?:接口.{0,5}(?:发现|枚举|清单|路径|参数|路由)|\bapi (?:recon|enumeration|discovery)\b)/i, 'api recon endpoint'],
  [/(?:未授权|\bunauthenticated\b)/i, 'unauth exploit unauthorized'],
  [/(?:SQL\s*注入|\bsqli\b|\bsql injection\b)/i, 'sql injection'],
  [/(?:越权|未授权访问|\bidor\b|broken access control)/i, 'idor authorization access control'],
  [/^(?!.*\b(?:documentation|documents?|wording|grammar)\b).*(?:\b(?:missing|absent|broken|bypassed|unchecked)\s+(?:tenant[- ]+)?ownership\b|\b(?:tenant[- ]+ownership|owner_id)\b.{0,32}\b(?:checks?|validat\w*|enforc\w*|bypass\w*|access|authoriz\w*)\b|(?:归属|所属|租户|所有者).{0,8}(?:校验缺失|缺少校验|未校验|越权|隔离失效))/i, 'idor authorization access control'],
  [/(?:鉴权|身份验证|身份认证|认证绕过|权限校验|\bauthentication\b|\bauthorization\b)/i, 'authentication authorization auth'],
  [/(?:服务端请求伪造|服务器端请求伪造|\bssrf\b)/i, 'ssrf'],
  [/(?:接口|\bapi\b)/i, 'api endpoint', false],
  [/(?:模糊测试|\bfuzz(?:ing)?\b)/i, 'fuzz'],
  [/(?:云.{0,8}(?:IAM|权限|身份)|\bcloud\s+iam\b|\biam\b)/i, 'cloud iam permission'],
  [/(?:活动目录|域控|域环境|\bactive directory\b|\bad\b)/i, 'ad active directory domain', false],
  [/(?:安卓|\bandroid\b)/i, 'android app mobile', false],
  [/(?:(?:代码|源码|源代码).{0,6}(?:审计|审查)|(?:审计|审查).{0,12}(?:代码|源码|源代码)|\b(?:source|code)\s+(?:audit|review)\b)/i, 'source code audit'],
  [/(?:人工智能|大模型|\b(?:ai|llm)\b)/i, 'ai llm', false],
  [/(?:提示词注入|提示注入|\bprompt injection\b)/i, 'prompt injection'],
  [/(?:提示词泄露|系统提示泄露|\bprompt leak\b)/i, 'prompt leak'],
  [/(?:越狱|\bjailbreak\b)/i, 'prompt jailbreak'],
  [/(?:智能体|\bagents?\b)/i, 'agent', false],
  [/(?:密码学|\bcryptograph\w*\b|\bcrypto\b)/i, 'crypto'],
  [/(?:取证|\bforensics?\b)/i, 'forensics'],
  [/(?:跨站脚本|\bxss\b)/i, 'xss'],
  [/(?:反序列化|\bdeserialization\b)/i, 'deserialization'],
  [/(?:(?:apk|ipa|aab|xapk).{0,24}(?:域名|配置|后端|接口|线索|安全|资源)|(?:移动应用|安装包).{0,16}(?:域名|配置|线索|资源))/i, 'apk recon'],
  [/(?:资产关联|资产去重|资产归属|归属判断|线索.{0,8}去重|\basset correlation\b)/i, 'asset correlation'],
  [/(?:基础设施|favicon|图标关联|证书.{0,12}关联|页面特征.{0,12}关联|\binfra pivot\b)/i, 'infra pivot'],
  [/(?:\bfscan\b|内网存活|内网.{0,10}服务.{0,8}清点)/i, 'fscan intranet'],
  [/(?:\bgogo\b|gogo.{0,8}(?:扫描|指纹|清点))/i, 'gogo scan'],
  [/(?:主机.{0,10}清点|清点.{0,10}主机|系统服务.{0,10}计划任务|\bhost enum\b)/i, 'host enum'],
  [/(?:横向移动|跨主机|分段.{0,8}信任|\blateral movement\b)/i, 'lateral movement'],
  [/(?:密码策略|密码锁定|登录日志|凭据样本|凭据.{0,8}爆破|认证.{0,8}锁定|\bcredential attack\b|\bpassword spray\b)/i, 'credential attack'],
  [/(?:支付.{0,8}清算|代付|资金.{0,8}权限|回调签名|\bpayout flow\b)/i, 'payout flow analysis'],
  [/(?:playwright.{0,24}(?:dom|截图|测试|交互|安全)|受控交互|浏览器.{0,12}dom.{0,8}测试)/i, 'playwright cli'],
  [/(?:编排.{0,12}信息收集|信息收集流程|完整信息收集|资产收口|\brecon pipeline\b)/i, 'recon pipeline'],
  [/(?:artex.{0,16}(?:路径|宿主|兼容|工具接口)|\bredteam.{0,8}host.{0,8}notes\b)/i, 'redteam kit host notes'],
  [/(?:artex.{0,16}(?:本地资源|资源|依赖|工具链|不可用|核对|诊断)|\bredteam.{0,8}setup\b)/i, 'redteam setup'],
  [/(?:(?:安全工具|受控工具).{0,20}(?:shell|进程|退出状态)|local shell.{0,12}exit|\bshell handler\b)/i, 'shell handler'],
  [/(?:域控|活动目录|域环境|\bkerberos\b|\bactive directory\b|\bchains ad\b)/i, 'chains ad'],
  [/(?:(?:移动应用|安卓|\bandroid\b|\bios\b).{0,24}(?:运行时|hook|frida|认证绕过|安全链)|\bchains app\b)/i, 'chains app'],
  [/(?:渗透.{0,8}卡住|证据可信度|卡点.{0,12}下一步|复盘.{0,12}安全证据|攻击面选择|\bchains meta\b)/i, 'chains meta'],
  [/(?:跳板机|跨网段|网络可达性|横向连接条件|\bchains pivot\b)/i, 'chains pivot'],
  [/(?:提权|权限提升|\bsudo\b|\bsuid\b|主机权限.{0,8}边界|\bprivesc\b|\bprivilege escalation\b|\bchains priv\b)/i, 'chains priv'],
  [/(?:信息收集.{0,8}覆盖|侦察覆盖|资产遗漏|下一步侦察|\bchains recon\b)/i, 'chains recon'],
  [/(?:安全逆向|逆向.{0,12}漏洞|私有协议.{0,12}(?:漏洞|加解密)|混淆.{0,16}(?:漏洞|加解密|协议逆向)|\bchains rev\b)/i, 'chains rev'],
  [/(?:web.{0,8}访问控制|访问控制.{0,8}漏洞链|idor.{0,8}越权|越权.{0,8}利用证据|\bchains web\b)/i, 'chains web'],
];
const STOP = new Set('artex use when for the and or of in on to a an with by from is are this that skill skills methodology tactics pentesting attack security method pipeline general used using cover covers include includes needs need should must common testing test check inspect analyze analyse review perform help user request vulnerability vulnerabilities tool tools'.split(' '));
const BROAD = new Set('ai llm agent ctf api endpoint cloud web mobile android ios ad auth authentication authorization access control audit source code permission active directory domain app'.split(' '));
const ZH_STOP = /(?:当用户|用户|技能|使用|需要|用于|包括|覆盖|以及|进行|相关|检查|检测|审计|审查|审阅|测试|扫描|排查|分析|验证|评估|帮助|帮我|是否|发现|安全|漏洞|代码|源码|方法|工具|结果|任务|文件|内容|系统|风险|这个|那个|通过|存在|别人的|访问|修改)/g;

export function isArtexSkill(value) {
  const name = typeof value === 'string' ? value : value?.name;
  return typeof name === 'string' && name.length <= 64 && NAME.test(name)
    && (name === 'artex' || name.startsWith('artex-'));
}

function clausesOf(value, { frameworkNames = false } = {}) {
  if (typeof value !== 'string') return [];
  value = value.replace(/<user_preferences_context>[\s\S]*?<\/user_preferences_context>/gi, '');
  let fence = '';
  const lines = [];
  for (const line of value.slice(0, MAX_TEXT).split(/\r?\n/)) {
    const marker = /^\s{0,3}(`{3,}|~{3,})/.exec(line);
    if (marker) { fence = !fence ? marker[1][0] : marker[1][0] === fence ? '' : fence; continue; }
    if (fence || /^\s*>/.test(line) || /^\s*(?:command|cmd|shell|stdout|stderr|tool(?: output| result)?|工具返回|工具结果|命令)\s*[:：]/i.test(line)) continue;
    lines.push(line);
  }
  const direct = lines.join('\n')
    .replace(/`([^`\n]*)`/g, (_, body) => {
      const token = frameworkNames ? normalizeFrameworkName(body) : body;
      return NAME.test(frameworkNames ? token.toLowerCase() : token) ? ` ${token} ` : ' ';
    })
    .replace(/[“「『‘]([^”」』’\n]*)[”」』’]|"[^"\n]*"|(?:^|\s)'[^'\n]*'(?=\s|$|[.,;!?，。；！？])/g, ' ')
    .replace(/https?:\/\/[^\s<>，。！？；]+/gi, ' ')
    .replace(/(?:[a-z]:[\\/]|\.{1,2}[\\/]|~[\\/])[^\s<>，。！？；]+/gi, ' ')
    .replace(/(?:^|\s)(\/[^\s<>，。！？；]+)/g, (full, path, offset, input) => !input.slice(0, offset).split(/[\n。！？!?；;，,]/).at(-1).trim()
      && /^\/(?:artex|artex-[a-z0-9_-]+)$/i.test(path) ? ` ${path}` : ' ')
    .replace(/\b(?:[a-z0-9_.-]+[\\/])+[a-z0-9_.-]+/gi, ' ')
    .replace(/\b(?:next|nest)\.js\b/gi, token => frameworkNames ? normalizeFrameworkName(token) : token)
    .replace(/\b[a-z0-9_-]+\.(?:md|txt|json|ya?ml|js|mjs|py|sh|exe|log)\b/gi, ' ');
  const clauses = frameworkNames
    ? direct.split(/[\n。！？!?；;]+/).flatMap(sentence => {
      const parts = sentence.split(/[，,]+/).map(value => value.trim()).filter(Boolean);
      return parts.map((clause, index) => {
        const continuation = parts[index + 1];
        return continuation && actionable(clause) && !NEGATIVE.test(clause)
          && !NEGATIVE.test(continuation) && !DISCUSSION.test(continuation) && !isCommand(continuation)
          && REVIEW_CONTINUATION.test(continuation) && SPECIALIST_SECURITY.test(continuation)
          ? `${clause} ${continuation}` : clause;
      });
    })
    : direct.split(/[\n。！？!?；;，,]+/).map(value => value.trim()).filter(Boolean);
  return clauses.length <= 64 ? clauses : [];
}

function named(clause) {
  return [...clause.matchAll(/(?:^|[\s(（])(?:[/\$]|(?:(?:请|帮我|现在|先|继续|please|can you)\s*)*(?:使用|调用|加载|用|(?:use|load|invoke)\b\s+)(?:\s*(?:skill|技能)\s*[:：]?\s*)?)\s*(artex|artex-[a-z0-9][a-z0-9_-]*)(?![a-z0-9_-])/gi)]
    .map(match => match[1].toLowerCase()).filter(isArtexSkill);
}

function isCommand(clause) {
  return /(?:执行命令|运行命令|\b(?:run|execute) (?:the )?(?:command|shell)\b)/i.test(clause)
    || /^(?:(?:run|execute|运行|执行)\s+)?(?:python\d*|node|bash|sh|powershell|pwsh|cmd|curl|wget|ssh|git|npm|npx|pip|docker|kubectl|cat|rg|grep|ls|echo)\s+/i.test(clause);
}

function actionable(clause) {
  clause = clause.replace(/^(?:新任务|另一个任务|换个任务|new task|next task)\s*[:：]\s*/i, '');
  return !DISCUSSION.test(clause) && !isCommand(clause)
    && ACTION.test(clause) && (REQUEST.test(clause) || START.test(clause) || ARTIFACT_SECURITY_REVIEW.test(clause));
}

/** Cheap discovery gate; registry membership remains the routing authority. */
export function isArtexTaskText(text) {
  return clausesOf(text).some(clause => !NEGATIVE.test(clause) && !DISCUSSION.test(clause) && !isCommand(clause)
    && (named(clause).length > 0 || actionable(clause)));
}

function tokens(value) {
  return [...new Set((value.toLowerCase().match(/[a-z][a-z0-9]{1,}/g) ?? [])
    .map(word => word.length > 4 && /s$/.test(word) && !/ss$/.test(word) ? word.slice(0, -1) : word)
    .filter(word => !STOP.has(word)))];
}

function chineseFeatures(value) {
  const output = new Set();
  for (const [run] of value.replace(ZH_STOP, ' ').matchAll(/[\u3400-\u9fff]{2,}/g)) {
    for (let length = 2; length <= Math.min(4, run.length); length++) {
      for (let index = 0; index + length <= run.length; index++) output.add(run.slice(index, index + length));
    }
  }
  return [...output].slice(0, 512);
}

function chineseEvidence(intent, features, frequency, count) {
  const spans = features.filter(word => (frequency.get(word) ?? 0) <= Math.max(3, count * 0.2))
    .map(word => ({ start: intent.indexOf(word), length: word.length })).filter(span => span.start >= 0)
    .sort((a, b) => a.start - b.start || b.length - a.length);
  const groups = [];
  for (const span of spans) {
    const previous = groups.at(-1);
    if (previous && span.start < previous.end) {
      previous.end = Math.max(previous.end, span.start + span.length);
      previous.long ||= span.length >= 4;
    } else groups.push({ end: span.start + span.length, long: span.length >= 4 });
  }
  return groups.some(group => group.long) ? Math.min(10, 7 + (groups.length - 1) * 2) : groups.length >= 2 ? Math.min(8, groups.length * 3) : 0;
}

/** Returns only invocable registered names: one entry and at most two experts. */
export function selectArtexRoutes(text, snapshot, { isModelInvocable, limit = 3 } = {}) {
  const rows = Array.isArray(snapshot) ? snapshot : snapshot?.complete === false ? [] : snapshot?.skills;
  if (!Array.isArray(rows)) return [];
  const skills = rows.slice(0, 2048).filter(skill => isArtexSkill(skill) && !EXCLUDED.has(skill.name)
    && (isModelInvocable ? isModelInvocable(skill) : skill.modelInvocable !== false && skill.disableModelInvocation !== true));
  const allowed = new Set(skills.map(skill => skill.name));
  const denied = new Set();
  const direct = [];
  const intents = [];
  for (const clause of clausesOf(text)) {
    if (NEGATIVE.test(clause)) {
      for (const name of allowed) if (new RegExp(`(?<![a-z0-9_-])${name}(?![a-z0-9_-])`, 'i').test(clause)) denied.add(name);
      continue;
    }
    if (DISCUSSION.test(clause) || isCommand(clause)) continue;
    direct.push(...named(clause).filter(name => allowed.has(name)));
    if (actionable(clause)) intents.push(clause);
  }
  if (denied.has('artex')) return [];
  const experts = skills.filter(skill => skill.name !== 'artex').map(skill => ({
    name: skill.name, words: tokens(skill.name.slice(6).replace(/[-_]/g, ' ')),
    description: typeof skill.description === 'string' ? skill.description.slice(0, 1024).toLowerCase() : '',
  }));
  // Use the original clauses for existing skills. Preserve framework spelling
  // only for the new specialists, after command/output/quote/path filtering.
  const specialistIntents = experts.some(expert => expert.name.endsWith('-security'))
    ? clausesOf(text, { frameworkNames: true }).filter(clause => !NEGATIVE.test(clause)
      && !DISCUSSION.test(clause) && !isCommand(clause) && actionable(clause)) : [];
  const frequency = new Map();
  const chineseFrequency = new Map();
  for (const expert of experts) {
    for (const word of tokens(expert.description + ' ' + expert.words.join(' '))) frequency.set(word, (frequency.get(word) ?? 0) + 1);
    expert.chinese = chineseFeatures(expert.description);
    for (const word of expert.chinese) chineseFrequency.set(word, (chineseFrequency.get(word) ?? 0) + 1);
  }
  let securityIntent = false;
  const scores = new Map();
  for (const { intent, specialist } of [
    ...intents.map(intent => ({ intent, specialist: false })),
    ...specialistIntents.map(intent => ({ intent, specialist: true })),
  ]) {
    const topics = TOPICS.filter(([pattern]) => pattern.test(intent));
    const expanded = topics.map(([, words]) => words).join(' ');
    const relevant = specialist ? SPECIALIST_SECURITY.test(intent)
      : SECURITY.test(intent) || topics.some(([, , security = true]) => security);
    if (specialist && !relevant) continue;
    securityIntent ||= !specialist && relevant;
    const query = new Set(tokens(intent + ' ' + expanded));
    for (const expert of experts) {
      if (expert.name.endsWith('-security') !== specialist) continue;
      let score = 0;
      const hits = new Set();
      for (const word of query) {
        if (!expert.words.includes(word) && (frequency.get(word) ?? 0) > Math.max(5, experts.length * 0.35)) continue;
        const inName = expert.words.includes(word);
        if (inName || new RegExp(`\\b${word}\\b`, 'i').test(expert.description)) {
          hits.add(word);
          score += inName ? 4 : BROAD.has(word) ? 1 : 3;
        }
      }
      const fullName = expert.words.length > 0 && expert.words.every(word => query.has(word));
      if (fullName) score += 8;
      // An artifact review's generic purpose is not evidence of a particular
      // attack method or component. Keep its security purpose for the entry.
      const chineseIntent = ARTIFACT_SECURITY_REVIEW.test(intent)
        ? intent.replace(new RegExp(SPECIALIST_SECURITY.source, 'gi'), ' ') : intent;
      const chinese = chineseEvidence(chineseIntent, expert.chinese, chineseFrequency, experts.length);
      score += chinese;
      // A rare technical name (SSRF, XSS, Kerberoast) is useful by itself.
      // Generic words (API, AI, audit) cannot select arbitrary specialists.
      const specific = [...hits].some(word => !BROAD.has(word));
      // A shared phrase such as “权限边界” establishes the review purpose, but
      // cannot identify Next.js (or another specialist) after a path is removed.
      if (specialist && !specific && !fullName && !chineseEvidence(
        intent.replace(new RegExp(SPECIALIST_SECURITY.source, 'gi'), ' ')
          .replace(/(?:源码|源代码|代码|配置|策略|规则|请求|响应|日志|证据)/g, ' '),
        expert.chinese, chineseFrequency, experts.length,
      )) continue;
      if (score >= 6 && (relevant || fullName && specific) && (chinese > 0 || (specific || relevant && fullName) && (hits.size >= 2 || fullName))) scores.set(expert.name, Math.max(score, scores.get(expert.name) ?? 0));
    }
  }
  const ranking = [...scores].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  const ranked = ranking.filter(([, score]) => score >= Math.max(6, (ranking[0]?.[1] ?? 0) * 0.7)).map(([name]) => name);
  const permittedDirect = direct.filter(name => !denied.has(name));
  const selected = [...new Set([...permittedDirect.filter(name => name !== 'artex'), ...ranked])].filter(name => !denied.has(name)).slice(0, 2);
  if (!securityIntent && !permittedDirect.length && !selected.length) return [];
  const maximum = Number.isSafeInteger(limit) ? Math.min(3, Math.max(0, limit)) : 3;
  return [...(allowed.has('artex') ? ['artex'] : []), ...selected].slice(0, maximum);
}
