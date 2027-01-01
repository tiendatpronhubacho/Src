/**
 * Smart adaptive reasoning effort selector.
 * Only used when the user has NOT explicitly pinned an effort via /think or a non-default mode preset.
 * - Short trivial greetings/acknowledgements -> "low" (fast 1-2s latency, lower cost)
 * - Engineering, debugging, code, reverse-engineering, research, files/media, or complex prompts -> "high"
 * - Ordinary mid-length questions -> null (use model/provider default balanced effort)
 */

const TRIVIAL_CHAT_RE = /^(?:你好|您好|哈喽|嗨|在吗|在不在|早安|晚安|谢谢|感谢|好的|明白|收到|ok|okay|hi|hello|hey|thanks|thx|test|测试|ping|1+|6+|哈哈+|嗯+|哦+|好滴|行|可以|继续|再见|拜拜)[!！?？。.~～\s]*$/i;

const COMPLEX_TASK_RE = /(?:```|https?:\/\/|\/[a-z0-9_.-]+\/[a-z0-9_.-]+|\.(?:py|js|ts|jsx|tsx|go|rs|java|c|cpp|h|sh|sql|json|yaml|yml|conf|apk|so|elf|exe|dll|pdf|zip|docx|xlsx)\b|\b(?:error|exception|traceback|stack|segfault|debug|fix|bug|refactor|architect|optimize|compile|docker|nginx|systemd|iptables|nftables|ghidra|radare2|frida|ida|playwright|asyncio|webpack|kubernetes|sql|regex|api|sdk|oauth|jwt|ssl|tls)\b|报错|异常|修复|排查|定位|重构|优化|架构|源码|脚本|算法|逆向|反编译|固件|漏洞|渗透|抓包|加密|解密|并发|死锁|内存泄漏|编译|部署|配置|调研|对比|分析|测试|验证|打包|生成报告|写一个|帮我写|帮我改)/i;

function extractPromptText(input) {
	if (typeof input === "string") return input.trim();
	if (Array.isArray(input)) {
		return input
			.filter((b) => b && b.type === "text" && typeof b.text === "string")
			.map((b) => b.text)
			.join("\n")
			.trim();
	}
	return "";
}

export function inferAdaptiveEffort(input, { hasMedia = false } = {}) {
	const hasImageBlock = Array.isArray(input) && input.some((b) => b && b.type !== "text");
	if (hasMedia || hasImageBlock) return "high";

	const text = extractPromptText(input);
	if (!text) return null;

	// Short greetings / pure chitchat -> fast low effort
	if (text.length <= 28 && TRIVIAL_CHAT_RE.test(text)) {
		return "low";
	}
	// Very short simple questions without technical signals -> low effort
	if (text.length <= 12 && !COMPLEX_TASK_RE.test(text) && !/\n/.test(text)) {
		return "low";
	}

	// Complex, multi-line, code, technical, or detailed prompts -> high reasoning effort
	if (text.length >= 100 || text.split("\n").length >= 4 || COMPLEX_TASK_RE.test(text)) {
		return "high";
	}

	return null;
}
