import { isPrivateActor } from "./admin-auth.js";
import { resolveUserLangSync, getLangPack } from "./i18n.js";

export const STOP_TASK_CALLBACK = "task:stop";

export function buildStopTaskKeyboard(lang = "zh") {
	const p = getLangPack(lang);
	return {
		inline_keyboard: [[{ text: p.btnStopTask, callback_data: STOP_TASK_CALLBACK }]],
	};
}

export function installTaskControlRoutes(bot, { stopUser, userProfiles = null, onError = () => {} }) {
	const operations = new Set();
	const report = (error, userId) => {
		try { void Promise.resolve(onError(error, userId)).catch(() => {}); } catch {}
	};

	// One-tap inline stop button on the live progress card
	bot.action(STOP_TASK_CALLBACK, (ctx) => {
		if (!isPrivateActor(ctx)) return ctx.answerCbQuery().catch(() => {});
		const userId = String(ctx.from.id);
		const p = getLangPack(resolveUserLangSync(userProfiles, userId));
		void ctx.answerCbQuery(p.stopStopping).catch(() => {});
		let stopping;
		try { stopping = Promise.resolve(stopUser(userId, { userRequested: true })); }
		catch (error) { stopping = Promise.reject(error); }
		const operation = stopping.then(
			async () => {
				const msgId = ctx.callbackQuery?.message?.message_id;
				if (msgId && ctx.chat?.id) {
					await ctx.telegram.editMessageText(
						ctx.chat.id, msgId, undefined, p.stopDone,
						{ reply_markup: { inline_keyboard: [] } },
					).catch(() => {});
				}
			},
			(error) => {
				report(error, userId);
				return ctx.reply("停止任务未完成，请稍后重试。").catch(() => {});
			},
		).catch((error) => report(error, userId)).finally(() => operations.delete(operation));
		operations.add(operation);
	});

	bot.use((ctx, next) => {
		if (!isPrivateActor(ctx)) return next();
		const text = String(ctx.message?.text || "").trim();
		const command = /^\/stop(?:@([a-z0-9_]+))?$/i.exec(text);
		if (command?.[1] && command[1].toLowerCase() !== ctx.botInfo?.username?.toLowerCase()) return next();
		if (!command && !/^(?:停止|停止任务|取消任务)$/.test(text)) return next();
		const userId = String(ctx.from.id);
		let stopping;
		try { stopping = Promise.resolve(stopUser(userId, { userRequested: true })); }
		catch (error) { stopping = Promise.reject(error); }
		let acknowledgement;
		const progressTimer = setTimeout(() => {
			acknowledgement = Promise.resolve().then(() => ctx.reply("正在停止当前任务…")).catch(() => undefined);
		}, 25);
		const operation = stopping.then(
			() => "⏹ 已停止当前任务及等待中的消息，下一条消息不会继续执行旧任务。",
			(error) => { report(error, userId); return "停止任务未完成，请稍后重试。"; },
		).then(async (message) => {
			clearTimeout(progressTimer);
			const sent = await acknowledgement;
			if (sent?.message_id !== undefined) {
				try { await ctx.telegram.editMessageText(ctx.chat.id, sent.message_id, undefined, message); return; }
				catch {}
			}
			await ctx.reply(message).catch(() => {});
		}).catch((error) => report(error, userId)).finally(() => operations.delete(operation));
		operations.add(operation);
	});
	return { drain: () => Promise.allSettled([...operations]) };
}
