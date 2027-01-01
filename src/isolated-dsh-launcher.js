import { connect } from "node:net";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_RUNTIME_SOCKET, runtimeRequestFromEnvironment } from "./isolated-runtime.js";

export async function launchIsolatedDsh({ env = process.env, argv = process.argv.slice(2), stdin = process.stdin, stdout = process.stdout, signalSource = process, connectSocket = connect, handshakeTimeoutMs = 120000 } = {}) {
	if (argv.length !== 2 || argv[0] !== "--profile" || argv[1] !== "sdk") throw new Error("Invalid isolated launcher arguments");
	const request = runtimeRequestFromEnvironment(env);
	const socket = connectSocket({ path: env.TELEGRAM_RUNTIME_BROKER_SOCKET || DEFAULT_RUNTIME_SOCKET });
	let ready = false;
	let prefix = Buffer.alloc(0);
	let exitSignal;
	return new Promise((resolveLaunch, reject) => {
		let settled = false;
		const timer = setTimeout(() => finish(new Error("Isolated runtime handshake failed")), handshakeTimeoutMs);
		const terminate = (signal) => {
			exitSignal = signal;
			socket.destroy();
		};
		const sigterm = () => terminate("SIGTERM");
		const sigint = () => terminate("SIGINT");
		const outputError = () => socket.destroy();
		const finish = (error) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			stdin.unpipe(socket);
			socket.unpipe(stdout);
			signalSource.removeListener("SIGTERM", sigterm);
			signalSource.removeListener("SIGINT", sigint);
			stdout.removeListener("error", outputError);
			stdin.removeListener("error", outputError);
			socket.destroy();
			if (error) reject(error);
			else resolveLaunch({ signal: exitSignal });
		};
		signalSource.once("SIGTERM", sigterm);
		signalSource.once("SIGINT", sigint);
		stdout.once("error", outputError);
		stdin.once("error", outputError);
		socket.once("connect", () => socket.write(JSON.stringify(request) + "\n"));
		const onHandshake = (chunk) => {
			prefix = Buffer.concat([prefix, chunk]);
			const newline = prefix.indexOf(10);
			if (newline === -1) {
				if (prefix.length > 1024) finish(new Error("Invalid isolated runtime handshake"));
				return;
			}
			if (newline > 1024) { finish(new Error("Invalid isolated runtime handshake")); return; }
			let acknowledgement;
			try { acknowledgement = JSON.parse(prefix.subarray(0, newline).toString("utf8")); }
			catch { finish(new Error("Invalid isolated runtime handshake")); return; }
			if (acknowledgement?.ok !== true || Object.keys(acknowledgement).length !== 1) { finish(new Error("Isolated runtime was rejected")); return; }
			ready = true;
			clearTimeout(timer);
			socket.pause();
			socket.removeListener("data", onHandshake);
			const remainder = prefix.subarray(newline + 1);
			prefix = Buffer.alloc(0);
			// Forward only the JSON-RPC stream after the broker's control acknowledgement.
			if (remainder.length) socket.unshift(remainder);
			socket.pipe(stdout, { end: false });
			stdin.pipe(socket);
		};
		socket.on("data", onHandshake);
		socket.once("error", () => finish(new Error("Isolated runtime transport failed")));
		socket.once("close", () => finish(ready || exitSignal ? undefined : new Error("Isolated runtime handshake failed")));
	});
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	launchIsolatedDsh().then(({ signal }) => {
		if (signal) process.exitCode = signal === "SIGINT" ? 130 : 143;
	}).catch(() => {
		process.stderr.write("Isolated runtime could not be started.\n");
		process.exitCode = 1;
	});
}
