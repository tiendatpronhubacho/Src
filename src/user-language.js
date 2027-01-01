export const DEFAULT_LANGUAGE = "zh";

export const LANGUAGES = Object.freeze([
	Object.freeze({
		code: "en",
		flag: "🇺🇸",
		nativeName: "English",
		englishName: "English",
		buttonShort: "🇺🇸 Language",
		aiInstruction: "Respond in natural, clear, idiomatic English by default (including explanations, headings, code comments, and summaries) unless the user explicitly asks to reply in another language.",
	}),
	Object.freeze({
		code: "zh",
		flag: "🇨🇳",
		nativeName: "简体中文",
		englishName: "Simplified Chinese",
		buttonShort: "🌐 语言 / Language",
		aiInstruction: "",
	}),
	Object.freeze({
		code: "zh-TW",
		flag: "🇹🇼",
		nativeName: "繁體中文",
		englishName: "Traditional Chinese",
		buttonShort: "🇹🇼 語言",
		aiInstruction: "Respond in natural, idiomatic Traditional Chinese (繁體中文) by default unless the user explicitly asks to reply in another language.",
	}),
	Object.freeze({
		code: "ja",
		flag: "🇯🇵",
		nativeName: "日本語",
		englishName: "Japanese",
		buttonShort: "🇯🇵 言語",
		aiInstruction: "Respond in natural, fluent Japanese (日本語) by default unless the user explicitly asks to reply in another language.",
	}),
	Object.freeze({
		code: "ko",
		flag: "🇰🇷",
		nativeName: "한국어",
		englishName: "Korean",
		buttonShort: "🇰🇷 언어",
		aiInstruction: "Respond in natural, fluent Korean (한국어) by default unless the user explicitly asks to reply in another language.",
	}),
	Object.freeze({
		code: "ru",
		flag: "🇷🇺",
		nativeName: "Русский",
		englishName: "Russian",
		buttonShort: "🇷🇺 Язык",
		aiInstruction: "Respond in natural, fluent Russian (Русский) by default unless the user explicitly asks to reply in another language.",
	}),
	Object.freeze({
		code: "es",
		flag: "🇪🇸",
		nativeName: "Español",
		englishName: "Spanish",
		buttonShort: "🇪🇸 Idioma",
		aiInstruction: "Respond in natural, fluent Spanish (Español) by default unless the user explicitly asks to reply in another language.",
	}),
	Object.freeze({
		code: "fr",
		flag: "🇫🇷",
		nativeName: "Français",
		englishName: "French",
		buttonShort: "🇫🇷 Langue",
		aiInstruction: "Respond in natural, fluent French (Français) by default unless the user explicitly asks to reply in another language.",
	}),
	Object.freeze({
		code: "de",
		flag: "🇩🇪",
		nativeName: "Deutsch",
		englishName: "German",
		buttonShort: "🇩🇪 Sprache",
		aiInstruction: "Respond in natural, fluent German (Deutsch) by default unless the user explicitly asks to reply in another language.",
	}),
	Object.freeze({
		code: "pt",
		flag: "🇵🇹",
		nativeName: "Português",
		englishName: "Portuguese",
		buttonShort: "🇵🇹 Idioma",
		aiInstruction: "Respond in natural, fluent Portuguese (Português) by default unless the user explicitly asks to reply in another language.",
	}),
	Object.freeze({
		code: "it",
		flag: "🇮🇹",
		nativeName: "Italiano",
		englishName: "Italian",
		buttonShort: "🇮🇹 Lingua",
		aiInstruction: "Respond in natural, fluent Italian (Italiano) by default unless the user explicitly asks to reply in another language.",
	}),
	Object.freeze({
		code: "ar",
		flag: "🇸🇦",
		nativeName: "العربية",
		englishName: "Arabic",
		buttonShort: "🇸🇦 اللغة",
		aiInstruction: "Respond in natural, fluent Arabic (العربية) by default unless the user explicitly asks to reply in another language.",
	}),
	Object.freeze({
		code: "th",
		flag: "🇹🇭",
		nativeName: "ไทย",
		englishName: "Thai",
		buttonShort: "🇹🇭 ภาษา",
		aiInstruction: "Respond in natural, fluent Thai (ภาษาไทย) by default unless the user explicitly asks to reply in another language.",
	}),
	Object.freeze({
		code: "vi",
		flag: "🇻🇳",
		nativeName: "Tiếng Việt",
		englishName: "Vietnamese",
		buttonShort: "🇻🇳 Ngôn ngữ",
		aiInstruction: "Respond in natural, fluent Vietnamese (Tiếng Việt) by default unless the user explicitly asks to reply in another language.",
	}),
	Object.freeze({
		code: "id",
		flag: "🇮🇩",
		nativeName: "Bahasa Indonesia",
		englishName: "Indonesian",
		buttonShort: "🇮🇩 Bahasa",
		aiInstruction: "Respond in natural, fluent Indonesian (Bahasa Indonesia) by default unless the user explicitly asks to reply in another language.",
	}),
	Object.freeze({
		code: "tr",
		flag: "🇹🇷",
		nativeName: "Türkçe",
		englishName: "Turkish",
		buttonShort: "🇹🇷 Dil",
		aiInstruction: "Respond in natural, fluent Turkish (Türkçe) by default unless the user explicitly asks to reply in another language.",
	}),
]);

export const LANGUAGE_BY_CODE = new Map(LANGUAGES.map((item) => [item.code, item]));

export function isSupportedLanguage(code) {
	return typeof code === "string" && LANGUAGE_BY_CODE.has(code);
}

export function normalizeLanguage(code) {
	if (typeof code !== "string") return DEFAULT_LANGUAGE;
	const trimmed = code.trim();
	if (LANGUAGE_BY_CODE.has(trimmed)) return trimmed;
	const lower = trimmed.toLowerCase();
	if (lower === "zh-tw" || lower === "zh-hk" || lower === "zh-hant") return "zh-TW";
	if (lower.startsWith("zh")) return "zh";
	if (lower.startsWith("en")) return "en";
	if (LANGUAGE_BY_CODE.has(lower)) return lower;
	const base = lower.split(/[-_]/)[0];
	if (LANGUAGE_BY_CODE.has(base)) return base;
	return DEFAULT_LANGUAGE;
}

export function getLanguageSpec(code) {
	return LANGUAGE_BY_CODE.get(normalizeLanguage(code)) || LANGUAGE_BY_CODE.get(DEFAULT_LANGUAGE);
}

export function buildLanguagePromptDirective(code) {
	const spec = getLanguageSpec(code);
	if (!spec || spec.code === DEFAULT_LANGUAGE || !spec.aiInstruction) return "";
	return `[Preferred Reply Language: ${spec.englishName} (${spec.nativeName})]\n${spec.aiInstruction}`;
}
