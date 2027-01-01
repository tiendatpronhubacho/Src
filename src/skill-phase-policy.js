/**
 * Bounded local skill discovery and action phases. Inputs must be current direct
 * user text or a model-authored action description, and a trusted skill snapshot.
 * The caller owns scope/provenance, loader visibility, authorization and phase
 * deduplication. Descriptions select candidates; they never execute instructions.
 * No skill bodies, tool results, commands or arbitrary file paths are inspected.
 */
const MAX_TEXT = 32_768;
const MAX_SKILLS = 2048;
const MAX_DESCRIPTION = 2400;
const MAX_CLAUSES = 64;
const NAME = /^[a-z][a-z0-9]*(?:[-_][a-z0-9]+)*$/;
const NEGATIVE = /(?:不要|别用|别再|不许|禁止|无需|不用|不需要|停止|不想|\b(?:do not|don't|never|without|stop using|avoid(?: using)?)\b)/i;
const REQUEST_ACTION = /(?:帮我|帮忙|请|麻烦|给我|替我|你来|继续|我要|我想|需要|制作|创建|生成|读取|查看|搜索|检索|抓取|获取|下载|提取|研究|分析|诊断|排查|检查|审计|测试|扫描|修复|修改|编辑|写|导出|绘制|翻译|总结|整理|规划|设计|部署|安装|迁移|\b(?:please|help me|can you|could you|i want|i need|continue|create|make|build|generate|read|inspect|search|find|fetch|retrieve|download|extract|research|analy[sz]e|diagnose|investigate|check|audit|test|scan|fix|modify|edit|write|export|draw|translate|summari[sz]e|organize|plan|design|deploy|install|migrate)\b)/i;
const EN_STOP = new Set(('a an the and or of for to in on at by as from with into through using use used when whenever should must can could would may might be is are was were been being it its this that these those you your user users request requests task tasks work working skill skills tool tools help support provide provides including include includes need needs want wants primarily specifically relevant related appropriate any all other also such only always directly explicit called calls call perform performing handle handles handling about not do does done has have had then than more most based enables enable allows allow instructions description please manage manages files file contents content current existing new general common capability capabilities example examples best comprehensive complete usecase'.split(' ')));
const ACTION_STOP = new Set(('create make build generate read inspect search find fetch retrieve download extract research analyze analyse diagnose investigate check audit test scan fix modify edit write export draw translate summarize summarise organize plan design deploy install migrate run execute update process convert implement review get set'.split(' ')));
const ZH_STOP = /(?:当用户|用户请求|用户需要|用户要求|使用此技能|使用该技能|此技能|该技能|技能用于|适用于|使用场景|包括|以及|或者|并且|进行|通过|相关|内容|文件|帮助|处理|工具|技能|需要|可以|能够|必须|应该|请求|任务|生成|制作|创建|读取|查看|搜索|检索|获取|下载|提取|研究|分析|诊断|排查|检查|审计|测试|扫描|修复|修改|编辑|导出|绘制|翻译|总结|整理|规划|设计|部署|安装|迁移)/g;

function isName(value) { return typeof value === 'string' && value.length <= 64 && NAME.test(value); }

// Inline decoration around a bare skill name is safe. Code, URLs, command lines
// and paths provide neither named invocations nor descriptive topic evidence.
function directText(value) {
  if (typeof value !== 'string') return '';
  let fence = '';
  const lines = [];
  for (const line of value.slice(0, MAX_TEXT).split(/\r?\n/)) {
    const marker = /^\s{0,3}(`{3,}|~{3,})/.exec(line);
    if (marker) { fence = !fence ? marker[1][0] : marker[1][0] === fence ? '' : fence; continue; }
    if (fence || /^\s*>/.test(line) || /^\s*(?:command|cmd|shell|stdout|stderr|命令|工具返回|工具结果)\s*[:：]/i.test(line)) continue;
    lines.push(line);
  }
  return lines.join('\n')
    .replace(/`([^`\n]*)`/g, (_, body) => NAME.test(body) ? ' ' + body + ' ' : ' ')
    .replace(/[“「『]([^”」』\n]*)[”」』]|"[^"\n]*"|(?:^|[\s:：(（])'[^'\n]*'(?=\s|$|[.,;!?，。；！？])/g, ' ')
    .replace(/https?:\/\/[^\s<>]+/gi, ' ')
    .replace(/(?:[a-z]:[\\/]|\.{1,2}[\\/]|~[\\/])[^\s<>]+/gi, ' ')
    .replace(/(?:^|\s)(\/[^\s<>]+)/g, (full, path, offset, input) => {
      // /registered-skill is a command only at a direct clause start; /a/b,
      // extensions and paths used as command arguments are always discarded.
      const before = input.slice(0, offset).split(/[\n。！？!?；;，,]/).at(-1).trim();
      return !before && /^\/[a-z][a-z0-9]*(?:[-_][a-z0-9]+)*$/i.test(path) ? ' ' + path : ' ';
    })
    .replace(/\b(?:[a-z0-9_.-]+[\\/])+[a-z0-9_.-]+/gi, ' ');
}

function clausesOf(value) { return directText(value).split(/[\n。！？!?；;，,]+/).map(value => value.trim()).filter(Boolean); }

function taskAndReceipt(value) {
  const text = value.slice(0, MAX_TEXT);
  const receipt = /\n附件已保存到当前用户工作目录：\/user\/workspace\/uploads\/[a-f0-9-]{36}-[^/\r\n]+\.([a-z0-9]{1,8})\s*$/i.exec(text);
  // The established bot receipt supplies a final file type only. Its arbitrary
  // filename never supplies a skill name or extra natural-language instructions.
  return receipt ? { text: text.slice(0, receipt.index), receipt: '\n附件已保存到当前用户工作目录：/user/workspace/uploads/00000000-0000-0000-0000-000000000000-attachment.' + receipt[1].toLowerCase() }
    : { text, receipt: '' };
}

function mentionsName(clause, name) {
  return new RegExp('(?<![a-z0-9_-])' + name + '(?![a-z0-9_-])', 'i').test(clause);
}

function namedRequests(clause) {
  const names = [];
  for (const regex of [
    /(?:^|[\s(（])(?:(?:请|帮我|帮忙|麻烦|现在|先|直接|继续|我想|我要|please|can you|could you)\s*)*(?:使用|调用|加载|用|(?:use|load|invoke)\b\s+)(?:\s*(?:skill|技能)\s*[:：]?\s*)?\s*([a-z][a-z0-9]*(?:[-_][a-z0-9]+)*)(?![a-z0-9_-])/gi,
    /(?:^|[\s(（])[/\$]([a-z][a-z0-9]*(?:[-_][a-z0-9]+)*)(?![a-z0-9_-])/gi,
  ]) for (const match of clause.matchAll(regex)) if (isName(match[1].toLowerCase())) names.push(match[1].toLowerCase());
  return names;
}

/** Cheap gate before registry discovery; it never consults skills or files. */
export function isSkillTaskText(text) {
  return clausesOf(text).some(clause => !NEGATIVE.test(clause)
    && (REQUEST_ACTION.test(clause) || namedRequests(clause).length > 0));
}

function isMeta(clause, skills) {
  if (/(?:怎么用|如何用|怎么使用|如何使用|步骤是什么|\bhow (?:to|do i|can i) (?:use|install|invoke|load)\b)/i.test(clause)) return true;
  if (namedRequests(clause).length && !/^(?:为什么|怎么|如何|why\b|how\b)/i.test(clause)) return false;
  const referencesSkill = /(?:\bskills?\b|技能)/i.test(clause) || skills.some(skill => mentionsName(clause, skill.name));
  return referencesSkill && /(?:介绍|解释|是什么|什么能力|哪些能力|能做什么|没调用|没有调用|不会调用|忘[了记]|安装|卸载|升级|配置|禁用|启用|\b(?:explain|describe|introduce|documentation|capabilities|forgot|forget|install|uninstall|upgrade|configure|enable|disable)\b|\bwhy\b)/i.test(clause);
}

function stem(word) {
  if (word.length > 5 && /ies$/.test(word)) return word.slice(0, -3) + 'y';
  if (word.length > 6 && /ing$/.test(word)) return word.slice(0, -3).replace(/(.)\1$/, '$1');
  if (word.length > 5 && /ed$/.test(word)) return word.slice(0, -2);
  if (word.length > 4 && /s$/.test(word) && !/ss$/.test(word)) return word.slice(0, -1);
  return word;
}

function featuresOf(skill) {
  const description = typeof skill.description === 'string' ? skill.description.slice(0, MAX_DESCRIPTION) : '';
  // Name words are supplemental descriptive metadata, never a pathname hint.
  const source = (description + ' ' + skill.name.replace(/[-_]/g, ' ')).toLowerCase();
  const features = new Map();
  for (const match of source.matchAll(/[a-z][a-z0-9]{2,}/g)) {
    const token = stem(match[0]);
    if (!EN_STOP.has(token) && !ACTION_STOP.has(token)) features.set('en:' + token, { key: 'en:' + token, token, language: 'en' });
  }
  for (const match of source.replace(ZH_STOP, ' ').matchAll(/[\u3400-\u9fff]{2,}/g)) {
    const run = match[0];
    for (let length = 2; length <= Math.min(4, run.length); length++) {
      for (let index = 0; index + length <= run.length; index++) {
        const token = run.slice(index, index + length);
        features.set('zh:' + token, { key: 'zh:' + token, token, language: 'zh' });
      }
    }
  }
  return [...features.values()].slice(0, 512);
}

function evidenceFor({ clause, english }, features, frequency, skillCount) {
  const spans = [];
  const distinctEnglish = new Set();
  for (const feature of features) {
    if (skillCount >= 4 && (frequency.get(feature.key) ?? 0) >= Math.max(3, Math.ceil(skillCount * 0.5))) continue;
    if (feature.language === 'en') {
      for (const match of english.get(feature.token) ?? []) {
        spans.push({ start: match.index, end: match.index + match[0].length, zh: false });
        distinctEnglish.add(feature.token);
      }
    } else {
      const position = clause.indexOf(feature.token);
      if (position >= 0) spans.push({ start: position, end: position + feature.token.length, zh: true });
    }
  }
  // Overlapping Chinese ngrams count once. A four-character exact topic is
  // sufficiently specific; otherwise require two distinct descriptive topics.
  spans.sort((a, b) => a.start - b.start || b.end - a.end);
  const groups = [];
  for (const span of spans) {
    const previous = groups.at(-1);
    if (previous && span.start < previous.end) {
      previous.end = Math.max(previous.end, span.end);
      previous.longChinese ||= span.zh && span.end - span.start >= 4;
    } else groups.push({ ...span, longChinese: span.zh && span.end - span.start >= 4 });
  }
  if (groups.length < 2 && !groups.some(group => group.longChinese)) return 0;
  // Repeating one ordinary word does not become stronger evidence.
  if (!groups.some(group => group.zh) && distinctEnglish.size < 2) return 0;
  return groups.length + groups.filter(group => group.longChinese).length * 2;
}

/**
 * Find high-confidence candidates among all registered model-invocable skills.
 * Pass the existing selectSkillRoutes as legacyRoutes to retain its reviewed
 * multilingual family shortcuts. Every returned name must be in snapshot.
 * Unmatched wording stays with normal model skill discovery (no semantic API).
 */
export function selectRegisteredSkillRoutes(text, snapshot, { isModelInvocable, legacyRoutes, limit = 8 } = {}) {
  const rows = Array.isArray(snapshot) ? snapshot : snapshot?.complete === false ? [] : snapshot?.skills;
  if (!Array.isArray(rows) || typeof text !== 'string') return [];
  const skills = rows.slice(0, MAX_SKILLS).filter(skill => skill && isName(skill.name)
    && (isModelInvocable ? isModelInvocable(skill) : skill.modelInvocable !== false && skill.disableModelInvocation !== true));
  const task = taskAndReceipt(text);
  const clauses = clausesOf(task.text);
  // Very large pasted prose is left to normal model discovery, avoiding both
  // excessive matching work and decisions based on a truncated negation scope.
  if (clauses.length > MAX_CLAUSES) return [];
  const allowed = new Set(skills.map(skill => skill.name));
  const denied = new Set();
  const direct = new Set();
  const positive = [];
  const legacyText = [];
  for (const clause of clauses) {
    if (NEGATIVE.test(clause)) {
      for (const skill of skills) if (mentionsName(clause, skill.name)) denied.add(skill.name);
      // Let the existing policy resolve its aliases when collecting exclusions.
      if (typeof legacyRoutes === 'function') {
        const names = legacyRoutes(clause.replace(NEGATIVE, ' '));
        for (const name of Array.isArray(names) ? names : []) if (allowed.has(name)) denied.add(name);
      }
      legacyText.push(clause);
      continue;
    }
    if (isMeta(clause, skills) || /(?:执行命令|运行命令|\b(?:run|execute) (?:the )?(?:command|shell)\b)/i.test(clause)
      || /^(?:(?:run|execute|运行|执行)\s+)?(?:python\d*|node|bash|sh|powershell|pwsh|cmd|curl|wget|ssh|git|npm|npx|pip|docker|kubectl|cat|rg|grep|ls)\s+/i.test(clause)) continue;
    positive.push(clause);
    legacyText.push(clause);
    for (const name of namedRequests(clause)) if (allowed.has(name)) direct.add(name);
  }
  const legacy = typeof legacyRoutes === 'function' ? legacyRoutes(legacyText.join('\n') + task.receipt) : [];
  for (const name of Array.isArray(legacy) ? legacy : []) if (allowed.has(name)) direct.add(name);
  const indexed = skills.map(skill => ({ skill, features: featuresOf(skill) }));
  const frequency = new Map();
  for (const { features } of indexed) for (const { key } of features) frequency.set(key, (frequency.get(key) ?? 0) + 1);
  const intents = positive.filter(clause => REQUEST_ACTION.test(clause)).map(clause => {
    const english = new Map();
    for (const match of clause.toLowerCase().matchAll(/[a-z][a-z0-9]{2,}/g)) {
      const key = stem(match[0]);
      if (!english.has(key)) english.set(key, []);
      english.get(key).push(match);
    }
    return { clause, english };
  });
  const ranked = indexed.map(({ skill, features }, order) => ({ name: skill.name, order,
    score: Math.max(0, ...intents.map(intent => evidenceFor(intent, features, frequency, skills.length))) }))
    .filter(value => value.score > 0).sort((a, b) => b.score - a.score || a.order - b.order);
  const maximum = Number.isSafeInteger(limit) ? Math.min(16, Math.max(0, limit)) : 8;
  return [...new Set([...direct, ...ranked.map(value => value.name)])].filter(name => !denied.has(name)).slice(0, maximum);
}

const PHASES = Object.freeze({
  prepare: Object.freeze({ key: 'prepare', label: '准备与规划' }),
  acquire: Object.freeze({ key: 'acquire', label: '收集与读取' }),
  analyze: Object.freeze({ key: 'analyze', label: '分析与定位' }),
  implement: Object.freeze({ key: 'implement', label: '修改与实现' }),
  verify: Object.freeze({ key: 'verify', label: '验证与测试' }),
  deliver: Object.freeze({ key: 'deliver', label: '整理与交付' }),
});
const PHASE_PATTERNS = [
  ['prepare', /(?:规划|计划|制定方案|准备环境|初始化环境|\b(?:plan|prepare|initialize|initialise|outline)\b)/i],
  ['acquire', /(?:读取|阅读|查看|列出|列举|收集|获取|抓取|检索|搜索|下载|拉取|克隆|提取|\b(?:read|list|collect|fetch|retrieve|search|download|clone|extract|browse|open)\b)/i],
  ['analyze', /(?:分析|定位|诊断|排查|审计|研究|比较|对比|审查|调查|\b(?:analy[sz]e|diagnose|investigate|audit|research|compare|review|inspect|trace)\b)/i],
  ['implement', /(?:修改|编辑|写入|添加|删除|实现|修复|应用补丁|更新|创建|安装|迁移|重构|\b(?:edit|modify|write|add|delete|remove|implement|fix|patch|update|create|build|install|migrate|refactor)\b)/i],
  ['verify', /(?:验证|校验|运行测试|执行测试|回归测试|测试|检查语法|语法检查|检查健康|健康检查|\b(?:verify|validate|test|assert|lint)\b|\b(?:run|execute)\b.{0,32}\b(?:tests?|checks?|suite)\b|\bcheck (?:syntax|health|results?)\b)/i],
  ['deliver', /(?:交付|导出|汇总|总结|提交报告|生成报告|打包结果|\b(?:deliver|export|summari[sz]e|hand ?off|publish|package results|create (?:the )?(?:final )?report)\b)/i],
];
const TOOL_PHASE = new Map([
  ...['rea_analyze','rea_tool_call'].map(name => [name, 'analyze']),
  ...['rea_tools'].map(name => [name, 'acquire']),
  ...['read', 'read_file', 'readfile', 'get_file', 'getfile', 'list', 'list_files', 'list_directory', 'glob', 'grep', 'search', 'fetch', 'download', 'get_state', 'snapshot', 'open', 'goto'].map(name => [name, 'acquire']),
  ...['edit', 'edit_file', 'editfile', 'write', 'write_file', 'writefile', 'apply_patch', 'patch', 'replace', 'replace_in_file', 'create_file'].map(name => [name, 'implement']),
  ...['test', 'run_tests', 'verify', 'validate', 'lint'].map(name => [name, 'verify']),
  ...['export', 'publish', 'deliver'].map(name => [name, 'deliver']),
]);

function argumentsOf(value) {
  if (typeof value === 'string') {
    if (value.length > 131_072) return {};
    try { value = JSON.parse(value); } catch { return {}; }
  }
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

/** Same phase yields the same key across commands and skills; caller dedupes. */
export function phaseForExecution(execution) {
  if (!execution || typeof execution.name !== 'string') return undefined;
  const name = execution.name.toLowerCase().split(/\.|__|\//).at(-1);
  if (name === 'skill') return undefined;
  const args = argumentsOf(execution.arguments);
  const description = typeof args.description === 'string' ? args.description.slice(0, MAX_DESCRIPTION) : '';
  const clauses = clausesOf(description).filter(clause => !NEGATIVE.test(clause));
  const intent = clauses.join('\n');
  const matches = PHASE_PATTERNS.map(([key, pattern], order) => ({ key, order, match: pattern.exec(intent) })).filter(value => value.match)
    .sort((a, b) => a.match.index - b.match.index || b.match[0].length - a.match[0].length || a.order - b.order);
  if (matches.length) return PHASES[matches[0].key];
  return PHASES[TOOL_PHASE.get(name)];
}
