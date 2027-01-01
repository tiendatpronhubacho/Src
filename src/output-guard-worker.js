import { parentPort, workerData } from 'node:worker_threads';
import { createSensitiveOutputGuard } from './sensitive-output.js';
import { createSkillDisclosureGuard } from './skill-disclosure-guard.js';

const MAX_SCOPE_GUARDS = 256;

let confidentialGuard;
let skillDisclosure;
const scopeGuards = new Map();

function getScopeGuard(secret) {
  let guard = scopeGuards.get(secret);
  if (guard) {
    scopeGuards.delete(secret);
    scopeGuards.set(secret, guard);
    return guard;
  }
  guard = createSensitiveOutputGuard({ secrets: [secret] });
  if (scopeGuards.size >= MAX_SCOPE_GUARDS) scopeGuards.delete(scopeGuards.keys().next().value);
  scopeGuards.set(secret, guard);
  return guard;
}

async function init() {
  try {
    confidentialGuard = createSensitiveOutputGuard(workerData.confidentialConfig);
    skillDisclosure = await createSkillDisclosureGuard({
      corpusPath: workerData.corpusPath,
      scannerPath: workerData.scannerPath,
      artifactScanEnabled: false,
    });
    parentPort.postMessage({ type: 'ready' });
  } catch {
    // Never leak private configuration or corpus details across thread boundaries.
    parentPort.postMessage({ type: 'init-failed' });
    process.exit(1);
  }
}

parentPort.on('message', (message) => {
  const id = message?.id;
  if (!confidentialGuard || !skillDisclosure) {
    parentPort.postMessage({ id, ok: false });
    return;
  }
  try {
    const { text, options = {}, scopeSecret } = message;
    const safe = confidentialGuard.sanitize(text, options);
    const scoped = typeof scopeSecret === 'string' && scopeSecret.length >= 4
      ? getScopeGuard(scopeSecret).sanitize(safe, options)
      : safe;
    const result = skillDisclosure.sanitize(scoped, options);
    parentPort.postMessage({ id, ok: true, result });
  } catch {
    parentPort.postMessage({ id, ok: false });
  }
});

void init();
