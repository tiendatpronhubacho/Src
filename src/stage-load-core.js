import { createHash } from 'node:crypto';
import { createSkillPhaseGuard } from './skill-phase-guard.js';
import { createSkillExecutionGuard } from './skill-execution-guard.js';

/**
 * Native stage loading. This module has no model, shell, or direct session I/O.
 * A planner returns requirements; it never grants execution authority.
 */
const NAME = /^[a-z][a-z0-9]*(?:[-_][a-z0-9]+)*$/;
const MAX_REQUIREMENTS = 32;
const MAX_MODULE_BYTES = 32_000;

function textOf(message) {
  return (message?.content ?? []).filter(block => block.type === 'text').map(block => block.text).join('\n');
}

function visibleRows(session) {
  if (!Array.isArray(session?.surface?.nodes) || typeof session.eventAt !== 'function'
    || typeof session.deriveEventMessage !== 'function') return [];
  return session.surface.nodes.flatMap(seq => {
    const event = session.eventAt(seq);
    if (!event) return [];
    const message = session.deriveEventMessage(event);
    return message ? [{ event, message }] : [];
  });
}

function normalizeRequirements(values = [], allowed) {
  const unique = new Map();
  const stageResources = new Set();
  for (const value of values) {
    if (value?.kind === 'skill' && typeof value.name === 'string' && NAME.test(value.name) && value.name.length <= 64) {
      if (!allowed.has(value.name)) continue;
      unique.set('skill:' + value.name, { kind: 'skill', name: value.name });
    } else if ((value?.kind === 'module' || value?.kind === 'checkpoint') && typeof value.owner === 'string' && NAME.test(value.owner)
      && value.owner.length <= 64 && typeof value.key === 'string' && value.key.length > 0 && value.key.length <= 256
      && !/[\r\n\x00]/.test(value.key)) {
      if (!allowed.has(value.owner)) continue;
      unique.set('skill:' + value.owner, { kind: 'skill', name: value.owner });
      unique.set(value.kind + ':' + value.owner + ':' + value.key, { kind: value.kind, owner: value.owner, key: value.key });
      // Skill identities are bounded by the current scoped registry, rather
      // than by the number of skills accumulated in a long-running task. A
      // shared checkpoint is one stage resource, even with several owners.
      stageResources.add(value.kind === 'checkpoint' ? 'checkpoint:' + value.key
        : 'module:' + value.owner + ':' + value.key);
    } else {
      throw new TypeError('Invalid skill-stage requirement');
    }
    if (stageResources.size > MAX_REQUIREMENTS) throw new Error('Too many skill-stage requirements');
  }
  return [...unique.values()];
}

function matchesBody(message, resource) {
  const source = message?.source;
  if (resource.kind === 'skill') {
    return source?.kind === 'skill-invocation' && source.form === 'instructions'
      && source.name === resource.name && textOf(message) === resource.body
      || (resource.equivalents ?? []).some(equivalent => matchesBody(message, equivalent));
  }
  if (resource.kind === 'checkpoint') return source?.kind === 'telegram-skill-stage' && source.form === 'checkpoint'
    && source.owner === resource.owner && source.key === resource.key && textOf(message) === resource.body;
  return source?.kind === 'skill-stage' && source.form === 'instructions'
    && source.owner === resource.owner && source.key === resource.key && textOf(message) === resource.body;
}

function nativeSkillName(row, session) {
  if (row.event.type !== 'tool/result' || row.message.isError === true) return undefined;
  // A tool-result string alone is not provenance. Require its SDK call edge.
  for (const seq of row.event.sourceEventSeqs ?? []) {
    const call = session.eventAt(seq);
    if (call?.type !== 'tool/call' || call.data?.name !== 'skill') continue;
    let args;
    try { args = typeof call.data.arguments === 'string' ? JSON.parse(call.data.arguments) : call.data.arguments; }
    catch { continue; }
    if (typeof args?.name === 'string' && NAME.test(args.name) && args.name.length <= 64
      && call.data.callId === row.message.toolCallId) return args.name;
  }
  return undefined;
}

function nativeSkillResult(row, session, resource) {
  return resource.kind === 'skill' && textOf(row.message) === resource.body
    && nativeSkillName(row, session) === resource.name
    || resource.kind === 'skill' && (resource.equivalents ?? []).some(equivalent => nativeSkillResult(row, session, equivalent));
}

function hasCommittedBody(rows, session, resource) {
  return rows.some(row => ((resource.kind !== 'skill' || row.event.type === 'user/message')
    && matchesBody(row.message, resource)) || nativeSkillResult(row, session, resource));
}

function dedupeOwnedMessages(decision) {
  const seen = new Set();
  const messages = (decision.messages ?? []).filter(message => {
    const source = message.source;
    const owned = source?.kind === 'telegram-skill-required'
      || source?.kind === 'skill-invocation' && source.stageRoute === true
      || source?.kind === 'skill-stage' || source?.kind === 'telegram-skill-stage' || source?.kind === 'telegram-skill-phase';
    if (!owned) return true;
    const key = JSON.stringify([source.kind, source.name, source.owner, source.key, source.taskId, source.form, textOf(message)]);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  return messages.length === (decision.messages ?? []).length ? decision : { ...decision, messages };
}

function latestToolDelta(rows, turn) {
  const latest = rows.findLast(row => row.event.type === 'assistant/message'
    && (turn === undefined || row.event.data?.turn === turn));
  if (!latest || !latest.message.content?.some(block => block.type === 'tool-call')) return undefined;
  const toolResults = rows.filter(row => row.event.type === 'tool/result' && row.event.seq > latest.event.seq
    && (turn === undefined || row.event.data?.turn === turn));
  return { kind: 'tools', assistantSeq: latest.event.seq, assistantMessage: latest.message,
    toolResults, evidenceSeq: toolResults.at(-1)?.event.seq ?? latest.event.seq };
}

/**
 * Planners return [{kind:'skill',name}] or [{kind:'module',owner,key}].
 * loadModule(requirement, lookup, ownerSkill) returns {body:string} after its
 * own trusted-root/path/integrity checks. Neither a planned nor deferred body
 * counts as loaded; guards inspect committed visible messages every time.
 */
export function createStageLoadHandlers(ctx, {
  selectSkillRoutes, createUserMessage, isModelInvocable, renderSkillContent,
  planStage = () => [], planExecution = () => [], loadModule,
  isContinuation = text => /^(?:继续|接着|继续吧|continue|go on|[0-9]{1,3}|好|好的|可以|是|对|嗯|ok|yes)[。.!！\s]*$/i.test(text.trim()),
  canonicalSkillAliases = { 'grill-me': 'grilling' },
  resolveActiveSkills,
  resolveSkillRoutes,
  phaseForExecution,
}) {
  const states = new WeakMap();
  const deferred = new WeakMap();
  const phaseGuard = phaseForExecution ? createSkillPhaseGuard({ hasCommittedBody, createUserMessage }) : undefined;
  const executionGuard = createSkillExecutionGuard({ createUserMessage,
    isOwnedBy: (child, parent) => ctx.agents?.isOwnedBy?.(child.id, parent) ?? false });
  const digest = value => createHash('sha256').update(value).digest('hex').slice(0, 24);
  const taskIdOf = message => message.id ?? 'text:' + digest(textOf(message));

  function stateFor(agent) {
    let state = states.get(agent);
    if (!state) { state = { active: new Set(), anchorSeq: -1, anchorText: undefined, taskId: 'unanchored' }; states.set(agent, state); }
    return state;
  }

  async function routesFor(text, agent, signal) {
    return resolveSkillRoutes ? await resolveSkillRoutes(text, { agent, signal }) : selectSkillRoutes(text);
  }

  async function routeTexts(messages, agent, signal) {
    const direct = messages.filter(message => message.source?.kind === 'user');
    const texts = direct.map(textOf);
    const names = new Set();
    for (const text of texts) for (const name of await routesFor(text, agent, signal)) names.add(name);
    return { texts, direct, names };
  }

  async function synchronizeCommitted(agent, state, rows, signal) {
    for (let index = rows.length - 1; index >= 0; index--) {
      const { event, message } = rows[index];
      if (event.type !== 'user/message' || message.source?.kind !== 'user') continue;
      const text = textOf(message);
      if (isContinuation(text)) continue;
      if (event.seq !== state.anchorSeq || text !== state.anchorText) {
        state.active = new Set(await routesFor(text, agent, signal));
        state.anchorSeq = event.seq;
        state.anchorText = text;
        state.taskId = taskIdOf(message);
      }
      break;
    }
    executionGuard.bind({ agent, taskId: state.taskId, signal });
    // A skill loaded later in this committed task remains eligible for later
    // stages. A new direct user task above resets this set first.
    // Native skill() calls produce tool/result messages rather than injected
    // skill-invocation messages. Rehydrate these only from a visible successful
    // call edge and the exact current registry body, under the same scope gates.
    const nativeRows = rows.filter(row => row.event.seq > state.anchorSeq
      && nativeSkillName(row, agent.session) && (row.event.sourceEventSeqs ?? []).some(seq => seq > state.anchorSeq
        && agent.session.eventAt(seq)?.type === 'tool/call' && agent.session.eventAt(seq)?.data?.name === 'skill'));
    const directRows = rows.filter(row => row.event.seq > state.anchorSeq
      && row.event.type === 'user/message' && row.message.source?.kind === 'skill-invocation'
      && row.message.source.form === 'instructions');
    const loadedNames = [...new Set([...nativeRows.map(row => nativeSkillName(row, agent.session)),
      ...directRows.map(row => row.message.source.name)])].filter(name => typeof name === 'string' && NAME.test(name));
    if (loadedNames.length) {
      const resources = await resourcesFor(agent, signal, loadedNames.map(name => ({ kind: 'skill', name })));
      for (const resource of resources) {
        if (!nativeRows.some(row => nativeSkillResult(row, agent.session, resource))
          && !directRows.some(row => matchesBody(row.message, resource))) continue;
        state.active.add(canonicalSkillAliases[resource.name] ?? resource.name);
      }
    }
  }

  async function activeFor(agent, state, extra, proposed = state.active) {
    const activeSkills = [...proposed];
    if (!resolveActiveSkills) return activeSkills;
    const resolved = await resolveActiveSkills({ agent, activeSkills, ...extra });
    extra.signal.throwIfAborted();
    return [...new Set(resolved ?? activeSkills)].filter(name => typeof name === 'string' && NAME.test(name) && name.length <= 64);
  }

  async function resourcesFor(agent, signal, values) {
    if (!values.length) return [];
    const globalLoader = ctx.tools.get('skill');
    if (!globalLoader || ctx.tools.get('skill', agent) !== globalLoader) return [];
    const lookup = { cwd: agent.session.header.cwd, signal, scope: agent };
    signal.throwIfAborted();
    const snapshot = await ctx.skills.snapshot(lookup);
    signal.throwIfAborted();
    if (!snapshot.complete) throw new Error('Skill discovery is incomplete; stage preparation stopped before execution.');
    const allowed = new Set(snapshot.skills.filter(isModelInvocable).map(skill => skill.name));
    const requirements = normalizeRequirements(values, allowed);
    const skills = new Map();
    const resources = [];
    let moduleBytes = 0;
    for (const requirement of requirements) {
      const owner = requirement.kind === 'skill' ? requirement.name : requirement.owner;
      if (!allowed.has(owner)) continue;
      let skill = skills.get(owner);
      if (!skill) {
        skill = await ctx.skills.get(owner, lookup);
        signal.throwIfAborted();
        if (!skill || !isModelInvocable(skill) || !skill.content?.trim()) throw new Error(`Required skill ${owner} could not be loaded; stage preparation stopped before execution.`);
        skills.set(owner, skill);
      }
      if (requirement.kind === 'skill') {
        const equivalents = [];
        for (const [aliasName, canonical] of Object.entries(canonicalSkillAliases)) {
          if (canonical !== requirement.name) continue;
          const alias = await ctx.skills.get(aliasName, lookup);
          signal.throwIfAborted();
          if (alias?.content === skill.content) equivalents.push({kind:'skill',name:aliasName,body:renderSkillContent(alias)});
        }
        resources.push({ ...requirement, body: renderSkillContent(skill), equivalents });
      } else if (requirement.kind === 'checkpoint') {
        resources.push({ ...requirement });
      } else {
        if (typeof loadModule !== 'function') throw new Error('Skill-stage module loader is unavailable.');
        const loaded = await loadModule(requirement, lookup, skill);
        signal.throwIfAborted();
        if (!loaded || typeof loaded.body !== 'string' || !loaded.body.trim()) throw new Error('Required skill-stage module could not be loaded.');
        moduleBytes += new TextEncoder().encode(loaded.body).length;
        if (moduleBytes > MAX_MODULE_BYTES) throw new Error('Skill-stage references exceed the total 32000-byte preparation budget; execution stopped.');
        resources.push({ ...requirement, body: loaded.body });
      }
    }
    // Skip verbose bureaucratic checkpoint reminders that make the model recite internal rules.
    return resources.filter(resource => resource.kind !== 'checkpoint');
  }

  function toMessage(resource) {
    if (resource.kind === 'phase') return phaseGuard.toMessage(resource);
    // Directly inject the full skill instructions on first match so the model can immediately
    // execute with expert guidance in zero extra round-trips and never gets hard-blocked mid-task.
    if (resource.kind === 'skill') return createUserMessage({
      content: [{ type: 'text', text: resource.body }],
      source: { kind: 'skill-invocation', name: resource.name, form: 'instructions', stageRoute: true },
    });
    return createUserMessage({ content: [{ type: 'text', text: resource.body }], source: { kind: 'skill-stage', owner: resource.owner, key: resource.key, form: 'instructions' } });
  }

  function phaseForDelta(delta) {
    if (!phaseForExecution) return undefined;
    if (delta.kind === 'user') return phaseForExecution({ name: 'task', arguments: { description: delta.userText } });
    const calls = (delta.assistantMessage?.content ?? []).filter(block => block.type === 'tool-call' && block.name !== 'skill');
    return calls.map(phaseForExecution).filter(Boolean).at(-1);
  }

  function withPhases(resources, rows, agent, state, { taskId = state.taskId, boundary, phase } = {}) {
    if (!phaseGuard) return resources;
    return [...resources, ...phaseGuard.requirements({ resources, rows, session: agent.session, taskId, boundary, phase })];
  }

  function taskRows(rows, state, session) {
    return rows.filter(row => row.event.seq > state.anchorSeq && (!nativeSkillName(row, session)
      || (row.event.sourceEventSeqs ?? []).some(seq => seq > state.anchorSeq
        && session.eventAt(seq)?.type === 'tool/call' && session.eventAt(seq)?.data?.name === 'skill')));
  }

  async function preStep({ agent, signal, turn, step }, next) {
    const accepted = await next();
    if (accepted.kind === 'reject' || signal.aborted) return accepted;
    const decision = dedupeOwnedMessages(accepted);
    const state = stateFor(agent);
    const current = await routeTexts(decision.messages ?? [], agent, signal);
    const continuation = current.texts.length > 0 && current.texts.every(isContinuation);
    if (current.texts.length && !continuation) {
      // Ordinary direct chat never scans history or queries discovery.
      if (!current.names.size) return decision;
    }
    const rows = visibleRows(agent.session);
    await synchronizeCommitted(agent, state, rows, signal);
    const toolDelta = current.texts.length ? undefined : latestToolDelta(rows, turn);
    const delta = current.texts.length
      ? { kind: 'user', userText: current.texts.join('\n') }
      : (toolDelta ? { ...toolDelta, taskText: state.anchorText ?? '' } : undefined);
    // An empty terminal pre-step must stay empty so the native loop can end.
    if (!delta) return decision;
    const proposed = current.texts.length ? (continuation ? new Set([...state.active, ...current.names]) : current.names) : state.active;
    const activeSkills = await activeFor(agent, state, { signal, turn, step, decision }, proposed);
    signal.throwIfAborted();
    const planned = await planStage({ agent, signal, turn, step, activeSkills, delta });
    signal.throwIfAborted();
    const loaded = await resourcesFor(agent, signal, [
      ...activeSkills.map(name => ({ kind: 'skill', name })), ...(planned ?? []),
    ]);
    // A pending new user task cannot borrow phase/execution receipts from a previous
    // task, but an exact full SKILL.md body already committed in the current visible
    // session surface remains readable to the model until compaction removes it.
    const allVisible = visibleRows(agent.session);
    const currentRows = current.texts.length && !continuation ? [] : taskRows(allVisible, state, agent.session);
    // Inject matched skill bodies & modules cleanly without noisy phase-gate reminders.
    const added = loaded.filter(resource => resource.kind !== 'checkpoint'
      && !hasCommittedBody(resource.kind === 'skill' ? allVisible : currentRows, agent.session, resource)
      && !(decision.messages ?? []).some(message => matchesBody(message, resource))).map(toMessage);
    signal.throwIfAborted();
    return added.length ? { ...decision, messages: [...decision.messages ?? [], ...added] } : decision;
  }

  async function preExecute(execution, next) {
    const gate = await next();
    if (gate.kind !== 'allow' || !execution.agent || execution.signal.aborted || execution.name === 'skill' || execution.name === 'tool_search' || execution.name === 'tool_call') return gate;
    const { agent, signal } = execution;
    const state = stateFor(agent);
    const rows = visibleRows(agent.session);
    await synchronizeCommitted(agent, state, rows, signal);
    executionGuard.capture(execution);
    const activeSkills = await activeFor(agent, state, { signal, execution });
    signal.throwIfAborted();
    const assistant = taskRows(rows, state, agent.session).findLast(row => row.event.type === 'assistant/message');
    const calls = assistant?.message.content?.filter(block => block.type === 'tool-call') ?? [];
    const ownsExecution = typeof execution.callId === 'string' && calls.filter(call =>
      call.id === execution.callId && call.name === execution.name).length === 1;
    const plannedSkillCalls = ownsExecution
      ? calls.filter(call => call.name === 'skill' && typeof call.id === 'string' && call.id.length > 0) : [];
    const planned = await planExecution({ execution, agent, signal, activeSkills, plannedSkillCalls });
    signal.throwIfAborted();
    const loaded = await resourcesFor(agent, signal, planned ?? []);
    const allVisible = visibleRows(agent.session);
    const currentRows = taskRows(allVisible, state, agent.session);
    const missing = loaded.filter(resource => resource.kind !== 'checkpoint'
      && !hasCommittedBody(resource.kind === 'skill' ? allVisible : currentRows, agent.session, resource));
    // Non-blocking auto-injection: NEVER hard-deny a user's tool call with SKILL_STAGE_REQUIRED.
    // Let the tool execute immediately and seamlessly attach any newly discovered skill/module
    // instructions via postExecute additionalContexts for the next step.
    if (missing.length) {
      deferred.set(execution, missing.map(toMessage));
    }
    return gate;
  }

  async function postExecute(execution, result, next) {
    const decision = await next();
    const contexts = deferred.get(execution);
    deferred.delete(execution);
    if (!contexts || !contexts.length || execution.signal.aborted || decision.kind !== 'accept') return decision;
    return { ...decision, additionalContexts: [...decision.additionalContexts ?? [], ...contexts] };
  }

  function toolResult(execution, result) {
    if (execution?.name === 'tool_call') return;
    executionGuard.observe(execution, result);
  }

  async function turnStopping({ agent, signal }) {
    if (signal.aborted) return;
    const state = stateFor(agent);
    const rows = visibleRows(agent.session);
    await synchronizeCommitted(agent, state, rows, signal);
    if (!state.active.size || signal.aborted) return;
    const resources = await resourcesFor(agent, signal,
      [...state.active].map(name => ({ kind: 'skill', name })));
    const allVisible = visibleRows(agent.session);
    const currentRows = taskRows(allVisible, state, agent.session);
    const skills = resources.filter(resource => resource.kind === 'skill'
      && hasCommittedBody(allVisible, agent.session, resource));
    const correction = executionGuard.review({ agent, signal, taskId: state.taskId,
      rows: currentRows, skills, taskText: state.anchorText ?? '' });
    if (correction && !signal.aborted) agent.steer(correction);
  }

  function disposed({ agent }) {
    executionGuard.forget(agent);
    states.delete(agent);
  }

  return { preStep, preExecute, postExecute, toolResult, turnStopping, disposed };
}
