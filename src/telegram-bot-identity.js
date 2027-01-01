// Telegram may assign purchased or newer bot usernames without a "bot" suffix.
// Identity comes from authenticated getMe; this validation only bounds URL syntax.
export function validBotUsername(value) {
	return typeof value === "string" && value === value.trim() && /^[A-Za-z][A-Za-z0-9_]{4,31}$/.test(value);
}

export async function authenticatedBotIdentity(telegram) {
	let identity;
	try { identity = await telegram.getMe(); }
	catch {
		// API transport errors can contain credential-bearing request URLs.
		throw Object.assign(new Error("Telegram bot identity unavailable"), { code: "TELEGRAM_BOT_IDENTITY_UNAVAILABLE" });
	}
	if (identity?.is_bot !== true || !Number.isSafeInteger(identity.id) || identity.id <= 0 || !validBotUsername(identity.username)) {
		throw Object.assign(new Error("Invalid Telegram bot identity"), { code: "INVALID_TELEGRAM_BOT_IDENTITY" });
	}
	return identity;
}
