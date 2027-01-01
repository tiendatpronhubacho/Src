import BasicCompactionEngine from '@deepseek-ai/dsh-compaction-basic';
import { toolPairingBalancedBefore, toolPairingBalancedAfter } from '@deepseek-ai/dsh-compaction';
import { createInputBoundedCompactionEngine, inputPolicy } from './input-bounded-compaction-core.mjs';
import { createPromptContinuityCompactionEngine } from './prompt-continuity-compaction.mjs';

export default function inputBoundedCompaction(ctx, config = {}) {
  const pairing = { before: toolPairingBalancedBefore, after: toolPairingBalancedAfter };
  const Bounded = createInputBoundedCompactionEngine(BasicCompactionEngine, pairing);
  const Engine = createPromptContinuityCompactionEngine(Bounded, pairing, inputPolicy);
  ctx.plugin(Engine, config);
}
inputBoundedCompaction.inject = ['llm', 'tokenMeter', 'sessions'];
