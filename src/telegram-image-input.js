import { readArtifactFile, sniffArtifactImageMimeType } from "./telegram-artifacts.js";

function live(signal) {
	if (signal?.aborted) throw Object.assign(new Error("Attachment input cancelled"), { code: "REQUEST_CANCELLED", status: 499 });
}

/** Telegram metadata is only a hint; image bytes are validated by the native SDK. */
export function telegramAttachmentExpectsImage(ctx) {
	const document = ctx?.message?.document;
	return Boolean(ctx?.message?.photo?.length || /^image\//i.test(document?.mime_type ?? "") || /\.(?:png|jpe?g|webp|gif|bmp|tiff?|heic|heif|avif|svg)$/i.test(document?.file_name ?? ""));
}

/** Send pixels to the model while retaining the user's original workspace file. */
export async function createTelegramAttachmentInput({ attachment, caption, dataDir, userId, signal, expectImage = false, withStorage }) {
	live(signal);
	const text = caption + "\n附件已保存到当前用户工作目录：" + attachment.containerPath;
	if (!attachment.imageMimeType && !expectImage) return text;
	const { source } = await readArtifactFile({ dataDir, userId, filePath: attachment.containerPath, signal, withStorage });
	live(signal);
	const mimeType = sniffArtifactImageMimeType(source);
	if (!mimeType) throw Object.assign(new Error("Unsupported or invalid attachment image"), { code: "ATTACHMENT_IMAGE_UNSUPPORTED", status: 400 });
	return [{ type: "text", text }, { type: "image", data: source.toString("base64"), mimeType }];
}

/** Images have their own byte limits; only textual content counts toward the message limit. */
export function telegramInputTextLength(input) {
	return typeof input === "string" ? input.length : input.reduce((length, block) => length + (block.type === "text" ? block.text.length : 0), 0);
}

/** Decode the bridge's bounded admission error without echoing native decoder diagnostics. */
export function telegramImageInputErrorCode(error) {
	if (error?.name !== "JsonRpcResponseError" || error.code !== -32603) return undefined;
	return /^TELEGRAM_IMAGE_INPUT:(TOO_MANY_IMAGES|IMAGES_TOO_LARGE|UNSUPPORTED_IMAGE_TYPE|INVALID_IMAGE_BASE64|INVALID_IMAGE|IMAGE_TYPE_MISMATCH|IMAGE_TOO_LARGE|IMAGE_TOO_MANY_PIXELS|IMAGE_DIMENSION_TOO_LARGE)$/.exec(error.message)?.[1];
}
