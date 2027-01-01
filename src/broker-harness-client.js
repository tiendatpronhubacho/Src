import { connect } from "node:net";
import { HarnessClient, RequestTimeoutError, TransportClosedError } from "@deepseek-ai/dsh-sdk-client";
import { JsonRpcLineTransport } from "@deepseek-ai/dsh-sdk-protocol";

// Keep the SDK's requests, subscriptions, session tree and turn handling. Only
// the launcher subprocess / stdio hop is replaced by its existing broker wire.
// Pinned and tested against dsh-sdk-client 0.2.1-rc.5.
export class BrokerHarnessClient extends HarnessClient {
	constructor(options, { request, brokerSocket, confirmStopped, connectSocket = connect, handshakeTimeoutMs = 120000, closeTimeoutMs = 60000 }) {
		super(options);
		if (!request || request.action !== "run" || typeof brokerSocket !== "string" || !brokerSocket
			|| /[\x00\r\n]/.test(brokerSocket) || typeof confirmStopped !== "function"
			|| typeof connectSocket !== "function" || !Number.isSafeInteger(handshakeTimeoutMs)
			|| handshakeTimeoutMs < 1 || handshakeTimeoutMs > 2147483647
			|| !Number.isSafeInteger(closeTimeoutMs) || closeTimeoutMs < 1 || closeTimeoutMs > 2147483647) throw new TypeError("Invalid broker transport configuration");
		// Caller supplies the existing validateRuntimeRequest result. Serialize once
		// before connecting; never log the request, runtime arguments or payloads.
		this.brokerRequest = JSON.stringify(request) + "\n";
		this.brokerSocket = brokerSocket;
		this.confirmStopped = confirmStopped;
		this.connectSocket = connectSocket;
		this.handshakeTimeoutMs = handshakeTimeoutMs;
		this.closeTimeoutMs = closeTimeoutMs;
		this.brokerClosing = false;
		this.runSubmitted = false;
		this.runSubmittedAt = undefined;
		this.peerEnded = false;
		this.brokerAcknowledged = false;
		this.cleanupIndeterminate = false;
	}

	start() {
		if (this.brokerClosing || this.closeTask !== undefined) throw new TransportClosedError("Isolated runtime client is closed");
		if (this.brokerReady) return;
		let resolveReady, rejectReady, resolveClosed;
		this.brokerReady = new Promise((resolve, reject) => { resolveReady = resolve; rejectReady = reject; });
		this.brokerReady.catch(() => {});
		this.streamsSettled = new Promise(resolve => { resolveClosed = resolve; });
		let handshakeSettled = false;
		let prefix = Buffer.alloc(0);
		let timer;
		let socket;
		const fail = (message) => {
			const error = new TransportClosedError(message);
			if (!handshakeSettled) { handshakeSettled = true; rejectReady(error); }
			clearTimeout(timer);
			this.spawnError ??= error;
			this.transport?.close();
			this.failSubscriptions(error);
			// EOF preserves the read side until the broker's finally block has reaped
			// its runtime. Local destroy/close is not proof the run was processed.
			if (socket && !socket.destroyed) {
				if (this.runSubmitted) { socket.end(); socket.resume(); }
				else socket.destroy();
			}
		};
		this.failBroker = fail;
		try { socket = this.connectSocket({ path: this.brokerSocket }); }
		catch { fail("Isolated runtime transport failed"); resolveClosed(); return; }
		this.socket = socket;
		timer = setTimeout(() => fail("Isolated runtime handshake failed"), this.handshakeTimeoutMs);
		socket.once("connect", () => {
			if (handshakeSettled || this.brokerClosing || socket.destroyed) return;
			this.runSubmitted = true;
			this.runSubmittedAt = Date.now();
			try { socket.write(this.brokerRequest); }
			catch { fail("Isolated runtime transport failed"); }
		});
		const onHandshake = chunk => {
			if (handshakeSettled || this.brokerClosing || socket.destroyed) return;
			prefix = Buffer.concat([prefix, chunk]);
			const newline = prefix.indexOf(10);
			if (newline === -1) {
				if (prefix.length > 1024) fail("Invalid isolated runtime handshake");
				return;
			}
			if (newline > 1024) { fail("Invalid isolated runtime handshake"); return; }
			let acknowledgement;
			try { acknowledgement = JSON.parse(prefix.subarray(0, newline).toString("utf8")); }
			catch { fail("Invalid isolated runtime handshake"); return; }
			if (acknowledgement?.ok !== true || Object.keys(acknowledgement).length !== 1) {
				fail("Isolated runtime was rejected"); return;
			}
			this.brokerAcknowledged = true;
			socket.pause();
			socket.removeListener("data", onHandshake);
			clearTimeout(timer);
			const remainder = prefix.subarray(newline + 1);
			prefix = Buffer.alloc(0);
			const transport = new JsonRpcLineTransport(socket, socket);
			transport.onNotification((method, params) => this.dispatchNotification({ method, params }));
			this.transport = transport;
			transport.start();
			if (remainder.length) socket.unshift(remainder);
			handshakeSettled = true;
			resolveReady();
			socket.resume();
		};
		socket.on("data", onHandshake);
		socket.once("error", () => fail("Isolated runtime transport failed"));
		socket.once("end", () => {
			this.peerEnded = true;
			fail("Isolated runtime transport ended");
		});
		socket.once("close", () => {
			socket.removeListener("data", onHandshake);
			fail("Isolated runtime transport closed");
			this.exitCode = 0;
			resolveClosed();
		});
	}

	async request(method, params, timeoutMs) {
		this.start();
		const timeout = timeoutMs ?? this.runtime.requestTimeoutMs;
		const bounded = timeout !== undefined && timeout !== 0;
		const deadline = bounded ? performance.now() + timeout : undefined;
		let timer;
		try {
			await (bounded ? Promise.race([
				this.brokerReady,
				new Promise((_, reject) => { timer = setTimeout(() => reject(new RequestTimeoutError("Isolated runtime request timed out")), timeout); }),
			]) : this.brokerReady);
		} finally { clearTimeout(timer); }
		const remaining = bounded ? deadline - performance.now() : timeout;
		if (bounded && remaining <= 0) throw new RequestTimeoutError("Isolated runtime request timed out");
		// The original deadline includes both broker startup and the SDK response.
		return super.request(method, params, bounded ? Math.max(1, Math.ceil(remaining)) : remaining);
	}

	async performClose() {
		this.brokerClosing = true;
		const socket = this.socket;
		if (!socket) return;
		let removalConfirmed = false;
		try {
			if (this.transport && !socket.destroyed) {
				const controller = new AbortController();
				const timer = setTimeout(() => controller.abort(new RequestTimeoutError("Isolated runtime shutdown timed out")), this.runtime.shutdownTimeoutMs ?? 1000);
				try { await this.transport.request("shutdown", {}, controller.signal); }
				catch { /* Broker stop below remains the authoritative cleanup check. */ }
				finally { clearTimeout(timer); }
			}
		} finally {
			this.failBroker("Isolated runtime client is closed");
			// A run ACK is sent only after the broker registered and launched this
			// instance. A subsequent confirmed stop therefore excludes a late run.
			// Do not wait for that stopped instance's delayed stream EOF first.
			const settled = this.runSubmitted && this.brokerAcknowledged
				? Promise.resolve().then(() => this.confirmStopped()).then(() => {
					removalConfirmed = true;
					this.cleanupIndeterminate = false;
					socket.destroy();
					return this.streamsSettled;
				}, error => {
					// A rejected confirmation still forbids replacement, but must not
					// strand the old FD after this attempt's timeout is cleared.
					socket.destroy();
					throw error;
				})
				: this.streamsSettled;
			let timer;
			try {
				await Promise.race([
					settled,
					new Promise((_, reject) => { timer = setTimeout(() => {
						this.cleanupIndeterminate = true;
						socket.destroy();
						reject(cleanupUnconfirmed());
					}, this.closeTimeoutMs); }),
				]);
			} finally { clearTimeout(timer); }
		}
		if (this.runSubmitted && !removalConfirmed) {
			// Confirm the broker drained any pending pre-ACK run and removed any
			// container. Keep a short cross-connection race guard right after a
			// local pre-ACK error, then allow broker-confirmed recovery so a user
			// is never permanently stuck after socket destruction.
			await this.confirmStopped();
			const peerSettled = this.peerEnded || this.brokerAcknowledged;
			const unconfirmedGraceMs = Math.min(5000, this.closeTimeoutMs);
			const staleUnconfirmed = Boolean(socket.destroyed)
				&& typeof this.runSubmittedAt === "number"
				&& (Date.now() - this.runSubmittedAt) >= unconfirmedGraceMs;
			if (!peerSettled && !staleUnconfirmed) throw cleanupUnconfirmed();
			this.cleanupIndeterminate = false;
		}
	}

	close() {
		if (this.closeTask) return this.closeTask;
		this.closeTask = this.performClose().catch(error => {
			// A later cleanup may retry confirmation, but can never reopen this client.
			this.closeTask = undefined;
			throw error;
		});
		return this.closeTask;
	}
}

function cleanupUnconfirmed() {
	return Object.assign(new Error("Isolated runtime cleanup was not confirmed"), { code: "RUNTIME_CLEANUP_FAILED" });
}
