import { get, Agent } from "node:https";
import { Readable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";

// Telegram's IPv4 handshake can exceed Node's 250 ms family-selection budget.
// Keep IPv6 available while allowing each address a realistic connection window.
const agent = new Agent({ keepAlive: true, maxFreeSockets: 8, maxSockets: 32,
	autoSelectFamily: true, autoSelectFamilyAttemptTimeout: 1000 });
const RETRY_CODES = new Set(["ETIMEDOUT", "ECONNRESET", "ECONNREFUSED", "EAI_AGAIN", "ENETUNREACH", "EHOSTUNREACH", "EPIPE"]);
const RETRY_STATUS = new Set([502, 503, 504]);

function transportError(error) {
	const candidates = [error, error?.cause, ...(Array.isArray(error?.errors) ? error.errors : [])];
	const code = candidates.map((item) => item?.code).find((code) => RETRY_CODES.has(code));
	return Object.assign(new Error("Telegram attachment download failed"), {
		code: "ATTACHMENT_DOWNLOAD_FAILED", status: 502,
		attachmentStage: "download", attachmentCause: code ?? "UNKNOWN",
		retryable: Boolean(code),
	});
}

function requestOnce(url, signal, requestImpl) {
	return new Promise((resolve, reject) => {
		let request;
		try {
			request = requestImpl(url, { agent, signal }, (response) => {
				// Consume stream errors through the returned Web stream; never log URLs.
				const body = Readable.toWeb(response);
				resolve({ ok: response.statusCode >= 200 && response.statusCode < 300,
					status: response.statusCode, body,
					headers: { get: (name) => {
						const value = response.headers[String(name).toLowerCase()];
						return Array.isArray(value) ? value.join(", ") : value ?? null;
					} },
				});
			});
			request.once("error", (error) => reject(transportError(error)));
		} catch (error) { reject(transportError(error)); }
	});
}

/** Download only; no redirects, credential forwarding, or global network changes. */
export async function fetchTelegramAttachment(url, { signal } = {}, { requestImpl = get, wait = delay } = {}) {
	const endpoint = new URL(url);
	if (endpoint.protocol !== "https:" || endpoint.username || endpoint.password) {
		throw Object.assign(new Error("Invalid attachment endpoint"), { code: "INVALID_ATTACHMENT_DOWNLOAD", status: 502 });
	}
	for (let attempt = 0; attempt < 3; attempt++) {
		signal?.throwIfAborted();
		try {
			const response = await requestOnce(endpoint, signal, requestImpl);
			if (!RETRY_STATUS.has(response.status) || attempt === 2) return response;
			await response.body.cancel().catch(() => {});
		} catch (error) {
			if (signal?.aborted || !error?.retryable || attempt === 2) throw error;
		}
		await wait(150 * (attempt + 1), undefined, { signal });
	}
}
