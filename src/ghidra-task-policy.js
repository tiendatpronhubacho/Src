import { readFileSync } from 'node:fs';

const policy = JSON.parse(readFileSync(new URL('./ghidra-policy.json', import.meta.url), 'utf8'));
const invalid = () => Object.assign(new Error('Invalid Ghidra request'), { code: 'INVALID_GHIDRA_OPTIONS', status: 400 });
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const exactKeys = (value, keys) => object(value) && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));

// JSON.parse cannot report duplicate object keys. This bounded parser preserves
// that distinction so the host and Python worker accept the same request.
function strictJson(text) {
 let index = 0;
 const white = () => { while (/[\x20\x09\x0a\x0d]/.test(text[index] ?? '') && index < text.length) index++; };
 function string() {
  const pattern = /"(?:[^"\\\x00-\x1f]|\\["\\/bfnrt]|\\u[0-9a-fA-F]{4})*"/y;
  pattern.lastIndex = index;
  const match = pattern.exec(text);
  if (!match) throw invalid();
  index = pattern.lastIndex;
  return JSON.parse(match[0]);
 }
 function value(depth) {
  if (depth > 8) throw invalid();
  white();
  if (text[index] === '"') return string();
  if (text[index] === '{') {
   index++; white(); const result = Object.create(null), keys = new Set();
   if (text[index] === '}') { index++; return result; }
   while (true) {
    white(); const key = string(); if (keys.has(key)) throw invalid(); keys.add(key);
    white(); if (text[index++] !== ':') throw invalid(); result[key] = value(depth + 1); white();
    const next = text[index++]; if (next === '}') return result; if (next !== ',') throw invalid();
   }
  }
  if (text[index] === '[') {
   index++; white(); const result = [];
   if (text[index] === ']') { index++; return result; }
   while (true) {
    result.push(value(depth + 1)); white();
    const next = text[index++]; if (next === ']') return result; if (next !== ',') throw invalid();
   }
  }
  for (const [literal, result] of [['true', true], ['false', false], ['null', null]]) {
   if (text.startsWith(literal, index)) { index += literal.length; return result; }
  }
  const number = /-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/y;
  number.lastIndex = index; const match = number.exec(text);
  if (!match || !/^-?(?:0|[1-9]\d*)$/.test(match[0]) || !Number.isSafeInteger(Number(match[0]))) throw invalid();
  index = number.lastIndex; return Number(match[0]);
 }
 const result = value(0); white(); if (index !== text.length) throw invalid(); return result;
}

function validateRequest(request) {
 if (request?.action === 'analyze') {
  if (!exactKeys(request, ['action', 'path', 'provider']) || request.path !== policy.input_path || request.provider !== 'ghidra') throw invalid();
  return;
 }
 if (!exactKeys(request, ['action', 'target', 'operations']) || request.action !== 'call'
     || !exactKeys(request.target, ['path', 'provider_id']) || request.target.path !== policy.input_path || request.target.provider_id !== 'ghidra'
     || !Array.isArray(request.operations) || request.operations.length < 1 || request.operations.length > policy.max_operations) throw invalid();
 for (const operation of request.operations) {
  if (!exactKeys(operation, ['name', 'arguments']) || typeof operation.name !== 'string' || !Object.hasOwn(policy.tools, operation.name)) throw invalid();
  const schema = policy.tools[operation.name], arguments_ = operation.arguments;
  if (!object(arguments_) || Object.keys(arguments_).some(key => !Object.hasOwn(schema.properties, key))
      || schema.required.some(key => !Object.hasOwn(arguments_, key))) throw invalid();
  for (const [key, value] of Object.entries(arguments_)) {
   const rule = policy.types[schema.properties[key]];
   if (rule.type === 'string') {
    if (typeof value !== 'string' || /[\x00-\x1f\x7f\uD800-\uDFFF]/u.test(value)
        || value.length < (rule.minLength ?? 1) || value.length > (rule.maxLength ?? 512)
        || rule.enum && !rule.enum.includes(value)) throw invalid();
   } else if (rule.type === 'boolean') {
    if (typeof value !== 'boolean') throw invalid();
   } else if (rule.type === 'integer') {
    if (!Number.isSafeInteger(value) || value < rule.minimum || value > rule.maximum) throw invalid();
   } else throw invalid();
  }
 }
}

export function validateGhidraOptions(options) {
 try {
  if (!exactKeys(options, ['requestBase64'])) throw invalid();
  const encoded = options.requestBase64;
  if (typeof encoded !== 'string' || !encoded.length || encoded.length > Math.ceil(policy.max_request_bytes / 3) * 4
      || encoded.length % 4 || /[^A-Za-z0-9+/=]/.test(encoded)) throw invalid();
  const raw = Buffer.from(encoded, 'base64');
  if (!raw.length || raw.length > policy.max_request_bytes || raw.toString('base64') !== encoded
      || raw.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf]))) throw invalid();
  const request = strictJson(new TextDecoder('utf-8', { fatal: true }).decode(raw));
  validateRequest(request);
  return request;
 } catch { throw invalid(); }
}
