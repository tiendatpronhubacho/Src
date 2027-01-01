import { stat } from "node:fs/promises";

export const MISSING_IMAGE_TEXT = "[历史图片附件已丢失，当前无法查看该图片。需要分析图片时，请用户重新发送；不要推断图片内容。]";

/** Native attachment-local reports ENOENT with this exact code/message and no cause. */
export function isMissingAttachmentObject(error) {
	return error instanceof Error && error.code === "ATTACHMENT_NOT_FOUND"
		&& error.message === "Attachment object is missing."
		&& (error.cause === undefined || error.cause?.code === "ENOENT");
}

async function imageIsMissing(attachments, ref, signal) {
	signal?.throwIfAborted();
	// Existing local objects need only an existence check here. The adapter still
	// performs its ordinary byte/integrity verification when building the request.
	const path = attachments.imageHostPath?.(ref);
	if (path !== undefined) {
		try { await stat(path); return false; }
		catch (error) { if (error?.code !== "ENOENT") throw error; }
	}
	try { await attachments.readImage(ref, signal); return false; }
	catch (error) {
		signal?.throwIfAborted();
		if (isMissingAttachmentObject(error)) return true;
		throw error;
	}
}

/**
 * Repair only the model-visible surface. Original events and attachment
 * references remain in the same append-only session log for later recovery.
 * This does not admit or alter a new prompt or delete any stored object.
 */
export async function recoverMissingImageAttachments({ session, attachments, signal }) {
	if (!attachments || typeof attachments.readImage !== "function") return { replacements: 0, images: 0 };
	const checked = new Map();
	const replacements = [];
	for (const seq of [...session.surface.nodes]) {
		signal?.throwIfAborted();
		const event = session.eventAt(seq);
		// These roles carry uploaded and tool-produced images. Assistant events
		// are left alone so a recovery never duplicates model usage/stream records.
		if (event?.type !== "user/message" && event?.type !== "tool/result") continue;
		const original = session.deriveEventMessage(event);
		if (!Array.isArray(original?.content)) continue;
		let changed = 0;
		const content = [];
		for (const block of original.content) {
			if (block.type !== "image" || block.offloaded === true) { content.push(block); continue; }
			const key = JSON.stringify(block.attachment);
			if (!checked.has(key)) checked.set(key, await imageIsMissing(attachments, block.attachment, signal));
			if (!checked.get(key)) { content.push(block); continue; }
			content.push({ type: "text", text: MISSING_IMAGE_TEXT });
			changed++;
		}
		if (changed) replacements.push({ seq, event, original, content, changed });
	}
	// Validate the complete pass before committing any replacement. A genuine
	// access/integrity failure above must not partly hide attachment content.
	let images = 0;
	for (const { seq, event, original, content, changed } of replacements) {
		signal?.throwIfAborted();
		const message = { ...original, content };
		const data = event.type === "user/message" ? message : { ...event.data, message };
		session.append(event.type, data, {
			surfaceOp: { op: "replace", startSeq: seq, endSeq: seq },
			sourceEventSeqs: [seq],
		});
		images += changed;
	}
	return { replacements: replacements.length, images };
}
