// Conservative routing for current, human-authored task text only. The caller must
// exclude tool results, fetched pages, historical turns and other untrusted text.
// Unmatched wording deliberately falls back to normal model skill discovery.
const MAX_TEXT_LENGTH = 32_768;
export const automaticSkillNames = Object.freeze(['rea', 'grilling', 'office-docx', 'office-pptx', 'office-xlsx']);
const ROUTES = automaticSkillNames;
const ALIASES = {
  'rea': /(?<![a-z0-9_-])rea(?![a-z0-9_-])/i,
  grilling: /(?<![a-z0-9_-])(?:grilling|grill-me|grill me)(?![a-z0-9_-])/i,
  'office-docx': /(?<![a-z0-9_-])(?:office-docx|word|docx)(?![a-z0-9_-])/i,
  'office-pptx': /(?:(?<![a-z0-9_-])(?:office-pptx|powerpoint|pptx?)(?![a-z0-9_-])|幻灯片|演示文稿)/i,
  'office-xlsx': /(?:(?<![a-z0-9_-])(?:office-xlsx|excel|xlsx)(?![a-z0-9_-])|电子表格|工作簿)/i,
};
const NEGATION = /(?:不要|别用|别再|不许|禁止|无需|不用|不需要|停止|不想|do not|don't|never|without|stop using|avoid using)/i;
const META = /(?:介绍|解释|怎么安装|如何安装|怎么使用|如何使用|怎么用|如何用|是什么|有什么用|什么能力|哪些能力|能做什么|忘记|忘了|没有调用|没调用|漏[了掉]?|宣传|文案|推荐|对比|比较|\b(?:explain|describe|introduce|documentation|capabilities|forgot|forget|install|uninstall|remove|upgrade|update|configure|enable|disable)\b)/i;
const INSTALL = /(?:安装|卸载|删除|移除|升级|更新|配置|接入|重装|装上|加装|禁用|启用)/;
const TASK_VERB = /(?:检查|检测|审计|测试|扫描|排查|分析|渗透|找|查|逆向|反编译|脱壳|解包|梳理|追问|拷问|质疑|挑战|检验|压力测试|\b(?:audit|test|scan|check|assess|analy[sz]e|pentest|review|reverse|decompile|unpack|grill|interrogate|challenge)\b)/i;
const REQUEST = /(?:帮我|帮忙|请|麻烦|给我|替我|你来|你能|能否|可以|继续|需要|我要|我想|\b(?:please|help me|can you|could you|would you|i want|i need|continue)\b)/i;
const START_ACTION = /^(?:先|再|现在|马上|立刻|直接|继续|用\s*\S+\s*)?(?:渗透|检查|检测|审计|测试|扫描|排查|分析|找|查|逆向|反编译|脱壳|解包|梳理|追问|拷问|质疑|挑战|检验|压力测试|pentest\b|audit\b|test\b|scan\b|check\b|assess\b|analy[sz]e\b|review\b|reverse engineer\b|decompile\b|unpack\b|grill\b|interrogate\b|challenge\b)/i;
const REVERSE_TOPIC = /(?:逆向|反编译|反汇编|脱壳|解包|\b(?:reverse engineering|reverse engineer|decompil\w*|disassembl\w*|unpack\w*)\b)/i;
const REVERSE_TARGET = /(?:程序|二进制|固件|文件|应用|软件|协议|算法|样本|脚本|代码|提示词|压缩包|安装包|库|\b(?:apk|exe|dll|elf|rar|zip|7z|binary|binaries|firmware|program|file|application|app|protocol|algorithm|sample|library|script|archive|prompt)\b)/i;
// The installed router also covers script/code and LLM-security analysis. A
// request must name a concrete analysis subject; an arbitrary file or archive
// alone does not imply that its contents need reverse or security analysis.
const REVERSE_ANALYSIS_TARGET = /(?:程序|二进制|固件|协议|算法|样本|脚本|提示词|\.(?:ps1|cmd|bat|vbs|js|mjs|cjs|py|sh|apk|exe|dll|elf)\b|\b(?:powershell|javascript|vbscript|apk|exe|dll|elf|binary|binaries|firmware|program|protocol|algorithm|sample|scripts?|prompts?)\b)/i;
const REVERSE_ANALYSIS_ACTION = /(?:分析|审查|检查|检测|审计|排查|看看|看懂|读懂|解释|说明|\b(?:analy[sz]e|inspect|review|check|audit|explain|understand)\b)/i;
const START_REVERSE_ANALYSIS = /^(?:先|再|现在|马上|立刻|直接|继续)?(?:分析|审查|检查|检测|审计|排查|看看|看懂|读懂|解释|说明|analy[sz]e\b|inspect\b|review\b|check\b|audit\b|explain\b|understand\b)/i;
const REVERSE_RISK = /(?:恶意|病毒|木马|后门|勒索|安全风险|是否安全|有没有风险|\b(?:malware|malicious|virus|trojan|backdoor|ransomware|security risks?|is.{0,8}safe)\b)/i;
const REVERSE_BEHAVIOR_QUESTION = /(?:是干(?:什么|嘛)(?:用|的)?|是做什么的|有什么(?:作用|功能|风险)|有没有(?:恶意行为|病毒|木马|后门|安全风险)|(?:是否|会不会)(?:有)?(?:恶意|危险|病毒|木马|后门|泄露)|做了什么)/;
const GRILL_TOPIC = /(?:梳理(?:任务)?需求|(?:拆解|拆分|分解|细化|澄清|理清|明确)(?:任务)?需求|推敲|追问|拷问|质疑|挑战|压力测试|盘问|不断提问|(?:提问|问问题).{0,16}(?:澄清|明确|理清|梳理)|(?:需求|方案|设计|计划).{0,16}(?:遗漏|盲点|缺漏|缺口|假设|依赖)|\b(?:grill|interrogate|challenge|stress.test|clarify.{0,16}requirements?|break down.{0,16}requirements?|(?:plan|proposal|design).{0,16}(?:gaps?|blind spots?|assumptions?|dependencies))\b)/i;
const GRILL_TARGET = /(?:需求|方案|设计|计划|想法|决策|任务|\b(?:requirements?|proposal|design|plan|idea|decision|assumptions?)\b)/i;
const GRILL_ACTION = /(?:拆解|拆分|分解|细化|澄清|理清|明确|推敲|提问|问问题|\b(?:clarify|break down)\b)/i;
const START_GRILL_ACTION = /^(?:先|再|现在|马上|立刻|直接|继续)?(?:拆解|拆分|分解|细化|澄清|理清|明确|推敲|提问|问问题|clarify\b|break down\b)/i;
const OFFICE_ACTION = /(?:制作|做|生成|创建|新建|写|撰写|读取|阅读|查看|看看|提取|总结|编辑|修改|调整|排版|美化|整理|检查|分析|统计|计算|转换|导出|更新|处理|填写|填充|添加|删除|合并|拆分|修复|翻译|\b(?:create|make|build|write|read|inspect|extract|summari[sz]e|edit|modify|format|style|organize|check|analy[sz]e|calculate|convert|export|update|process|fill|add|delete|merge|split|fix|translate)\b)/i;
const OFFICE_START = /^(?:(?:先|再|现在|马上|立刻|直接|继续)\s*)?(?:制作|做|生成|创建|新建|写|撰写|读取|阅读|查看|看看|提取|总结|编辑|修改|调整|排版|美化|整理|检查|分析|统计|计算|转换|导出|更新|处理|填写|填充|添加|删除|合并|拆分|修复|翻译|create\b|make\b|build\b|write\b|read\b|inspect\b|extract\b|summari[sz]e\b|edit\b|modify\b|format\b|analy[sz]e\b|convert\b|export\b|update\b|fill\b|merge\b)/i;
const OFFICE_TARGETS = {
  'office-docx': /(?:\b(?:docx|microsoft word|word\s+(?:docs?|documents?|files?|reports?))\b|Word文档|文字文档)/i,
  'office-pptx': /(?:\b(?:pptx?|powerpoint|slides?|slide deck|presentation(?!\s+(?:layer|tier|component)\b))\b|幻灯片|演示文稿)/i,
  'office-xlsx': /(?:\b(?:excel|xlsx|workbooks?|spreadsheets?)\b|电子表格|工作簿)/i,
};

// Named loading is registry-based, including future registered model skills.
// Candidate extraction does not load instructions or grant execution permissions.
function namedRequests(clause) {
  const names = [];
  const aliases = { 'grill-me': 'grilling',
    word: 'office-docx', docx: 'office-docx', excel: 'office-xlsx', xlsx: 'office-xlsx',
    ppt: 'office-pptx', pptx: 'office-pptx', powerpoint: 'office-pptx' };
  const patterns = [
    /(?:^|[\s(（])(?:(?:请|帮我|帮忙|麻烦|现在|然后|接着|再|先|直接|继续|我想|我要|please|can you|could you)\s*)*(?:使用|调用|加载|用|(?:use|load|invoke)\b\s+)(?:\s*(?:skill|技能)\s*[:：]?\s*)?\s*([a-z][a-z0-9]*(?:[-_][a-z0-9]+)*)(?![a-z0-9_-])/gi,
    /(?:^|[\s(（])[/\$]([a-z][a-z0-9]*(?:[-_][a-z0-9]+)*)(?![a-z0-9_-])/gi,
  ];
  for (const pattern of patterns) for (const match of clause.matchAll(pattern)) {
    const name = match[1].toLowerCase();
    if (name === 'word' && /\bword\s+(?:embeddings?|frequency|counts?|tokens?)\b/i.test(clause)) continue;
    if (name.length <= 64) names.push(aliases[name] ?? name);
  }
  return names;
}

function taskTextAndFileType(value) {
  const text = value.slice(0, MAX_TEXT_LENGTH);
  // This is the bot's existing sanitized upload receipt, not file contents.
  // A filename supplies only its final extension; its words cannot name skills.
  const receipt = /\n附件已保存到当前用户工作目录：\/user\/workspace\/uploads\/[a-f0-9-]{36}-([^/\r\n]+)\s*$/i.exec(text);
  return receipt
    ? { taskText: text.slice(0, receipt.index), extension: /\.([a-z0-9]{1,8})\s*$/i.exec(receipt[1])?.[1].toLowerCase() }
    : { taskText: text, extension: undefined };
}

// A small linear scanner removes quoted examples and fenced/quoted markdown.
// Backticks around a skill name are decoration, so inline code is retained.
function directText(value) {
  const input = value.slice(0, MAX_TEXT_LENGTH);
  let fence = '';
  const lines = [];
  for (const line of input.split(/\r?\n/)) {
    const marker = line.match(/^\s{0,3}(`{3,}|~{3,})/);
    if (marker) {
      if (!fence) fence = marker[1][0];
      else if (marker[1][0] === fence) fence = '';
      continue;
    }
    if (!fence && !/^\s*>/.test(line)) lines.push(line);
  }
  const joined = lines.join('\n');
  const ends = new Map([['“', '”'], ['「', '」'], ['『', '』'], ['‘', '’'], ['"', '"']]);
  let quote = '';
  let output = '';
  for (const char of joined) {
    if (quote) {
      if (char === quote || char === '\n') { quote = ''; output += ' '; }
    } else if (ends.has(char)) {
      quote = ends.get(char);
      output += ' ';
    } else {
      output += char === '`' ? ' ' : char;
    }
  }
  return output;
}

function isMeta(clause) {
  if (/^(?:如何|怎么|怎样|什么是|how (?:to|do|does)\b|what (?:is|are)\b)/i.test(clause)) return true;
  if (/(?:怎么用|如何用|怎么使用|如何使用|步骤是什么)/.test(clause)) return true;
  // A direct skill-use command may itself ask to explain a script, update an
  // artifact, or write an introduction; those verbs are not skill administration.
  if (/^(?:(?:请|帮我|帮忙|麻烦|现在|先|直接|继续|我想|我要|please|can you|could you)\s*)*(?:使用|调用|加载|用|(?:use|load|invoke)\b|[/\$][a-z][a-z0-9_-]*)/i.test(clause)
    && namedRequests(clause).length) return false;
  if (META.test(clause) && /(?:skill|技能|工具|rea|grill|reverse|office-)/i.test(clause)) return true;
  if (INSTALL.test(clause) && /(?:skill|技能|工具|rea|grill|reverse|office-)/i.test(clause)) return true;
  return false;
}

/**
 * Return canonical skill names for clear current task requests. This intentionally
 * does not attempt semantic understanding of arbitrary prose or indirect requests.
 * Input is capped; work and memory remain bounded and no external code is run.
 */
export function selectSkillRoutes(text) {
  if (typeof text !== 'string' || text.length === 0) return [];
  const { taskText, extension } = taskTextAndFileType(text);
  const clauses = directText(taskText).split(/[\n。！？!?；;，,]+/).map(s => s.trim()).filter(Boolean);
  const selected = new Set();
  const denied = new Set();
  for (const clause of clauses) {
    const negative = NEGATION.test(clause);
    const named = namedRequests(negative ? clause.replace(NEGATION, '使用 ') : clause);
    for (const route of ROUTES) {
      if (negative && ALIASES[route].test(clause)) denied.add(route);
    }
    if (negative) for (const name of named) denied.add(name);
    if (negative || isMeta(clause)) continue;
    for (const name of named) selected.add(name);
    if (/^grill me[.。]?$/i.test(clause)) selected.add('grilling');
    const task = TASK_VERB.test(clause) && (REQUEST.test(clause) || START_ACTION.test(clause));
    const analysisTask = REVERSE_ANALYSIS_ACTION.test(clause)
      && (REQUEST.test(clause) || START_REVERSE_ANALYSIS.test(clause));
    if ((task && REVERSE_TOPIC.test(clause) && REVERSE_TARGET.test(clause))
      || (analysisTask && (REVERSE_ANALYSIS_TARGET.test(clause) || /^(?:ps1|cmd|bat|vbs|js|mjs|cjs|py|sh|apk|exe|dll|elf)$/.test(extension ?? '')
        || (REVERSE_RISK.test(clause) && REVERSE_TARGET.test(clause))))
      || (REQUEST.test(clause) && REVERSE_ANALYSIS_TARGET.test(clause)
        && REVERSE_BEHAVIOR_QUESTION.test(clause))) selected.add('rea');
    const grillTask = task || (GRILL_ACTION.test(clause) && (REQUEST.test(clause) || START_GRILL_ACTION.test(clause)));
    if (grillTask && GRILL_TOPIC.test(clause) && GRILL_TARGET.test(clause)) selected.add('grilling');
    if (OFFICE_ACTION.test(clause) && (REQUEST.test(clause) || OFFICE_START.test(clause))) {
      for (const [name, target] of Object.entries(OFFICE_TARGETS)) {
        const wordProduct = name === 'office-docx' && /\bWord\b/.test(clause)
          && !/\bWord\s+(?:embeddings?|frequency|counts?|tokens?)\b/.test(clause);
        if (target.test(clause) || wordProduct || name === 'office-' + extension) selected.add(name);
      }
    }
  }
  return [...ROUTES.filter(route => selected.has(route)), ...[...selected].filter(route => !ROUTES.includes(route))]
    .filter(route => !denied.has(route));
}
