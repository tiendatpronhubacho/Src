import MarkdownIt from "markdown-it";

const markdown = new MarkdownIt({ html: false, linkify: false });
const inlineTypes = { strong: "bold", em: "italic", s: "strikethrough" };

function safeLink(value) {
	return /^(?:https?:|mailto:|tg:)/i.test(value || "") ? value : undefined;
}

function markdownMessage(source) {
	let text = "";
	const entities = [];
	const lists = [];
	const quotes = [];
	let headingStart;
	// Inspect only the newly appended fragment. Reading the end of the growing
	// string at every block boundary repeatedly flattens V8's concatenation tree.
	let trailingNewlines = 0;
	const append = (value) => {
		text += value;
		if (!value.length) return;
		let count = 0;
		while (count < 2 && count < value.length && value.charCodeAt(value.length - 1 - count) === 10) count++;
		trailingNewlines = count === value.length ? Math.min(2, trailingNewlines + count) : count;
	};
	const lineBreak = (count = 1) => {
		if (!text) return;
		if (trailingNewlines < count) append("\n".repeat(count - trailingNewlines));
	};
	const span = (type, start, extra = {}) => {
		if (text.length > start) entities.push({ type, offset: start, length: text.length - start, ...extra });
	};
	const inline = (tokens) => {
		const marks = [];
		for (const token of tokens) {
			const name = token.type.replace(/_(?:open|close)$/, "");
			if (token.nesting === 1) {
				const url = name === "link" ? safeLink(token.attrGet("href")) : undefined;
				marks.push({ type: inlineTypes[name] || (url ? "text_link" : undefined), start: text.length, extra: url ? { url } : {} });
			} else if (token.nesting === -1) {
				const mark = marks.pop();
				if (mark?.type) span(mark.type, mark.start, mark.extra);
			} else if (token.type === "softbreak" || token.type === "hardbreak") {
				append("\n");
			} else if (token.type === "code_inline") {
				const start = text.length;
				append(token.content);
				span("code", start);
			} else if (token.type === "image") {
				const url = safeLink(token.attrGet("src"));
				const start = text.length;
				append(token.content || url || "[image]");
				if (url && !marks.some((mark) => mark.type === "text_link")) span("text_link", start, { url });
			} else {
				append(token.content);
			}
		}
	};

	for (const token of markdown.parse(source, {})) {
		switch (token.type) {
			case "inline": inline(token.children || []); break;
			case "paragraph_open": break;
			case "paragraph_close": lineBreak(lists.length ? 1 : 2); break;
			case "heading_open": lineBreak(2); headingStart = text.length; break;
			case "heading_close": span("bold", headingStart); lineBreak(2); break;
			case "bullet_list_open":
			case "ordered_list_open":
				lineBreak(lists.length ? 1 : 2);
				lists.push({ ordered: token.type === "ordered_list_open", next: Number(token.attrGet("start") || 1) });
				break;
			case "list_item_open": {
				lineBreak();
				const list = lists.at(-1);
				append("  ".repeat(lists.length - 1) + (list.ordered ? list.next++ + ". " : "- "));
				break;
			}
			case "list_item_close": lineBreak(); break;
			case "bullet_list_close":
			case "ordered_list_close": lists.pop(); lineBreak(lists.length ? 1 : 2); break;
			case "fence":
			case "code_block": {
				lineBreak(2);
				const start = text.length;
				append(token.content);
				const language = token.info.trim().split(/\s+/)[0];
				span("pre", start, /^[\w+-]{1,40}$/.test(language) ? { language } : {});
				lineBreak(2);
				break;
			}
			case "blockquote_open": lineBreak(2); quotes.push(text.length); break;
			case "blockquote_close": {
				const start = quotes.pop();
				if (!quotes.length) span("blockquote", start);
				lineBreak(2);
				break;
			}
			case "hr": lineBreak(2); append("---"); lineBreak(2); break;
			case "table_open": lineBreak(2); break;
			case "th_open":
			case "td_open": if (text && !trailingNewlines) append(" | "); break;
			case "tr_close": lineBreak(); break;
			case "table_close": lineBreak(2); break;
		}
	}
	text = text.replace(/\n+$/, "");
	// Telegram forbids other entities from overlapping inline or fenced code.
	const code = entities.filter((entity) => entity.type === "code" || entity.type === "pre");
	const codeEntities = new Set(code);
	const codeRanges = [];
	for (const block of code.map((entity) => ({ start: entity.offset, end: entity.offset + entity.length })).sort((left, right) => left.start - right.start)) {
		const previous = codeRanges.at(-1);
		if (previous && block.start <= previous.end) previous.end = Math.max(previous.end, block.end);
		else codeRanges.push(block);
	}
	const normalized = entities.flatMap((entity) => {
		const start = entity.offset;
		const end = Math.min(text.length, entity.offset + entity.length);
		if (end <= start) return [];
		if (codeEntities.has(entity)) return [{ ...entity, length: end - start }];
		let low = 0;
		let high = codeRanges.length;
		while (low < high) {
			const middle = Math.floor((low + high) / 2);
			if (codeRanges[middle].end <= start) low = middle + 1;
			else high = middle;
		}
		const ranges = [];
		let cursor = start;
		for (let index = low; index < codeRanges.length && codeRanges[index].start < end; index++) {
			const block = codeRanges[index];
			if (block.start > cursor) ranges.push({ ...entity, offset: cursor, length: block.start - cursor });
			cursor = Math.max(cursor, block.end);
			if (cursor >= end) break;
		}
		if (cursor < end) ranges.push({ ...entity, offset: cursor, length: end - cursor });
		return ranges;
	});
	const seen = new Set();
	const unique = normalized.filter((entity) => {
		const key = JSON.stringify([entity.type, entity.offset, entity.length, entity.url, entity.language]);
		if (seen.has(key)) return false;
		seen.add(key);
		return true;
	});
	return { text, entities: unique };
}

export function formatTelegramReply(source, maxChars = 3800) {
	if (!Number.isInteger(maxChars) || maxChars < 2 || maxChars > 4096) throw new RangeError("Invalid Telegram message limit");
	const message = markdownMessage(String(source || ""));
	if (!message.text.trim()) return [{ text: "模型没有返回文本。", entities: [] }];
	const segments = message.text.length > maxChars
		? new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(message.text)
		: undefined;
	const parts = [];
	let offset = 0;
	while (offset < message.text.length) {
		let end = Math.min(offset + maxChars, message.text.length);
		if (end < message.text.length) {
			const newline = message.text.lastIndexOf("\n", end);
			if (newline > offset + maxChars * 0.6) end = newline + 1;
			else {
				const space = message.text.lastIndexOf(" ", end);
				if (space > offset + maxChars * 0.6) end = space + 1;
			}
			if (end > offset + maxChars) end = offset + maxChars;
			const boundary = segments.containing(end).index;
			if (boundary > offset) end = boundary;
			const previous = message.text.charCodeAt(end - 1);
			const next = message.text.charCodeAt(end);
			if (previous >= 0xD800 && previous <= 0xDBFF && next >= 0xDC00 && next <= 0xDFFF) end--;
		}
		const entities = message.entities.flatMap((entity) => {
			const start = Math.max(entity.offset, offset);
			const stop = Math.min(entity.offset + entity.length, end);
			return stop > start ? [{ ...entity, offset: start - offset, length: stop - start }] : [];
		}).sort((a, b) => a.offset - b.offset || b.length - a.length);
		parts.push({ text: message.text.slice(offset, end), entities });
		offset = end;
	}
	return parts;
}

export async function replyWithMarkdown(ctx, status, source, maxChars = 3800, options = {}) {
	const isCurrent = options.isCurrent || (() => true);
	const discard = async (messageId) => {
		if (messageId === undefined || messageId === null) return;
		try { await ctx.telegram.deleteMessage(ctx.chat.id, messageId); } catch {}
	};
	if (!isCurrent()) return;
	const parts = formatTelegramReply(source, maxChars);
	let edited = false;
	try {
		if (!isCurrent()) return;
		await ctx.telegram.editMessageText(ctx.chat.id, status.message_id, undefined, parts[0].text, { entities: parts[0].entities });
		if (!isCurrent()) { await discard(status.message_id); return; }
		edited = true;
	} catch (error) {
		if (!isCurrent()) return;
		if (entityRejection(error)) {
			try {
				if (!isCurrent()) return;
				await ctx.telegram.editMessageText(ctx.chat.id, status.message_id, undefined, parts[0].text);
				if (!isCurrent()) { await discard(status.message_id); return; }
				edited = true;
			} catch { if (!isCurrent()) return; }
		}
	}
	for (const part of parts.slice(edited ? 1 : 0)) {
		if (!isCurrent()) return;
		let sent;
		try {
			sent = await ctx.reply(part.text, { entities: part.entities });
		} catch (error) {
			if (!isCurrent()) return;
			if (!entityRejection(error)) throw error;
			if (!isCurrent()) return;
			sent = await ctx.reply(part.text);
		}
		// Keep completed earlier chunks; remove only the send that crossed a reset.
		if (!isCurrent()) { await discard(sent?.message_id); return; }
	}
}

export function entityRejection(error) {
	return error?.response?.error_code === 400 && /entities/i.test(error.response.description || "");
}
