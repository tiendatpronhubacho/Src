import { setImmediate as nextImmediate } from "node:timers/promises";
import { SdkProtocolError, validatedSessionEvent } from "@deepseek-ai/dsh-sdk-client";

// Waiting for model work must not inherit the one-minute control-request limit.
// Runtime cancellation/transport closure still rejects this request immediately.
const TURN_WAIT_TIMEOUT_MS = 2_147_483_647;

function receipt(event, messageId) {
	return event?.type === "agent/inbox/spliced" && Array.isArray(event.data?.inserted)
		&& event.data.inserted.some((message) => message?.id === messageId);
}

function finalResponse(events) {
	const message = events.findLast((event) => event.type === "assistant/message");
	return message ? message.data.message.content.filter((block) => block.type === "text").map((block) => block.text).join("") : "";
}

/** Observe one prompt through quiescence of its root and managed descendants. */
export async function runHarnessTurn({ harness, sessionId, input, onNotification, outputContinuation }) {
	if (outputContinuation !== undefined && (!Number.isSafeInteger(outputContinuation?.terminalSeq) || outputContinuation.terminalSeq < 0)) {
		throw new TypeError("An output continuation requires its exact durable terminal sequence");
	}
	// Existing in-memory runners and test doubles expose only the high-level API.
	if (typeof harness.start !== "function") {
		if (outputContinuation) throw new SdkProtocolError("Output continuation requires the trusted runtime route");
		return harness.run(input, { sessionId, onNotification });
	}
	await harness.start();
	// A failed handshake can replace the SDK client; obtain it after start.
	const client = harness.client;
	if (typeof client?.subscribeSessionTree !== "function" || typeof client.prompt !== "function" || typeof client.request !== "function") {
		if (outputContinuation) throw new SdkProtocolError("Output continuation requires the trusted runtime route");
		return harness.run(input, { sessionId, onNotification });
	}
	const subscription = client.subscribeSessionTree(sessionId);
	const events = [];
	const notifications = [];
	let received = false;
	let closing = false;
	let pumping;
	let failure;
	const result = () => ({ sessionId, finalResponse: finalResponse(events), events, notifications });
	try {
		const contentBlocks = typeof input === "string" ? [{ type: "text", text: input }] : input;
		const messageId = outputContinuation
			? (await client.request("session/continue-output", { sessionId, terminalSeq: outputContinuation.terminalSeq })).messageId
			: await client.prompt(sessionId, contentBlocks);
		if (typeof messageId !== "string" || !messageId) throw new SdkProtocolError("Prompt route returned no durable message identity");
		pumping = (async () => {
			try {
				for (;;) {
					const notification = await subscription.next();
					if (!received) {
						if (notification.method !== "session.event" || notification.params?.sessionId !== sessionId
							|| !receipt(notification.params.event, messageId)) continue;
						received = true;
					}
					if (notification.method === "session.event" && notification.params?.sessionId === sessionId) {
						const event = validatedSessionEvent(notification.params.event);
						notifications.push(notification);
						onNotification?.(notification);
						events.push(event);
					} else {
						notifications.push(notification);
						onNotification?.(notification);
					}
				}
			} catch (error) {
				if (!closing) throw error;
			}
		})();
		// rc.5 high-level run stops at the first root idle. This wire operation
		// also waits for children and for the parent to consume their results.
		const waiting = client.request("session/wait", { sessionId }, TURN_WAIT_TIMEOUT_MS);
		try { await Promise.race([waiting, pumping]); }
		catch (error) { failure = error; }
		// The server sends notifications before answering wait. One event-loop
		// boundary lets the single consumer drain all of those queued frames in
		// order before close discards its queue, including coalesced stdout data.
		await nextImmediate();
		closing = true;
		subscription.close();
		try { await pumping; } catch (error) { failure ??= error; }
		if (failure) throw failure;
		if (!received) throw new SdkProtocolError("session/wait completed without the prompt's durable inbox receipt");
		// A concurrent shutdown detaches the official server's event listeners
		// before draining its agents, so wait can succeed after a hidden abort.
		// Refuse that truncated interval rather than treating known usage as final.
		const started = events.findLastIndex((event) => event.type === "turn/start");
		const ended = events.findLastIndex((event) => event.type === "turn/end");
		if (ended < 0 || started > ended) throw new SdkProtocolError("session/wait completed without the active turn's durable terminal");
		return result();
	} catch (error) {
		if (error && (typeof error === "object" || typeof error === "function") && events.length) {
			try { Object.defineProperty(error, "turnResult", { value: result(), configurable: true }); } catch {}
		}
		throw error;
	} finally {
		closing = true;
		subscription.close();
	}
}
