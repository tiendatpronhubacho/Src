import { createHash } from 'node:crypto';
import { request as httpRequest } from 'node:http';
import { readInput } from './remote-file-tools.js';

const GATEWAY = 'http://host.docker.internal:24082/process-ghidra';
const MAX_GHIDRA_INPUT = 200 * 1024 * 1024;
const MAX_OUTPUT = 16 * 1024 * 1024;
const MAX_RESPONSE = 24 * 1024 * 1024;
const INPUT_PATH = '/user/workspace/input.bin';
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const fail = code => Object.assign(new Error(code), { code });
const operationsOf = payload => payload.operations ?? [{ name: payload.name, arguments: payload.arguments ?? {} }];

// This fixed local gateway can remain silent throughout a long analysis. Its
// one deadline is the caller's AbortController; no fetch header/body deadline,
// pooled socket timeout, retry, or redirect may silently replace that budget.
export function requestGhidraGateway(url, options, { requestImpl = httpRequest } = {}) {
  return new Promise((resolve, reject) => {
    if (url !== GATEWAY || options?.method !== 'POST' || typeof options.body !== 'string') {
      reject(fail('REA_REMOTE_GHIDRA_ARGUMENTS_INVALID')); return;
    }
    if (options.signal?.aborted) { reject(fail('REA_CANCELLED')); return; }
    let request;
    try {
      request = requestImpl(new URL(GATEWAY), { method: 'POST', agent: false, timeout: 0,
        signal: options.signal,
        headers: { ...options.headers, 'content-length': Buffer.byteLength(options.body) } }, response => {
        if (response.statusCode >= 300 && response.statusCode < 400) {
          response.destroy(); request?.destroy();
          reject(fail('REA_REMOTE_GHIDRA_REDIRECT_REJECTED')); return;
        }
        // The native IncomingMessage stays a stream; boundedJson owns its
        // consumption limit. Native request signal cancellation also destroys
        // that stream while waiting for response headers or body completion.
        resolve({ ok: response.statusCode >= 200 && response.statusCode < 300, body: response });
      });
      request.once('error', () => reject(fail(options.signal?.aborted ? 'REA_CANCELLED' : 'REA_REMOTE_GHIDRA_UNAVAILABLE')));
      request.end(options.body);
    } catch {
      request?.destroy();
      reject(fail(options.signal?.aborted ? 'REA_CANCELLED' : 'REA_REMOTE_GHIDRA_UNAVAILABLE'));
    }
  });
}

export function isGhidraRequest(payload) {
  if (!object(payload)) return false;
  const operations = operationsOf(payload);
  return payload.action === 'analyze' && payload.provider === 'ghidra'
    || payload.action === 'call' && (payload.target?.provider_id === 'ghidra'
      || Array.isArray(operations) && operations.some(op => op?.name === 'open_binary' && op.arguments?.provider_id === 'ghidra'));
}

export function remoteGhidraRequest(payload) {
  if (!isGhidraRequest(payload)) throw fail('REA_REMOTE_GHIDRA_ARGUMENTS_INVALID');
  if (payload.action === 'analyze') {
    return { sourcePath: payload.path, request: { action: 'analyze', path: INPUT_PATH, provider: 'ghidra' } };
  }
  const operations = operationsOf(payload);
  if (!Array.isArray(operations) || !operations.length || operations.length > 32
      || operations.some(op => !object(op) || !object(op.arguments))) throw fail('REA_REMOTE_GHIDRA_ARGUMENTS_INVALID');
  let target = payload.target;
  const calls = [];
  for (const op of operations) {
    if (op.name === 'open_binary') {
      if (calls.length || target && (target.path !== op.arguments.path || target.provider_id !== 'ghidra'))
        throw fail('REA_REMOTE_GHIDRA_TARGET_MISMATCH');
      if (op.arguments.provider_id !== 'ghidra' || Object.keys(op.arguments).some(key => !['path', 'provider_id'].includes(key)))
        throw fail('REA_REMOTE_GHIDRA_ARGUMENTS_INVALID');
      target = op.arguments;
    } else calls.push(op);
  }
  if (!object(target) || target.provider_id !== 'ghidra' || typeof target.path !== 'string')
    throw fail('REA_REMOTE_GHIDRA_TARGET_REQUIRED');
  // A single open request returns analysis evidence; follow-up queries share
  // the same remote MCP session and cannot borrow another user's project.
  const request = calls.length ? { action: 'call', target: { path: INPUT_PATH, provider_id: 'ghidra' }, operations: calls }
    : { action: 'analyze', path: INPUT_PATH, provider: 'ghidra' };
  if (Buffer.byteLength(JSON.stringify(request)) > 65536) throw fail('REA_REMOTE_GHIDRA_REQUEST_LIMIT');
  return { sourcePath: target.path, request };
}

async function boundedJson(response, signal) {
  const chunks = []; let length = 0;
  if (!response.body) throw fail('REA_REMOTE_GHIDRA_RESPONSE_INVALID');
  for await (const chunk of response.body) {
    if (signal.aborted) throw fail('REA_CANCELLED');
    length += chunk.length;
    if (length > MAX_RESPONSE) throw fail('REA_REMOTE_GHIDRA_OUTPUT_LIMIT');
    chunks.push(chunk);
  }
  // Cancellation can arrive with the terminal iterator result, after the last
  // chunk was checked. Do not turn that cancelled response into success.
  if (signal.aborted) throw fail('REA_CANCELLED');
  try { return JSON.parse(Buffer.concat(chunks, length)); }
  catch { throw fail('REA_REMOTE_GHIDRA_RESPONSE_INVALID'); }
}

export async function runRemoteGhidra(payload, { signal, env = process.env, fetchImpl = requestGhidraGateway,
  requestImpl = httpRequest, readInputImpl = readInput, timeoutMs = 960000 } = {}) {
  if (signal?.aborted) throw fail('REA_CANCELLED');
  const key = env.TELEGRAM_LLM_API_KEY;
  if (!/^[a-f0-9]{64}$/.test(key ?? '')) throw fail('REA_REMOTE_GHIDRA_SCOPE_UNAVAILABLE');
  const { sourcePath, request } = remoteGhidraRequest(payload);
  const controller = new AbortController();
  let timedOut = false;
  const abort = () => controller.abort();
  signal?.addEventListener('abort', abort, { once: true });
  if (signal?.aborted) abort();
  const timer = setTimeout(() => { timedOut = true; abort(); }, Math.min(Math.max(timeoutMs, 1000), 960000));
  try {
    let bytes = await readInputImpl(sourcePath, { signal: controller.signal, maxBytes: MAX_GHIDRA_INPUT });
    if (controller.signal.aborted) throw fail('REA_CANCELLED');
    const inputSha256 = createHash('sha256').update(bytes).digest('hex');
    const inputBase64 = bytes.toString('base64');
    bytes = null;
    const response = await fetchImpl(GATEWAY, { method: 'POST', redirect: 'error', signal: controller.signal,
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + key },
      body: JSON.stringify({ operation: 'ghidra', options: { requestBase64: Buffer.from(JSON.stringify(request)).toString('base64') },
        inputBase64, inputSha256 }) }, { requestImpl });
    const value = await boundedJson(response, controller.signal);
    if (controller.signal.aborted) throw fail('REA_CANCELLED');
    if (!response.ok || value?.ok !== true)
      throw fail('REA_REMOTE_GHIDRA_' + (/^[A-Z_]{1,64}$/.test(value?.code) ? value.code : 'UNAVAILABLE'));
    if (value.file !== 'result.json' || typeof value.outputBase64 !== 'string'
        || value.outputBase64.length > Math.ceil(MAX_OUTPUT / 3) * 4 || value.outputBase64.length % 4
        || /[^A-Za-z0-9+/=]/.test(value.outputBase64)) throw fail('REA_REMOTE_GHIDRA_RESPONSE_INVALID');
    const output = Buffer.from(value.outputBase64, 'base64');
    if (output.length > MAX_OUTPUT || output.toString('base64') !== value.outputBase64
        || createHash('sha256').update(output).digest('hex') !== value.outputSha256)
      throw fail('REA_REMOTE_GHIDRA_OUTPUT_HASH_MISMATCH');
    let result;
    try { result = JSON.parse(output); } catch { throw fail('REA_REMOTE_GHIDRA_RESPONSE_INVALID'); }
    if (!object(result) || result.engine !== 'rea' || result.execution_host !== 'secondary'
        || result.provider !== 'ghidra' || result.input_sha256 !== inputSha256)
      throw fail('REA_REMOTE_GHIDRA_IDENTITY_MISMATCH');
    if (result.ok !== true) throw fail('REA_REMOTE_GHIDRA_ANALYSIS_FAILED');
    if (controller.signal.aborted) throw fail('REA_CANCELLED');
    return { ...result, input_path: sourcePath };
  } catch (error) {
    if (controller.signal.aborted) throw fail(timedOut ? 'REA_REMOTE_GHIDRA_TIMEOUT' : 'REA_CANCELLED');
    if (/^[A-Z_]{1,96}$/.test(error?.code)) throw fail(error.code);
    throw fail('REA_REMOTE_GHIDRA_UNAVAILABLE');
  } finally { clearTimeout(timer); signal?.removeEventListener('abort', abort); }
}
