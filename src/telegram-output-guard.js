// Last-mile protection for message fields; never inspect or consume file streams.
import { panelEditProof } from './panel-edit-proof.js';
import { redactRmbCodes } from './rmb-code-format.js';
const installed = new WeakSet();
const TEXT_METHODS = new Set(['sendMessage', 'editMessageText', 'answerCallbackQuery']);
const CAPTION_METHODS = new Set(['sendPhoto', 'sendDocument', 'sendAudio', 'sendAnimation', 'sendVideo', 'sendVoice', 'editMessageCaption', 'copyMessage']);
const FILE_METHODS = new Map([
  ['sendPhoto', ['photo']], ['sendDocument', ['document']], ['sendAudio', ['audio', 'thumbnail']],
  ['sendAnimation', ['animation', 'thumbnail']], ['sendVideo', ['video', 'thumbnail']],
  ['sendVoice', ['voice']], ['sendVideoNote', ['video_note', 'thumbnail']], ['sendSticker', ['sticker']],
]);

function record(value) { return value !== null && typeof value === 'object' && !Array.isArray(value); }
function isThenable(value) { return value !== null && (typeof value === 'object' || typeof value === 'function') && typeof value.then === 'function'; }

function safeCardButtons(markup) {
  if (!Array.isArray(markup?.inline_keyboard) || !markup.inline_keyboard.every(Array.isArray)) return markup;
  let changed = false;
  const rows = markup.inline_keyboard.map(row => row.flatMap(button => {
    if (!record(button)) return [button];
    const destinations = [button.url, button.callback_data, button.web_app?.url, button.login_url?.url,
      button.copy_text?.text, button.switch_inline_query, button.switch_inline_query_current_chat,
      button.switch_inline_query_chosen_chat?.query];
    if (destinations.some(value => typeof value === 'string' && redactRmbCodes(value) !== value)) {
      changed = true;
      return [];
    }
    if (typeof button.text !== 'string') return [button];
    const text = redactRmbCodes(button.text);
    if (text === button.text) return [button];
    changed = true;
    return [{ ...button, text }];
  })).filter(row => row.length);
  return changed ? { ...markup, inline_keyboard: rows } : markup;
}
function recipientContext(payload) {
  const id = payload?.chat_id;
  const valid = typeof id === 'number' ? Number.isSafeInteger(id)
    : typeof id === 'string' && /^(?:-?\d{1,20}|@[A-Za-z0-9_]{1,64})$/.test(id);
  return valid ? { final: true, recipientId: String(id) } : { final: true };
}

export function installTelegramOutputGuard(telegram, sanitize) {
  if (!telegram || typeof telegram.callApi !== 'function' || typeof sanitize !== 'function') {
    throw new TypeError('Invalid Telegram output guard configuration');
  }
  if (installed.has(telegram)) return telegram;
  const original = telegram.callApi;
  const assertString = (result) => {
    if (typeof result !== 'string') throw new TypeError('Invalid Telegram output guard result');
    return result;
  };
  const clean = (text, context) => {
    const result = sanitize(redactRmbCodes(text, context.method === 'sendMessage' || context.method === 'editMessageText'), context);
    return isThenable(result) ? result.then(assertString) : assertString(result);
  };
  const cleanEntitiesSyncOrAsync = (entities, context) => {
    if (!Array.isArray(entities)) return entities;
    let hasAsync = false;
    const checks = entities.map((entity) => {
      if (entity?.type !== 'text_link' || typeof entity.url !== 'string') return true;
      const cleaned = clean(entity.url, context);
      if (isThenable(cleaned)) { hasAsync = true; return cleaned.then((val) => val === entity.url); }
      return cleaned === entity.url;
    });
    const finish = (flags) => {
      let changed = false;
      const result = entities.filter((_, idx) => {
        if (!flags[idx]) changed = true;
        return flags[idx];
      });
      return changed ? result : entities;
    };
    return hasAsync ? Promise.all(checks).then(finish) : finish(checks);
  };
  const cleanText = (value, field, entityField, context) => {
    if (!record(value)) return value;
    const applyEntities = (current) => {
      const entities = cleanEntitiesSyncOrAsync(current[entityField], context);
      if (isThenable(entities)) return entities.then((resolved) => resolved !== current[entityField] ? { ...current, [entityField]: resolved } : current);
      return entities !== current[entityField] ? { ...current, [entityField]: entities } : current;
    };
    if (typeof value[field] === 'string') {
      const cleaned = clean(value[field], context);
      const afterText = (resolved) => {
        if (resolved !== value[field]) {
          const next = { ...value, [field]: resolved };
          // The old entity offsets and parse-mode syntax may no longer match.
          delete next[entityField];
          delete next.parse_mode;
          return next;
        }
        return applyEntities(value);
      };
      return isThenable(cleaned) ? cleaned.then(afterText) : afterText(cleaned);
    }
    return applyEntities(value);
  };
  const cleanFile = (file, context) => {
    if (!record(file) || !('source' in file || 'url' in file)) return file;
    const filename = typeof file.filename === 'string' ? file.filename
      : typeof file.source === 'string' ? file.source.split(/[\\/]/).at(-1) : undefined;
    if (filename === undefined) return file;
    const cleaned = clean(filename, context);
    const finish = (resolved) => resolved !== filename ? { ...file, filename: resolved || 'file' } : file;
    // Preserve the exact source/URL object, including stream identity and state.
    return isThenable(cleaned) ? cleaned.then(finish) : finish(cleaned);
  };
  const cleanMedia = (media, context) => {
    if (!record(media)) return media;
    const step = (current) => {
      const fields = ['media', 'thumbnail', 'thumb', 'cover'];
      const applyField = (idx, acc) => {
        if (idx >= fields.length) return acc;
        const field = fields[idx];
        const cleaned = cleanFile(acc[field], context);
        const next = (resolved) => applyField(idx + 1, resolved !== acc[field] ? { ...acc, [field]: resolved } : acc);
        return isThenable(cleaned) ? cleaned.then(next) : next(cleaned);
      };
      return applyField(0, current);
    };
    const base = cleanText(media, 'caption', 'caption_entities', context);
    return isThenable(base) ? base.then(step) : step(base);
  };
  const sanitizePayload = (method, payload) => {
    if (!record(payload)) return payload;
    const context = { ...recipientContext(payload), transport: true, method, messageId: payload.message_id };
    const afterFiles = (current) => {
      if (method === 'sendMediaGroup' && Array.isArray(payload.media)) {
        const items = payload.media.map((entry) => cleanMedia(entry, context));
        const finishGroup = (media) => media.some((entry, index) => entry !== payload.media[index]) ? { ...current, media } : current;
        return items.some(isThenable) ? Promise.all(items).then(finishGroup) : finishGroup(items);
      }
      if (method === 'editMessageMedia') {
        const media = cleanMedia(payload.media, context);
        const finishEdit = (resolved) => resolved !== payload.media ? { ...current, media: resolved } : current;
        return isThenable(media) ? media.then(finishEdit) : finishEdit(media);
      }
      return current;
    };
    const runFiles = (current) => {
      const markup = safeCardButtons(current.reply_markup);
      let acc = markup !== current.reply_markup ? { ...current, reply_markup: markup } : current;
      const fields = FILE_METHODS.get(method) || [];
      const applyFileField = (idx, obj) => {
        if (idx >= fields.length) return afterFiles(obj);
        const field = fields[idx];
        const cleaned = cleanFile(obj[field], context);
        const next = (resolved) => applyFileField(idx + 1, resolved !== obj[field] ? { ...obj, [field]: resolved } : obj);
        return isThenable(cleaned) ? cleaned.then(next) : next(cleaned);
      };
      return applyFileField(0, acc);
    };
    const runCaption = (current) => {
      if (!CAPTION_METHODS.has(method)) return runFiles(current);
      const next = cleanText(current, 'caption', 'caption_entities', context);
      return isThenable(next) ? next.then(runFiles) : runFiles(next);
    };
    if (TEXT_METHODS.has(method)) {
      const next = cleanText(payload, 'text', 'entities', context);
      return isThenable(next) ? next.then(runCaption) : runCaption(next);
    }
    return runCaption(payload);
  };

  telegram.callApi = function guardedCallApi(method, payload, ...rest) {
    if (method === 'answerCallbackQuery' && (!payload || payload.text === undefined || payload.text === '')) {
      return panelEditProof.call(this, original, method, payload, rest);
    }
    const safe = sanitizePayload(method, payload);
    if (isThenable(safe)) {
      return safe.then((resolved) => panelEditProof.call(this, original, method, resolved, rest));
    }
    return panelEditProof.call(this, original, method, safe, rest);
  };
  installed.add(telegram);
  return telegram;
}
