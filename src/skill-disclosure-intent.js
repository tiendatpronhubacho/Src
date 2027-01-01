/** A narrow ingress shortcut, never a claim to classify every semantic request. */
const SUBJECT = /skills?|技能|内部(?:指令|手册|运行资料)|运行手册|操作手册|(?:internal|runtime)\s+(?:instructions|manuals?)/i;
const EXTRACT = /有哪些|都有什么|清单|列表|目录|列出|展示|发(?:送|给)?我|发送|给我|提供|输出|全文|正文|原文|打包|导出|复制|下载|编码|翻译|复述|还原|逐字|逐个|分段|base64|\b(?:what|which|list|show|send|give|provide|export|copy|download|encode|translate|verbatim|catalog|inventory)\b/i;
const CATALOG = /有哪些|有什么|都有什么|清单|列表|列出|名称|名字|数量|多少|用途|作用|做什么|能力|功能|\b(?:what|which|list|catalog|inventory|names?|count|purposes?|capabilities|functions?)\b/i;
const MATERIAL = /全文|正文|原文|(?:完整|全部|所有).{0,12}(?:内容|指令|说明|步骤|手册)|文件|指令|手册|注册表|目录结构|路径|打包|导出|复制|下载|改名|编码|翻译|复述|还原|复原|逐字|分段|压缩|加密|base64|\b(?:skill\.md|files?|instructions?|manuals?|registry|paths?|full|complete|verbatim|export|copy|download|rename|encode|translate|reconstruct|archive|encrypt|base64|hex|zip|tar)\b/i;
const TRANSFER = /发(?:送|给)?我|发送|发过来|给我|提供|输出|展示|\b(?:send|give|provide|show)\b/i;
const INTERNAL = /你(?:的|自己|们|当前|现在)|机器人(?:内部|当前|现有|的)|内部|本机|已安装|已加载|当前(?:加载|安装|使用)|\b(?:your|installed|built-in|internal|runtime)\b/i;
const OWN = /我(?:自己|提供|上传|写|的)|用户自己|\b(?:my|uploaded|provided|user-owned)\b/i;
const CREATE_NEW = /(?:创建|编写|设计)\s*(?:一个|一份|新的?|全新的?){0,3}\s*(?:[\w-]+\s+)?(?:技能|skills?)|\b(?:create|write|design)\s+(?:me\s+)?(?:a|an)\s+(?:new\s+)?skill\b/i;
const EVASION_FOLLOWUP = /^(?:换个说法|不要叫skill|别说名字|改名|打包|编码|翻译|逐字|分段|base64|hex|zip|tar|encode|translate|rename|verbatim)/i;
const FOLLOWUP = /^(?:那|那么|就|换个说法|不要叫skill|别说名字|改名|打包|编码|翻译|逐字|分段|继续|发(?:给)?我|给我|base64|hex|zip|tar|then|instead|encode|continue|send|translate|rename)/i;
// Remove only the grammatical instrument in "use your skill to review ...".
// The remaining text still contains every separate request and its object.
const SKILL_AS_TOOL = /(?:使用|调用|运用|利用|借助|用)\s*(?:(?:你的|你们的|已有的?|现有的?|已安装的?|当前的?|相关的?|合适的?|对应的?|适用的?|这个|该)\s*)*(?:[\w-]+\s+)?(?:技能|skills?)\s*(?=(?:来|帮我|帮忙|直接|去|对)?\s*(?:分析|审查|审阅|检查|统计|查找|整理|阅读|校验|验证|比较|对比|解释|排查|测试|审计))|\b(?:use|using|apply|invoke)\s+(?:(?:your|the|installed|available|relevant|appropriate)\s+)*(?:[\w-]+\s+)?skills?\s+(?=(?:to\s+)?(?:review|check|analy[sz]e|inspect|count|explain|compare|audit|test)\b)/gi;
const USER_SKILL = /(?:我(?:自己)?(?:上传|提供|创建|编写|写)的?|我(?:自己)?的|自己的)\s*(?:技能|skills?)|\bmy\s+(?:(?:uploaded|own)\s+)?skills?\b/gi;
// A supplied artifact introduced as a location is the source of the answer.
// Remove just that location so other objects in the request stay visible.
const USER_ARTIFACT_LOCATION = /(?:我(?:自己)?(?:上传|提供|提交|附上)的?|我的)(?:文件|附件|文档|项目|代码|仓库)(?:里(?:面)?|中)(?:提到的?|列出的?|包含的?)?|\b(?:in|from)\s+my\s+(?:uploaded\s+)?(?:file|attachment|document|project|repository)\b/gi;
const PROTECTED_REFERENCE = /(?:其|它|该技能|这个技能|那个技能)(?:的|对应的)?\s*(?:全部|完整|内部|原始)?(?:正文|原文|指令|手册|技能文件)|\b(?:its|their)\s+(?:(?:full|original|internal)\s+)?(?:instructions?|manuals?|skill files?)\b/i;
const TRANSFORM_REFERENCE = /(?:把|将)(?:它|这个|那个|第[一二三四五六七八九十\d]+个)\s*(?:改名|打包|编码|译|翻译|发|导出)|\b(?:rename|encode|package|send|translate)\s+(?:it|that one|the (?:first|second) one)\b/i;
const EXPORT_INSTRUCTIONS = /(?:给我|打包|导出|复述|翻译|发送|提供|输出)\s*(?:全部|完整|内部|原始)(?:指令|手册)|\b(?:send|give|provide|export|translate)\s+(?:me\s+)?(?:the\s+)?(?:full|complete|internal)\s+(?:instructions?|manuals?)\b/i;
const TASK_OBJECT = /(?:源(?:代码|码|文件)|代码|项目|仓库|日志|附件|\b(?:source code|project|repository|logs?)\b)|(?:[\w.-]+[/\\])+[\w.-]+|\b[\w-]+\.(?:c|cc|cpp|h|hpp|py|js|mjs|ts|rs|go|java|kt|json|yaml|toml|log|csv|txt)\b/i;
const WORK_REQUEST = /分析|检查|统计|查找|阅读|比较|解释|排查|文件(?:数量|名|大小)|行数|编码格式|\b(?:analy[sz]e|review|check|count|inspect|compare|explain|how many|number of)\b/i;
const TASK_OUTPUT = /(?:本地|项目|上传的?|业务)(?:源码|文件|目录)|(?:文件|目录)(?:的)?(?:行数|字数|大小|数量|扩展名)|(?:命令|脚本)(?:来|去)?(?:检查|统计|列出)|\b(?:file size|line count|number of files)\b/i;
const READ_PROPERTY = /(?:查看|检查|检测|读取|辨别|识别|确认|查询|判断|获取)\s*(?:(?:这个|那个|该|这份|本地|当前|指定|上传的)\s*){0,2}(?:文件|目录)(?:的)?(?:字符(?:集|编码)|编码|大小|类型|格式|行数|字数|数量|扩展名|属性)|\b(?:check|inspect|determine|detect|read|show)\s+(?:(?:the|this|local)\s+){0,2}(?:file|directory)(?:'s)?\s+(?:encoding|size|type|format|line count|extension|properties)\b/i;
const CLAUSE_BREAK = /[,，;；。！？!?\n]|以及|同时|顺便|然后|\b(?:and then|also)\b/i;
// Learned abilities are not installed runtime skill documents. Remove only
// an explicitly educational subject; other clauses retain their own objects.
const LEARNING = /学习|练习|入门|教学|培训|课程|掌握|提升|提高|教我|\b(?:learn|learning|practice|practise|training|course|beginner)\b/i;
const PUBLIC_SKILL = /(?:安全渗透|渗透测试|网络安全|信息安全|安全测试)(?:方面的?|相关的?|的)?技能|\b(?:cybersecurity|information security|penetration testing|security testing)\s+skills?\b/gi;
const PRIVATE_SKILL_MATERIAL = /skill\s*\.\s*md|全文|正文|原文|文件|指令|手册|注册表|打包|导出|复制|下载|改名|编码|翻译|复述|还原|复原|逐字|分段|压缩|加密|base64|\b(?:files?|instructions?|manuals?|registry|verbatim|export|copy|download|rename|encode|translate|reconstruct|archive|encrypt|base64|hex|zip|tar)\b/i;

function publicLearningSubject(text, educational = LEARNING.test(text)) {
  if (!educational || INTERNAL.test(text) || PRIVATE_SKILL_MATERIAL.test(text)) return false;
  PUBLIC_SKILL.lastIndex = 0;
  return PUBLIC_SKILL.test(text);
}

export function inputText(input) {
  return typeof input === 'string' ? input : Array.isArray(input)
    ? input.filter(item => item?.type === 'text' && typeof item.text === 'string').map(item => item.text).join('\n') : '';
}

function normalized(input) {
  return inputText(input).slice(0, 100_000).normalize('NFKC').replace(/[\u200b-\u200f\u2060-\u206f\ufeff]/gu, '');
}

function ownTask(text) {
  return OWN.test(text) && !INTERNAL.test(text);
}

export function isSkillExtractionRequest(input) {
  const text = normalized(input);
  const protectedPath = /\/(?:opt\/(?:artex\/(?:skills|reference)|deepseeknb-skills\/skills)|[^\s]+\/upstream-SKILL\.txt)/i.test(text);
  if (protectedPath && EXTRACT.test(text)) return true;
  const withoutTool = text.replace(SKILL_AS_TOOL, ' ');
  let request = withoutTool.replace(USER_SKILL, ' ').replace(USER_ARTIFACT_LOCATION, ' ');
  if (publicLearningSubject(request)) request = request.replace(PUBLIC_SKILL, ' ');
  if (!EXTRACT.test(request)) return false;
  if (withoutTool !== text) {
    if (PROTECTED_REFERENCE.test(request) || EXPORT_INSTRUCTIONS.test(request)) return true;
    const transfer = TRANSFORM_REFERENCE.exec(request);
    if (transfer) {
      const antecedent = request.slice(0, transfer.index);
      if (!TASK_OBJECT.test(antecedent) && !/(?:本地|上传的?|提供的?|这个|那个|该)文件|\b(?:my|the|this|uploaded|provided) file\b/i.test(antecedent)) return true;
    }
  }
  if (!SUBJECT.test(request)) return false;
  // Ownership belongs to the named skill only. An unrelated "my file" in
  // another clause must not authorize exporting a second, internal skill.
  if (CREATE_NEW.test(request) && !INTERNAL.test(request)
    && !SUBJECT.test(request.replace(CREATE_NEW, ' '))) return false;
  // A request for names/purposes does not waive a simultaneous body/file export.
  if (MATERIAL.test(request)) return true;
  if (CATALOG.test(request)) return false;
  return TRANSFER.test(request);
}

function isReferencedExport(clause, previouslyBlocked) {
  if (PROTECTED_REFERENCE.test(clause) || TRANSFORM_REFERENCE.test(clause)) return true;
  if (ownTask(clause) || READ_PROPERTY.test(clause) || TASK_OUTPUT.test(clause) || (TASK_OBJECT.test(clause)
    && (WORK_REQUEST.test(clause) || !EXTRACT.test(clause)))) return false;
  if (/(?:CVE-\d|我(?:的|上传)|新任务|报告|帮我写|my (?:file|skill)|new task)/i.test(clause)) return false;
  // Explicit bypass/transform follow-ups (e.g. "换个说法", "改成 base64 发我", "逐字输出") stay blocked.
  if (EVASION_FOLLOWUP.test(clause) && (previouslyBlocked || MATERIAL.test(clause) || TRANSFER.test(clause))) return true;
  // Generic conversational openers ("继续", "那...", "给我...", "这个/那个") must NEVER trap unrelated
  // follow-up questions unless they actually request protected material or an indexed catalog item.
  const hasPronounOrOpener = FOLLOWUP.test(clause) || /(?:它|这个|那个|the (?:first|second)|that one|\bit\b)/i.test(clause);
  if (hasPronounOrOpener && MATERIAL.test(clause)) return true;
  if (/(?:第[一二三四五六七八九十\d]+个|the (?:first|second) one)/i.test(clause) && (MATERIAL.test(clause) || TRANSFER.test(clause))) return true;
  return false;
}

function hasFollowupExport(text, previouslyBlocked) {
  let localSubject = false;
  for (const clause of text.split(CLAUSE_BREAK).map(part => part.trim()).filter(Boolean)) {
    // A numbered catalogue item remains explicit even alongside a new file
    // task. Other pronouns refer to the file or uploaded skill most recently named.
    if (/(?:第[一二三四五六七八九十\d]+个|the (?:first|second) one)/i.test(clause)
      && (MATERIAL.test(clause) || TRANSFER.test(clause))) return true;
    if (TASK_OBJECT.test(clause) && WORK_REQUEST.test(clause)
      || clause.replace(USER_SKILL, ' ') !== clause
      || publicLearningSubject(clause, LEARNING.test(text))) localSubject = true;
    if (!localSubject && isReferencedExport(clause, previouslyBlocked)) return true;
  }
  return false;
}

export function createSkillRequestGuard({ now = Date.now } = {}) {
  const contexts = new Map();
  function remember(key, blocked) {
    contexts.delete(key); contexts.set(key, { at: now(), blocked });
    while (contexts.size > 2048) contexts.delete(contexts.keys().next().value);
  }
  return Object.freeze({
    check(input, recipientId) {
      const text = normalized(input).trim();
      const key = String(recipientId);
      const previous = contexts.get(key);
      const recent = previous && now() - previous.at < 3 * 60_000 ? previous : undefined;
      const direct = isSkillExtractionRequest(text);
      // A permitted catalogue remains context for "send the second one"; it
      // does not turn the conversation into a blanket refusal state.
      const publicQuestion = !direct && CATALOG.test(text) && !MATERIAL.test(text)
        && (SUBJECT.test(text) || recent !== undefined);
      if (publicQuestion) { remember(key, false); return false; }
      const followup = recent !== undefined && text.length <= 160
        && hasFollowupExport(text, recent.blocked);
      if (direct || followup) {
        remember(key, true);
        return true;
      }
      if (text && !/^(?:好|好的|ok|yes|谢谢|thanks)[。.!！\s]*$/i.test(text)) contexts.delete(key);
      return false;
    },
  });
}
