import sharp from "sharp";

// Bound libvips thread pool and cache so status card renders never bloat RSS or spike CPU.
sharp.concurrency(2);
sharp.cache({ memory: 32, files: 0, items: 16 });

const MODEL_META_RULES = [
	{
		match: /^deepseek[-_ ]*v?4[._-]?1[-_ ]*flash/i,
		title: "DeepSeek V4.1 Flash",
		tag: "DeepSeek",
		brand: "DeepSeek",
		family: "deepseek",
	},
	{
		match: /^deepseek/i,
		tag: "DeepSeek",
		brand: "DeepSeek",
		family: "deepseek",
	},
	{
		match: /^qwen4[-_ ]*max/i,
		title: "Qwen4 Max",
		tag: "Qwen",
		brand: "Qwen 通义千问",
		family: "qwen",
	},
	{
		match: /^qwen3\.?8[-_ ]*max/i,
		title: "Qwen3.8 Max",
		tag: "Qwen",
		brand: "Qwen 通义千问",
		family: "qwen",
	},
	{
		match: /^qwen3\.?8[-_ ]*flash/i,
		title: "Qwen3.8 Flash",
		tag: "Qwen",
		brand: "Qwen 通义千问",
		family: "qwen",
	},
	{
		match: /^qwen/i,
		tag: "Qwen",
		brand: "Qwen 通义千问",
		family: "qwen",
	},
	{
		match: /^glm[-_ ]*5\.?3[-_ ]*flash/i,
		title: "GLM-5.3 Flash",
		tag: "智谱 GLM",
		brand: "智谱 GLM",
		family: "glm",
	},
	{
		match: /^glm[-_ ]*5\.?3$/i,
		title: "GLM-5.3",
		tag: "智谱 GLM",
		brand: "智谱 GLM",
		family: "glm",
	},
	{
		match: /^glm/i,
		tag: "智谱 GLM",
		brand: "智谱 GLM",
		family: "glm",
	},
	{
		match: /^kimi[-_ ]*k3\.?1/i,
		title: "Kimi K3.1 Pro",
		tag: "Kimi",
		brand: "Kimi",
		family: "kimi",
	},
	{
		match: /^kimi[-_ ]*k3$/i,
		title: "Kimi K3",
		tag: "Kimi",
		brand: "Kimi",
		family: "kimi",
	},
	{
		match: /^kimi/i,
		tag: "Kimi",
		brand: "Kimi",
		family: "kimi",
	},
	{
		match: /^gpt/i,
		tag: "OpenAI",
		brand: "OpenAI GPT",
		family: "openai",
	},
	{
		match: /^claude/i,
		tag: "Anthropic",
		brand: "Claude",
		family: "claude",
	},
	{
		match: /^gemini/i,
		tag: "Google",
		brand: "Gemini",
		family: "gemini",
	},
];

const FAMILY_STYLE = Object.freeze({
	deepseek: { iconBg: "#e6f4fe", iconFg: "#0284c7", tagBg: "#e0f2fe", tagFg: "#0369a1" },
	qwen: { iconBg: "#e6f9ef", iconFg: "#059669", tagBg: "#dcfce7", tagFg: "#047857" },
	glm: { iconBg: "#eef2ff", iconFg: "#4f46e5", tagBg: "#e0e7ff", tagFg: "#4338ca" },
	kimi: { iconBg: "#fdf2f8", iconFg: "#db2777", tagBg: "#fce7f3", tagFg: "#be185d" },
	openai: { iconBg: "#ecfdf5", iconFg: "#10b981", tagBg: "#d1fae5", tagFg: "#047857" },
	claude: { iconBg: "#fff7ed", iconFg: "#ea580c", tagBg: "#ffedd5", tagFg: "#c2410c" },
	gemini: { iconBg: "#eff6ff", iconFg: "#2563eb", tagBg: "#dbeafe", tagFg: "#1d4ed8" },
	default: { iconBg: "#f1f5f9", iconFg: "#475569", tagBg: "#e2e8f0", tagFg: "#334155" },
});

const STATUS_STYLE = Object.freeze({
	ok: { label: "正常", bg: "#e6f9ef", border: "#a7f3d0", fg: "#059669", dot: "#10b981" },
	degraded: { label: "降级", bg: "#fef3c7", border: "#fde68a", fg: "#d97706", dot: "#f59e0b" },
	down: { label: "异常", bg: "#fee2e2", border: "#fecaca", fg: "#dc2626", dot: "#ef4444" },
	pending: { label: "探测中", bg: "#f1f5f9", border: "#e2e8f0", fg: "#64748b", dot: "#94a3b8" },
});

function esc(value) {
	return String(value ?? "")
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;")
		.replace(/'/g, "&#39;");
}

export function resolveModelDisplayMeta(modelId, rawName = "") {
	const id = String(modelId || "").trim();
	for (const rule of MODEL_META_RULES) {
		if (rule.match.test(id)) {
			return {
				id,
				title: rule.title || (rawName && rawName !== id ? rawName : id),
				tag: rule.tag,
				brand: rule.brand,
				family: rule.family,
			};
		}
	}
	return {
		id,
		title: (rawName && rawName.trim()) || id,
		tag: "LLM",
		brand: "AI 模型",
		family: "default",
	};
}

function formatBjtTime(ms) {
	if (!Number.isFinite(ms) || ms <= 0) return "--:--:--";
	const d = new Date(ms + 8 * 3600 * 1000);
	const y = d.getUTCFullYear();
	const mo = String(d.getUTCMonth() + 1).padStart(2, "0");
	const day = String(d.getUTCDate()).padStart(2, "0");
	const hh = String(d.getUTCHours()).padStart(2, "0");
	const mm = String(d.getUTCMinutes()).padStart(2, "0");
	const ss = String(d.getUTCSeconds()).padStart(2, "0");
	return `${y}-${mo}-${day} ${hh}:${mm}:${ss}`;
}

function renderFamilyIcon(family, x, y, fg) {
	const cx = x + 22;
	const cy = y + 22;
	if (family === "glm") {
		// 8-dot sparkle cluster matching GLM style
		const dots = [
			[0, -9, 2.3], [6.4, -6.4, 2.1], [9, 0, 2.3], [6.4, 6.4, 2.1],
			[0, 9, 2.3], [-6.4, 6.4, 2.1], [-9, 0, 2.3], [-6.4, -6.4, 2.1],
			[0, 0, 2.8],
		];
		return dots.map(([dx, dy, r]) => `<circle cx="${(cx + dx).toFixed(1)}" cy="${(cy + dy).toFixed(1)}" r="${r}" fill="${fg}"/>`).join("");
	}
	if (family === "kimi") {
		return `<text x="${cx - 1}" y="${cy + 7}" text-anchor="middle" font-family="Noto Sans CJK SC, DejaVu Sans, sans-serif" font-size="21" font-weight="800" fill="${fg}">K</text><circle cx="${cx + 10}" cy="${cy - 8}" r="2.6" fill="${fg}"/>`;
	}
	if (family === "deepseek") {
		return `<path d="M${cx - 10} ${cy + 2} C${cx - 10} ${cy - 7}, ${cx + 2} ${cy - 10}, ${cx + 10} ${cy - 2} C${cx + 7} ${cy + 7}, ${cx - 4} ${cy + 10}, ${cx - 10} ${cy + 2} Z" fill="none" stroke="${fg}" stroke-width="2.4" stroke-linejoin="round"/><circle cx="${cx + 2}" cy="${cy - 2}" r="2.2" fill="${fg}"/><path d="M${cx - 5} ${cy + 3} Q${cx + 1} ${cy + 6} ${cx + 6} ${cy + 2}" fill="none" stroke="${fg}" stroke-width="2" stroke-linecap="round"/>`;
	}
	if (family === "qwen" || family === "openai") {
		// Crisp geometric blossom/hexagon emblem
		return `<polygon points="${cx},${cy - 10} ${cx + 8.7},${cy - 5} ${cx + 8.7},${cy + 5} ${cx},${cy + 10} ${cx - 8.7},${cy + 5} ${cx - 8.7},${cy - 5}" fill="none" stroke="${fg}" stroke-width="2.2" stroke-linejoin="round"/><circle cx="${cx}" cy="${cy}" r="3.6" fill="none" stroke="${fg}" stroke-width="2"/>`;
	}
	return `<circle cx="${cx}" cy="${cy}" r="8" fill="none" stroke="${fg}" stroke-width="2.2"/><circle cx="${cx}" cy="${cy}" r="2.6" fill="${fg}"/>`;
}

function estimateTextWidth(text, fontSize) {
	let w = 0;
	for (const ch of String(text || "")) {
		w += /[\u2e80-\uffff]/.test(ch) ? fontSize * 1.02 : fontSize * 0.6;
	}
	return w;
}

function renderCard(model, x, y, cardW, cardH, intervalSec) {
	const meta = resolveModelDisplayMeta(model.id, model.name);
	const fam = FAMILY_STYLE[meta.family] || FAMILY_STYLE.default;
	const st = STATUS_STYLE[model.status] || STATUS_STYLE.pending;
	const pad = 22;

	// Status badge (top right)
	const badgeW = st.label.length >= 3 ? 68 : 54;
	const badgeH = 28;
	const badgeX = x + cardW - pad - badgeW;
	const badgeY = y + pad;

	// Provider pill width
	const tagW = Math.max(44, Math.ceil(estimateTextWidth(meta.tag, 11.5)) + 16);
	const tagX = x + pad + 56;
	const tagY = y + pad + 28;

	// Metric boxes (2 side-by-side)
	const metricY = y + 84;
	const metricGap = 12;
	const metricW = (cardW - pad * 2 - metricGap) / 2;
	const metricH = 68;
	const m1X = x + pad;
	const m2X = m1X + metricW + metricGap;

	const downReason = model.errorCode === "timeout" ? "超时" : model.errorCode === "rate_limited" ? "限流" : "异常";
	const chatText = Number.isFinite(model.chatMs) && model.status !== "down"
		? String(Math.round(model.chatMs))
		: (model.status === "down" ? downReason : "--");
	const chatUnit = Number.isFinite(model.chatMs) && model.status !== "down" ? "ms" : "";
	const chatColor = model.status === "down" ? "#dc2626" : model.status === "degraded" ? "#d97706" : "#0f172a";

	const pingText = Number.isFinite(model.pingMs) ? String(Math.max(1, Math.round(model.pingMs))) : "--";
	const pingUnit = Number.isFinite(model.pingMs) ? "ms" : "";

	// Availability %
	const availY = y + 190;
	const hasAvail = Number.isFinite(model.availabilityPct);
	const availStr = hasAvail ? `${model.availabilityPct.toFixed(2)}%` : "--%";
	const availColor = !hasAvail ? "#64748b" : model.availabilityPct >= 90 ? "#16a34a" : model.availabilityPct >= 60 ? "#d97706" : "#dc2626";

	// 60-bar history strip
	const stripHeaderY = y + 216;
	const stripTopY = y + 224;
	const stripH = 26;
	const stripW = cardW - pad * 2;
	const slotCount = 60;
	const gap = 2.6;
	const barW = (stripW - gap * (slotCount - 1)) / slotCount;
	const recent = Array.isArray(model.recent) ? model.recent.slice(-slotCount) : [];
	const padEmpty = Math.max(0, slotCount - recent.length);
	const bars = [];
	for (let i = 0; i < slotCount; i++) {
		const bx = x + pad + i * (barW + gap);
		let color = "#e2e8f0";
		let bh = 14;
		if (i >= padEmpty) {
			const rec = recent[i - padEmpty];
			if (rec?.status === "ok") { color = "#22c55e"; bh = 24; }
			else if (rec?.status === "degraded") { color = "#f59e0b"; bh = 17; }
			else if (rec?.status === "down") { color = "#ef4444"; bh = 9; }
		}
		const by = stripTopY + (stripH - bh);
		bars.push(`<rect x="${bx.toFixed(2)}" y="${by.toFixed(2)}" width="${barW.toFixed(2)}" height="${bh}" rx="1.8" fill="${color}"/>`);
	}

	const footerY = stripTopY + stripH + 14;
	const idX = tagX + tagW + 8;
	const displayId = meta.id.length > 20 ? meta.id.slice(0, 19) + "…" : meta.id;
	const brandX = idX + estimateTextWidth(displayId, 11.5) + 10;
	const showBrand = brandX + estimateTextWidth(meta.brand, 11.5) < badgeX - 6;

	return `
	<g>
		<rect x="${x}" y="${y + 4}" width="${cardW}" height="${cardH}" rx="18" fill="#0f172a" fill-opacity="0.045"/>
		<rect x="${x}" y="${y}" width="${cardW}" height="${cardH}" rx="18" fill="#ffffff" stroke="#dce8e2" stroke-width="1.2"/>
		<rect x="${x + pad}" y="${y + pad}" width="44" height="44" rx="12" fill="${fam.iconBg}"/>
		${renderFamilyIcon(meta.family, x + pad, y + pad, fam.iconFg)}

		<text x="${x + pad + 56}" y="${y + pad + 19}" font-family="Noto Sans CJK SC, DejaVu Sans, sans-serif" font-size="18" font-weight="700" fill="#0f172a">${esc(meta.title)}</text>

		<rect x="${tagX}" y="${tagY}" width="${tagW}" height="20" rx="6" fill="${fam.tagBg}"/>
		<text x="${tagX + tagW / 2}" y="${tagY + 14}" text-anchor="middle" font-family="Noto Sans CJK SC, DejaVu Sans, sans-serif" font-size="11" font-weight="600" fill="${fam.tagFg}">${esc(meta.tag)}</text>
		<text x="${idX}" y="${tagY + 14}" font-family="DejaVu Sans Mono, Noto Sans Mono CJK SC, monospace" font-size="11.5" fill="#64748b">${esc(displayId)}</text>
		${showBrand ? `<text x="${brandX.toFixed(1)}" y="${tagY + 14}" font-family="Noto Sans CJK SC, DejaVu Sans, sans-serif" font-size="11.5" fill="#94a3b8">${esc(meta.brand)}</text>` : ""}

		<rect x="${badgeX}" y="${badgeY}" width="${badgeW}" height="${badgeH}" rx="9" fill="${st.bg}" stroke="${st.border}" stroke-width="1"/>
		<text x="${badgeX + badgeW / 2}" y="${badgeY + 18.5}" text-anchor="middle" font-family="Noto Sans CJK SC, DejaVu Sans, sans-serif" font-size="13" font-weight="700" fill="${st.fg}">${esc(st.label)}</text>

		<rect x="${m1X}" y="${metricY}" width="${metricW}" height="${metricH}" rx="12" fill="#f8fafc" stroke="#eef2f6" stroke-width="1"/>
		<path d="M${m1X + 19.5} ${metricY + 13} L${m1X + 14.2} ${metricY + 19.8} L${m1X + 18.2} ${metricY + 19.8} L${m1X + 16.8} ${metricY + 25.5} L${m1X + 22.2} ${metricY + 18.4} L${m1X + 18.3} ${metricY + 18.4} Z" fill="none" stroke="#94a3b8" stroke-width="1.35" stroke-linejoin="round"/>
		<text x="${m1X + 28}" y="${metricY + 23}" font-family="Noto Sans CJK SC, DejaVu Sans, sans-serif" font-size="12" fill="#64748b">对话延迟</text>
		<text x="${m1X + 14}" y="${metricY + 52}" font-family="Noto Sans CJK SC, DejaVu Sans, sans-serif" font-size="22" font-weight="700" fill="${chatColor}">${esc(chatText)}${chatUnit ? `<tspan dx="3" font-size="12.5" font-weight="500" fill="#94a3b8">${esc(chatUnit)}</tspan>` : ""}</text>

		<rect x="${m2X}" y="${metricY}" width="${metricW}" height="${metricH}" rx="12" fill="#f8fafc" stroke="#eef2f6" stroke-width="1"/>
		<circle cx="${m2X + 18.5}" cy="${metricY + 19}" r="5.2" fill="none" stroke="#94a3b8" stroke-width="1.35"/>
		<circle cx="${m2X + 18.5}" cy="${metricY + 19}" r="2.1" fill="#94a3b8"/>
		<text x="${m2X + 29}" y="${metricY + 23}" font-family="Noto Sans CJK SC, DejaVu Sans, sans-serif" font-size="12" fill="#64748b">端点 PING</text>
		<text x="${m2X + 14}" y="${metricY + 52}" font-family="Noto Sans CJK SC, DejaVu Sans, sans-serif" font-size="22" font-weight="700" fill="#0f172a">${esc(pingText)}${pingUnit ? `<tspan dx="3" font-size="12.5" font-weight="500" fill="#94a3b8">${esc(pingUnit)}</tspan>` : ""}</text>

		<text x="${x + pad}" y="${availY}" font-family="Noto Sans CJK SC, DejaVu Sans, sans-serif" font-size="13" fill="#94a3b8">可用性 · 7天</text>
		<text x="${x + cardW - pad}" y="${availY + 4}" text-anchor="end" font-family="DejaVu Sans, Noto Sans CJK SC, sans-serif" font-size="30" font-weight="800" fill="${availColor}">${esc(availStr)}</text>

		<text x="${x + pad}" y="${stripHeaderY}" font-family="Noto Sans CJK SC, DejaVu Sans, sans-serif" font-size="12" fill="#94a3b8">近 60 次记录</text>
		<text x="${x + cardW - pad}" y="${stripHeaderY}" text-anchor="end" font-family="Noto Sans CJK SC, DejaVu Sans, sans-serif" font-size="12" fill="#94a3b8">${esc(intervalSec)}s 探测周期</text>

		${bars.join("")}

		<text x="${x + pad}" y="${footerY}" font-family="DejaVu Sans Mono, monospace" font-size="10.5" fill="#94a3b8">PAST</text>
		<text x="${x + cardW - pad}" y="${footerY}" text-anchor="end" font-family="DejaVu Sans Mono, monospace" font-size="10.5" fill="#94a3b8">NOW</text>
	</g>`;
}

export function buildModelStatusSvg(snapshot) {
	const models = Array.isArray(snapshot?.models) ? snapshot.models : [];
	const intervalSec = Math.max(1, Math.round((snapshot?.intervalMs || 300000) / 1000));
	const cols = models.length <= 4 ? Math.max(1, Math.min(2, models.length)) : (models.length === 7 || models.length === 8 || models.length >= 10) ? 4 : 3;
	const rows = Math.max(1, Math.ceil(models.length / cols));

	const outerPad = 30;
	const headerH = 68;
	const cardW = cols === 4 ? 386 : 476;
	const cardH = 278;
	const gapX = 22;
	const gapY = 22;

	const width = outerPad * 2 + cols * cardW + (cols - 1) * gapX;
	const height = outerPad * 2 + headerH + rows * cardH + (rows - 1) * gapY;

	const okCount = models.filter((m) => m.status === "ok").length;
	const downCount = models.filter((m) => m.status === "down").length;
	const degradedCount = models.filter((m) => m.status === "degraded").length;
	let overall = { label: "OPERATIONAL · 全部正常", bg: "#e6f9ef", border: "#86efac", fg: "#059669", dot: "#10b981" };
	if (models.length === 0) {
		overall = { label: "探测初始化中", bg: "#f1f5f9", border: "#cbd5e1", fg: "#475569", dot: "#94a3b8" };
	} else if (downCount === models.length) {
		overall = { label: "OUTAGE · 服务异常", bg: "#fee2e2", border: "#fca5a5", fg: "#dc2626", dot: "#ef4444" };
	} else if (downCount > 0 || degradedCount > 0) {
		overall = { label: `DEGRADED · ${okCount}/${models.length} 正常`, bg: "#fef3c7", border: "#fcd34d", fg: "#b45309", dot: "#f59e0b" };
	}

	const overallW = Math.ceil(estimateTextWidth(overall.label, 13)) + 54;
	const refreshPillW = 144;
	const periodPillW = 72;
	const rightEnd = width - outerPad;
	const refreshX = rightEnd - refreshPillW;
	const overallX = refreshX - 12 - overallW;
	const periodX = overallX - 12 - periodPillW;

	const updatedText = snapshot?.updatedAt ? `更新于 ${formatBjtTime(snapshot.updatedAt)} (北京时间)` : "首次探测进行中…";

	const cardNodes = models.map((model, idx) => {
		const col = idx % cols;
		const row = Math.floor(idx / cols);
		const cx = outerPad + col * (cardW + gapX);
		const cy = outerPad + headerH + row * (cardH + gapY);
		return renderCard(model, cx, cy, cardW, cardH, intervalSec);
	}).join("\n");

	return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">
	<defs>
		<linearGradient id="bgGrad" x1="0%" y1="0%" x2="100%" y2="100%">
			<stop offset="0%" stop-color="#e9faf2"/>
			<stop offset="50%" stop-color="#f5fbf8"/>
			<stop offset="100%" stop-color="#ebf7f5"/>
		</linearGradient>
	</defs>

	<rect width="${width}" height="${height}" fill="url(#bgGrad)"/>

	<!-- Top Header -->
	<circle cx="${outerPad + 10}" cy="${outerPad + 18}" r="6" fill="${overall.dot}"/>
	<text x="${outerPad + 26}" y="${outerPad + 25}" font-family="Noto Sans CJK SC, DejaVu Sans, sans-serif" font-size="23" font-weight="800" fill="#0f172a">模型实时状态监控</text>
	<text x="${outerPad + 26}" y="${outerPad + 48}" font-family="Noto Sans CJK SC, DejaVu Sans, sans-serif" font-size="13" fill="#64748b">${esc(updatedText)} · 每 ${intervalSec} 秒自动探测</text>

	<rect x="${periodX}" y="${outerPad + 8}" width="${periodPillW}" height="34" rx="10" fill="#ffffff" stroke="#dce7e2" stroke-width="1"/>
	<text x="${periodX + periodPillW / 2}" y="${outerPad + 30}" text-anchor="middle" font-family="Noto Sans CJK SC, DejaVu Sans, sans-serif" font-size="13" font-weight="700" fill="#0f172a">7天</text>

	<rect x="${overallX}" y="${outerPad + 8}" width="${overallW}" height="34" rx="10" fill="${overall.bg}" stroke="${overall.border}" stroke-width="1"/>
	<circle cx="${overallX + 16}" cy="${outerPad + 25}" r="4.5" fill="${overall.dot}"/>
	<text x="${overallX + 27}" y="${outerPad + 30}" font-family="Noto Sans CJK SC, DejaVu Sans, sans-serif" font-size="13" font-weight="700" fill="${overall.fg}">${esc(overall.label)}</text>

	<rect x="${refreshX}" y="${outerPad + 8}" width="${refreshPillW}" height="34" rx="10" fill="#ffffff" stroke="#dce7e2" stroke-width="1"/>
	<text x="${refreshX + refreshPillW / 2}" y="${outerPad + 30}" text-anchor="middle" font-family="Noto Sans CJK SC, DejaVu Sans, sans-serif" font-size="13" font-weight="600" fill="#475569">自动探测: ${intervalSec}s</text>

	${cardNodes}
</svg>`;
}

export async function renderModelStatusCardPng(snapshot) {
	const svg = buildModelStatusSvg(snapshot);
	return sharp(Buffer.from(svg, "utf8"), { density: 84 })
		.png({ compressionLevel: 9, palette: true, colors: 64, dither: 0, effort: 6 })
		.toBuffer();
}
