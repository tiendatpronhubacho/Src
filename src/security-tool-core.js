import { spawn } from 'node:child_process';

const MAX_REPORT = 16 * 1024 * 1024;
const fail = code => Object.assign(new Error(code), { code });
const object = value => value && typeof value === 'object' && !Array.isArray(value);

const MAX_DIAGNOSTIC_BYTES = 8192;
const MAX_DIAGNOSTIC_CHARS = 2048;

function cancellation(signal) {
  const reason = signal?.reason;
  // Do not stringify arbitrary upstream objects: reasons may carry private data.
  const fields = typeof reason === 'string' ? [reason] : [reason?.name, reason?.code, reason?.kind, reason?.message, reason?.info?.code];
  const value = fields.filter(item => typeof item === 'string').join(' ').slice(0, 2000);
  if (/deadline|timed?\s*out|timeout|TOOL_TIMEOUT|execution budget/i.test(value)) return { code: 'REA_PARENT_TIMEOUT', kind: 'upstream_deadline' };
  // The PTC adapter currently discards its underlying result.error.kind when
  // closing nested calls. This can mean expiry or an un-awaited tool promise.
  if (value === 'run_code settled') return { code: 'REA_PARENT_ENDED', kind: 'ptc_run_ended' };
  if (reason?.kind === 'disposed' || value === 'disposed' || value === 'runtime disposed') return { code: 'REA_CANCELLED', kind: 'runtime_disposed' };
  if (/AbortError|user|cancel/i.test(value)) return { code: 'REA_CANCELLED', kind: 'upstream_cancel' };
  return { code: 'REA_ABORTED', kind: 'upstream_abort' };
}

function diagnosticText(value, env) {
  let text = typeof value === 'string' ? value.slice(-MAX_DIAGNOSTIC_BYTES) : '';
  // Environment values are used only as a redaction dictionary, never forwarded.
  for (const [name, secret] of Object.entries(env ?? {})) {
    if (/(?:key|token|secret|password|passwd|authorization)/i.test(name) && typeof secret === 'string' && secret.length >= 8) text = text.split(secret).join('[REDACTED]');
  }
  return text
    .replace(/\x1b\[[0-9;]*[A-Za-z]/g, '')
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+\/-]+=*/gi, '$1 [REDACTED]')
    .replace(/((?:api[_-]?key|token|secret|password|passwd|authorization)\s*[=:]\s*["']?)[^\s,"';]+/gi, '$1[REDACTED]')
    .replace(/(https?:\/\/)[^\s/@]+:[^\s/@]+@/gi, '$1[REDACTED]@')
    .replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '')
    .slice(-MAX_DIAGNOSTIC_CHARS);
}

function engineDiagnostic(result) {
  if (!object(result)) return '';
  const queue = [result];
  const messages = [];
  for (let count = 0; count < 12 && queue.length; count++) {
    const value = queue.shift();
    if (!object(value)) continue;
    for (const field of ['error', 'code', 'name', 'message']) {
      if (typeof value[field] === 'string') messages.push(value[field].slice(0, MAX_DIAGNOSTIC_CHARS));
    }
    if (object(value.error)) queue.push(value.error);
    if (object(value.result)) queue.push(value.result);
    if (Array.isArray(value.results)) queue.push(...value.results.slice(0, 4));
    if (value.isError === true && Array.isArray(value.content)) {
      for (const block of value.content.slice(0, 4)) if (block?.type === 'text' && typeof block.text === 'string') messages.push(block.text.slice(0, MAX_DIAGNOSTIC_CHARS));
    }
  }
  return messages.join(': ').slice(0, MAX_DIAGNOSTIC_BYTES);
}

export function runRea(payload, { signal, spawnImpl = spawn, env = process.env, timeoutMs = 900000,
  terminateGraceMs = 8000, killGraceMs = 4000 } = {}) {
  if (signal?.aborted) return Promise.reject(Object.assign(fail(cancellation(signal).code), {
    diagnostics: { cancellation: cancellation(signal).kind, cleanupConfirmed: true, spawned: false },
  }));
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0 || !Number.isSafeInteger(terminateGraceMs) || terminateGraceMs < 1 || terminateGraceMs > 30000
    || !Number.isSafeInteger(killGraceMs) || killGraceMs < 1 || killGraceMs > 30000) return Promise.reject(fail('REA_ARGUMENTS_INVALID'));
  let request;
  try { request = JSON.stringify(payload); } catch { return Promise.reject(fail('REA_ARGUMENTS_INVALID')); }
  if (typeof request !== 'string') return Promise.reject(fail('REA_ARGUMENTS_INVALID'));
  // Fixed executable + stdin JSON. No shell, command strings or inherited keys.
  const cleanEnv = { PATH: '/usr/local/bin:/usr/bin:/bin', HOME: '/user', LANG: 'C.UTF-8', TMPDIR: '/tmp' };
  return new Promise((resolve, reject) => {
    const started = Date.now();
    let child;
    try { child = spawnImpl('/usr/local/bin/rea-engine', [], { shell: false, cwd: '/user/workspace', env: cleanEnv, stdio: ['pipe', 'pipe', 'pipe'] }); }
    catch { reject(Object.assign(fail('REA_UNAVAILABLE'), { diagnostics: { cleanupConfirmed: true, spawned: false } })); return; }
    const chunks = [];
    let total = 0, stderr = Buffer.alloc(0), failure, settled = false, closed = false, terminateTimer, killTimer, timer;
    const decorate = (error, metadata = {}) => {
      const tail = diagnosticText(stderr.toString('utf8'), env);
      const engineError = diagnosticText(metadata.engineError, env);
      const { engineError: _rawEngineError, ...safeMetadata } = metadata;
      error.diagnostics = { durationMs: Date.now() - started, cleanupConfirmed: closed,
        ...safeMetadata, ...(tail ? { stderrTail: tail } : {}), ...(engineError ? { engineError } : {}) };
      const detail = engineError || tail;
      if (detail) error.message = `${error.code}: ${detail}`;
      return error;
    };
    const finish = (error, result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer); clearTimeout(terminateTimer); clearTimeout(killTimer);
      signal?.removeEventListener('abort', abort);
      error ? reject(error) : resolve(result);
    };
    const sendSignal = name => { try { child.kill(name); } catch {} };
    const stop = (error, details = {}) => {
      if (settled || closed || failure) return;
      failure = { error, details };
      clearTimeout(timer);
      // The Python bridge owns and cleans up its REA/Ghidra process groups.
      // Keep its TERM handler alive long enough to finish that cleanup.
      terminateTimer = setTimeout(() => {
        sendSignal('SIGKILL');
        if (!closed) killTimer = setTimeout(() => {
          finish(decorate(fail('REA_CLEANUP_FAILED'), { originalCode: failure.error.code, ...failure.details }));
        }, killGraceMs);
      }, terminateGraceMs);
      sendSignal('SIGTERM');
    };
    const abort = () => {
      const cause = cancellation(signal);
      stop(fail(cause.code), { cancellation: cause.kind });
    };
    child.on('error', () => stop(fail('REA_UNAVAILABLE')));
    child.stderr.on('data', value => {
      const data = Buffer.isBuffer(value) ? value : Buffer.from(value);
      stderr = Buffer.concat([stderr, data.subarray(-MAX_DIAGNOSTIC_BYTES)]).subarray(-MAX_DIAGNOSTIC_BYTES);
    });
    child.stdout.on('data', value => {
      if (failure || settled) return;
      const data = Buffer.isBuffer(value) ? value : Buffer.from(value);
      total += data.length;
      if (total > MAX_REPORT) stop(fail('REA_OUTPUT_TOO_LARGE'));
      else chunks.push(data);
    });
    child.on('close', (code, exitSignal) => {
      closed = true;
      if (settled) return;
      if (failure) return finish(decorate(failure.error, { ...failure.details, exitCode: code, exitSignal: exitSignal ?? null }));
      if (signal?.aborted) {
        const cause = cancellation(signal);
        return finish(decorate(fail(cause.code), { cancellation: cause.kind, exitCode: code, exitSignal: exitSignal ?? null }));
      }
      let result;
      try { result = JSON.parse(Buffer.concat(chunks, total).toString('utf8')); }
      catch { return finish(decorate(fail('REA_RESPONSE_INVALID'), { exitCode: code, exitSignal: exitSignal ?? null })); }
      if (code !== 0 || !object(result) || result.ok !== true) return finish(decorate(fail('REA_EXECUTION_FAILED'), {
        exitCode: code, exitSignal: exitSignal ?? null, engineError: engineDiagnostic(result),
      }));
      finish(undefined, result);
    });
    child.stdin.on('error', () => stop(fail('REA_INPUT_FAILED')));
    timer = setTimeout(() => stop(fail('REA_TIMEOUT'), { cancellation: 'bridge_deadline' }), Math.min(Math.max(timeoutMs, 1000), 900000));
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
    if (!failure) {
      try { child.stdin.end(request); } catch { stop(fail('REA_INPUT_FAILED')); }
    }
  });
}

export function reaPayload(action, args = {}) {
  const path = value => { if (typeof value !== 'string' || !value.startsWith('/user/workspace/') || value.length > 4096 || /[\u0000-\u001f]/.test(value) || value.split('/').includes('..')) throw fail('REA_PATH_INVALID'); return value; };
  const parse = (value, array = false) => { let data; try { data = JSON.parse(value); } catch { throw fail('REA_ARGUMENTS_INVALID'); } if (array ? !Array.isArray(data) || data.length > 32 : !object(data)) throw fail('REA_ARGUMENTS_INVALID'); return data; };
  if (action === 'tools') {
    const payload = { action };
    if (args.query !== undefined) {
      if (typeof args.query !== 'string' || !args.query.trim() || args.query.length > 256 || /[\u0000-\u001f]/.test(args.query)) throw fail('REA_ARGUMENTS_INVALID');
      payload.query = args.query.trim();
    }
    if (args.names !== undefined) {
      if (!Array.isArray(args.names) || !args.names.length || args.names.length > 16 || !args.names.every(value => typeof value === 'string' && /^[a-zA-Z][a-zA-Z0-9_-]{0,127}$/.test(value))) throw fail('REA_ARGUMENTS_INVALID');
      payload.names = [...new Set(args.names)];
    }
    if (args.include_schemas !== undefined) {
      if (typeof args.include_schemas !== 'boolean') throw fail('REA_ARGUMENTS_INVALID');
      payload.include_schemas = args.include_schemas;
    }
    return payload;
  }
  if (action === 'analyze') {
    const provider = args.provider ?? 'auto'; if (!['auto', 'ghidra', 'hopper', 'ida', 'jeb', 'cutter', 'javascript'].includes(provider)) throw fail('REA_PROVIDER_INVALID');
    return { action, path: path(args.file_path), provider };
  }
  if (action !== 'call' || typeof args.name !== 'string' || !/^[a-zA-Z][a-zA-Z0-9_-]{0,127}$/.test(args.name)) throw fail('REA_TOOL_INVALID');
  const payload = { action, name: args.name, arguments: parse(args.arguments_json ?? '{}') };
  if (args.target_path) payload.target = { path: path(args.target_path), ...(args.provider_id ? { provider_id: args.provider_id } : {}) };
  if (args.operations_json) {
    const operations = parse(args.operations_json, true);
    if (!operations.every(item => object(item) && typeof item.name === 'string' && /^[a-zA-Z][a-zA-Z0-9_-]{0,127}$/.test(item.name) && object(item.arguments))) throw fail('REA_ARGUMENTS_INVALID');
    payload.operations = [{ name: payload.name, arguments: payload.arguments }, ...operations];
    delete payload.name; delete payload.arguments;
  }
  return payload;
}
