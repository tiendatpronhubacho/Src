const INTERACTIVE_METHODS = new Set([
	"sendMessage", "editMessageText", "editMessageReplyMarkup", "editMessageCaption", "answerCallbackQuery",
	"getChatMember", "getChat", "setMyCommands", "setChatMenuButton",
]);
const nothing = () => {};
const SLOW_INTERACTION_MS = 1000;
const RECOVERY_MS = 3000;
const SLOW_INTERACTION_PREVIEWS = 2;
const SLOW_PREVIEW_INTERVAL_MS = 500;

/** Coalesce replaceable previews at their caller instead of queuing obsolete snapshots. */
export function createTelegramPreviewBudget({
	maxPreviews = 24,
	interactiveMaxPreviews = Math.min(12, maxPreviews),
	reasoningMaxPreviews = Math.min(Math.max(4, Math.floor(maxPreviews * 0.5)), maxPreviews),
	interactiveReasoningMaxPreviews = Math.min(Math.max(2, Math.floor(interactiveMaxPreviews * 0.5)), interactiveMaxPreviews, reasoningMaxPreviews),
	slowInteractionMs = SLOW_INTERACTION_MS,
	slowInteractionPreviews = SLOW_INTERACTION_PREVIEWS,
	slowPreviewIntervalMs = SLOW_PREVIEW_INTERVAL_MS,
	now = () => performance.now(),
} = {}) {
	if (!Number.isSafeInteger(maxPreviews) || maxPreviews < 1
		|| !Number.isSafeInteger(interactiveMaxPreviews) || interactiveMaxPreviews < 1 || interactiveMaxPreviews > maxPreviews
		|| !Number.isSafeInteger(reasoningMaxPreviews) || reasoningMaxPreviews < 1 || reasoningMaxPreviews > maxPreviews
		|| !Number.isSafeInteger(interactiveReasoningMaxPreviews) || interactiveReasoningMaxPreviews < 1
		|| interactiveReasoningMaxPreviews > interactiveMaxPreviews || interactiveReasoningMaxPreviews > reasoningMaxPreviews) {
		throw new TypeError("Invalid Telegram preview concurrency budget");
	}
	let previews = 0, interactive = 0, admitted = 0, deferredCapacity = 0, deferredInteractive = 0, deferredReasoning = 0, peakPreviews = 0;
	let deferredSlowInteraction = 0, recoverAt = 0, nextSlowPreviewAt = 0;
	const pendingInteractions = new Set();

	// Insertion order is start order. One slow request alone cannot lower the
	// budget. Only the two oldest calls matter, even under a large burst.
	function observeSlowInteractions(time) {
		if (pendingInteractions.size < 2) return;
		const oldest = pendingInteractions.values();
		oldest.next();
		if (time - oldest.next().value.started >= slowInteractionMs) recoverAt = time + RECOVERY_MS;
	}

	function acquire(method, options) {
		const preview = method === "editMessageText" && options?.preview === true;
		const replaceable = preview && options?.previewProtected !== true;
		const priority = !replaceable && INTERACTIVE_METHODS.has(method);
		if (!replaceable && !priority) return nothing;
		// A cancelled caller must neither occupy capacity nor be mistaken for load shedding.
		if (options?.signal?.aborted) throw options.signal.reason;
		let interaction;
		if (replaceable) {
			const time = now();
			observeSlowInteractions(time);
			const isReasoning = options?.previewPriority === "reasoning";
			let reason;
			const congested = time < recoverAt;
			// A concurrency cap alone can refill immediately after each completion.
			// Space replaceable snapshots during congestion and retain the lower
			// budget briefly after recovery. Callers keep only their newest text.
			if (congested && (previews >= Math.min(interactiveMaxPreviews, slowInteractionPreviews)
				|| time < nextSlowPreviewAt)) {
				reason = "slowInteraction"; deferredSlowInteraction++;
			} else if (isReasoning && (previews >= reasoningMaxPreviews
				|| interactive > 0 && previews >= interactiveReasoningMaxPreviews)) {
				// Shed background thinking/progress previews first so live body
				// streaming keeps reserved headroom under 30-50 active sessions.
				reason = "reasoningBudget"; deferredReasoning++;
			} else if (previews >= maxPreviews) { reason = "capacity"; deferredCapacity++; }
			else if (interactive > 0 && previews >= interactiveMaxPreviews) { reason = "interactive"; deferredInteractive++; }
			if (reason) throw Object.assign(new Error("Replaceable Telegram preview deferred"), {
				code: "TELEGRAM_PREVIEW_DEFERRED", reason,
			});
			previews++;
			if (congested) nextSlowPreviewAt = time + slowPreviewIntervalMs;
			admitted++;
			peakPreviews = Math.max(peakPreviews, previews);
		} else {
			interactive++;
			if (!preview) {
				interaction = { started: now() };
				pendingInteractions.add(interaction);
			}
		}
		let released = false;
		return () => {
			if (released) return;
			released = true;
			if (replaceable) previews--;
			else {
				interactive--;
				if (interaction) {
					observeSlowInteractions(now());
					pendingInteractions.delete(interaction);
				}
			}
		};
	}

	function metrics() {
		return {
			previews, interactive, admitted, deferredCapacity, deferredInteractive, deferredReasoning,
			deferredSlowInteraction, peakPreviews, maxPreviews, interactiveMaxPreviews,
			reasoningMaxPreviews, interactiveReasoningMaxPreviews,
		};
	}
	return { acquire, metrics };
}

// Telegraf constructs a client per incoming update; capacity belongs to the process.
function envBoundInt(name, fallback, min, max) {
	const v = Number.parseInt(String(process.env[name] ?? ""), 10);
	return Number.isSafeInteger(v) && v >= min && v <= max ? v : fallback;
}

export const sharedTelegramPreviewBudget = createTelegramPreviewBudget({
	maxPreviews: envBoundInt("TELEGRAM_PREVIEW_MAX_CONCURRENT", 48, 4, 256),
	interactiveMaxPreviews: envBoundInt("TELEGRAM_PREVIEW_INTERACTIVE_MAX", 32, 2, 128),
	reasoningMaxPreviews: envBoundInt("TELEGRAM_PREVIEW_REASONING_MAX", 18, 2, 128),
	interactiveReasoningMaxPreviews: envBoundInt("TELEGRAM_PREVIEW_INTERACTIVE_REASONING_MAX", 10, 1, 64),
	slowInteractionMs: envBoundInt("TELEGRAM_PREVIEW_SLOW_INTERACTION_MS", 2000, 250, 15000),
	slowInteractionPreviews: envBoundInt("TELEGRAM_PREVIEW_SLOW_PREVIEWS", 8, 1, 64),
	slowPreviewIntervalMs: envBoundInt("TELEGRAM_PREVIEW_SLOW_INTERVAL_MS", 150, 25, 5000),
});
