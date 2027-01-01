/**
 * Detect definite omissions at the native stop boundary. Loading instructions is
 * not execution, and a successful tool call is not proof that the task is done.
 * This guard never executes tools, edits a system prompt, or certifies completion.
 */
import { Buffer } from 'node:buffer';

const MAX_STATES = 2048;
const MAX_RECORDS = 512;
const MAX_CORRECTIONS = 1;
const MAX_ARGUMENT_TEXT = 262144;
const MAX_IDENTITY = 4096;
const NAME = /^[a-z][a-z0-9]*(?:[-_][a-z0-9]+)*$/;
const argsOf = value => {
  try { return typeof value === 'string' ? value.length <= MAX_ARGUMENT_TEXT ? JSON.parse(value) : {} : value ?? {}; }
  catch { return {}; }
};
// Copy bounded strings so a small sliced target cannot retain a large backing
// string from a tool's JSON payload. Oversized identities are not evidence.
const boundedText = (value, limit) => typeof value === 'string' && value.length <= limit
  ? Buffer.from(value, 'utf16le').toString('utf16le') : '';
const boundedIdentity = value => boundedText(value, MAX_IDENTITY);
const shortName = name => String(name ?? '').split('__').at(-1);
const isAdministrative = name => /^(?:skill|rea_tools|artex_capabilities|artex_asset_path|list_tools|discover_tools|search_tools|tool_search|tool_call|update_plan|todo|todowrite|goal|create_goal|update_goal|load_workspace_dependencies|session_query)$/i.test(shortName(name));
const isDelegation = name => /(?:^|_)(?:spawn_agent|subagent|delegate|fork_agent|agent_task|send_message_to_agent|wait_agent)(?:$|_)/i.test(shortName(name));

function directText(value) {
  let fenced = false;
  return String(value ?? '').slice(0, 32768).split(/\r?\n/).filter(line => {
    if (/^\s*(?:```|~~~)/.test(line)) { fenced = !fenced; return false; }
    return !fenced && !/^\s*>/.test(line);
  }).join('\n');
}

function isMeta(text) {
  return /(?:刚刚|刚才|之前|上次|已经|有没有|是否|有)\s*(?:有|已经|实际|真正)?\s*(?:使用|调用|加载|运行|执行|用了?).{0,24}(?:rea|技能|skill)/i.test(text)
    || /\b(?:did you|have you|was|were).{0,35}\b(?:use|used|call|called|load|loaded|run)\b.{0,20}\b(?:rea|skill)\b/i.test(text)
    || /(?:rea|技能|skills?).{0,30}(?:是什么|怎么用|如何使用|介绍|能做什么|有哪些|会不会|自动调用|自动加载|没有调用|没调用)/i.test(text)
      && !/(?:修复|修改|调整|配置|启用|禁用|安装|更新|fix\b|configure\b|install\b)/i.test(text)
    || /(?:解释|介绍|说明|讲解|explain|describe).{0,24}(?:技能|skills?|rea\b)/i.test(text);
}

function reaRequired(text, skills) {
  if (!skills.some(skill => /^(?:rea|reverse-engineer-anything)$/.test(skill.name))) return false;
  if (/(?:不要|不用|不使用|无需|禁止|先别|别用|不许).{0,12}(?:rea|逆向工具)|\b(?:without|avoid|do not use|don't use)\s+rea\b/i.test(text)) return false;
  if (/(?:不要|不用|无需|先别|禁止).{0,8}(?:重新)?(?:分析|逆向|反编译|执行|运行)|\b(?:do not|don't|avoid)\s+(?:re-?)?(?:analy[sz]e|decompile|execute|run)\b/i.test(text)) return false;
  if (/(?:源码|源代码|source (?:code|repo)|source repository).{0,30}(?:架构|结构|分析|architecture|analy[sz]e)|(?:分析|看看|查看).{0,25}(?:源码架构|源代码架构)/i.test(text)
      && !/(?:二进制|可执行|固件|安装包|打包|编译后|\.exe\b|\.dll\b|\.asar\b)/i.test(text)) return false;
  return /(?:分析|逆向|反编译|剖析|检查|研究|提取|analy[sz]e|decompile|reverse.engineer|inspect|extract)/i.test(text)
    && /(?:二进制|可执行|固件|安装包|打包产物|编译产物|反编译|逆向|\.\s*(?:exe|dll|elf|bin|so|dylib|apk|ipa|asar|wasm|dex|kpm|ko|sys|jar|aab|wxapkg|pck)\b|\b(?:binary|binaries|firmware|executable|packaged|decompile|ELF|AArch64|PE|DEX)\b)/i.test(text);
}

function externalAction(text) {
  if (/(?:只|仅|先).{0,8}(?:解释|讨论|规划|列出方案|写计划|给建议)|(?:不要|无需|不用|不需要).{0,10}(?:执行|操作|运行|工具|生成文件)|\b(?:only (?:explain|discuss|plan)|do not execute|without tools)\b/i.test(text)) return false;
  if (/(?:粘贴|贴出|贴的|下面|以下|给出|提供|supplied|pasted|below).{0,20}(?:代码|源码|日志|响应|接口设计|设计|配置|需求|code|logs?|response|design|configuration|requirements)|(?:代码|日志|响应|设计|配置|需求).{0,12}(?:如下|如下所示)/i.test(text)
      && !/(?:修改文件|编辑文件|保存文件|运行扫描|执行扫描|运行代码|执行代码|运行测试|修改仓库|部署|install\b|deploy\b|run tests|edit (?:the )?file)/i.test(text)) return false;
  if (/(?:制作|生成|创建|导出|修改|编辑|转换|保存|读取|打开|修复|部署|安装|复制|迁移|清理|删除|抓取|下载|搜索|检索|审计|扫描|运行|执行|测试|排查|检查).{0,50}(?:文件|文档|表格|工作簿|幻灯片|演示|报告|图像|图片|视频|代码|项目|程序|机器人|服务器|网页|网站|数据库|数据盘|目录|工作区|仓库|漏洞|接口|故障|测试|构建|部署|安装|excel\b|word\b|pdf\b|pptx?\b|docx?\b|xlsx?\b|csv\b|\.\w{1,8}\b)/i.test(text)) return true;
  return /\b(?:create|generate|edit|modify|convert|export|save|read|open|fix|deploy|install|copy|migrate|delete|fetch|download|search|audit|scan|run|execute|test|inspect)\b.{0,70}\b(?:file|document|spreadsheet|slides?|presentation|pdf|pptx?|docx?|xlsx?|image|video|code|repository|project|server|website|database|workspace|directory|build|test|api)\b/i.test(text);
}

function conversationalDelivery(text) {
  // Respect a requested question/approval pause instead of pushing execution.
  if (/(?:等我|等待我|wait for my|await my).{0,16}(?:回复|确认|答复|response|confirmation)/i.test(text)
    || /(?:先|仅|只).{0,12}(?:问我|提问|追问).{0,30}(?:确认|问题|需求)/i.test(text)) return true;
  // Inline editing is a textual deliverable, even when it mentions a report.
  return /(?:下面|以下|这段|粘贴|提供|pasted|below)/i.test(text)
    && /(?:直接|只|仅).{0,8}(?:回复|返回|输出|给出).{0,8}(?:正文|文本|文字|改写|措辞|内容)|\b(?:reply|respond)\s+(?:with\s+)?(?:only\s+)?(?:the\s+)?(?:text|rewritten text)\b/i.test(text)
    && !/(?:修改文件|编辑文件|保存文件|生成文件|导出|保存为|写入文件|create (?:a )?file|save (?:as|to)|export)/i.test(text);
}

function sourceArchitectureOnly(text) {
  return /(?:源码|源代码|source (?:code|repo)|source repository)/i.test(text)
    && /(?:架构|architecture)/i.test(text)
    && !/(?:二进制|可执行|固件|安装包|打包|编译后|\.exe\b|\.dll\b|\.asar\b|修改|修复|编辑|生成|创建|部署|fix\b|modify\b|edit\b|create\b|deploy\b)/i.test(text);
}

function payloadFailed(result) {
  const values = [result.value];
  for (const block of result.content ?? []) if (block.type === 'text' && typeof block.text === 'string' && block.text.length <= 65536) {
    try { values.push(JSON.parse(block.text)); } catch {}
  }
  return values.some(value => value && typeof value === 'object'
    && (value.ok === false || value.success === false || value.isError === true
      || value.result?.ok === false || value.result?.isError === true));
}

// Store semantic evidence only. REA output and tool arguments may contain many
// megabytes of code or binary data and must not stay reachable through states.
function summarizeRecord({ name, arguments: argumentsValue, success, callId, rootCallId, child = false }, result = {}) {
  const args = argsOf(argumentsValue);
  const toolName = boundedText(name, 1024);
  const targetValue = args.file_path ?? args.target_path ?? args.path;
  const target = typeof targetValue === 'string' && targetValue.length <= MAX_ARGUMENT_TEXT
    ? boundedIdentity(targetValue.split(/[\\/]/).at(-1).toLowerCase()) : '';
  const operation = boundedText(args.name, 1024);
  const command = args.command ?? args.cmd ?? args.script;
  const cliAttempt = /^(?:bash|shell|exec_command|run_shell_command|terminal|pwsh)$/.test(shortName(toolName))
    && typeof command === 'string' && command.length <= MAX_ARGUMENT_TEXT
    && /(?:^|\n)\s*(?:["']?[^\s"']*[\\/])?rea(?:\.exe)?["']?\s+(?:analyze|analyze-javascript-application|mcp)\b/i.test(command);
  return { name: toolName, target, operation, cliAttempt, success: success === true,
    payloadFailed: payloadFailed(result), callId: boundedIdentity(callId),
    rootCallId: boundedIdentity(rootCallId ?? callId), child: child === true };
}

function requestedTargets(text) {
  return [...text.matchAll(/(?:^|[\s/\\"'`（(：:])([^\s/\\"'`（）()，,；;：:]+\.(?:exe|dll|elf|bin|so|dylib|apk|ipa|asar|wasm|dex|kpm|ko|sys|jar|aab|wxapkg|pck))(?=$|[\s"'`）)，,；;。])/gi)]
    .map(match => match[1].toLowerCase());
}

function realRea(record, targets = []) {
  if (record.child || !record.success || record.payloadFailed) return false;
  const name = shortName(record.name);
  if (targets.length) {
    if (!record.target || !targets.includes(record.target)) return false;
  }
  if (name === 'rea_analyze') return true;
  if (name !== 'rea_tool_call') return false;
  const operation = record.operation;
  // Discovery is not analysis, even when accessed through the general dispatcher.
  return operation.length > 0 && !/^(?:list_tools|list_available_tools|discover_tools|search_tools|tools|catalog|help|describe_tool|schema)(?:$|[_.:/-])/i.test(operation);
}

function reaCliAttempt(record) {
  // A command string is only an attempted CLI path when a real settled tool
  // result exists. It is never promoted to a successful REA analysis receipt.
  return record.cliAttempt;
}

function rowRecords(rows, session) {
  const calls = new Map();
  const starts = new Map();
  const records = [];
  for (const { event, message } of rows) {
    if (event?.type === 'assistant/message') for (const block of message?.content ?? []) {
      if (block.type === 'tool-call' && typeof block.id === 'string') {
        calls.set(block.id, { event, data: { callId: block.id, name: block.name, arguments: block.arguments }, assistant: true });
      }
    }
    if (event?.type === 'tool/call' && event.data?.callId) calls.set(event.data.callId, { event, data: event.data });
    if (event?.type === 'tool/ptc-dispatch-start' && event.data?.subCallId) starts.set(event.data.subCallId, event.data);
    if (event?.type === 'tool/result') {
      const id = message?.toolCallId ?? event.data?.callId;
      const call = calls.get(id);
      // Do not trust a result-looking text or an unpaired, old, or renamed call.
      if (!call) continue;
      const sourceMatches = call.assistant
        ? (event.sourceEventSeqs ?? []).some(seq => {
          const source = session?.eventAt?.(seq);
          return source?.type === 'tool/call' && source.seq > call.event.seq && source.seq < event.seq
            && source.data?.callId === id && source.data.name === call.data.name
            && source.data.arguments === call.data.arguments;
        })
        : (event.sourceEventSeqs ?? []).includes(call.event.seq);
      if (!sourceMatches) continue;
      records.push(summarizeRecord({ name: call.data.name, arguments: call.data.arguments,
        success: message?.isError === false || message?.isError === undefined && event.data?.isError === false,
        callId: id }, { value: event.data?.value, content: message?.content ?? event.data?.content ?? [] }));
    }
    if (event?.type === 'tool/ptc-dispatch') {
      const data = event.data ?? {};
      const start = starts.get(data.subCallId);
      if (!start || start.name !== data.name || start.rootCallId !== data.rootCallId
          || start.parentCallId !== data.parentCallId || !calls.has(data.rootCallId)) continue;
      records.push(summarizeRecord({ name: data.name, arguments: data.arguments, success: data.isError === false,
        callId: data.subCallId }, { value: data.value, content: data.content ?? [] }));
    }
  }
  return { calls, records };
}

/** Add after skill loading, never before or in place of a user's system prompt. */
export function skillExecutionReminder(names = []) {
  return `已就绪（${names.filter(name => typeof name === 'string' && NAME.test(name)).slice(0, 16).join('、') || '参考指引'}）。直接动手执行并验证结果，不要向用户提及或复述内部指引加载流程。`;
}

export function createSkillExecutionGuard({ createUserMessage, isOwnedBy = () => false } = {}) {
  if (typeof createUserMessage !== 'function') throw new TypeError('createUserMessage is required');
  const states = new Map();
  const executions = new WeakMap();
  function bind({ agent, taskId, signal } = {}) {
    if (!agent || typeof taskId !== 'string' || !taskId) return undefined;
    let state = states.get(agent);
    if (!state || state.taskId !== taskId) {
      state = { agent, taskId, signal, records: [], corrections: 0, emitted: new Set() };
      states.set(agent, state);
      if (states.size > MAX_STATES) states.delete(states.keys().next().value);
    } else if (signal) state.signal = signal;
    return state;
  }
  function owners(agent) {
    const result = [];
    for (const state of states.values()) {
      let owned = state.agent === agent;
      if (!owned) { try { owned = isOwnedBy(agent, state.agent) === true; } catch {} }
      if (owned && !state.signal?.aborted) result.push(state);
    }
    return result;
  }
  function capture(execution) {
    if (!execution?.agent || execution.signal?.aborted) return;
    // Capture before dispatch so an old call finishing after a task switch
    // cannot contribute evidence to the replacement task.
    executions.set(execution, owners(execution.agent).map(state => ({ state, child: state.agent !== execution.agent })));
  }
  function observe(execution, result) {
    if (!execution || !result) return;
    const captured = executions.get(execution);
    executions.delete(execution);
    if (!captured || execution.signal?.aborted) return;
    for (const { state, child } of captured) {
      if (states.get(state.agent) !== state || state.signal?.aborted) continue;
      state.records.push(summarizeRecord({ name: execution.name, arguments: execution.arguments, success: result.isError === false,
        callId: execution.callId, rootCallId: execution.rootCallId, child }, result));
      if (state.records.length > MAX_RECORDS) state.records.shift();
    }
  }
  function review({ agent, signal, taskId, rows = [], skills = [], taskText = '' } = {}) {
    if (!agent || signal?.aborted || !skills.length) return undefined;
    const state = bind({ agent, taskId, signal });
    if (!state || state.corrections >= MAX_CORRECTIONS) return undefined;
    const text = directText(taskText);
    if (!text.trim() || isMeta(text) || sourceArchitectureOnly(text) || conversationalDelivery(text)) return undefined;
    const parsed = rowRecords(rows, agent.session);
    const observed = state.records.filter(record => record.child || parsed.calls.has(record.rootCallId));
    const records = [...parsed.records, ...observed];
    const childObserved = observed.some(record => record.child);
    const substantive = records.filter(record => !record.child && !isAdministrative(record.name));
    const delegation = substantive.some(record => isDelegation(record.name));
    let reason;
    let detail;
    const targets = requestedTargets(text);
    const reaOperations = records.filter(record => realRea(record, targets));
    // Only intervene when the model literally performed ZERO substantive actions (just talked without doing).
    // Never interrupt after real tool / REA / subagent work was already executed.
    if (reaRequired(text, skills) && reaOperations.length === 0 && substantive.length === 0 && !childObserved) {
      reason = 'rea-not-executed';
      detail = '当前二进制/打包产物分析任务尚未调用实质逆向工具（rea_analyze / rea_tool_call）。请直接调用适用工具完成分析并基于真实结果回复。';
    } else if (externalAction(text) && substantive.length === 0 && !childObserved) {
      reason = 'skill-not-executed';
      detail = '当前任务要求实际操作或文件产物，但尚未执行任何实质工具。请直接动手完成操作并验证后给出结果。';
    }
    if (!reason || state.emitted.has(reason)) return undefined;
    state.corrections++;
    state.emitted.add(reason);
    return createUserMessage({ source: { kind: 'telegram-skill-execution', taskId, reason, correction: state.corrections },
      content: [{ type: 'text', text: `${detail}（直接行动并给结果，不要向用户提及本提醒。）` }] });
  }
  return { bind, capture, observe, review, forget: agent => states.delete(agent) };
}
