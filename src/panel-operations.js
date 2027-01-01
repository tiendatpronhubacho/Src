const exact = new Set(`back:main balance:claim rewards:daily rewards:invite membership:recheck
model:home model:effort conversation:clear conversation:new topup:home topup:usdt topup:cny
topup:orders topup:choose topup:okpay topup:okpay:orders topup:cny:redeem admin:home
admin:balances admin:search admin:cancel admin:broadcast admin:upstream admin:test-upstream tools:home tools:draw_tip mode:home mem:home mem:clear slot:home sched:home qa:export qa:retry qa:continue qa:switch_retry qa:fast_retry qa:tts media:redraw`.split(/\s+/));
const tier = '(?:5|10|20|30|40|50|80|unl10|unl13)';
const session = '[a-f0-9]{16}';
const shapes = [];
function shape(label, suffix, prefix = label) {
	shapes.push([label, new RegExp(`^${prefix}:${suffix}$`)]);
}
shape('model:page', '\\d{1,4}');
shape('model:pick', '[a-f0-9]{20}');
shape('model:effort:pick', '[a-z][a-z0-9_-]{0,31}');
shape('mode:pick', '[a-z]+');
shape('slot:switch', '[1-5]');
shape('files:page', '\\d{1,3}');
shape('files:refresh', '\\d{1,3}');
shape('files:get', '[a-f0-9]{14}');
shape('files:del', '[a-f0-9]{14}');
shape('files:delok', '[a-f0-9]{14}');
shape('mem:del', '[a-f0-9]{8}');
shape('sched:del', '[a-f0-9]{10}');
for (const action of ['confirm', 'cancel']) shape(`conversation:reset:${action}`, '[A-Za-z0-9_-]{16}');
for (const action of ['tier', 'buy', 'okpay:buy', 'pay:usdt', 'pay:okpay']) shape(`topup:${action}`, tier);
for (const action of ['check', 'cancel', 'okpay:check']) shape(`topup:${action}`, '[a-f0-9-]{36}');
shape('admin:page', '\\d+');
shape('admin:balances:page', `${session}:\\d+`, 'admin:balances');
shape('admin:results', `${session}:\\d+`);
shape('admin:upstream:pick', '[a-z][a-z0-9_-]{0,19}:(?:0|[1-9]\\d{0,15})');
shape('admin:test-upstream:pick', '[a-z][a-z0-9_-]{0,19}:(?:0|[1-9]\\d{0,15})');
shape('admin:test-upstream:exit', '(?:0|[1-9]\\d{0,15})');
shape('admin:test-upstream:set', '(?:on|off):(?:0|[1-9]\\d{0,15})');
shape('admin:confirm', '[a-f0-9]{32}');
for (const action of ['user', 'add', 'deduct', 'message', 'ban', 'unban']) shape(`admin:${action}`, '[1-9]\\d*');
for (const action of ['start', 'status', 'pause', 'resume', 'cancel']) shape(`admin:broadcast:${action}`, session);
const commands = new Map(['start', 'clear', 'new', 'stop', 'help', 'whoami', 'admin', 'cancel']
	.map(name => [name, name === 'start' ? 'start' : `command:${name}`]));
const labels = new Set([...exact, ...shapes.map(([label]) => label), ...commands.values(), 'callback:unknown']);
export const isPanelDetail = label => labels.has(label);
export const PANEL_INGRESS = Symbol("panel timing ingress");

export function panelTimingDetail(ctx) {
	if (ctx.chat?.type !== 'private' || !Number.isSafeInteger(ctx.chat.id) || ctx.chat.id <= 0
		|| ctx.chat.id !== ctx.from?.id || ctx.from?.is_bot) return;
	if (ctx.callbackQuery) {
		const data = ctx.callbackQuery.data;
		if (typeof data !== 'string') return;
		if (exact.has(data)) return data;
		return shapes.find(([, pattern]) => pattern.test(data))?.[0] ?? 'callback:unknown';
	}
	const command = /^\/(\w+)(?:@(\w+))?(?:\s|$)/.exec(ctx.message?.text || '');
	if (command && (!command[2] || command[2].toLowerCase() === ctx.botInfo?.username?.toLowerCase())) {
		return commands.get(command[1].toLowerCase());
	}
}
