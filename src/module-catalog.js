// Read-only, installation-bound reference selection. Never executes source code.
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import * as fs from 'node:fs/promises';
import path from 'node:path';

const digest = value => createHash('sha256').update(value).digest('hex');
const MAX_INDEX_BYTES = 2_000_000;
const SHA = /^[a-f0-9]{64}$/;
const STOP = new Set('a an and as at be before by can check continue create do for from get in into is it of on or please process review run task test the then this to tool use using with work api endpoint analysis analyze inspect security command script file files method module reference skill data output request response 分析 检查 测试 网站 接口 进行 执行 任务 工具 结果 继续 内容 提供 使用 需要 相关 阶段 方法 文件 报告 生成 保存 写入 处理 详细 对应 信息 项目 问题 完成 可以 目前 这个 现在 开始 然后 一下 对照 安全测试'.split(' '));
function abort(signal) { signal?.throwIfAborted(); }
function fail(code, text) { const error = new Error(text); error.code = code; throw error; }
async function boundedRead(handle, maximum, code) {
  const buffer = Buffer.alloc(maximum + 1);
  let used = 0;
  while (used < buffer.length) {
    const {bytesRead} = await handle.read(buffer, used, buffer.length - used, null);
    if (!bytesRead) return buffer.subarray(0, used);
    used += bytesRead;
  }
  fail(code, 'Installed reference exceeds its read bound');
}
function isWithin(root, target) {
  if (!path.isAbsolute(root) || !path.isAbsolute(target)) return false;
  const relative = path.relative(root, target);
  return relative !== '' && relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
}
function normalize(value) { return typeof value === 'string' ? value.normalize('NFKC').toLowerCase() : ''; }
function terms(value) {
  const result = new Set();
  for (const term of normalize(value).slice(0, 8192).match(/[a-z0-9]+(?:[-_][a-z0-9]+)*|[\u3400-\u9fff]+/g) ?? []) {
    if (/^[\u3400-\u9fff]+$/.test(term)) {
      // Match short technical phrases without treating natural-language text as instructions.
      for (let length = 2; length <= Math.min(5, term.length); length++)
        for (let start = 0; start + length <= term.length; start++) result.add(term.slice(start, start + length));
    } else if (term.length >= 3 && !STOP.has(term)) {
      result.add(term);
      for (const part of term.split(/[-_]/)) if (part.length >= 3 && !STOP.has(part)) result.add(part);
    }
  }
  return [...result].filter(term => !STOP.has(term))
    .sort((a,b) => Number(/^[\u3400-\u9fff]+$/.test(a)) - Number(/^[\u3400-\u9fff]+$/.test(b)) || b.length - a.length)
    .slice(0, 64).map(term => ({term, chinese:/^[\u3400-\u9fff]+$/.test(term),
      pattern:/^[\u3400-\u9fff]+$/.test(term) ? undefined
        : new RegExp('(?:^|[^a-z0-9])' + term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '(?:$|[^a-z0-9])')}));
}
function score(module, query) {
  const name = normalize(module.title + ' ' + module.key);
  const desc = normalize(module.description + ' ' + (module.tags ?? []).join(' '));
  let points = 0, distinctive = false;
  for (const {term,chinese,pattern} of query) {
    const inName = chinese ? name.includes(term) : pattern.test(name);
    if (inName) { points += chinese ? term.length : 12; distinctive ||= !chinese || term.length >= 3; }
    if (desc.includes(term)) { points += chinese ? Math.max(1, term.length - 1) : 3; distinctive ||= !chinese || term.length >= 3; }
  }
  return distinctive && points >= 8 ? points : 0;
}

export function createModuleCatalog({
  indexPath = new URL('./skill-module-index.json', import.meta.url),
  maxFileBytes = 32_000, maxTotalBytes = 32_000, io = fs,
} = {}) {
  if (!Number.isSafeInteger(maxFileBytes) || maxFileBytes < 256 || maxFileBytes > 256_000) throw new TypeError('Invalid reference size bound');
  if (!Number.isSafeInteger(maxTotalBytes) || maxTotalBytes < maxFileBytes || maxTotalBytes > 512_000) throw new TypeError('Invalid total reference size bound');
  let pending;
  async function catalog(signal) {
    abort(signal);
    pending ??= (async () => {
      const handle = await io.open(indexPath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
      try {
        const stat = await handle.stat();
        if (!stat.isFile() || stat.size > MAX_INDEX_BYTES) fail('INVALID_MODULE_INDEX', 'Installed reference index exceeds its bound');
        const raw = await boundedRead(handle, MAX_INDEX_BYTES, 'INVALID_MODULE_INDEX');
        if (raw.length > MAX_INDEX_BYTES) fail('INVALID_MODULE_INDEX', 'Installed reference index exceeds its bound');
        const data = JSON.parse(raw.toString('utf8'));
        if (data.schemaVersion !== 1 || !Array.isArray(data.skills) || data.skills.length > 256) fail('INVALID_MODULE_INDEX', 'Unsupported installed reference index');
        let count = 0;
        for (const family of data.skills) {
          if (typeof family.owner !== 'string' || typeof family.provider !== 'string' || !SHA.test(family.contentSha256)
            || !path.isAbsolute(family.resourceBase) || !Array.isArray(family.modules)) fail('INVALID_MODULE_INDEX', 'Invalid installed skill binding');
          const keys = new Set();
          for (const module of family.modules) {
            if (++count > 4096 || typeof module.key !== 'string' || keys.has(module.key) || typeof module.title !== 'string'
              || typeof module.description !== 'string' || !Array.isArray(module.tags) || module.tags.some(tag => typeof tag !== 'string')
              || !SHA.test(module.sha256) || !Number.isSafeInteger(module.bytes) || module.bytes < 1
              || !isWithin(module.root, module.path) || !/\.(?:md|txt)$/i.test(module.path)) fail('INVALID_MODULE_INDEX', 'Invalid installed reference record');
            keys.add(module.key);
          }
        }
        return data;
      } finally { await handle.close(); }
    })();
    const result = await pending;
    abort(signal);
    return result;
  }
  async function familyFor(owner, skill, signal) {
    if (!skill || skill.name !== owner || skill.resourceBase?.kind !== 'directory' || typeof skill.content !== 'string') return undefined;
    const data = await catalog(signal);
    const bodyHash = digest(skill.content);
    return data.skills.find(item => item.owner === owner && item.provider === skill.provider
      && item.resourceBase === skill.resourceBase.path && item.contentSha256 === bodyHash);
  }
  async function selectModules({ owner, intent, skill, limit = 2, maxBytes = maxTotalBytes, excludeKeys = [], signal } = {}) {
    if (typeof intent !== 'string' || !intent.trim()) return [];
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 4) throw new TypeError('Invalid module selection limit');
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 0 || maxBytes > maxTotalBytes) throw new TypeError('Invalid module byte budget');
    if (maxBytes === 0) return [];
    const query = terms(intent);
    if (!query.length) return [];
    const family = await familyFor(owner, skill, signal);
    if (!family) return [];
    const excluded = new Set(excludeKeys), ranked = [];
    for (const module of family.modules) {
      if (module.bytes > maxFileBytes || excluded.has(module.key)) continue;
      const value = score(module, query);
      if (value) ranked.push({module, value});
    }
    ranked.sort((a, b) => b.value - a.value || a.module.key.localeCompare(b.module.key));
    const result = []; let bytes = 0;
    for (const {module} of ranked) {
      if (bytes + module.bytes > maxBytes) continue;
      bytes += module.bytes;
      // `bytes` is a selection-time hint from the immutable index. The loader
      // returns the verified UTF-8 byte length; the caller must budget against
      // that actual value before committing contexts across owners.
      result.push({kind:'module', owner, key:module.key, bytes:module.bytes});
      if (result.length >= limit) break;
    }
    return result;
  }
  async function loadModule(requirement, lookup = {}, ownerSkill) {
    const signal = lookup.signal;
    abort(signal);
    if (requirement?.kind !== 'module') fail('INVALID_MODULE', 'Expected an installed reference request');
    const family = await familyFor(requirement.owner, ownerSkill, signal);
    const module = family?.modules.find(item => item.key === requirement.key);
    if (!module) fail('UNKNOWN_MODULE', 'Reference is not bound to the current registered skill');
    if (module.bytes > maxFileBytes) fail('MODULE_TOO_LARGE', 'Complete reference exceeds the automatic loading bound; read relevant sections explicitly');
    // Both the root and every path component must be actual installation files.
    // Refuse symlinks instead of resolving a link into another user's tree.
    const absolute = path.resolve(module.path), root = path.resolve(module.root);
    if (!isWithin(root, absolute)) fail('UNSAFE_MODULE_PATH', 'Reference is outside its installed root');
    const parsed = path.parse(absolute);
    let current = parsed.root;
    for (const component of absolute.slice(parsed.root.length).split(path.sep)) {
      current = path.join(current, component);
      if ((await io.lstat(current)).isSymbolicLink()) fail('UNSAFE_MODULE_PATH', 'Symlink references are not permitted');
      abort(signal);
    }
    if (await io.realpath(root) !== root || await io.realpath(absolute) !== absolute) fail('UNSAFE_MODULE_PATH', 'Reference is not a canonical installed path');
    const handle = await io.open(absolute, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.size !== module.bytes || stat.size > maxFileBytes) fail('MODULE_INTEGRITY', 'Installed reference size changed');
      const raw = await boundedRead(handle, maxFileBytes, 'MODULE_INTEGRITY');
      abort(signal);
      if (raw.length !== module.bytes || digest(raw) !== module.sha256) fail('MODULE_INTEGRITY', 'Installed reference integrity mismatch');
      const body = new TextDecoder('utf-8', {fatal:true}).decode(raw);
      if (!body.trim()) fail('MODULE_INTEGRITY', 'Installed reference is empty');
      return {body, bytes:raw.length, contentSha256:module.sha256, moduleKey:module.key, path:module.path};
    } finally { await handle.close(); }
  }
  return {selectModules, loadModule};
}
