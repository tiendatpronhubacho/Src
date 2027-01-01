// Hold normal inference admission until the reset's opening turn has finished.
// Explicit stop/reset still cancels execution through the caller's normal queue.
export function createConversationAutostart({ whenIdle, onError = () => {} }) {
	const pending = new Map();
	const ready = Promise.resolve();
	let stopped = false;

	function release(record) {
		if (pending.get(record.userId) === record) pending.delete(record.userId);
		record.resolve();
	}

	function cancel(userId) {
		const record = pending.get(String(userId));
		if (record) release(record);
	}

	function begin(userId, { clear, start }) {
		if (stopped) return Promise.reject(new Error("Conversation autostart is stopping"));
		const key = String(userId);
		cancel(key);
		const record = { userId: key };
		record.done = new Promise((resolve) => { record.resolve = resolve; });
		pending.set(key, record);
		let resetting;
		// Invalidate old work and capture the new generation before any Telegram await.
		try { resetting = Promise.resolve(clear()); }
		catch (error) { resetting = Promise.reject(error); }
		void resetting.then(async () => {
			if (stopped || pending.get(key) !== record) return;
			await start();
			// Dispatch only admits a task. Wait for its full execution and cleanup.
			await whenIdle(key);
		}, () => {}).catch(async (error) => {
			try { await onError(error, key); } catch { /* Reporting cannot strand waiting input. */ }
		}).finally(() => release(record));
		return resetting;
	}

	function wait(userId) { return pending.get(String(userId))?.done || ready; }
	function stop() {
		stopped = true;
		for (const record of pending.values()) release(record);
	}
	return { begin, wait, cancel, stop };
}
