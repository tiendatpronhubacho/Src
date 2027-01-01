import { spawn } from 'node:child_process';

const fail = code => Object.assign(new Error(code), { code });
const string = (value, max = 256) => {
  if (typeof value !== 'string' || !value.trim() || value.length > max || /[\u0000-\u001f\u007f]/.test(value)) throw fail('ARTEX_INVALID_ARGUMENT');
  return value;
};
const integer = (value, min, max) => {
  if (!Number.isSafeInteger(value) || value < min || value > max) throw fail('ARTEX_INVALID_ARGUMENT');
  return value;
};
export function artexArguments(action, args = {}) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) throw fail('ARTEX_INVALID_ARGUMENT');
  if (action === 'capabilities') return ['/opt/artex/bin/artex_capabilities.py', ...(args.query === undefined ? [] : [`--query=${string(args.query)}`])];
  const argv = ['/opt/artex/bin/artex_knowledge.py', '--root', '/opt/artex'];
  if (action === 'search') {
    if (!['knowledge', 'cve', 'all'].includes(args.source ?? 'all')) throw fail('ARTEX_INVALID_SOURCE');
    argv.push('search', `--query=${string(args.query)}`, '--source', args.source ?? 'all', '--limit', String(integer(args.limit ?? 5, 1, 50)));
  } else if (action === 'record') {
    if (!['knowledge', 'cve'].includes(args.source ?? 'knowledge')) throw fail('ARTEX_INVALID_SOURCE');
    const id = string(args.id);
    if (!(args.source === 'cve' ? /^CVE-[0-9]{4}-[0-9]{4,}$/i : /^[1-9][0-9]{0,17}$/).test(id)) throw fail('ARTEX_INVALID_ARGUMENT');
    argv.push('show', `--id=${id}`, '--source', args.source ?? 'knowledge');
  } else if (action === 'asset') {
    const id = string(args.id);
    if (!/^[1-9][0-9]{0,17}$/.test(id)) throw fail('ARTEX_INVALID_ARGUMENT');
    argv.push('asset-path', `--id=${id}`);
  } else throw fail('ARTEX_INVALID_ACTION');
  if (action === 'search' || action === 'record') {
    if (args.include_content !== undefined && typeof args.include_content !== 'boolean') throw fail('ARTEX_INVALID_ARGUMENT');
    if (args.include_content) argv.push('--include-content');
    argv.push('--max-content', String(integer(args.max_content ?? 1200, 0, 8000)));
  }
  return argv;
}

export function runArtex(action, args, { signal, spawnImpl = spawn, timeoutMs = 15000 } = {}) {
  const argv = artexArguments(action, args);
  integer(timeoutMs, 1, 60000);
  if (signal?.aborted) return Promise.reject(fail('ARTEX_CANCELLED'));
  return new Promise((resolve, reject) => {
    let child, timer, killTimer, settled = false, failure;
    const chunks = []; let total = 0;
    const finish = (error, value) => {
      if (settled) return;
      settled = true; clearTimeout(timer); clearTimeout(killTimer);
      signal?.removeEventListener('abort', abort);
      error ? reject(error) : resolve(value);
    };
    const stop = code => {
      if (settled || failure) return;
      failure = fail(code);
      killTimer = setTimeout(() => child.kill('SIGKILL'), 1000);
      child.kill('SIGTERM');
    };
    const abort = () => stop('ARTEX_CANCELLED');
    try {
      child = spawnImpl('/usr/bin/python3', argv, { shell: false, cwd: '/tmp',
        env: { PATH: '/usr/local/bin:/usr/bin:/bin', HOME: '/user', LANG: 'C.UTF-8', PYTHONDONTWRITEBYTECODE: '1' },
        stdio: ['ignore', 'pipe', 'ignore'] });
    } catch { finish(fail('ARTEX_UNAVAILABLE')); return; }
    child.on('error', () => finish(failure ?? fail('ARTEX_UNAVAILABLE')));
    child.stdout.on('data', data => {
      if (failure || settled) return;
      total += data.length;
      if (total > 1024 * 1024) stop('ARTEX_OUTPUT_LIMIT'); else chunks.push(data);
    });
    child.on('close', code => {
      if (failure) return finish(failure);
      if (signal?.aborted) return finish(fail('ARTEX_CANCELLED'));
      let result;
      try { result = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
      catch { return finish(fail('ARTEX_INVALID_RESPONSE')); }
      if (!result || typeof result !== 'object' || Array.isArray(result) || (code !== 0 && code !== 2)) return finish(fail('ARTEX_EXECUTION_FAILED'));
      finish(undefined, { ...result, trusted_instructions: false, resource_root: '/opt/artex' });
    });
    timer = setTimeout(() => stop('ARTEX_TIMEOUT'), timeoutMs);
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
  });
}
