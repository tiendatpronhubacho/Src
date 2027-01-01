import { inspectRmbRedemptionInput } from './rmb-redemption-routes.js';
import { redactRmbCodes } from './rmb-code-format.js';

// Keep bearer codes away from command parsing and pre-authorization handlers.
// The detached update dispatcher can return before authorization completes:
// restoration belongs to the authorized gate, never an outer finally block.
export function createRmbInputShield() {
 const pending = new WeakMap();
 const shielded = new WeakSet();
 const fields = ['text', 'caption', 'entities', 'caption_entities'];
 function redactMediaFilenames(message) {
  if (!message || typeof message !== 'object') return;
  for (const mediaKey of ['document', 'audio', 'video', 'animation']) {
   if (typeof message[mediaKey]?.file_name === 'string') {
    message[mediaKey].file_name = redactRmbCodes(message[mediaKey].file_name);
   }
  }
  if (typeof message.reply_to_message?.text === 'string') {
   message.reply_to_message.text = redactRmbCodes(message.reply_to_message.text);
  }
  if (typeof message.reply_to_message?.caption === 'string') {
   message.reply_to_message.caption = redactRmbCodes(message.reply_to_message.caption);
  }
  if (typeof message.quote?.text === 'string') {
   message.quote.text = redactRmbCodes(message.quote.text);
  }
 }
 function deleteSensitive(ctx) {
  try {
   ctx.state ||= {};
   if (!ctx.state.rmbMessageDeleted) {
    ctx.state.rmbMessageDeleted = true;
    Promise.resolve(ctx.deleteMessage?.()).catch(() => {});
   }
  } catch {}
 }
 function middleware(ctx, next) {
  const chatType = ctx.chat?.type;
  const isGroup = chatType === 'group' || chatType === 'supergroup';
  const edited = ctx.editedMessage || ctx.update?.edited_message;
  if (edited && typeof edited === 'object') {
   const editedHadCode = (typeof edited.text === 'string' && redactRmbCodes(edited.text) !== edited.text)
    || (typeof edited.caption === 'string' && redactRmbCodes(edited.caption) !== edited.caption);
   redactMediaFilenames(edited);
   if (typeof edited.text === 'string') edited.text = redactRmbCodes(edited.text);
   if (typeof edited.caption === 'string') edited.caption = redactRmbCodes(edited.caption);
   if (editedHadCode) {
    deleteSensitive(ctx);
    if (isGroup) return;
   }
  }
  const message = ctx.message || ctx.update?.message;
  redactMediaFilenames(message);
  if (inspectRmbRedemptionInput(ctx).hasCode) {
   deleteSensitive(ctx);
   if (isGroup) {
    try {
     Promise.resolve(ctx.reply?.('⚠️ 检测到兑换码，已自动删除以防被他人盗用，请私聊机器人进行兑换。')).catch(() => {});
    } catch {}
    return;
   }
   shielded.add(ctx);
   pending.set(ctx, Object.fromEntries(fields.map(name => [name, { own: Object.hasOwn(message, name), value: message[name] }])));
   if (typeof message.text === 'string') {
    message.text = '/__rmb_secure_input';
    message.entities = [{ offset: 0, length: message.text.length, type: 'bot_command' }];
   }
   if (typeof message.caption === 'string') {
    message.caption = '[兑换码已隐藏]';
    message.caption_entities = [];
   }
  }
  return next();
 }
 function restore(ctx) {
  const saved = pending.get(ctx);
  if (!saved) return false;
  const message = ctx.message || ctx.update?.message;
  for (const name of fields) {
   if (saved[name].own) message[name] = saved[name].value;
   else delete message[name];
  }
  pending.delete(ctx);
  return true;
 }
 function isShielded(ctx) {
  return shielded.has(ctx);
 }
 return { middleware, restore, isShielded };
}
