import { randomBytes } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { createModelRelay } from '../src/model-relay.js';
import { createIsolatedRuntime } from '../src/isolated-runtime.js';
import { telegramTurnText, newSessionId } from '../src/core.js';
import { runBilledTurn } from '../src/token-billing.js';
import { loadGlobalSystemPrompt } from '../src/global-system-prompt.js';
import { createTokenLedger, chargedTokens } from '../src/token-ledger.js';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { ServerResponse } from 'node:http';

function assessToolEvents(events, { path, marker }) {
  const calls = new Map();
  const checks = { toolCalls: 0, toolResults: 0, toolFailures: 0, bashSucceeded: false, readSucceeded: false, browserSucceeded: false, toolDiagnostics: [] };
  for (const event of events) {
    if (event.type === 'tool/call') {
      checks.toolCalls++;
      try { calls.set(event.data.callId, { name: event.data.name, args: JSON.parse(event.data.arguments) }); } catch {}
      continue;
    }
    if (event.type !== 'tool/result') continue;
    checks.toolResults++;
    const message = event.data.message;
    const call = calls.get(message?.toolCallId);
    const failed = message?.isError === true || !!event.data.error;
    const output = (message?.content || []).filter(block => block.type === 'text').map(block => block.text).join('\n');
    if (checks.toolDiagnostics.length < 20) checks.toolDiagnostics.push({
      name: /^[A-Za-z0-9_:-]{1,160}$/.test(call?.name || '') ? call.name : 'unknown',
      failed, detail: diagnostic({ message: output || event.data.error?.message || '' }),
    });
    if (failed) { checks.toolFailures++; continue; }
    if (!call || !call.args || typeof call.args !== 'object') continue;
    const text = (message.content || []).filter(block => block.type === 'text').map(block => block.text).join('\n');
    if (call.name === 'bash') {
      // The durable result renders process failures as markers rather than retaining exitCode.
      const failed = /^\[(?:exit code:|timed out |stopped:|killed by signal:|sandbox:|still running |background job)/m.test(text);
      if (failed) checks.toolFailures++;
      checks.bashSucceeded ||= !failed && call.args.run_in_background !== true
        && typeof call.args.command === 'string' && /\bpython(?:3)?\b/.test(call.args.command)
        && call.args.command.includes(path) && text.split(/\r?\n/).includes(marker + ':91');
    } else if (call.name === 'read') {
      const meta = event.data.meta;
      checks.readSucceeded ||= meta?.path === path && meta.totalLines === 1 && Array.isArray(meta.lines)
        && meta.lines.length === 1 && meta.lines[0].number === 1 && meta.lines[0].text === '91';
    } else if (call.name === 'mcp__playwright-mcp__browser_navigate') {
      let targetMatches = false;
      try { targetMatches = new URL(call.args.url).href === 'https://example.com/'; } catch {}
      checks.browserSucceeded ||= targetMatches && /^- Page URL: https:\/\/example\.com\/?\s*$/m.test(text)
        && /^- Page Title: Example Domain\s*$/m.test(text) && !/^- (?:HTTP status:|Page status: crashed)/m.test(text);
    }
  }
  return checks;
}

// Run as a transient service with the protected environment file. Output metadata only.
const records = [];
let probeLedger;
let probeLedgerDirectory;
let probeLedgerFile;
let initialAccount;
const ledger = {
  getAccount: userId => probeLedger.getAccount(userId),
  recordUsage: async (userId, tokens, options) => {
    const account = await probeLedger.recordUsage(userId, tokens, options);
    records.push({ tokens, chargedTokens: account.lastChargedTokens, incomplete: options.incomplete === true });
    return account;
  },
};
const relay = createModelRelay({
  ledger, authorize: async () => true, isAdmin: () => false,
  upstreamBaseUrl: process.env.TELEGRAM_LLM_BASE_URL,
  upstreamApiKey: process.env.TELEGRAM_LLM_API_KEY,
  model: process.env.TELEGRAM_LLM_MODEL,
  maxTokens: Number(process.env.TELEGRAM_LLM_MAX_TOKENS || 4096),
  systemPrompt: loadGlobalSystemPrompt(process.env.TELEGRAM_SYSTEM_PROMPT_FILE),
});
let isolated;
let scope;
const relayResponses = [];
const upstreamStatuses = [];
const upstreamTools = [];
const upstreamProtocols = [];
const nativeFetch = globalThis.fetch;
globalThis.fetch = async (...args) => {
  try {
    const names = (JSON.parse(args[1]?.body).tools || []).map(tool => tool.function?.name).filter(name => typeof name === 'string');
    upstreamTools.push({ count: names.length, browserNames: names.filter(name => /browser|mcp/i.test(name)) });
  } catch {}
  const response = await nativeFetch(...args);
  upstreamStatuses.push(response.status);
  if (process.env.TELEGRAM_PROBE_TRACE !== '1' || !response.body || !/text\/event-stream/i.test(response.headers.get('content-type') || '')) return response;
  const protocol = { frames: 0, done: false, eof: false, usagePlaceholders: 0, usage: [], usageSchemas: {}, finishReasons: [], errorTypes: {}, aborted: false };
  upstreamProtocols.push(protocol);
  args[1]?.signal?.addEventListener('abort', () => { protocol.aborted = true; }, { once: true });
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  function observe(text) {
    buffer += text;
    const frames = buffer.split(/\r?\n\r?\n/);
    buffer = frames.pop();
    for (const frame of frames) {
      const data = frame.split(/\r?\n/).filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n');
      if (!data) continue;
      if (data === '[DONE]') { protocol.done = true; continue; }
      protocol.frames++;
      try {
        const packet = JSON.parse(data);
        if (packet.usage === null) protocol.usagePlaceholders++;
        else if (packet.usage !== undefined) {
          const numericMetadata = value => typeof value === 'number' ? value : value === null ? null : typeof value;
          if (!protocol.firstPromptDetails && packet.usage?.prompt_tokens_details && typeof packet.usage.prompt_tokens_details === 'object') {
            protocol.firstPromptDetails = Object.fromEntries(Object.entries(packet.usage.prompt_tokens_details).slice(0, 16).map(([key, value]) => [key, numericMetadata(value)]));
          }
          const counters = Object.fromEntries(['total_tokens', 'prompt_tokens', 'completion_tokens'].map(key => [key, numericMetadata(packet.usage?.[key])]).concat([
            ['reasoning_tokens', numericMetadata(packet.usage?.completion_tokens_details?.reasoning_tokens)],
          ]));
          protocol.finalUsage = counters;
          if (protocol.usage.length < 3) protocol.usage.push(counters);
          const schema = JSON.stringify(Object.fromEntries(Object.entries(packet.usage).slice(0, 16).map(([key, value]) => [key, value === null ? 'null' : typeof value])));
          protocol.usageSchemas[schema] = (protocol.usageSchemas[schema] || 0) + 1;
        }
        if (Object.hasOwn(packet, 'error')) {
          const kind = packet.error === null ? 'null' : typeof packet.error;
          protocol.errorTypes[kind] = (protocol.errorTypes[kind] || 0) + 1;
        }
        for (const choice of packet.choices || []) if (['stop', 'tool_calls', 'length', 'content_filter'].includes(choice.finish_reason)) protocol.finishReasons.push(choice.finish_reason);
      } catch { protocol.parseErrors = (protocol.parseErrors || 0) + 1; }
    }
  }
  const body = new ReadableStream({
    async pull(controller) {
      try {
        const result = await reader.read();
        if (result.done) { observe(decoder.decode()); protocol.eof = true; controller.close(); }
        else { observe(decoder.decode(result.value, { stream: true })); controller.enqueue(result.value); }
      } catch (error) { protocol.readError = error?.name; controller.error(error); }
    },
    cancel(reason) { protocol.cancelledBeforeDone = !protocol.done; return reader.cancel(reason); },
  });
  return new Response(body, { status: response.status, headers: response.headers });
};
const nativeWriteHead = ServerResponse.prototype.writeHead;
ServerResponse.prototype.writeHead = function(status, ...args) {
  relayResponses.push({ status, scopeMatched: this.req?.headers.authorization === 'Bearer ' + scope?.apiKey });
  return nativeWriteHead.call(this, status, ...args);
};
const started = performance.now();
const probeNonce = randomBytes(8).toString('hex');
const probePath = '/user/workspace/probe-' + probeNonce + '.txt';
const bashMarker = 'bash-probe-' + probeNonce;
let streamed = false;
let complete = false;
let stage = 'billing-init';
function diagnostic(error) {
  return String(error?.message || '')
    .replace(/https?:\/\/[^\s'"<>]+/gi, '[url]')
    .replace(/(?:Bearer\s+)?[A-Za-z0-9_-]{30,}/g, '[redacted]')
    .replace(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g, '[address]')
    .replace(/(?:[A-Za-z]:[\\/]|\/)[^\s'"(),;<>]*/g, '[path]')
    .replace(/[\r\n\t\x00-\x1f\x7f]+/g, ' ')
    .slice(0, 220);
}
try {
  probeLedgerDirectory = await mkdtemp('/var/lib/deepseeknb/model-tools-ledger-probe-');
  probeLedgerFile = join(probeLedgerDirectory, 'probe-token-ledger.json');
  probeLedger = createTokenLedger({ file: probeLedgerFile, initialTokens: 50_000_000 });
  initialAccount = await probeLedger.ensureAccount('1');
  stage = 'relay-start';
  await relay.start();
  scope = relay.openScope('1');
  stage = 'runtime-start';
  isolated = createIsolatedRuntime({
    root: process.cwd(), userKey: process.env.TELEGRAM_RUNTIME_PROBE_KEY || randomBytes(12).toString('hex'), scopeKey: scope.apiKey,
    model: process.env.TELEGRAM_LLM_MODEL,
    contextWindow: Number(process.env.TELEGRAM_LLM_CONTEXT_WINDOW || 128000),
    maxTokens: Number(process.env.TELEGRAM_LLM_MAX_TOKENS || 4096),
  });
  await isolated.harness.start();
  const volumeVisible = await stat('/var/lib/deepseeknb/users/' + (process.env.TELEGRAM_RUNTIME_PROBE_KEY || '') + '/workspace').then(info => info.isDirectory()).catch(() => false);
  console.log(JSON.stringify({ volumeVisibleInProtectedService: volumeVisible }));
  if (process.env.TELEGRAM_RUNTIME_PROBE_KEY && !volumeVisible) throw new Error('Runtime volume was not visible');
  relay.beginTurn(scope.id);
  stage = 'model-turn';
  const result = await runBilledTurn({
    harness: isolated.harness, sessionId: newSessionId('tools-deployment-probe'),
    input: 'Use the bash tool in the foreground to run Python that calculates 7 * 13, writes only the computed number followed by a newline to ' + probePath + ', and prints exactly ' + bashMarker + ':91 to stdout. Then use the read tool to read that exact file. Also use the mcp__playwright-mcp__browser_navigate tool to open https://example.com and read the actual page title. Finally reply briefly with the computed number and page title. Actually use all three tools.',
    ledger, userId: '1', settleUsage: false,
    onAssistantText: ({text}) => { if (text && !complete) streamed = true; },
  });
  complete = true;
  await relay.endTurn(scope.id, { drain: true });
  stage = 'billing-verify';
  await probeLedger.flush();
  const reloadedLedger = createTokenLedger({ file: probeLedgerFile });
  const persistedAccount = await reloadedLedger.getAccount('1');
  const actualTokens = records.reduce((sum, record) => sum + record.tokens, 0);
  const expectedChargedTokens = records.reduce((sum, record) => sum + chargedTokens(record.tokens), 0);
  const billingPersisted = !!persistedAccount && persistedAccount.lifetime.upstreamTokens === actualTokens
    && persistedAccount.lifetime.messages === records.length && persistedAccount.pendingUsageTurns === 0;
  const billingCorrectlyCharged = !!persistedAccount && actualTokens > 0 && chargedTokens(10) === 14
    && initialAccount.balanceTokens - persistedAccount.balanceTokens === expectedChargedTokens
    && persistedAccount.lifetime.chargedTokens === expectedChargedTokens
    && records.every(record => record.chargedTokens === chargedTokens(record.tokens));
  const text = telegramTurnText(result);
  const types = [...new Set(result.events.map(event => event.type))];
  const toolChecks = assessToolEvents(result.events, { path: probePath, marker: bashMarker });
  const usageComplete = records.length > 0 && records.every(record => !record.incomplete);
  const probePassed = /\b91\b/.test(text) && /Example Domain/i.test(text)
    && toolChecks.bashSucceeded && toolChecks.readSucceeded && toolChecks.browserSucceeded && usageComplete
    && billingPersisted && billingCorrectlyCharged;
  console.log(JSON.stringify({
    realModelOk: true, probePassed, computedCorrectly: /\b91\b/.test(text), browserTitleCorrect: /Example Domain/i.test(text), toolsObserved: toolChecks.toolCalls, ...toolChecks,
    eventTypes: types, bodyStreamed: streamed, relayUsageRequests: records.length,
    actualTokens, chargedTokens: expectedChargedTokens, billingMultiplier: chargedTokens(10) / 10,
    usageComplete, billingPersisted, billingCorrectlyCharged, upstreamProtocols, upstreamTools,
    elapsedSeconds: Math.round((performance.now() - started) / 1000),
  }));
  if (!probePassed) process.exitCode = 1;
} catch (error) {
	console.log(JSON.stringify({ realModelOk: false, stage, elapsedSeconds: Math.round((performance.now() - started) / 1000), errorName: error.name, code: Number.isSafeInteger(error.code) || /^[A-Z_]+$/.test(error.code || '') ? error.code : undefined, detail: diagnostic(error), relayResponses, upstreamStatuses, upstreamProtocols, upstreamTools, usageRecords: records, usageRequests: records.length }));
  process.exitCode = 1;
} finally {
  if (scope) await relay.revoke(scope.id).catch(() => { process.exitCode = 1; });
  if (isolated) await isolated.close().catch(() => { process.exitCode = 1; });
  await relay.close().catch(() => { process.exitCode = 1; });
  await probeLedger?.flush().catch(() => { process.exitCode = 1; });
  if (probeLedgerDirectory) await rm(probeLedgerDirectory, { recursive: true, force: true }).catch(() => { process.exitCode = 1; });
}
