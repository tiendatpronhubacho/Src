import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

const simpleFields = new Set(['chat_id', 'message_id', 'text', 'entities', 'reply_markup']);
function simplePanel(payload) {
  return typeof payload?.text === 'string' && Array.isArray(payload.reply_markup?.inline_keyboard)
    && Object.keys(payload).every(key => payload[key] === undefined || simpleFields.has(key));
}
function displayDigest({ text, entities, reply_markup }) {
  return createHash('sha256').update(JSON.stringify([text, entities ?? [], reply_markup])).digest('hex');
}
const receiptFields = new Set([...simpleFields, 'link_preview_options']);
const foreignMessageFields = ['business_connection_id', 'forward_origin', 'forward_from', 'forward_from_chat',
  'forward_date', 'forward_sender_name', 'forward_signature', 'via_bot'];
function privateBotMessage(message, userId, botId, messageId) {
  return message?.message_id === messageId && message.chat?.type === 'private' && message.chat.id === userId
    && message.from?.id === botId && message.from.is_bot === true
    && foreignMessageFields.every(field => message[field] === undefined);
}
function receiptDisplay(payload) {
  if (typeof payload?.text !== 'string' || !Array.isArray(payload.reply_markup?.inline_keyboard)
    || payload.entities !== undefined && !Array.isArray(payload.entities)
    || !Object.keys(payload).every(key => payload[key] === undefined || receiptFields.has(key))) return;
  const preview = payload.link_preview_options;
  if (preview !== undefined && (preview === null || typeof preview !== 'object' || Array.isArray(preview)
    || Object.keys(preview).length !== 1 || preview.is_disabled !== true)) return;
  return createHash('sha256').update(JSON.stringify([payload.text, payload.entities ?? [], payload.reply_markup, preview])).digest('hex');
}
function receivedDisplay(message) {
  return receiptDisplay({ text: message?.text, entities: message?.entities,
    reply_markup: message?.reply_markup, link_preview_options: message?.link_preview_options });
}

export function createPanelEditProof({ limit = 4096, ttlMs = 30_000, now = Date.now } = {}) {
  const records = new Map();
  const actors = new WeakMap();
  const sendingActors = new WeakMap();
  const sendingChats = new Map();
  let clearGeneration = 0;
  let untracked = 0;
  let avoided = 0;
  let joined = 0;
  function authorize(client, message, readOnly = false, userId, botId) { actors.set(client, { message, readOnly, userId, botId }); }
  function revoke(client) { actors.delete(client); }
  async function observeSend(client, userId, botId, sendPanel) {
    if (!Number.isSafeInteger(userId) || userId <= 0 || !Number.isSafeInteger(botId) || botId <= 0) return sendPanel();
    const origin = { userId, botId };
    sendingActors.set(client, origin);
    try { return await sendPanel(); }
    finally { if (sendingActors.get(client) === origin) sendingActors.delete(client); }
  }
  function markMutation(chat) {
    const watch = sendingChats.get(chat);
    if (watch) watch.revision++;
  }
  async function sendWithReceipt(client, send, payload, rest, origin) {
    const chat = String(payload.chat_id);
    if (chat !== String(origin.userId) || !simplePanel(payload) || untracked || rest.some(option => option !== undefined)
      || (!sendingChats.has(chat) && sendingChats.size >= limit)) return send.call(client, 'sendMessage', payload, ...rest);
    const watch = sendingChats.get(chat) ?? { active: 0, revision: 0 };
    sendingChats.set(chat, watch);
    watch.active++;
    const revision = watch.revision, generation = clearGeneration, at = now();
    const input = displayDigest(payload);
    try {
      const receipt = await send.call(client, 'sendMessage', payload, ...rest);
      if (watch.revision !== revision || clearGeneration !== generation || untracked || now() - at >= ttlMs
        || receipt?.chat?.type !== 'private' || receipt.chat.id !== origin.userId
        || receipt.from?.is_bot !== true || receipt.from.id !== origin.botId
        || !Number.isSafeInteger(receipt.message_id) || receipt.message_id <= 0 || receipt.text !== payload.text
        || receipt.business_connection_id || receipt.link_preview_options || !isDeepStrictEqual(receipt.reply_markup, payload.reply_markup)) return receipt;
      const key = chat + ':' + receipt.message_id;
      if (!records.has(key) && (records.size < limit || discardOne())) {
        records.set(key, { active: 0, at, sent: { ...origin, input, display: displayDigest(receipt) } });
      }
      return receipt;
    } finally {
      if (--watch.active === 0) sendingChats.delete(chat);
    }
  }
  async function call(client, send, method, payload, rest) {
    if (method === 'sendMessage' && sendingActors.has(client) && payload) {
      return sendWithReceipt(client, send, payload, rest, sendingActors.get(client));
    }
    const mutation = /^(?:edit|delete|stop)/.test(method) || method === 'setGameScore';
    if (!mutation) {
      return send.call(client, method, payload, ...rest);
    }
    // Unknown or unaddressable mutations cannot leave a known display proof alive.
    if (!/^(?:editMessage|deleteMessage|stopPoll)/.test(method) || !Number.isSafeInteger(Number(payload?.chat_id)) || Number(payload.chat_id) <= 0) {
      records.clear(); clearGeneration++; untracked++;
      try { return await send.call(client, method, payload, ...rest); }
      finally { untracked--; clearGeneration++; }
    }
    const chat = String(payload.chat_id);
    markMutation(chat);
    const key = `${chat}:${payload.message_id}`;
    if (method === 'deleteMessages' || !Number.isSafeInteger(payload.message_id) || untracked
      || (!records.has(key) && records.size >= limit && !discardOne())) {
      records.clear();
      clearGeneration++;
      untracked++;
      try { return await send.call(client, method, payload, ...rest); }
      finally { untracked--; clearGeneration++; }
    }
    const authorized = actors.get(client);
    const actor = authorized?.message;
    const eligible = method === 'editMessageText' && actor?.message_id === payload.message_id && String(actor.chat.id) === String(payload.chat_id)
      && typeof payload.text === 'string' && payload.reply_markup?.inline_keyboard && !payload.business_connection_id && !payload.inline_message_id;
    const signature = eligible ? createHash('sha256').update(JSON.stringify(payload)).digest('hex') : undefined;
    const state = records.get(key) ?? { active: 0 };
    const owner = authorized?.readOnly && Number.isSafeInteger(actor.from?.id) && actor.from.id > 0 ? actor.from.id : undefined;
    const shareable = signature && owner && rest.every(option => option === undefined);
    if (shareable && state.flight?.signature === signature && state.flight.owner === owner) {
      joined++;
      return state.flight.result;
    }
    state.flight = undefined;
    const age = now() - state.at;
    const sameEdit = signature && state.signature === signature && actor?.text === payload.text && !payload.parse_mode
      && isDeepStrictEqual(actor?.entities ?? [], payload.entities ?? []) && isDeepStrictEqual(actor?.reply_markup, payload.reply_markup);
    const sent = state.sent;
    const sameSend = signature && sent && authorized.userId === sent.userId && simplePanel(payload) && rest.every(option => option === undefined)
      && actor.chat.type === 'private' && actor.chat.id === sent.userId && actor.from?.id === sent.botId && actor.from.is_bot === true
      && !actor.business_connection_id && !actor.link_preview_options
      && displayDigest(payload) === sent.input && displayDigest(actor) === sent.display;
    const bound = authorized?.readOnly === true && Number.isSafeInteger(authorized.userId) && authorized.userId > 0
      && Number.isSafeInteger(authorized.botId) && authorized.botId > 0
      && Number.isSafeInteger(payload.message_id) && payload.message_id > 0
      && Number(payload.chat_id) === authorized.userId
      && privateBotMessage(actor, authorized.userId, authorized.botId, payload.message_id);
    // Capture the final sanitized display before transport; mutable arguments or
    // a stale callback page cannot create evidence about a different display.
    const inputDisplay = bound && rest.every(option => option === undefined) ? receiptDisplay(payload) : undefined;
    const proven = state.receipt;
    const sameReceipt = inputDisplay && proven?.display === inputDisplay
      && proven.userId === authorized.userId && proven.botId === authorized.botId
      && proven.generation === clearGeneration;
    if (signature && !state.active && age >= 0 && age < ttlMs && !rest[0]?.signal?.aborted && (sameEdit || sameSend || sameReceipt)) {
      avoided++;
      throw Object.assign(new Error('Bad Request: message is not modified'), { description: 'Bad Request: message is not modified', error_code: 400 });
    }
    records.set(key, state);
    state.signature = undefined;
    state.sent = undefined;
    state.receipt = undefined;
    state.pendingReceipt = undefined;
    const generation = clearGeneration, startedAt = now();
    const receiptOwner = inputDisplay ? { userId: authorized.userId, botId: authorized.botId, messageId: payload.message_id } : undefined;
    if (state.active++) state.conflict = true;
    try {
      const outgoing = send.call(client, method, payload, ...rest);
      if (shareable && !state.conflict) state.flight = { signature, owner, result: outgoing };
      const result = await outgoing;
      if (signature && result?.message_id === payload.message_id && String(result.chat?.id) === String(payload.chat_id)) {
        state.pending = signature;
      }
      if (receiptOwner && privateBotMessage(result, receiptOwner.userId, receiptOwner.botId, receiptOwner.messageId)
        && receivedDisplay(result) === inputDisplay) {
        state.pendingReceipt = { ...receiptOwner, display: inputDisplay, generation };
      }
      return result;
    } catch (error) {
      if (signature && Number(error?.response?.error_code ?? error?.error_code) === 400
        && /message is not modified/i.test(String(error?.description ?? error?.response?.description))) state.pending = signature;
      throw error;
    } finally {
      markMutation(chat);
      state.flight = undefined;
      if (--state.active === 0 && records.get(key) === state) {
        if (!state.conflict && state.pending) {
          state.signature = state.pending;
          state.pending = undefined;
          state.at = now();
          const elapsed = state.at - startedAt;
          if (state.pendingReceipt && generation === clearGeneration && !untracked && elapsed >= 0 && elapsed < ttlMs) {
            state.receipt = state.pendingReceipt;
          }
          state.pendingReceipt = undefined;
        } else records.delete(key);
      }
    }
  }
  function discardOne() {
    const oldest = records.entries().next().value;
    return oldest && !oldest[1].active && records.delete(oldest[0]);
  }
  return { authorize, revoke, observeSend, call, count: () => avoided, joinedCount: () => joined };
}

export const panelEditProof = createPanelEditProof();
