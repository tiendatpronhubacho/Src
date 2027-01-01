const MAX_SECONDS = 7 * 24 * 60 * 60;

export function validRetryAfterSeconds(value) {
	return Number.isSafeInteger(value) && value >= 0 && value <= MAX_SECONDS;
}

// Only a bounded number crosses the relay boundary. Preserve no header text.
export function parseRetryAfterSeconds(header, now = Date.now()) {
	if (typeof header !== "string" || header.length > 128) return undefined;
	const value = header.trim();
	let seconds;
	if (/^\d+$/.test(value)) {
		seconds = Number(value);
	} else {
		const time = Date.parse(value);
		if (!Number.isFinite(time) || new Date(time).toUTCString() !== value) return undefined;
		seconds = Math.max(0, Math.ceil((time - now) / 1000));
	}
	return validRetryAfterSeconds(seconds) ? seconds : undefined;
}
