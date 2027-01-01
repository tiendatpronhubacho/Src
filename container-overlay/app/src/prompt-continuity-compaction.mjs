// Keep native locking, durability, checkpoint framing, billing and shrink checks.
// SDK jsonrpc-server prompt() assigns source.kind="user". Automated user-role
// messages have their own kinds; never infer human origin from their text.
function failure(code) { return Object.assign(new Error(code), { code }); }
function numeric(value) { return Number.isFinite(value) && value >= 0; }
// Pinned to the shipped native summarizer. QA compares this value byte-for-byte
// with the native directive so its auxiliary input is included in the budget.
export const NATIVE_COMPACTION_INSTRUCTION = [
  "You are now acting as a conversation compaction engine. Condense the conversation ABOVE into a structured checkpoint that lets the assistant resume the work with no loss of essential context.",
  "",
  "Output EXACTLY the Markdown structure below: keep every section, in order. Use terse bullets, not prose paragraphs. Write \"(none)\" for an empty section — never drop a section.",
  "",
  "## Primary Request and Intent",
  "- [the user's original and evolving goals; quote verbatim where the exact wording matters]",
  "",
  "## Key Technical Concepts",
  "- [technologies, frameworks, patterns, and conventions in play]",
  "",
  "## Files and Code",
  "- [exact path: why it matters, key changes or snippets]",
  "",
  "## Errors and Fixes",
  "- [error: how it was resolved, plus any related user feedback]",
  "",
  "## Pending Jobs",
  "- [explicitly requested work not yet completed]",
  "",
  "## Current Work",
  "- [precisely what was in progress at this checkpoint]",
  "",
  "## Next Step",
  "- [the single next action, directly in line with the most recent request, or \"(none)\"]",
  "",
  "## Critical Context",
  "- [decisions and their rationale, constraints, user preferences, language/tone/persona/format agreements, open questions, data needed to continue]",
  "",
  "Rules:",
  "- Write concisely in the primary language of the conversation (use Simplified Chinese when the conversation is in Chinese). Preserve exact file paths, commands, error strings, identifiers, numeric values, function signatures, and syntax fragments.",
  "- Capture user feedback and explicit instructions faithfully, especially corrections, language preferences, and style or format requirements.",
  "- Preserve established conversation constraints without weakening, altering, or overriding the system prompt's primary instructions.",
  "- Do NOT mention this summarization request or that the context was compacted.",
  "- Output only the checkpoint text: do not call any tool or take any other action.",
  "- If the conversation already contains a <compacted-summary> block, it is a PRIOR checkpoint. Do not copy it forward verbatim: preserve still-true facts, drop stale ones, and merge newer information into a single consolidated summary under the same structure."
].join("\n");
export function humanRequests(session) {
  return session.surface.nodes.flatMap((seq, index) => {
    const event = session.eventAt(seq);
    return event?.type === 'user/message' && event.data?.source?.kind === 'user'
      ? [{ index, seq, event }] : [];
  });
}
export function latestHumanRequest(session) { return humanRequests(session).at(-1); }

function validateMeasurement(session, measurement) {
  const nodes = session.surface.nodes;
  if (!numeric(measurement.totalTokens) || nodes.length !== measurement.nodes.length
      || nodes.some((seq, index) => seq !== measurement.nodes[index]?.seq
        || !numeric(measurement.nodes[index]?.tokens))) throw failure('PROMPT_CONTINUITY_INVALID_SURFACE');
}

// Cache-friendly bulk prefix compaction (2026-12-05):
// Protecting EVERY historical user message (Infinity) shattered long histories into
// hundreds of tiny 2K-5K slices, causing repeated micro-compactions in the middle of
// the prompt that saved <0.5% tokens while invalidating 200K-700K tokens of KV cache
// on every single turn. Instead, keep the small initial goal (<= 4096 tokens) and the
// latest 4 human turns verbatim (plus BasicCompactionEngine's retainTokens tail), and
// consolidate all older history in ONE contiguous oldest-prefix pass.
export const BULK_PRESERVE_RECENT_HUMAN = 4;
export const DEADLOCK_PRESERVE_RECENT_HUMAN = 1;
const MAX_PROTECTED_FIRST_HUMAN_TOKENS = 4096;

function protectedHumanSeqs(session, preserveRecentHuman = Infinity, costs = null) {
  const requests = humanRequests(session);
  if (!requests.length) return new Set();
  if (!Number.isFinite(preserveRecentHuman)) {
    return new Set(requests.map(request => request.seq));
  }
  const recentCount = Math.max(1, preserveRecentHuman);
  const keep = [...requests.slice(-recentCount)];
  const firstReq = requests[0];
  if (firstReq && !keep.some(item => item.seq === firstReq.seq)) {
    const firstCost = costs ? (costs[firstReq.index] ?? 0) : 0;
    if (firstCost <= MAX_PROTECTED_FIRST_HUMAN_TOKENS) {
      keep.unshift(firstReq);
    }
  }
  return new Set(keep.map(request => request.seq));
}
function safeSpans(session, first, last, pairing, preserveRecentHuman = Infinity, costs = null) {
  const nodes = session.surface.nodes, spans = [];
  const protectedSeqs = protectedHumanSeqs(session, preserveRecentHuman, costs);
  let begin = first;
  for (let index = first; index <= last + 1; index++) {
    if (index <= last && !protectedSeqs.has(nodes[index]) && session.eventAt(nodes[index])?.type !== 'system/message') continue;
    let start = begin, end = index - 1;
    while (start <= end && !pairing.before(session, nodes[start])) start++;
    while (end >= start && !pairing.after(session, nodes[end])) end--;
    if (start <= end) spans.push({ first: start, last: end });
    begin = index + 1;
  }
  return spans;
}
function nodeWeight(measurement, first, last) {
  return measurement.nodes.slice(first, last + 1).reduce((sum, node) => sum + node.tokens, 0);
}

// References are whole messages, bounded independently of the protected surface.
function referenceBudget(inputBudget) {
  return Math.min(2048, Math.max(0, Math.floor(inputBudget / 10)));
}
function summaryReferences(session, first, costs, selectedTokens, inputBudget) {
  const preceding = humanRequests(session).filter(request => request.index < first);
  const selected = [];
  let remaining = Math.min(referenceBudget(inputBudget), Math.floor(selectedTokens / 4));
  for (const request of [preceding.at(-1), preceding[0]]) {
    if (!request || selected.some(item => item.seq === request.seq)) continue;
    const cost = costs[request.index];
    if (cost > remaining) continue;
    selected.push(request);
    remaining -= cost;
  }
  return selected.sort((a, b) => a.index - b.index);
}

/** Protect every genuine user requirement, including short later corrections. */
export function preserveCurrentRequestRange(session, measurement, selected, pairing) {
  if (!selected) return null;
  validateMeasurement(session, measurement);
  const nodes = session.surface.nodes, first = nodes.indexOf(selected.start), last = nodes.indexOf(selected.end);
  if (first < 0 || last < first) throw failure('PROMPT_CONTINUITY_INVALID_SURFACE');
  const spans = safeSpans(session, first, last, pairing, BULK_PRESERVE_RECENT_HUMAN);
  spans.sort((a, b) => nodeWeight(measurement, b.first, b.last) - nodeWeight(measurement, a.first, a.last));
  return spans.length ? { start: nodes[spans[0].first], end: nodes[spans[0].last] } : null;
}

/** Bounded safe subranges. With preferPrefix=true, greedily packs from the oldest
 * valid prefix of each span so compaction produces one contiguous front checkpoint
 * instead of fragmenting the middle of the conversation and busting KV caches.
 */
export function boundedPromptContinuityRange(session, measurement, pairing,
    { budget, retainTokens, instructionTokens = 0, selected, costs = measurement.nodes.map(node => node.tokens), excludedSeqs = new Set(), preserveRecentHuman = Infinity, preferPrefix = false }) {
  validateMeasurement(session, measurement);
  if (!numeric(budget) || !numeric(retainTokens) || !numeric(instructionTokens)
      || costs.length !== measurement.nodes.length || costs.some(cost => !numeric(cost))) throw failure('PROMPT_CONTINUITY_INVALID_BUDGET');
  const nodes = session.surface.nodes;
  if (!nodes.length) return null;
  let first = 0, last = nodes.length - 1;
  if (selected) {
    first = nodes.indexOf(selected.start); last = nodes.indexOf(selected.end);
    if (first < 0 || last < first) throw failure('PROMPT_CONTINUITY_INVALID_SURFACE');
  } else if (retainTokens > 0) {
    let tail = 0;
    while (last >= first && tail < retainTokens) tail += measurement.nodes[last--].tokens;
  } else {
    last--;
  }
  if (last < first) return null;
  const candidates = [];
  const spanPrefixCandidates = [];
  const surfaceTotal = nodeWeight(measurement, 0, nodes.length - 1);
  const reqHeader = typeof session.requestHeader === 'function' ? session.requestHeader() : undefined;
  const estimatedTools = Array.isArray(reqHeader?.tools) && reqHeader.tools.length
    ? Math.ceil(JSON.stringify(reqHeader.tools).length / 4) + 4
    : Math.min(8192, Math.max(0, measurement.totalTokens - surfaceTotal));
  const fixed = estimatedTools
    + instructionTokens + (session.eventAt(nodes[0])?.type === 'system/message' ? costs[0] : 0);
  for (const span of safeSpans(session, first, last, pairing, preserveRecentHuman, costs)) {
    const overhead = fixed + referenceBudget(budget);
    let used = overhead, begin = span.first, weight = 0, fresh = 0;
    let earliestBegin = null;
    let bestPrefix = null;
    for (let index = span.first; index <= span.last; index++) {
      if (excludedSeqs.has(nodes[index])) {
        used = overhead; begin = index + 1; weight = 0; fresh = 0;
        continue;
      }
      const isFresh = position => session.eventAt(nodes[position])?.data?.source?.kind !== 'compact-checkpoint';
      used += costs[index];
      weight += measurement.nodes[index].tokens;
      if (isFresh(index)) fresh++;
      while (begin <= index && (used > budget || !pairing.before(session, nodes[begin]))) {
        used -= costs[begin]; weight -= measurement.nodes[begin].tokens;
        if (isFresh(begin)) fresh--;
        begin++;
      }
      if (begin <= index && (fresh > 0 || weight >= 512) && pairing.after(session, nodes[index])) {
        const cand = { first: begin, last: index, weight };
        candidates.push(cand);
        if (earliestBegin === null) earliestBegin = begin;
        if (begin === earliestBegin) bestPrefix = cand;
      }
    }
    if (bestPrefix) spanPrefixCandidates.push(bestPrefix);
  }
  if (preferPrefix && spanPrefixCandidates.length) {
    const maxWeight = Math.max(...spanPrefixCandidates.map(c => c.weight));
    // Pick the oldest prefix span whenever it is substantial (>= 8192 or >= 50% of heaviest span),
    // so multi-turn conversations always consolidate cleanly from the front; if only a newer tool
    // span holds the bulk of tokens (e.g. single-turn huge tool loop), compact that bulk span.
    const substantialOldest = spanPrefixCandidates.find(c => c.weight >= Math.min(8192, maxWeight) && c.weight >= maxWeight * 0.5);
    if (substantialOldest) return { start: nodes[substantialOldest.first], end: nodes[substantialOldest.last] };
    spanPrefixCandidates.sort((a, b) => b.weight - a.weight || a.first - b.first);
    return { start: nodes[spanPrefixCandidates[0].first], end: nodes[spanPrefixCandidates[0].last] };
  }
  candidates.sort((a, b) => b.weight - a.weight || a.first - b.first);
  return candidates.length ? { start: nodes[candidates[0].first], end: nodes[candidates[0].last] } : null;
}

/** Compose outside the existing bounded engine so route and overflow policies stay. */
export function createPromptContinuityCompactionEngine(Base, pairing, policyForInput) {
  return class PromptContinuityCompactionEngine extends Base {
    summarySelectionFailures = new WeakMap();
    async compactRegion(start, end, agent, signal) {
      signal?.throwIfAborted();
      const session = agent.session, meter = this.ctx.tokenMeter;
      let failedRegions = this.summarySelectionFailures.get(session);
      if (!failedRegions) this.summarySelectionFailures.set(session, failedRegions = new Map());
      let lastError;
      // Pass 1: bulk prefix consolidation preserving small initial goal + latest 4 human turns.
      // Adaptive budget backoff handles rare ultra-dense CJK/symbol spans if pi-ai detects overflow.
      let adaptiveBudget = null;
      for (let attempt = 0; attempt < 5; attempt++) {
        signal?.throwIfAborted();
        let measurement = meter.measure(session), range, costs, inputBudget;
        const route = session.requestHeader()?.config ?? agent.options;
        const override = this.config?.modelPolicies?.find(policy => policy.provider === route?.provider && policy.model === route?.model);
        const provider = override?.summarizationProvider ?? this.config?.summarizationProvider;
        const model = override?.summarizationModel ?? this.config?.summarizationModel;
        const selectionKey = JSON.stringify([provider || route?.provider, model || route?.model]);
        let excludedSeqs = failedRegions.get(selectionKey);
        if (!excludedSeqs) {
          if (failedRegions.size >= 4) failedRegions.delete(failedRegions.keys().next().value);
          failedRegions.set(selectionKey, excludedSeqs = new Set());
        }
        if (policyForInput) {
          if (!route?.provider || !route?.model) throw failure('PROMPT_CONTINUITY_NO_SUMMARY_ROUTE');
          const info = await this.ctx.llm.resolveModelInfo(provider || route.provider, model || route.model, signal);
          signal?.throwIfAborted();
          measurement = meter.measure(session);
          const policy = policyForInput(info, 0, override?.maxTokens ?? this.config.maxTokens);
          costs = measurement.nodes.map(node => {
            const message = session.deriveEventMessage(session.eventAt(node.seq));
            return Math.max(node.tokens, message === null ? 0 : meter.estimateMessage(message));
          });
          const instructionTokens = meter.estimateMessage({ role: 'user', content: [{ type: 'text', text: NATIVE_COMPACTION_INSTRUCTION }] });
          inputBudget = adaptiveBudget !== null ? Math.min(policy.summaryInputBudget, adaptiveBudget) : policy.summaryInputBudget;
          range = boundedPromptContinuityRange(session, measurement, pairing, {
            budget: inputBudget, retainTokens: 0, selected: { start, end }, costs, instructionTokens,
            excludedSeqs, preserveRecentHuman: BULK_PRESERVE_RECENT_HUMAN, preferPrefix: true,
          });
        } else {
          range = preserveCurrentRequestRange(session, measurement, { start, end }, pairing);
        }
        if (!range) break;
        const scoped = Object.create(this);
        const first = session.surface.nodes.indexOf(range.start), last = session.surface.nodes.indexOf(range.end);
        costs ??= measurement.nodes.map(node => node.tokens);
        inputBudget ??= Number.MAX_SAFE_INTEGER;
        scoped.promptContinuityRequests = summaryReferences(session, first, costs,
          nodeWeight(measurement, first, last), inputBudget)
          .map(request => session.deriveEventMessage(request.event));
        const generation = session.surface.replaceGeneration;
        try {
          return await Base.prototype.compactRegion.call(scoped, range.start, range.end, agent, signal);
        } catch (error) {
          signal?.throwIfAborted();
          const isOverflow = error?.code === 'CONTEXT_WINDOW_EXCEEDED'
            || /context overflow/i.test(error?.message ?? '');
          if (isOverflow && session.surface.replaceGeneration === generation && policyForInput && inputBudget > 4096) {
            lastError = error;
            adaptiveBudget = Math.max(4096, Math.floor(inputBudget / 2));
            continue;
          }
          if (!/^summary is not smaller than the shadowed content \(/.test(error?.message ?? '')
              || session.surface.replaceGeneration !== generation || !policyForInput) throw error;
          lastError = error;
          for (let index = first; index <= last; index++) excludedSeqs.add(session.surface.nodes[index]);
          while (excludedSeqs.size > 512) excludedSeqs.delete(excludedSeqs.values().next().value);
        }
      }
      // Deadlock fallback: relax to preserving only the latest active human request verbatim
      // (plus small initial goal if <= 4K), consolidating everything earlier into one checkpoint.
      const recoverableDeadlock = !lastError
        || lastError?.code === 'PROMPT_CONTINUITY_NO_SAFE_SPAN'
        || /^summary is not smaller than the shadowed content \(/.test(lastError?.message ?? '');
      if (policyForInput && recoverableDeadlock && humanRequests(session).length > DEADLOCK_PRESERVE_RECENT_HUMAN) {
        const relaxedExcluded = new Set();
        for (let fb = 0; fb < 2; fb++) {
          signal?.throwIfAborted();
          const route = session.requestHeader()?.config ?? agent.options;
          const override = this.config?.modelPolicies?.find(policy => policy.provider === route?.provider && policy.model === route?.model);
          const provider = override?.summarizationProvider ?? this.config?.summarizationProvider;
          const model = override?.summarizationModel ?? this.config?.summarizationModel;
          if (!route?.provider || !route?.model) break;
          const info = await this.ctx.llm.resolveModelInfo(provider || route.provider, model || route.model, signal);
          signal?.throwIfAborted();
          const measurement = meter.measure(session);
          const policy = policyForInput(info, 0, override?.maxTokens ?? this.config.maxTokens);
          const costs = measurement.nodes.map(node => {
            const message = session.deriveEventMessage(session.eventAt(node.seq));
            return Math.max(node.tokens, message === null ? 0 : meter.estimateMessage(message));
          });
          const instructionTokens = meter.estimateMessage({ role: 'user', content: [{ type: 'text', text: NATIVE_COMPACTION_INSTRUCTION }] });
          const inputBudget = policy.summaryInputBudget;
          const range = boundedPromptContinuityRange(session, measurement, pairing, {
            budget: inputBudget, retainTokens: 0, costs, instructionTokens,
            excludedSeqs: relaxedExcluded, preserveRecentHuman: DEADLOCK_PRESERVE_RECENT_HUMAN, preferPrefix: true,
          });
          if (!range) break;
          const scoped = Object.create(this);
          const first = session.surface.nodes.indexOf(range.start), last = session.surface.nodes.indexOf(range.end);
          scoped.promptContinuityRequests = summaryReferences(session, first, costs,
            nodeWeight(measurement, first, last), inputBudget)
            .map(request => session.deriveEventMessage(request.event));
          const generation = session.surface.replaceGeneration;
          try {
            return await Base.prototype.compactRegion.call(scoped, range.start, range.end, agent, signal);
          } catch (error) {
            signal?.throwIfAborted();
            if (!/^summary is not smaller than the shadowed content \(/.test(error?.message ?? '')
                || session.surface.replaceGeneration !== generation) throw error;
            lastError = error;
            for (let index = first; index <= last; index++) relaxedExcluded.add(session.surface.nodes[index]);
          }
        }
      }
      throw lastError ?? failure('PROMPT_CONTINUITY_NO_SAFE_SPAN');
    }
    async summarize(input, agent, signal) {
      const anchors = this.promptContinuityRequests;
      if (!anchors?.length) return super.summarize(input, agent, signal);
      const messages = [...input.messages];
      let position = 0;
      while (messages[position]?.role === 'system') position++;
      messages.splice(position, 0, ...anchors);
      return super.summarize({ ...input, messages }, agent, signal);
    }
    compactNow(agent, signal, sourceCommandId) {
      signal?.throwIfAborted();
      if (humanRequests(agent.session).length) throw failure('PROMPT_CONTINUITY_MANUAL_REQUIRES_SAFE_RANGE');
      return super.compactNow(agent, signal, sourceCommandId);
    }
  };
}
