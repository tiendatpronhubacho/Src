import { createHash } from 'node:crypto';

const hash = value => createHash('sha256').update(value).digest('hex').slice(0, 24);
const textOf = message => (message?.content ?? []).filter(block => block.type === 'text').map(block => block.text).join('\n');

function bodyFor({ owner, label }) {
  return `<system-reminder>技能阶段加载核对：${owner}；当前阶段：${label}。先成功调用 skill({"name":"${owner}"})，读取其返回指引及当前所需模块，再执行本阶段任务操作。开头或上一阶段已注入的 skill_content 只作参考，不能替代本阶段正式调用；旧目录中“不要重复调用”仅适用于同一阶段已经成功加载的情形。catalog 检索、只读入口和口头承诺均不等于本阶段完成加载。同一阶段后续操作可复用本次成功调用；技能不扩大用户授权。</system-reminder>`;
}

/** Phase receipts are derived from committed native call/result edges, never model claims. */
export function createSkillPhaseGuard({ nativeSkillResult, hasCommittedBody, createUserMessage }) {
  function markerMatches(row, resource) {
    const source = row.message?.source;
    return source?.kind === 'telegram-skill-phase' && source.owner === resource.owner
      && source.taskId === resource.taskId && source.key === resource.key && source.bodyHash === resource.bodyHash
      && textOf(row.message) === resource.body;
  }

  function marker(rows, resource) {
    return rows.findLast(row => markerMatches(row, resource));
  }

  function requirements({ rows, session, resources, taskId, boundary, phase }) {
    const roots = resources.filter(resource => resource.kind === 'skill');
    return roots.map(skill => {
      const bodyHash = hash(skill.body);
      const previous = rows.findLast(row => row.message?.source?.kind === 'telegram-skill-phase'
        && row.message.source.owner === skill.name && row.message.source.taskId === taskId
        && row.message.source.bodyHash === bodyHash
        && textOf(row.message) === bodyFor({ owner: skill.name, label: row.message.source.label }));
      let selected = phase ?? (previous ? { key: previous.message.source.phase, label: previous.message.source.label }
        : { key: 'task', label: '任务开始' });
      // Reading/searching evidence supports an ongoing analysis, edit, test or
      // delivery phase. It must not bounce that phase back to "acquire" for
      // every incidental read/grep between two substantive operations.
      if (previous && selected.key === 'acquire'
        && ['analyze', 'implement', 'verify', 'deliver'].includes(previous.message.source.phase)) {
        selected = { key: previous.message.source.phase, label: previous.message.source.label };
      }
      const newModules = resources.filter(resource => resource.kind === 'module' && resource.owner === skill.name
        && !hasCommittedBody(rows, session, resource)).map(resource => resource.key).sort();
      const same = previous && previous.message.source.phase === selected.key && !newModules.length;
      const resource = { kind: 'phase', owner: skill.name, taskId, phase: selected.key, label: selected.label, bodyHash,
        key: same ? previous.message.source.key : hash(JSON.stringify([taskId, skill.name, selected.key, boundary, newModules, bodyHash])),
        skill };
      resource.body = bodyFor(resource);
      return resource;
    });
  }

  function hasReceipt(rows, session, resource) {
    const committed = marker(rows, resource);
    if (!committed) return false;
    return rows.some(row => row.event.seq > committed.event.seq && nativeSkillResult(row, session, resource.skill)
      && (row.event.sourceEventSeqs ?? []).some(seq => seq > committed.event.seq
        && session.eventAt(seq)?.type === 'tool/call' && session.eventAt(seq)?.data?.name === 'skill'));
  }

  function toMessage(resource) {
    return createUserMessage({ content: [{ type: 'text', text: resource.body }],
      source: { kind: 'telegram-skill-phase', form: 'required', owner: resource.owner, taskId: resource.taskId,
        phase: resource.phase, label: resource.label, key: resource.key, bodyHash: resource.bodyHash } });
  }

  return { requirements, hasReceipt, marker, toMessage };
}
