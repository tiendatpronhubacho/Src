function escapeHtml(value) {
	return String(value ?? "")
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;")
		.replace(/'/g, "&#39;");
}

function inlineMarkdownToHtml(text) {
	let out = escapeHtml(text);
	out = out.replace(/`([^`\n]+)`/g, "<code>$1</code>");
	out = out.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
	out = out.replace(/\*([^*\n]+)\*/g, "<em>$1</em>");
	out = out.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>');
	return out;
}

/** Lightweight dependency-free Markdown -> clean HTML renderer for standalone export documents. */
export function renderMarkdownToHtmlBody(markdown) {
	const lines = String(markdown || "").replace(/\r\n/g, "\n").split("\n");
	const html = [];
	let inCode = false;
	let codeLang = "";
	let codeBuf = [];
	let inList = false;

	const flushList = () => {
		if (inList) { html.push("</ul>"); inList = false; }
	};

	for (let i = 0; i < lines.length; i++) {
		const line = lines[i];
		const fence = /^```([A-Za-z0-9_+-]*)\s*$/.exec(line);
		if (fence) {
			if (!inCode) {
				flushList();
				inCode = true;
				codeLang = fence[1] || "";
				codeBuf = [];
			} else {
				html.push(`<pre><code class="lang-${escapeHtml(codeLang)}">${escapeHtml(codeBuf.join("\n"))}</code></pre>`);
				inCode = false;
				codeLang = "";
				codeBuf = [];
			}
			continue;
		}
		if (inCode) { codeBuf.push(line); continue; }

		if (!line.trim()) { flushList(); continue; }

		const heading = /^(#{1,6})\s+(.+)$/.exec(line);
		if (heading) {
			flushList();
			const level = heading[1].length;
			html.push(`<h${level}>${inlineMarkdownToHtml(heading[2])}</h${level}>`);
			continue;
		}

		if (/^[-*_]{3,}\s*$/.test(line)) {
			flushList();
			html.push("<hr>");
			continue;
		}

		const quote = /^>\s?(.*)$/.exec(line);
		if (quote) {
			flushList();
			html.push(`<blockquote>${inlineMarkdownToHtml(quote[1])}</blockquote>`);
			continue;
		}

		const bullet = /^\s*(?:[-*+]|\d+\.)\s+(.+)$/.exec(line);
		if (bullet) {
			if (!inList) { html.push("<ul>"); inList = true; }
			html.push(`<li>${inlineMarkdownToHtml(bullet[1])}</li>`);
			continue;
		}

		flushList();
		html.push(`<p>${inlineMarkdownToHtml(line)}</p>`);
	}
	if (inCode && codeBuf.length) {
		html.push(`<pre><code>${escapeHtml(codeBuf.join("\n"))}</code></pre>`);
	}
	flushList();
	return html.join("\n");
}

function timestampSlug(date = new Date()) {
	const pad = (n) => String(n).padStart(2, "0");
	return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}

export function buildExportArtifact({ format = "md", prompt = "", reply = "", model = "", now = new Date() } = {}) {
	const cleanReply = String(reply || "").trim();
	if (!cleanReply) throw Object.assign(new Error("Nothing to export"), { code: "EXPORT_EMPTY" });
	const fmt = ["md", "html", "txt"].includes(String(format).toLowerCase()) ? String(format).toLowerCase() : "md";
	const stamp = timestampSlug(now);
	const createdText = now.toLocaleString("zh-CN", { timeZone: "Asia/Shanghai", hour12: false });

	if (fmt === "txt") {
		const content = [
			`导出时间：${createdText}`,
			...(model ? [`模型：${model}`] : []),
			...(prompt ? [`\n【提问】\n${prompt.slice(0, 2000)}`] : []),
			`\n【回复】\n${cleanReply}\n`,
		].join("\n");
		return { filename: `reply-${stamp}.txt`, mimeType: "text/plain; charset=utf-8", buffer: Buffer.from(content, "utf8") };
	}

	if (fmt === "html") {
		const bodyHtml = renderMarkdownToHtmlBody(cleanReply);
		const promptHtml = prompt
			? `<section class="prompt-box"><div class="label">提问</div><div>${escapeHtml(prompt.slice(0, 2000)).replace(/\n/g, "<br>")}</div></section>`
			: "";
		const doc = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>导出文档 · ${stamp}</title>
<style>
  :root { color-scheme: light dark; }
  body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif; line-height: 1.7; max-width: 860px; margin: 32px auto; padding: 0 20px 60px; color: #1f2328; background: #ffffff; }
  @media (prefers-color-scheme: dark) {
    body { color: #e6edf3; background: #0d1117; }
    .meta, .prompt-box { background: #161b22; border-color: #30363d; }
    pre, code { background: #161b22; }
    blockquote { border-left-color: #3b82f6; color: #9ca3af; }
  }
  .meta { font-size: 13px; color: #656d76; padding: 10px 14px; border: 1px solid #d0d7de; border-radius: 8px; margin-bottom: 18px; display: flex; justify-content: space-between; flex-wrap: wrap; gap: 8px; }
  .prompt-box { padding: 12px 16px; border: 1px solid #d0d7de; border-radius: 8px; background: #f6f8fa; margin-bottom: 22px; font-size: 14px; }
  .prompt-box .label { font-weight: 600; margin-bottom: 6px; color: #0969da; }
  h1, h2, h3, h4 { margin-top: 1.4em; line-height: 1.35; }
  pre { overflow-x: auto; padding: 14px 16px; border-radius: 8px; background: #f6f8fa; border: 1px solid rgba(128,128,128,.2); font-size: 13px; }
  code { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; padding: 2px 5px; border-radius: 4px; background: rgba(128,128,128,.12); font-size: 0.92em; }
  pre code { background: none; padding: 0; }
  blockquote { margin: 14px 0; padding: 6px 14px; border-left: 4px solid #0969da; color: #57606a; }
  ul { padding-left: 22px; }
  li { margin: 5px 0; }
  hr { border: 0; border-top: 1px solid rgba(128,128,128,.25); margin: 20px 0; }
  @media print { body { margin: 0; max-width: none; } .print-btn { display: none; } }
</style>
</head>
<body>
  <div class="meta">
    <span>导出时间：${escapeHtml(createdText)}</span>
    ${model ? `<span>模型：${escapeHtml(model)}</span>` : ""}
    <span class="print-btn">提示：按 Ctrl+P / ⌘P 可打印或另存为 PDF</span>
  </div>
  ${promptHtml}
  <article>${bodyHtml}</article>
</body>
</html>`;
		return { filename: `reply-${stamp}.html`, mimeType: "text/html; charset=utf-8", buffer: Buffer.from(doc, "utf8") };
	}

	const md = [
		`> 导出时间：${createdText}${model ? ` · 模型：${model}` : ""}`,
		"",
		...(prompt ? ["## 提问", "", prompt.slice(0, 2000), "", "## 回复", ""] : []),
		cleanReply,
		"",
	].join("\n");
	return { filename: `reply-${stamp}.md`, mimeType: "text/markdown; charset=utf-8", buffer: Buffer.from(md, "utf8") };
}
