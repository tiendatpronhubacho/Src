import { parentPort } from "node:worker_threads";
import { extractUserTargets } from "./target-input.js";

parentPort.on("message", ({ id, input }) => {
	try { parentPort.postMessage({ id, targets: extractUserTargets(input) }); }
	catch (error) {
		// Never return user input, exception messages or stacks to diagnostics.
		parentPort.postMessage({ id, failed: true,
			code: error?.code === "TARGET_INPUT_TOO_MANY" ? "TARGET_INPUT_TOO_MANY" : "TARGET_INPUT_UNAVAILABLE" });
	}
});
parentPort.postMessage({ ready: true });
