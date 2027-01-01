const baseUrl = process.env.TELEGRAM_LLM_BASE_URL;
const apiKey = process.env.TELEGRAM_LLM_API_KEY;
const model = process.env.TELEGRAM_LLM_MODEL;

if (![baseUrl, apiKey, model].every((value) => typeof value === "string" && value)) {
	console.log(JSON.stringify({ configurationReady: false }));
	process.exitCode = 1;
} else {
	const endpoint = baseUrl.replace(/\/$/, "") + "/chat/completions";
	try {
		const response = await fetch(endpoint, {
			method: "POST",
			headers: { "content-type": "application/json", authorization: "Bearer " + apiKey },
			body: JSON.stringify({
				model,
				messages: [{ role: "user", content: "Use the calculator tool to calculate 7 * 13, then reply with the result." }],
				reasoning_effort: "max",
				max_tokens: 64,
				stream: true,
				stream_options: { include_usage: true },
				tools: [{ type: "function", function: { name: "calculator", description: "Calculate an expression", parameters: { type: "object", properties: { expression: { type: "string" } }, required: ["expression"], additionalProperties: false } } }],
				tool_choice: "auto",
			}),
			signal: AbortSignal.timeout(120000),
		});
		const body = await response.text();
		let events = 0;
		let usageEvents = 0;
		let validUsageEvents = 0;
		let usageShape;
		const usageTotals = [];
		let done = false;
		let errorEvents = 0;
		for (const event of body.split(/\r?\n\r?\n/)) {
			const data = event.split(/\r?\n/).filter((line) => line.startsWith("data:")).map((line) => line.slice(5).trimStart()).join("\n");
			if (!data) continue;
			if (data === "[DONE]") { done = true; continue; }
			events++;
			try {
				const packet = JSON.parse(data);
				if (packet.error) errorEvents++;
				if (packet.usage !== undefined) {
					usageEvents++;
					if (Number.isSafeInteger(packet.usage?.total_tokens)) usageTotals.push(packet.usage.total_tokens);
					if (packet.usage && typeof packet.usage === "object") usageShape = Object.fromEntries(Object.entries(packet.usage).filter(([key, value]) => typeof value === "number" || key === "completion_tokens_details").map(([key, value]) => [key, typeof value === "object" ? Object.fromEntries(Object.entries(value).filter(([, nested]) => typeof nested === "number")) : value]));
					if (Number.isSafeInteger(packet.usage?.total_tokens) || Number.isSafeInteger(packet.usage?.prompt_tokens) && Number.isSafeInteger(packet.usage?.completion_tokens)) validUsageEvents++;
				}
			} catch {}
		}
		console.log(JSON.stringify({
			status: response.status,
			stream: /text\/event-stream/i.test(response.headers.get("content-type") ?? ""),
			events,
			usageEvents,
			validUsageEvents,
			usageShape,
			usageTotals,
			done,
			errorEvents,
		}));
	} catch (error) {
		console.log(JSON.stringify({ failed: true, errorName: error?.name }));
		process.exitCode = 1;
	}
}
