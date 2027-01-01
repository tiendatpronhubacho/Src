/** Explicit prose goals only. This module neither runs tools nor retries models. */
export const LONGFORM_MAX_UNITS = 1_000_000;
export const LONGFORM_MAX_CHAPTERS = 256;

const NUMBER = String.raw`(?:\d+(?:\.\d+)?(?:万|千)?|[零〇一二两三四五六七八九十百千万]+)`;
const UNIT = String.raw`(?:个?汉字|字|words?)`;
const DIGITS = { 零: 0, 〇: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };

function numberValue(raw) {
  if (/^\d/.test(raw)) {
    const scale = raw.endsWith("万") ? 10_000 : raw.endsWith("千") ? 1_000 : 1;
    const value = Number(raw.replace(/[万千]$/, "")) * scale;
    return Number.isSafeInteger(value) && value > 0 ? value : null;
  }
  let total = 0, section = 0, digit = 0;
  for (const char of raw) {
    if (char in DIGITS) { digit = DIGITS[char]; continue; }
    if (char === "万") { total += (section + digit || 1) * 10_000; section = 0; digit = 0; continue; }
    const scale = { 十: 10, 百: 100, 千: 1_000 }[char];
    if (!scale) return null;
    section += (digit || 1) * scale;
    digit = 0;
  }
  const value = total + section + digit;
  return Number.isSafeInteger(value) && value > 0 ? value : null;
}

function removeOpaqueBlocks(input) {
  return input.replace(/```[^\n]*\n?[\s\S]*?(?:```|$)/g, "\n")
    .replace(/~~~[^\n]*\n?[\s\S]*?(?:~~~|$)/g, "\n")
    .replace(/<(tool(?:_output|_result)?|attachment|document|file|code|example|quoted_text|untrusted_text|system|assistant|think|thinking|reasoning)\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)/gi, "\n")
    .replace(/`[^`\n]*`/g, " ");
}

function currentInstruction(input) {
  return removeOpaqueBlocks(input)
    .replace(/^[ \t]*>.*$/gm, "")
    .replace(/“[^”]*”|「[^」]*」|『[^』]*』|"[^"\n]*"|(?<!\w)'[^'\n]*'(?!\w)/g, " ")
    .replace(/(?:例如|比如|举例|示例|例子|假设用户|工具输出|工具结果|附件内容|文件内容|引用内容|历史消息|用户原文|上文原文|下面这段|以下这段|下列消息|别人说|他说|她说)\s*[:：]?[\s\S]*?(?=\n\s*\n|$)/g, "")
    .trim();
}

/**
 * Read the CURRENT user's plain text only, never a transcript or tool result.
 * Unknown/ambiguous grammar is deliberately left to ordinary generation.
 */
export function parseLongformGoal(input) {
  if (typeof input !== "string" || !input.trim() || input.length > 100_000) return null;
  const text = currentInstruction(input).replace(/(?:不要|不用|无需|不需要|不必|别|而非|不是)\s*(?:写|提供|生成|列出|只给|仅给|给我)?\s*(?:提纲|大纲|目录)(?:\s*[、和及与或]\s*(?:提纲|大纲|目录))*/g, " ");
  if (!/(?:写(?:一|个|篇|部|本|出|作|成|小说|故事|文章|报告|方案|论文|散文|传记|介绍|说明|正文|章节|至少|不少于|不低于|约|共|总计|\s|\d|[零一二两三四五六七八九十百千万])|撰写|创作|续写|扩写|编写|write\b|compose\b)/i.test(text)
    && !new RegExp(`(?:用|以)\\s*${NUMBER}\\s*${UNIT}.{0,10}(?:解释|说明|介绍|讲述|描述)`, "i").test(text)) return null;
  if (/(?:不要|不用|无需|不必|别)\s*(?:再|给我|帮我)?\s*(?:写|创作|撰写|扩写|续写)|(?:怎么|如何|能否|是否|可否|能不能).{0,12}(?:写|创作|撰写)|(?:只|仅)(?:要|需|用|写|提供|列出|生成|给我|想要|需要).{0,8}(?:提纲|大纲|目录|摘要)|(?:写|列|生成|提供).{0,8}(?:提纲|大纲|目录)/.test(text)) return null;
  if (/(?:提纲|大纲|目录)/.test(text)) return null;
  if (/(?:代码|脚本|程序|函数|SQL|接口|命令|配置文件|正则表达式|下载|执行|运行|抓取|检索|统计|计数|翻译|分析已有|检查已有|保存到|存到|写入|导出|生成文件|文件格式|PDF|DOCX|发送到|发布到|上传|先问|先询问|先确认)/i.test(text)) return null;
  // A whole-book target must never drive a first-chapter-only request.
  if (/(?:只|仅|先)(?:要|需|用|写|创作|撰写|生成|完成|给我|提供|输出|接着|继续|把|将|请)?\s*(?:写|完成|生成|输出|提供)?\s*(?:第?\s*[\d零一二两三四五六七八九十百千万]+\s*章|一章|第一部分)|(?:其余|其他|后面|剩下).{0,6}(?:不写|以后|下次)/.test(text)) return null;
  if (/(?:不超过|不要超过|最多|至多|(?<!不)少于|小于|以内|以下|不足|不满|上限|限于|不需要达到)/.test(text)) return null;
  // Approximate lengths have no agreed tolerance; never invent a hard minimum.
  if (new RegExp(`(?:大约|约|大概|差不多)\\s*${NUMBER}\\s*${UNIT}|${NUMBER}\\s*${UNIT}\\s*(?:左右|上下)`, "i").test(text)) return null;

  const chapters = [...text.matchAll(new RegExp(`(${NUMBER})\\s*章`, "g"))];
  const perMatch = text.match(new RegExp(`每(?:一)?章\\s*(?:至少|不少于|不低于|约|大约|为|写|要|需|需要|达到)?\\s*(${NUMBER})\\s*${UNIT}`, "i"));
  const totalChapters = chapters.find((match) => !/第\s*$/.test(text.slice(0, match.index)));
  let targetChapters = totalChapters ? numberValue(totalChapters[1]) : 0;
  let perChapterUnits = perMatch ? numberValue(perMatch[1]) : 0;
  if (targetChapters === null || perChapterUnits === null || targetChapters > LONGFORM_MAX_CHAPTERS) return null;
  if (perChapterUnits && !targetChapters) return null;

  const range = text.match(new RegExp(`(${NUMBER})\\s*(?:${UNIT})?\\s*(?:[~～—–-]|到|至)\\s*(${NUMBER})\\s*${UNIT}`, "i"));
  let targetUnits = 0, maxUnits;
  if (range) {
    targetUnits = numberValue(range[1]);
    maxUnits = numberValue(range[2]);
    if (!targetUnits || !maxUnits || maxUnits < targetUnits) return null;
  } else {
    const amounts = [...text.matchAll(new RegExp(`(${NUMBER})\\s*${UNIT}`, "gi"))]
      .filter((match) => !perMatch || match.index < perMatch.index || match.index >= perMatch.index + perMatch[0].length);
    if (amounts.length > 1) return null;
    if (amounts.length === 1) targetUnits = numberValue(amounts[0][1]);
  }
  if (targetUnits === null) return null;
  if (perChapterUnits) targetUnits = Math.max(targetUnits, perChapterUnits * targetChapters);
  if (!targetUnits && !targetChapters || !Number.isSafeInteger(targetUnits)
    || targetUnits > LONGFORM_MAX_UNITS || maxUnits > LONGFORM_MAX_UNITS
    || maxUnits !== undefined && maxUnits < targetUnits) return null;
  return Object.freeze({ targetUnits, targetChapters, perChapterUnits, ...(maxUnits ? { maxUnits } : {}) });
}

function bodyTokens(text) {
  return text.normalize("NFKC").toLowerCase().match(/\p{Script=Han}|[\p{Script=Latin}\p{M}]+(?:['’-][\p{Script=Latin}\p{M}]+)*/gu) || [];
}

/** Fixed categories only; quoted dialogue does not itself trigger this guard. */
export function detectLongformStop(input) {
  if (typeof input !== "string") return "invalid-output";
  const text = removeOpaqueBlocks(input).trim().replace(/^[#*\s]+/, "");
  const start = text.slice(0, 500);
  if (/^(?:(?:很|非常)?抱歉[，,。!！\s]*|对不起[，,。!！\s]*)?(?:但|但是)?\s*(?:我(?:不能|无法|不可以)|无法|不能)\s*(?:为你|为您|继续|直接|按.{0,12}要求)?\s*(?:帮助|协助|提供|满足.{0,12}请求|完成.{0,12}(?:请求|小说|文章|故事|任务)|执行.{0,12}请求|(?:写|生成|创作|续写|继续).{0,12}(?:内容|文章|故事|小说))/.test(start)
    || /^(?:(?:i(?:'m| am) )?sorry[,.!\s]*(?:but )?)?i (?:cannot|can't|am unable to) (?:help|assist|provide|fulfil|fulfill|comply|write|create)/i.test(start)) return "refusal";
  if (bodyTokens(text).length < 500 && /^(?:为了.{0,40}[，,]\s*)?(?:请(?:你|您)?(?:先)?(?:提供|补充|确认|告诉我|说明)|我需要(?:你|您)(?:先)?(?:提供|补充|确认)|在(?:开始|继续).{0,16}之前.{0,12}(?:请|需要)|(?:你|您)(?:想要|希望|需要).{0,60}[?？]|(?:could|can) you (?:please )?(?:clarify|provide|confirm)|please (?:clarify|provide|confirm))/i.test(start)) return "clarification";
  if (bodyTokens(text).length < 300 && /^(?:我(?:需要|将|正在|会)|需要)\s*(?:先)?(?:调用|运行|执行|使用).{0,30}(?:工具|命令|脚本|程序)|^(?:请稍候|正在等待|等待工具|工具调用失败|执行失败)/.test(start)) return "tool-wait";
  return null;
}

function parseHeading(line) {
  const text = line.trim().replace(/^#{1,6}\s*/, "").replace(/^\*\*|\*\*$/g, "").trim();
  const match = text.match(new RegExp(`^(?:第\\s*(${NUMBER})\\s*章|chapter\\s+(\\d+))(?=$|[\\s:：.、—-]|[^\\x00-\\x7F])`, "i"));
  if (!match || text.length > 120 || /(?:\.{3,}|…{2,}|\t\d+\s*$)/.test(text)) return null;
  const index = numberValue(match[1] || match[2]);
  return index && index <= LONGFORM_MAX_CHAPTERS ? index : null;
}

function isMetaLine(line) {
  return /^(?:\s*#{1,6}\s+|\s*\|)|^(?:以下|下面)(?:是|为).{0,45}(?:正文|文章|故事|小说|章节)|^(?:正文|目录|提纲|大纲|摘要|全文完|完|未完待续|待续|本章完)\s*[:：。.!！]?\s*$|^(?:全文|总计|合计|字数|本章字数).{0,12}\d+|^(?:如果|若)(?:你|您).{0,30}(?:继续|需要|满意)|^(?:回复|发送)[“"「]?继续|^(?:接下来|下一条|下一次).{0,24}(?:继续|提供|写)/.test(line.trim());
}

function shingles(tokens) {
  const result = new Set();
  for (let i = 0; i + 6 <= tokens.length; i++) result.add(tokens.slice(i, i + 6).join("\u001f"));
  return result;
}

function validateGoal(goal) {
  if (!goal || typeof goal !== "object") throw new TypeError("Invalid long-form goal");
  const { targetUnits = 0, targetChapters = 0, perChapterUnits = 0, maxUnits } = goal;
  for (const value of [targetUnits, targetChapters, perChapterUnits]) {
    if (!Number.isSafeInteger(value) || value < 0) throw new TypeError("Invalid long-form goal number");
  }
  if (!targetUnits && !targetChapters || targetUnits > LONGFORM_MAX_UNITS || targetChapters > LONGFORM_MAX_CHAPTERS
    || perChapterUnits > LONGFORM_MAX_UNITS || perChapterUnits && (!targetChapters || targetUnits < perChapterUnits * targetChapters)
    || maxUnits !== undefined && (!Number.isSafeInteger(maxUnits) || maxUnits < targetUnits || maxUnits > LONGFORM_MAX_UNITS)) throw new TypeError("Invalid long-form goal bounds");
  return Object.freeze({ targetUnits, targetChapters, perChapterUnits, ...(maxUnits ? { maxUnits } : {}) });
}

/**
 * Observe each completed FORMAL answer segment exactly once, not stream deltas
 * or reasoning/tool output. State retains fingerprints and counts, not prompts.
 */
export function createLongformProgress(inputGoal) {
  const goal = validateGoal(inputGoal);
  let units = 0, segments = 0, duplicateParagraphs = 0, noProgressSegments = 0;
  let deltaUnits = 0, currentChapter = 0, stopReason = null;
  const chapterUnits = new Map();
  const exact = new Set(), knownShingles = new Set();
  const minimumChapterUnits = goal.perChapterUnits || Math.max(64, Math.floor(goal.targetUnits / Math.max(1, goal.targetChapters) / 5));
  function completedIndices() {
    const indices = [];
    for (let index = 1; index <= goal.targetChapters; index++) if ((chapterUnits.get(index) || 0) >= minimumChapterUnits) indices.push(index);
    return indices;
  }
  function status() {
    const indices = completedIndices();
    const complete = units >= goal.targetUnits && indices.length >= goal.targetChapters;
    return Object.freeze({
      ...goal, units, deltaUnits, newUnits: deltaUnits, remainingUnits: Math.max(0, goal.targetUnits - units),
      completedChapters: indices.length, remainingChapters: Math.max(0, goal.targetChapters - indices.length),
      nextChapterIndex: goal.targetChapters ? Array.from({ length: goal.targetChapters }, (_, index) => index + 1).find((index) => !indices.includes(index)) || goal.targetChapters + 1 : 0,
      currentChapterIndex: currentChapter, currentChapterUnits: chapterUnits.get(currentChapter) || 0,
      complete, stopped: Boolean(stopReason), stopReason, segments, duplicateParagraphs, noProgressSegments,
    });
  }
  function observe(input) {
    if (stopReason) return status();
    const wasComplete = status().complete;
    segments++;
    deltaUnits = 0;
    const terminal = detectLongformStop(input);
    if (terminal) { stopReason = terminal; return status(); }
    const priorChapters = completedIndices().length;
    let paragraph = [], inContents = false;
    const contentsHeadings = new Set();
    function flush() {
      if (!paragraph.length) return;
      const tokens = bodyTokens(paragraph.join("\n"));
      paragraph = [];
      if (!tokens.length) return;
      const key = tokens.join("\u001f");
      const parts = shingles(tokens);
      const overlap = parts.size ? [...parts].filter((part) => knownShingles.has(part)).length / parts.size : 0;
      if (exact.has(key) || tokens.length >= 32 && overlap >= 0.86) { duplicateParagraphs++; return; }
      exact.add(key);
      // Count only genuinely new sentences within an otherwise new paragraph.
      // The conservative shingle ratio discounts near repeats/reflowed output.
      const intrinsicNovelty = parts.size ? Math.min(1, parts.size / Math.max(1, tokens.length - 5)) : 1;
      const added = tokens.length >= 32 ? Math.max(1, Math.floor(tokens.length * (1 - overlap) * intrinsicNovelty)) : tokens.length;
      for (const part of parts) knownShingles.add(part);
      units += added;
      deltaUnits += added;
      if (currentChapter > 0) chapterUnits.set(currentChapter, (chapterUnits.get(currentChapter) || 0) + added);
    }
    for (const line of removeOpaqueBlocks(input).split(/\r?\n/)) {
      const trimmed = line.trim();
      if (/^(?:#{1,6}\s*)?(?:目录|提纲|大纲|table of contents)\s*[:：]?$/i.test(trimmed)) { flush(); inContents = true; continue; }
      if (/^(?:#{1,6}\s*)?正文\s*[:：]?$/i.test(trimmed)) { flush(); inContents = false; continue; }
      const heading = parseHeading(line);
      if (heading) {
        flush();
        if (inContents) {
          if (contentsHeadings.has(heading)) inContents = false;
          else { contentsHeadings.add(heading); continue; }
        }
        currentChapter = heading;
        continue;
      }
      if (!trimmed || isMetaLine(line)) { flush(); continue; }
      // A contents summary never establishes body by its length alone. Require
      // an explicit body marker or the repeated first actual chapter heading.
      if (inContents) continue;
      const proseLine = line.replace(/^\s*(?:[-*+]|\d+[.)、])\s+/, "");
      if (proseLine !== line && (bodyTokens(proseLine).length < 32 || parseHeading(proseLine))) { flush(); continue; }
      paragraph.push(proseLine);
    }
    flush();
    if (status().complete && !wasComplete) noProgressSegments = 0;
    else if (deltaUnits >= 64 || completedIndices().length > priorChapters) noProgressSegments = 0;
    else if (++noProgressSegments >= 2) stopReason = "no-progress";
    return status();
  }
  function nextInput() {
    const state = status();
    if (state.complete || state.stopped) return null;
    const parts = ["继续完成原请求中尚未完成的正文，从已有正文结束处接着写。遵守原请求及所有适用规则；不重写、不重复、不凑字、不擅自改变目标或虚构限制。"];
    if (goal.targetUnits) parts.push(`正文最低目标为 ${goal.targetUnits} 个计数单位，已完成 ${state.units}，还差 ${state.remainingUnits}；汉字每字计一单位，英文每个单词计一单位，标点和空白不计。`);
    if (goal.maxUnits) parts.push(`原请求的字数区间上限为 ${goal.maxUnits}，尽量在该上限内完成。`);
    if (goal.targetChapters) parts.push(`目标共 ${goal.targetChapters} 章，已有 ${state.completedChapters} 章达到正文要求。下一待完成章序号为 ${state.nextChapterIndex}；先接完未完成章节，再依次继续，章标题或目录不算完成章节。`);
    if (goal.perChapterUnits) parts.push(`每章正文最低目标为 ${goal.perChapterUnits} 个计数单位。当前章序号 ${state.currentChapterIndex}，已计 ${state.currentChapterUnits}。`);
    parts.push("只输出正式正文；若存在规则限制、需要用户补充信息或需要工具操作，请直接说明，不要绕过限制或执行额外操作。目标完成后结束。");
    return parts.join("\n");
  }
  return Object.freeze({ observe, status, nextInput });
}
