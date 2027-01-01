import { createHash } from "node:crypto";
import { connect } from "node:net";
import { isAbsolute, resolve } from "node:path";
import { DeepSeekHarness, HarnessClient } from "@deepseek-ai/dsh-sdk-client";
import { BrokerHarnessClient } from "./broker-harness-client.js";
import { DEFAULT_RUNTIME_SOCKET, isolatedHarnessOptions, runtimeRequestFromEnvironment, stopIsolatedRuntime } from "./isolated-runtime.js";

// This is a narrowly pinned bridge for an already running bot. Persisted startup
// uses the regular clientFactory path instead. Never adopt a running SDK client.
const PATCH = Symbol.for("deepseeknb.broker-harness-hot-adapter.v1");
const START_HASH = "2e043ed70a750ba1b95d196ca02beb7d28fac3f3c5d0bf58361c7add44ef37a0";
const DEFAULT_FACTORY_HASH = "92a05f23455a411b58fef4dd856ead218356fb15f3335968862f56ca2092afa7";
const BROKER_FIELDS = [
	"brokerRequest", "brokerSocket", "confirmStopped", "connectSocket", "handshakeTimeoutMs", "closeTimeoutMs",
	"brokerClosing", "runSubmitted", "peerEnded", "brokerAcknowledged", "cleanupIndeterminate",
];
const EMPTY_LIFECYCLE_FIELDS = ["child", "transport", "closeTask", "spawnError", "exitCode"];
const methodSource = method => Function.prototype.toString.call(method).replaceAll("\r\n", "\n");
const methodHash = method => createHash("sha256").update(methodSource(method)).digest("hex");

function plainData(value) {
	if (!value || Object.getPrototypeOf(value) !== Object.prototype) return false;
	return Reflect.ownKeys(value).every(key => typeof key === "string" && Object.hasOwn(Object.getOwnPropertyDescriptor(value, key), "value"));
}

function sameData(actual, expected) {
	if (!plainData(actual) || !plainData(expected)) return false;
	const keys = Reflect.ownKeys(expected);
	if (Reflect.ownKeys(actual).length !== keys.length) return false;
	return keys.every(key => Object.hasOwn(actual, key) && (
		typeof expected[key] === "object" && expected[key] !== null
			? sameData(actual[key], expected[key]) : Object.is(actual[key], expected[key])
	));
}

function normalizeConfiguration({ root, brokerSocket = DEFAULT_RUNTIME_SOCKET, connectSocket = connect,
	stopRuntime = stopIsolatedRuntime, handshakeTimeoutMs = 120000, closeTimeoutMs = 60000 } = {}) {
	if (typeof root !== "string" || !isAbsolute(root) || /[\x00\r\n]/.test(root)
		|| typeof brokerSocket !== "string" || !brokerSocket || /[\x00\r\n]/.test(brokerSocket)
		|| typeof connectSocket !== "function" || typeof stopRuntime !== "function"
		|| ![handshakeTimeoutMs, closeTimeoutMs].every(value => Number.isSafeInteger(value) && value > 0 && value <= 2147483647)) {
		throw new TypeError("Invalid broker hot adapter configuration");
	}
	return { root: resolve(root), brokerSocket, connectSocket, stopRuntime, handshakeTimeoutMs, closeTimeoutMs };
}

function eligibleRequest(client, config) {
	if (!client || Object.getPrototypeOf(client) !== HarnessClient.prototype || !Object.isExtensible(client)) return;
	// An own override or accessor may have different lifecycle semantics.
	const descriptors = Object.getOwnPropertyDescriptors(client);
	if (Reflect.ownKeys(descriptors).some(key => !Object.hasOwn(descriptors[key], "value"))
		|| ["start", "request", "close", ...BROKER_FIELDS].some(key => Object.hasOwn(descriptors, key))
		|| EMPTY_LIFECYCLE_FIELDS.some(key => !Object.hasOwn(descriptors, key) || descriptors[key].value !== undefined)) return;
	if (!plainData(client.options) || !plainData(client.options.env) || !plainData(client.runtime)) return;
	let request;
	try { request = runtimeRequestFromEnvironment(client.options.env); }
	catch { return; }
	const expectedOptions = isolatedHarnessOptions({
		root: config.root, userKey: request.key, scopeKey: request.scopeKey, model: request.model,
		contextWindow: request.contextWindow, maxTokens: request.maxTokens, brokerSocket: config.brokerSocket,
		...(request.resetStartup ? { resetStartup: true } : {}),
	});
	if (!sameData(client.options, expectedOptions)) return;
	// Check the resolved launch as well as options. Do not invoke environment(),
	// inspect process.env, or read any prompt/user file during matching.
	const reference = new HarnessClient(expectedOptions);
	const actualRuntime = client.runtime;
	const expectedRuntime = reference.runtime;
	if (Reflect.ownKeys(actualRuntime).length !== Reflect.ownKeys(expectedRuntime).length
		|| Reflect.ownKeys(expectedRuntime).some(key => {
			if (!Object.hasOwn(actualRuntime, key)) return true;
			if (key === "environment") return typeof actualRuntime[key] !== "function" || methodSource(actualRuntime[key]) !== methodSource(expectedRuntime[key]);
			if (key === "args") return !Array.isArray(actualRuntime.args) || actualRuntime.args.length !== 3
				|| actualRuntime.args.some((value, index) => value !== expectedRuntime.args[index]);
			return actualRuntime[key] !== expectedRuntime[key];
		})) return;
	if (actualRuntime.command !== process.execPath || actualRuntime.cwd !== config.root) return;
	return request;
}

function pristineHarnessRequest(harness, config) {
	if (!harness || Object.getPrototypeOf(harness) !== DeepSeekHarness.prototype) return;
	const descriptors = Object.getOwnPropertyDescriptors(harness);
	if (Reflect.ownKeys(descriptors).some(key => !Object.hasOwn(descriptors[key], "value"))
		|| Object.hasOwn(descriptors, "start") || harness.initialized !== undefined || harness.closed !== false
		|| typeof harness.createClient !== "function" || methodHash(harness.createClient) !== DEFAULT_FACTORY_HASH
		|| !descriptors.clientInstance?.writable || !descriptors.createClient?.writable) return;
	const client = harness.clientInstance;
	const request = eligibleRequest(client, config);
	if (!request || !(client.subscriptions instanceof Map) || client.subscriptions.size !== 0
		|| !(client.sessionParents instanceof Map) || client.sessionParents.size !== 0 || client.subscriptionSerial !== 0
		|| !Array.isArray(client.stderrTail) || client.stderrTail.length !== 0) return;
	const reference = new DeepSeekHarness(client.options);
	if (Reflect.ownKeys(harness).length !== Reflect.ownKeys(reference).length
		|| Reflect.ownKeys(client).length !== Reflect.ownKeys(reference.clientInstance).length
		|| Reflect.ownKeys(reference.clientInstance).some(key => !Object.hasOwn(client, key))
		|| ["cwd", "provider", "model", "reasoningEffort", "maxTokens"].some(key => harness[key] !== reference[key])) return;
	return request;
}

/** Read-only eligibility probe; never starts a process or opens a connection. */
export function isEligibleBrokerHotClient(client, options) {
	try { return eligibleRequest(client, normalizeConfiguration(options)) !== undefined; }
	catch { return false; }
}

/** Only pristine default SDK harnesses qualify; existing observers are retained on the original path. */
export function isEligibleBrokerHotHarness(harness, options) {
	try { return pristineHarnessRequest(harness, normalizeConfiguration(options)) !== undefined; }
	catch { return false; }
}

export function installBrokerClientHotAdapter(options) {
	const config = normalizeConfiguration(options);
	const prototype = DeepSeekHarness.prototype;
	const previous = Object.getOwnPropertyDescriptor(prototype, PATCH)?.value;
	if (previous) {
		if (!Object.keys(config).every(key => previous.config[key] === config[key]) || !previous.ownsMethods()) {
			throw new Error("A different broker hot adapter is already installed");
		}
		return previous.handle;
	}
	const originalStart = Object.getOwnPropertyDescriptor(prototype, "start");
	if (!originalStart || typeof originalStart.value !== "function" || !originalStart.writable || !originalStart.configurable
		|| methodHash(originalStart.value) !== START_HASH) throw new Error("Unsupported SDK methods; hot adapter was not installed");
	let installed = true;
	let adopted = 0;
	let initialized = 0;
	let initializationFailed = 0;
	function adopt(harness) {
		const request = pristineHarnessRequest(harness, config);
		if (!request) return false;
		const launchOptions = harness.clientInstance.options;
		const createClient = () => new BrokerHarnessClient(launchOptions, {
			request, brokerSocket: config.brokerSocket, connectSocket: config.connectSocket,
			handshakeTimeoutMs: config.handshakeTimeoutMs, closeTimeoutMs: config.closeTimeoutMs,
			confirmStopped: () => config.stopRuntime(request.key, { brokerSocket: config.brokerSocket, connectSocket: config.connectSocket }),
		});
		// Construct first; only two existing writable data slots are then replaced.
		// The discarded client has never spawned, initialized, or had an observer.
		const replacement = createClient();
		Object.defineProperties(harness, {
			clientInstance: { ...Object.getOwnPropertyDescriptor(harness, "clientInstance"), value: replacement },
			createClient: { ...Object.getOwnPropertyDescriptor(harness, "createClient"), value: createClient },
		});
		adopted++;
		return true;
	}
	function start(...args) {
		const newlyAdopted = adopt(this);
		const result = Reflect.apply(originalStart.value, this, args);
		// Observe only the first initialization of an adoption. Keep the SDK's
		// original memoized Promise identity for concurrent and later callers.
		if (newlyAdopted) result.then(() => { initialized++; }, () => { initializationFailed++; });
		return result;
	}
	const ownsMethods = () => prototype.start === start;
	const handle = Object.freeze({
		getStats: () => Object.freeze({ installed: Number(installed), adopted, initialized, initializationFailed }),
		uninstall() {
			if (!installed) return false;
			if (!ownsMethods() || Object.getOwnPropertyDescriptor(prototype, PATCH)?.value?.handle !== handle) {
				throw new Error("Hot adapter ownership changed; refusing to overwrite methods");
			}
			Object.defineProperty(prototype, "start", originalStart);
			delete prototype[PATCH];
			installed = false;
			// Adopted harnesses retain their own factory and complete teardown/retry
			// normally. The globally shared HarnessClient prototype was never changed.
			return true;
		},
	});
	Object.defineProperties(prototype, {
		start: { ...originalStart, value: start },
		[PATCH]: { configurable: true, value: { config, handle, ownsMethods } },
	});
	return handle;
}
