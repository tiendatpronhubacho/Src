import { boundedPromptContinuityRange, BULK_PRESERVE_RECENT_HUMAN, DEADLOCK_PRESERVE_RECENT_HUMAN } from './prompt-continuity-compaction.mjs';

/** The adapter exposes this turn's capacity with the external prompt already reserved. */
export function inputPolicy(info, reservedCompletionTokens, configuredSummaryTokens = 65536) {
  const limit = info?.context?.contextWindow;
  const modelMaxTokens = info?.defaultMaxTokens;
  if (!Number.isSafeInteger(limit) || limit < 2
      || !Number.isSafeInteger(reservedCompletionTokens) || reservedCompletionTokens < 0 || reservedCompletionTokens >= limit
      || !Number.isSafeInteger(configuredSummaryTokens) || configuredSummaryTokens < 1
      || (modelMaxTokens !== undefined && (!Number.isSafeInteger(modelMaxTokens) || modelMaxTokens < 1))) {
    throw new Error('Invalid dynamic input-token budget');
  }
  const summaryMaxTokens = Math.min(configuredSummaryTokens, modelMaxTokens ?? configuredSummaryTokens, limit - 1);
  const threshold = limit - reservedCompletionTokens;
  const summaryHeadroom = Math.min(4096, Math.max(1, Math.floor((limit - summaryMaxTokens) * .05)));
  // CJK text tokenizes at ~2.0-2.6x denser than the chars/4 heuristic meter.
  // Scale the heuristic summary input budget by 0.40 so real prompt_tokens on
  // Chinese mega-sessions stay strictly below adapter contextWindow (preventing
  // pi-ai client-side context overflow on summarization calls).
  const rawSummaryBudget = limit - summaryMaxTokens - summaryHeadroom;
  const summaryInputBudget = Math.max(4096, Math.floor(rawSummaryBudget * 0.40));
  return Object.freeze({ limit, threshold, summaryMaxTokens, summaryHeadroom,
    summaryInputBudget,
    retainTokens: Math.min(16000, Math.floor(threshold * .16)), maxPasses: 32, maxSummaryRejections: 6 });
}

function failure(code) { return Object.assign(new Error(code), { code }); }

/** Returns a bounded safe span while retaining recent conversation continuity. */
export function boundedRange(session, measurement, pairing, { budget, retainTokens, preserveRecentHuman = BULK_PRESERVE_RECENT_HUMAN, preferPrefix = true }) {
  return boundedPromptContinuityRange(session, measurement, pairing, { budget, retainTokens, preserveRecentHuman, preferPrefix });
}

function selectPrefixCompactableRange(session, measurement, retainTokens, pairing) {
  const pricedNodes = measurement.nodes;
  if (!pricedNodes.length) return null;
  const surfaceNodes = session.surface.nodes;
  if (surfaceNodes.length !== pricedNodes.length) return null;
  const head = session.eventAt(surfaceNodes[0]);
  const firstIdx = head?.type === 'system/message' ? 1 : 0;
  let accumulated = 0;
  let keepFromIdx = pricedNodes.length;
  for (let index = pricedNodes.length - 1; index >= 0; index -= 1) {
    accumulated += pricedNodes[index].tokens;
    keepFromIdx = index;
    if (accumulated >= retainTokens) break;
  }
  if (keepFromIdx <= firstIdx) return null;
  while (keepFromIdx > firstIdx) {
    if (pairing.before(session, surfaceNodes[keepFromIdx])) break;
    keepFromIdx -= 1;
  }
  if (keepFromIdx <= firstIdx) return null;
  return { start: surfaceNodes[firstIdx], end: surfaceNodes[keepFromIdx - 1] };
}

/** Native compactRegion still owns checks, locks, summary, source log and commit. */
export function createInputBoundedCompactionEngine(Base, pairing) {
  return class InputBoundedCompactionEngine extends Base {
    async summarize(input, agent, signal) {
      const route = agent.session.requestHeader()?.config ?? agent.options;
      if (!route?.provider || !route?.model) return super.summarize(input, agent, signal);
      const override = this.config.modelPolicies?.find(p => p.provider === route.provider && p.model === route.model);
      const provider = override?.summarizationProvider ?? this.config.summarizationProvider;
      const model = override?.summarizationModel ?? this.config.summarizationModel;
      const info = await this.ctx.llm.resolveModelInfo(provider || route.provider, model || route.model, signal);
      const configured = override?.maxTokens ?? this.config.maxTokens;
      const policy = inputPolicy(info, 0, configured);
      const scoped = Object.create(this);
      scoped.config = { ...this.config, maxTokens: policy.summaryMaxTokens,
        modelPolicies: (this.config.modelPolicies ?? []).map(p => p === override ? { ...p, maxTokens: policy.summaryMaxTokens } : p) };
      return Base.prototype.summarize.call(scoped, input, agent, signal);
    }
    async compactIfNeeded(agent, trigger, signal) {
      const route = agent.session.requestHeader()?.config;
      if (route?.provider !== 'telegram-openai') {
        return super.compactIfNeeded(agent, trigger, signal);
      }

      // Cache-friendly pressure compaction (2026-12-05):
      // Skip in-place toolResultPruner micro-pruning on pressure triggers (which broke
      // prefix KV cache while shaving only 2K-4K tokens and skipping real compaction),
      // and perform clean multi-pass bulk prefix consolidation so even legacy 700K
      // sessions deflate in one turn and then enjoy 30-80 turns of 99% KV cache hit.
      if (trigger === 'pressure') {
        const info = await this.ctx.llm.resolveModelInfo(route.provider, route.model, signal);
        const contextWindow = info?.context?.contextWindow;
        const reserved = route.maxTokens ?? info?.defaultMaxTokens ?? 0;
        const override = this.config.modelPolicies?.find(p => p.provider === route.provider && p.model === route.model);
        const headroom = override?.headroomTokens ?? this.config.headroomTokens ?? 32768;
        const thresholdRatio = override?.thresholdRatio ?? this.config.thresholdRatio ?? 0.7;
        const messageBudget = Number.isSafeInteger(contextWindow) ? contextWindow - reserved : 0;
        const pressureBudget = messageBudget - headroom;
        if (!Number.isSafeInteger(contextWindow) || messageBudget <= 0 || pressureBudget <= 0) {
          return super.compactIfNeeded(agent, trigger, signal);
        }
        const thresholdTokens = Math.floor(Math.min(contextWindow * thresholdRatio, pressureBudget));
        const retainRatio = override?.retainRatio ?? this.config.retainRatio ?? 0.16;
        const explicitRetain = override?.retainTokens ?? this.config.retainTokens;
        const retainTokens = explicitRetain !== undefined ? explicitRetain : Math.floor(messageBudget * retainRatio);
        if (retainTokens >= thresholdTokens) {
          return super.compactIfNeeded(agent, trigger, signal);
        }
        const meter = this.ctx.tokenMeter;
        let measurement = meter.measure(agent.session);
        if (measurement.totalTokens < thresholdTokens) return null;

        const maxPasses = (override?.compactionRetries ?? this.config.compactionRetries ?? 8) + 1;
        // Converge down to <= 55% of threshold (~66K) so we don't stop at 80-90% of threshold
        // and re-trigger compaction a few turns later; also stops cleanly on legacy mega-sessions
        // once actual remaining surface is compact (stale pre-compaction usage anchor resets on next call).
        const targetSurface = Math.floor(thresholdTokens * 0.55);
        let result = null;
        for (let pass = 0; pass < maxPasses; pass++) {
          signal?.throwIfAborted();
          const range = selectPrefixCompactableRange(agent.session, measurement, retainTokens, pairing);
          if (!range) return result;
          const beforeSurface = measurement.surfaceTokens;
          const beforeGen = agent.session.surface.replaceGeneration;
          result = await this.compactRegion(range.start, range.end, agent, signal);
          measurement = meter.measure(agent.session);
          if (measurement.totalTokens <= targetSurface) return result;
          if (measurement.surfaceTokens <= targetSurface && measurement.surfaceTokens < beforeSurface) return result;
          if (!(agent.session.surface.replaceGeneration > beforeGen) || !(measurement.surfaceTokens < beforeSurface)) {
            break;
          }
        }
        if (result !== null) return result;
        throw failure('PRESSURE_COMPACTION_NO_PROGRESS');
      }

      if (trigger !== 'context-overflow') {
        return super.compactIfNeeded(agent, trigger, signal);
      }

      const info = await this.ctx.llm.resolveModelInfo(route.provider, route.model, signal);
      const override = this.config.modelPolicies?.find(p => p.provider === route.provider && p.model === route.model);
      const policy = inputPolicy(info, route.maxTokens ?? info.defaultMaxTokens ?? 0, override?.maxTokens ?? this.config.maxTokens);
      const meter = this.ctx.tokenMeter;
      const pruner = this.ctx.get?.('toolResultPruner');
      if (pruner !== undefined) pruner.pruneSession(agent.session);
      let measurement = meter.measure(agent.session), result = null;
      let threshold = Math.min(policy.threshold, Math.floor(measurement.totalTokens * .8));
      let budget = Math.min(threshold, policy.summaryInputBudget), rejections = 0;
      for (let pass = 0; pass < policy.maxPasses; pass++) {
        signal?.throwIfAborted();
        let range = boundedRange(agent.session, measurement, pairing,
          { budget, retainTokens: policy.retainTokens, preserveRecentHuman: BULK_PRESERVE_RECENT_HUMAN, preferPrefix: true });
        range ??= boundedRange(agent.session, measurement, pairing,
          { budget, retainTokens: 0, preserveRecentHuman: BULK_PRESERVE_RECENT_HUMAN, preferPrefix: true });
        range ??= boundedRange(agent.session, measurement, pairing,
          { budget, retainTokens: 0, preserveRecentHuman: DEADLOCK_PRESERVE_RECENT_HUMAN, preferPrefix: true });
        if (!range) throw failure('INPUT_COMPACTION_NO_SAFE_PREFIX');
        const before = measurement.totalTokens, generation = agent.session.surface.replaceGeneration;
        try {
          result = await this.compactRegion(range.start, range.end, agent, signal);
        } catch (error) {
          signal?.throwIfAborted();
          if (error?.code !== 'CONTEXT_WINDOW_EXCEEDED'
              || agent.session.surface.replaceGeneration !== generation
              || rejections++ >= policy.maxSummaryRejections) throw error;
          budget = Math.floor(budget / 2);
          threshold = Math.min(threshold, budget);
          if (budget < 1024) throw failure('INPUT_COMPACTION_NO_SAFE_PREFIX');
          pass--;
          continue;
        }
        measurement = meter.measure(agent.session);
        if (!(agent.session.surface.replaceGeneration > generation) || !(measurement.totalTokens < before)) {
          throw failure('INPUT_COMPACTION_DID_NOT_SHRINK');
        }
        if (measurement.totalTokens < threshold) return result;
      }
      throw failure('INPUT_COMPACTION_PASS_LIMIT');
    }
  };
}
