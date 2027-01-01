import fs from 'node:fs/promises';
import { constants } from 'node:fs';
import { createHash, randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';
import path from 'node:path';

const require = createRequire(import.meta.url);
const FILE = 'cordis.patch.yml';
const MAX_BYTES = 1024 * 1024;
const MAX_BACKUPS = 64;
const READ_FLAGS = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
let dialect;

/** Same non-executing YAML dialect as DSH's userPatchesSchema. */
export function validatePatch(buffer) {
  if (!dialect) {
    const yaml = require('js-yaml');
    const expression = new yaml.Type('tag:yaml.org,2002:js', {
      kind: 'scalar', resolve: data => typeof data === 'string',
      construct: data => ({ __jsExpr: data }),
    });
    dialect = { yaml, schema: yaml.JSON_SCHEMA.extend(expression) };
  }
  let value;
  try { value = dialect.yaml.load(buffer.toString('utf8'), { schema: dialect.schema }); }
  catch (error) {
    // Dependency and I/O failures are not evidence of a corrupt user file.
    if (error instanceof dialect.yaml.YAMLException) return false;
    throw error;
  }
  return Array.isArray(value) && value.every(entry => entry !== null && typeof entry === 'object' && !Array.isArray(entry));
}

function digest(buffer) { return createHash('sha256').update(buffer).digest('hex'); }
function fdPath(handle, name = '') { return `/proc/self/fd/${handle.fd}${name ? '/' + name : ''}`; }
function safeFile(info, uid) {
  return info.isFile() && info.uid === uid && info.nlink === 1 && info.size <= MAX_BYTES;
}
function identity(info) { return `${info.dev}:${info.ino}`; }
function safeReason(error) {
  return ['ENOENT', 'EACCES', 'EPERM', 'ELOOP', 'ENOTDIR', 'EEXIST', 'ENOSPC', 'EROFS', 'EIO'].includes(error?.code)
    ? error.code : 'CHECK_FAILED';
}
function unchanged(a, b) {
  return identity(a.info) === identity(b.info) && a.hash === b.hash;
}

async function pinDirectory(home, uid, io) {
  if (!path.isAbsolute(home) || path.resolve(home) !== home || home === '/') throw Object.assign(new Error('Unsupported profile home'), { code: 'UNSAFE_PROFILE' });
  const segments = home.split('/').filter(Boolean);
  let current = await io.open('/', constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    for (let index = 0; index < segments.length + 2; index++) {
      const component = index < segments.length ? segments[index] : index === segments.length ? 'profiles' : 'sdk';
      const next = await io.open(fdPath(current, component), constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
      const info = await next.stat();
      if (!info.isDirectory() || index >= segments.length - 1 && info.uid !== uid) {
        await next.close();
        throw Object.assign(new Error('Unsafe profile directory'), { code: 'UNSAFE_PROFILE' });
      }
      await current.close();
      current = next;
    }
    return current;
  } catch (error) { await current.close(); throw error; }
}

async function readPinned(directory, name, uid, io) {
  let handle;
  try {
    handle = await io.open(fdPath(directory, name), READ_FLAGS);
    const before = await handle.stat();
    if (!safeFile(before, uid)) throw Object.assign(new Error('Unsafe profile file'), { code: 'UNSAFE_PROFILE' });
    const buffer = Buffer.alloc(Math.min(MAX_BYTES + 1, before.size + 1));
    let bytes = 0;
    while (bytes < buffer.length) {
      const result = await handle.read(buffer, bytes, buffer.length - bytes, bytes);
      if (!result.bytesRead) break;
      bytes += result.bytesRead;
    }
    const after = await handle.stat();
    if (!safeFile(after, uid) || identity(before) !== identity(after) || before.size !== bytes || after.size !== bytes
      || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs) {
      throw Object.assign(new Error('Profile changed during read'), { code: 'PROFILE_CHANGED' });
    }
    const content = buffer.subarray(0, bytes);
    return { info: after, buffer: content, hash: digest(content) };
  } finally { await handle?.close(); }
}

async function writePrivate(directory, name, buffer, io) {
  const handle = await io.open(fdPath(directory, name), constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try { await handle.writeFile(buffer); await handle.sync(); }
  finally { await handle.close(); }
}

async function replacementFor(directory, uid, validate, io) {
  const candidates = [];
  for (const entry of await io.readdir(fdPath(directory), { withFileTypes: true })) {
    if (!entry.isFile() || !/^cordis\.patch\.yml\.bak-[A-Za-z0-9_.-]{1,100}$/.test(entry.name)) continue;
    const info = await io.lstat(fdPath(directory, entry.name));
    if (safeFile(info, uid)) candidates.push({ name: entry.name, mtime: info.mtimeMs });
  }
  candidates.sort((a, b) => b.mtime - a.mtime || b.name.localeCompare(a.name));
  for (const candidate of candidates.slice(0, MAX_BACKUPS)) {
    let row;
    try { row = await readPinned(directory, candidate.name, uid, io); }
    catch (error) {
      if (['ENOENT', 'ELOOP', 'EACCES', 'EPERM', 'UNSAFE_PROFILE', 'PROFILE_CHANGED'].includes(error?.code)) continue;
      throw error;
    }
    if (validate(row.buffer)) return { buffer: row.buffer, source: 'backup' };
  }
  return { buffer: Buffer.from('[]\n'), source: 'default' };
}

/** Repair only the SDK user patch layer; no prompts, workspaces or accounts are touched. */
export async function recoverSdkProfile({ home, validate = validatePatch, now = Date.now,
  uid = process.getuid?.(), io = fs, random = () => randomBytes(8).toString('hex'), hooks = {} } = {}) {
  if (process.platform !== 'linux') return { action: 'skipped', reason: 'platform' };
  if (typeof validate !== 'function' || typeof now !== 'function' || !Number.isSafeInteger(uid)) throw new TypeError('Invalid profile recovery configuration');
  let directory, temporary, captured, backup, backupComplete = false;
  const restoreCaptured = async () => {
    if (!captured) return;
    try {
      // link is deliberately no-clobber; never overwrite a concurrent new file.
      await io.link(fdPath(directory, captured), fdPath(directory, FILE));
      await io.unlink(fdPath(directory, captured));
      captured = undefined;
      await directory.sync();
    } catch (error) {
      if (error.code !== 'EEXIST' && error.code !== 'ENOENT') throw error;
      // A concurrent replacement owns FILE. Preserve the captured file separately.
    }
  };
  try {
    directory = await pinDirectory(home, uid, io);
    const original = await readPinned(directory, FILE, uid, io);
    if (validate(original.buffer)) return { action: 'unchanged' };
    const replacement = await replacementFor(directory, uid, validate, io);
    if (!validate(replacement.buffer)) throw Object.assign(new Error('Recovery fallback invalid'), { code: 'RECOVERY_INVALID' });
    const stamp = now(); const token = random();
    if (!Number.isSafeInteger(stamp) || stamp < 0 || !/^[a-f0-9]{16}$/.test(token)) throw new TypeError('Invalid recovery identity');
    backup = `${FILE}.invalid-${stamp}-${token}`;
    temporary = `.sdk-profile-recovery-${stamp}-${token}.tmp`;
    await writePrivate(directory, backup, original.buffer, io);
    await directory.sync();
    backupComplete = true;
    await hooks.afterBackup?.();
    await writePrivate(directory, temporary, replacement.buffer, io);
    const beforeCapture = await readPinned(directory, FILE, uid, io);
    if (!unchanged(original, beforeCapture)) return { action: 'skipped', reason: 'concurrent-change', originalBackedUp: true };
    await hooks.beforeCapture?.();
    captured = `${FILE}.invalid-captured-${stamp}-${token}`;
    // Capture the exact inode currently at FILE before installing a replacement.
    // A later link(temp, FILE) refuses to overwrite a new concurrent file.
    await io.rename(fdPath(directory, FILE), fdPath(directory, captured));
    const moved = await readPinned(directory, captured, uid, io);
    if (!unchanged(original, moved)) {
      await restoreCaptured();
      return { action: 'skipped', reason: 'concurrent-change', originalBackedUp: true };
    }
    // The captured original is also retained. Existing open user descriptors
    // may still write to its inode; deleting it could discard a concurrent edit.
    const capturedHandle = await io.open(fdPath(directory, captured), READ_FLAGS);
    try { await capturedHandle.chmod(0o600); } finally { await capturedHandle.close(); }
    await hooks.afterCapture?.();
    try { await io.link(fdPath(directory, temporary), fdPath(directory, FILE)); }
    catch (error) {
      if (error.code === 'EEXIST') return { action: 'skipped', reason: 'concurrent-change', originalBackedUp: true };
      throw error;
    }
    await io.unlink(fdPath(directory, temporary)); temporary = undefined;
    await directory.sync();
    // Keep both the original snapshot and the captured inode; never discard
    // edits made through a user descriptor that was already open at recovery.
    return { action: 'recovered', source: replacement.source, originalBackedUp: true };
  } catch (error) {
    if (captured) await restoreCaptured().catch(() => {});
    if (['ENOENT', 'UNSAFE_PROFILE', 'PROFILE_CHANGED', 'ELOOP', 'ENOTDIR'].includes(error?.code)) {
      return { action: 'skipped', reason: error.code === 'ENOENT' ? 'missing' : 'unsafe-or-changed', originalBackedUp: backupComplete };
    }
    return { action: 'failed', reason: safeReason(error), originalBackedUp: backupComplete };
  } finally {
    if (temporary && directory) await io.unlink(fdPath(directory, temporary)).catch(() => {});
    await directory?.close();
  }
}

export async function runSdkProfilePreflight({ argv = process.argv.slice(2), env = process.env,
  recover = recoverSdkProfile, emit = metadata => process.stderr.write(JSON.stringify(metadata) + '\n') } = {}) {
  let profile;
  for (let index = 0; index < argv.length; index++) {
    if (argv[index] === '--') break;
    if (argv[index] === '--profile') profile = argv[++index];
    else if (argv[index].startsWith('--profile=')) profile = argv[index].slice('--profile='.length);
  }
  if (profile !== 'sdk' || typeof env.DSH_HOME !== 'string' || !path.isAbsolute(env.DSH_HOME)) return { action: 'skipped', reason: 'not-sdk' };
  let result;
  try { result = await recover({ home: env.DSH_HOME }); }
  catch { result = { action: 'failed', reason: 'CHECK_FAILED' }; }
  if (result.action === 'recovered' || result.action === 'failed') {
    try { emit({ event: 'sdkProfileRecovery', action: result.action, ...(result.source ? { source: result.source } : {}), ...(result.reason ? { reason: result.reason } : {}) }); } catch {}
  }
  return result;
}
