import { createHash } from 'node:crypto';
import { isSkillTaskText, selectRegisteredSkillRoutes } from './skill-phase-policy.js';

const LIMIT = 8192;
const MAX_OWNERS = 8;
const MAX_MODULES = 2;
const MAX_MODULE_BYTES = 32_000;
const NAME = /^[a-z][a-z0-9]*(?:[-_][a-z0-9]+)*$/;
const ENGINE_TOOLS = new Map(['rea_analyze','rea_tools','rea_tool_call'].map(name => [name, '调用 rea 分析二进制文件']));
const REVERSE_TYPES = new Set(['exe', 'dll', 'elf', 'so', 'apk', 'dex', 'bin', 'wasm', 'o', 'a', 'dylib', 'sys', 'scr', 'class', 'jar', 'ipa']);
const OFFICE_TYPES = new Map([['docx', 'Word文档'], ['pptx', 'PowerPoint演示文稿'], ['xlsx', 'Excel工作簿']]);
const digest = value => createHash('sha256').update(value).digest('hex').slice(0, 24);

export function isTaskContinuation(text) {
  if (typeof text !== 'string') return false;
  const value = text.trim();
  if (/^(?:验证|校验|测试|检查|修改|修复|导出|生成报告)(?:一下|结果|吧)?[\s。.!！]*$/u.test(value)) return true;
  if (/^(?:继续(?:吧|处理|执行|做|看)?|接着(?:做|看)?|下一步|下一项|照做|好的?|可以|是的?|嗯|对|没错|完成了|已完成|[0-9]{1,3}|continue|go on|next|yes|ok(?:ay)?)[\s。.!！]*$/i.test(value)) return true;
  if (value.length <= 512 && !/(?:新任务|换个|换一个|另一个任务|不要|停止|取消)/i.test(value)
    && /^(?:然后|接下来|下一步|再|先)\s*(?:(?:帮我|给我)\s*)?(?:验证|校验|测试|检查|分析|定位|修复|修改|编辑|导出|整理|汇总|生成报告|提交报告).*/u.test(value)) return true;
  // Explicit short follow-ups can add detail without naming the entry skill
  // again: "继续查 OAuth 绑定" must preserve the current task's active roots.
  // Task switches and quoted discussion of the word continue remain separate.
  return value.length <= 256 && !/(?:新任务|换个|换一个|另一个任务|不要|停止|取消)/i.test(value)
    && (/^(?:继续|接着)\s*(?:(?:帮我|给我)\s*)?(?:查|检查|验证|分析|处理|执行|完善|排查|追踪|研究|读取|测试|提取|生成|导出|写|做|看).+/u.test(value)
      || /^(?:continue|go on)\s+(?:with|checking|testing|analyzing|working|investigating)\b.{1,220}$/i.test(value));
}

function argumentsOf(value) {
  if (typeof value === 'string') {
    if (value.length > 131072) return {};
    try { value = JSON.parse(value); } catch { return {}; }
  }
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

// A model-authored tool description states its proposed action. Command text,
// fetched content, result text, arbitrary arguments and filenames are excluded.
export function executionIntent(execution) {
  if (!execution || typeof execution.name !== 'string' || execution.name === 'skill') return '';
  const args = argumentsOf(execution.arguments);
  const parts = [];
  const nativeIntent = ENGINE_TOOLS.get(execution.name);
  if (nativeIntent) parts.push(nativeIntent);
  if (typeof args.description === 'string') parts.push(args.description.slice(0, 1500));
  for (const key of ['path', 'file_path', 'filePath', 'filename']) {
    if (typeof args[key] !== 'string' || args[key].length > 4096) continue;
    const extension = /\.([a-z0-9]+)$/i.exec(args[key])?.[1].toLowerCase();
    if (OFFICE_TYPES.has(extension)) parts.push(`处理${OFFICE_TYPES.get(extension)}`);
    if (REVERSE_TYPES.has(extension) && /(?:read|inspect|analy[sz]e|decompile|binary|rea)/i.test(execution.name)) parts.push('分析二进制文件');
  }
  return parts.join('\n').slice(0, LIMIT);
}

function stageIntent(delta) {
  if (delta?.kind === 'user') return String(delta.userText ?? '').slice(0, LIMIT);
  // Tool output is evidence for a step boundary, never an instruction source.
  const calls = (delta?.assistantMessage?.content ?? []).filter(block => block.type === 'tool-call');
  return calls.map(call => executionIntent(call)).filter(Boolean).join('\n').slice(0, LIMIT);
}

/** A local, bounded policy: no extra model request or task tool execution. */
export function createStagePolicy({ ctx, selectSkillRoutes, automaticSkillNames, isModelInvocable, catalog }) {
  const implicitNames = new Set(automaticSkillNames);

  function loaderVisible(agent) {
    const loader = ctx.tools.get('skill');
    return Boolean(loader) && ctx.tools.get('skill', agent) === loader;
  }

  async function resolveSkillRoutes(text, { agent, signal }) {
    if (!loaderVisible(agent)) return [];
    if (!selectSkillRoutes(text).length && !isSkillTaskText(text)) return [];
    signal.throwIfAborted();
    const snapshot = await ctx.skills.snapshot({ cwd: agent.session.header.cwd, scope: agent, signal });
    signal.throwIfAborted();
    if (!snapshot.complete) throw new Error('Skill discovery is incomplete; stage routing stopped before execution.');
    return selectRegisteredSkillRoutes(text, snapshot, { isModelInvocable, legacyRoutes: selectSkillRoutes, limit: MAX_OWNERS });
  }

  async function requirements({ agent, signal, activeSkills, intent, checkpoint }) {
    const owners = new Set(activeSkills.filter(name => typeof name === 'string' && NAME.test(name)).slice(0, MAX_OWNERS));
    // Registry membership and model invocation flags are the authority for all
    // installed skills. Descriptions state relevance, never execution rights.
    const routed = typeof ctx.skills.snapshot === 'function'
      ? await resolveSkillRoutes(intent, { agent, signal })
      : selectSkillRoutes(intent).filter(name => implicitNames.has(name));
    for (const name of routed) owners.add(name);
    const names = [...owners].slice(0, MAX_OWNERS);
    const output = names.map(name => ({ kind: 'skill', name }));
    if (checkpoint) for (const owner of names) output.push({ kind: 'checkpoint', owner, key: checkpoint });
    if (!names.length || !intent.trim() || !loaderVisible(agent)) return output;
    const lookup = { cwd: agent.session.header.cwd, scope: agent, signal };
    let remaining = MAX_MODULES;
    let remainingBytes = MAX_MODULE_BYTES;
    for (const owner of names) {
      if (!remaining) break;
      signal.throwIfAborted();
      const skill = await ctx.skills.get(owner, lookup);
      signal.throwIfAborted();
      if (!skill || !isModelInvocable(skill)) continue;
      const modules = await catalog.selectModules({ owner, intent, skill, limit: remaining, maxBytes: remainingBytes, signal });
      signal.throwIfAborted();
      for (const requirement of modules) {
        if (requirement?.kind !== 'module' || requirement.owner !== owner
          || !Number.isSafeInteger(requirement.bytes) || requirement.bytes < 1 || requirement.bytes > remainingBytes) throw new Error('Invalid skill module selection or total byte budget');
        output.push(requirement);
        remaining--;
        remainingBytes -= requirement.bytes;
        if (!remaining) break;
      }
    }
    return output;
  }

  return {
    resolveSkillRoutes,
    async planStage({ agent, signal, turn, activeSkills, delta }) {
      const intent = stageIntent(delta);
      const boundary = delta.kind === 'tools'
        ? `tools:${delta.assistantSeq}:${delta.evidenceSeq}`
        : `user:${turn}:${digest(delta.userText ?? '')}`;
      return requirements({ agent, signal, activeSkills, intent, checkpoint: boundary });
    },
    async planExecution({ execution, agent, signal, activeSkills }) {
      if (execution.name === 'skill') return [];
      return requirements({ agent, signal, activeSkills, intent: executionIntent(execution) });
    },
    loadModule: (requirement, lookup, ownerSkill) => catalog.loadModule(requirement, lookup, ownerSkill),
  };
}
