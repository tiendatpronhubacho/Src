import { performance } from "node:perf_hooks";

const PHASES = new Set(["runtime", "prepare"]);
const defaultReport = event => console.log("reset autostart phase", JSON.stringify(event));
const monotonicNow = () => performance.now();

// Only the opening wait owns this message until the existing reply writer
// takes it over. An abort can remove it even if runtime startup is still stuck.
export function trackResetStartupNotice(signal, remove) {
	let removal;
	function handoff() {
		signal.removeEventListener("abort", discard);
	}
	function discard() {
		handoff();
		return removal ??= Promise.resolve().then(remove).catch(() => {});
	}
	if (signal.aborted) void discard();
	else signal.addEventListener("abort", discard, { once: true });
	return { handoff, discard };
}

/** Instrument only an explicitly selected reset opener; never inspect task data. */
export function runStartupStage(phase, task, diagnostics) {
	// An ordinary turn keeps its original task/promise and has no clock or log work.
	if (!diagnostics || typeof diagnostics.user !== "string" || !/^[a-f0-9]{24}$/.test(diagnostics.user) || !PHASES.has(phase)) return task();
	const { user, now = monotonicNow, onStage = defaultReport } = diagnostics;
	const generation = Number.isSafeInteger(diagnostics.generation) && diagnostics.generation >= 0 ? diagnostics.generation : undefined;
	function clock() {
		try { const value = now(); return Number.isFinite(value) ? value : undefined; }
		catch { return undefined; }
	}
	const started = clock();
	function report(outcome) {
		const ended = outcome === "started" ? started : clock();
		const durationMs = started === undefined || ended === undefined ? 0 : Math.max(0, Math.round(ended - started));
		// Diagnostic delivery must never delay, fail or alter the underlying task.
		try { void Promise.resolve(onStage({ user, ...(generation === undefined ? {} : { generation }), phase, outcome, durationMs })).catch(() => {}); }
		catch {}
	}
	report("started");
	let result;
	try { result = task(); }
	catch (error) { report("failed"); throw error; }
	return Promise.resolve(result).then(
		value => { report("completed"); return value; },
		error => { report("failed"); throw error; },
	);
}
