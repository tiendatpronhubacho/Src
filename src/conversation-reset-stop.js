/**
 * Confirm broker removal before a conversation reset can access user storage.
 * A restarted bot may have no local holder for a runtime still owned by broker.
 * Ordinary lifecycle cancellation keeps its existing behavior.
 */
export function createConversationResetStop({ cancelRuntime, stopRuntime, userKey, toolsEnabled }) {
	if (typeof cancelRuntime !== "function" || typeof toolsEnabled !== "boolean"
		|| toolsEnabled && (typeof stopRuntime !== "function" || typeof userKey !== "function")) {
		throw new TypeError("Invalid conversation reset stop configuration");
	}
	return async function stopForConversationReset(userId) {
		// First settle this process's startup/close barrier. Only then can the
		// broker confirmation cover runtimes absent from this process's holders.
		await cancelRuntime(userId);
		if (toolsEnabled) await stopRuntime(userKey(userId));
	};
}
