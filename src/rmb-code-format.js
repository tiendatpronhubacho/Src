export const RMB_CODE_SOURCE = "RMB-(?:[A-F0-9]{4}-){7}[A-F0-9]{4}";
export const UNLIMITED_CODE_SOURCE = "UNL-(?:[A-F0-9]{4}-){3}[A-F0-9]{4}";
export const ANY_REDEMPTION_CODE_SOURCE = `(?:${RMB_CODE_SOURCE}|${UNLIMITED_CODE_SOURCE})`;
const codes = new RegExp(ANY_REDEMPTION_CODE_SOURCE, "gi");
const trailingCodePrefix = /(?:RMB-(?:[A-F0-9]{4}-){0,7}[A-F0-9]{0,4}|UNL-(?:[A-F0-9]{4}-){0,3}[A-F0-9]{0,4})$/i;

export function redactRmbCodes(text, preview = false) {
	const masked = text.replace(codes, "[兑换码已隐藏]");
	return preview ? masked.replace(trailingCodePrefix, "[兑换码已隐藏]") : masked;
}
