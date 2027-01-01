export function parseConfigurationUrl(value, setting) {
	try {
		return new URL(value);
	} catch {
		// Node's ERR_INVALID_URL also carries the original input as a property.
		throw new Error(`Invalid URL in ${setting}`);
	}
}

export async function telegramStartupStep(label, operation) {
	try {
		return await operation();
	} catch (error) {
		// The SDK's error can include the request URL, payload and response.
		const status = error?.response?.error_code;
		const detail = Number.isInteger(status) && status >= 400 && status <= 599 ? ` (HTTP ${status})` : "";
		throw new Error(`Telegram ${label} failed${detail}`);
	}
}
