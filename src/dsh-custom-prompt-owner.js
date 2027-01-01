// The bot supplies one host-managed replacement plugin. A desktop copy left in
// DSH_HOME must not register the same per-agent sections a second time.
// Use Loader-owned disposal; never edit a prompt, session log or user config.
const pending = new WeakMap();

export function reconcileCustomPromptPlugins(loader, managedApply) {
	if (!loader || typeof loader.entries !== "function") return Promise.resolve(0);
	if (pending.has(loader)) return pending.get(loader);
	const task = Promise.resolve().then(async () => {
		const entries = [...loader.entries()];
		const managed = entries.find(entry => entry.moduleNamespace?.apply === managedApply
			&& !entry.disabled && entry.fiber);
		if (!managed) throw new Error("Managed custom prompt plugin is unavailable");
		let disabled = 0;
		for (const entry of entries) {
			if (entry === managed || entry.moduleNamespace?.apply === managedApply) continue;
			if (entry.moduleNamespace?.name !== "dsh-prompt-custom") continue;
			// Mark disabled before disposal so Loader does not persist an automatic
			// unload back into the user's configuration. Await cleanup before creating
			// an agent: the duplicate's agent/created listener must be gone first.
			const fiber = entry.fiber;
			if (entry.disabled && !fiber) continue;
			entry.options.disabled = true;
			await fiber?.dispose();
			disabled++;
		}
		return disabled;
	});
	pending.set(loader, task);
	void task.finally(() => { if (pending.get(loader) === task) pending.delete(loader); }).catch(() => {});
	return task;
}
