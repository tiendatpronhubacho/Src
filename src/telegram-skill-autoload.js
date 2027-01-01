import { createUserMessage } from '@deepseek-ai/dsh-llm';
import { isModelInvocable, renderSkillContent } from '@deepseek-ai/dsh-skill';
import { automaticSkillNames, selectSkillRoutes } from './route-policy.js';
import { createStageLoadHandlers } from './stage-load-core.js';
import { createStagePolicy, isTaskContinuation } from './stage-policy.js';
import { createModuleCatalog } from './module-catalog.js';
import { phaseForExecution } from './skill-phase-policy.js';

export const name = 'telegram-skill-autoload';
export const inject = ['agents', 'tools', 'skills'];

/**
 * Existing first-message autoload plus bounded stage checks. The entrypoint
 * keeps the native registry/provider as the authority for every body.
 */
export function apply(ctx) {
  const catalog = createModuleCatalog({
    indexPath: new URL('./skill-module-index.json', import.meta.url),
  });
  const policy = createStagePolicy({
    ctx, catalog, automaticSkillNames,
    selectSkillRoutes, isModelInvocable,
  });
  const stage = createStageLoadHandlers(ctx, {
    selectSkillRoutes, createUserMessage, isModelInvocable, renderSkillContent,
    planStage: policy.planStage, planExecution: policy.planExecution,
    loadModule: policy.loadModule, isContinuation: isTaskContinuation,
    resolveSkillRoutes: policy.resolveSkillRoutes, phaseForExecution,
  });
  // A single loader owns initial and later preparation. The native skill tool
  // remains the only source of successful phase invocation receipts.
  ctx.on('agent/pre-step', stage.preStep, { prepend: true });
  ctx.on('tools/pre-execute', stage.preExecute, { prepend: true });
  ctx.on('tools/post-execute', stage.postExecute, { prepend: true });
}
