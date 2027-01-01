import { execFileSync } from "node:child_process";
import { readFileSync, readlinkSync } from "node:fs";
import { posix } from "node:path";

const result = {
	botActive: false,
	runtimeActive: false,
	networkActive: false,
	releaseSelected: false,
	botProcessPresent: false,
	noRestarts: false,
	authenticated: false,
	toolsEnabled: false,
	usageMultiplier14: false,
	noErrors: false,
	noConflict: false,
	usernameMatched: false,
	noWebhook: false,
	botStableAfterChecks: false,
	productionDataDir: false,
};

function serviceState(service) {
	try {
		const output = execFileSync("systemctl", [
			"show", service, "--property=ActiveState", "--property=MainPID",
			"--property=ExecStart", "--property=NRestarts", "--property=InvocationID",
		], { encoding: "utf8", timeout: 10000, maxBuffer: 1024 * 1024, stdio: ["ignore", "pipe", "ignore"] });
		return Object.fromEntries(output.trim().split("\n").map((line) => {
			const separator = line.indexOf("=");
			return [line.slice(0, separator), line.slice(separator + 1)];
		}));
	} catch {
		return null;
	}
}

function productionDataDirectory(pid) {
	if (!/^[1-9]\d*$/.test(pid ?? "")) return false;
	try {
		const environment = readFileSync("/proc/" + pid + "/environ");
		const key = Buffer.from("TELEGRAM_DATA_DIR=");
		let directory;
		for (let start = 0; start < environment.length;) {
			const end = environment.indexOf(0, start);
			if (end === -1) return false;
			const entry = environment.subarray(start, end);
			if (entry.subarray(0, key.length).equals(key)) {
				if (directory !== undefined) return false;
				directory = entry.subarray(key.length).toString("utf8");
			}
			start = end + 1;
		}
		// Missing values use the source release's default data directory, not the unit cwd.
		if (!directory) return false;
		const cwd = posix.isAbsolute(directory) ? "/" : readlinkSync("/proc/" + pid + "/cwd");
		return posix.resolve(cwd, directory) === "/var/lib/deepseeknb";
	} catch {
		return false;
	}
}

async function telegramRead(method) {
	const token = process.env.TELEGRAM_BOT_TOKEN;
	if (!/^\d+:[A-Za-z0-9_-]+$/.test(token ?? "")) return null;
	if (method !== "getMe" && method !== "getWebhookInfo") return null;
	try {
		const response = await fetch("https://api.telegram.org/bot" + token + "/" + method, {
			method: "POST", redirect: "error", signal: AbortSignal.timeout(15000),
		});
		if (!response.ok) return null;
		const body = await response.json();
		return body?.ok === true && body.result && typeof body.result === "object" ? body.result : null;
	} catch {
		return null;
	}
}

const bot = serviceState("deepseeknb-bot.service");
const runtime = serviceState("deepseeknb-runtime.service");
const network = serviceState("deepseeknb-tools-network.service");
result.botActive = bot?.ActiveState === "active";
result.runtimeActive = runtime?.ActiveState === "active";
result.networkActive = network?.ActiveState === "active";
result.releaseSelected = bot?.ExecStart?.includes("/20261009-all-tools/") === true;
result.botProcessPresent = /^\d+$/.test(bot?.MainPID ?? "") && Number(bot.MainPID) > 0;
result.noRestarts = bot?.NRestarts === "0";

// Restrict log checks to the current process invocation to exclude the old release.
if (/^[a-f0-9]{32}$/.test(bot?.InvocationID ?? "")) {
	try {
		const journal = execFileSync("journalctl", [
			"--no-pager", "--output=cat", "--lines=2000", "--unit=deepseeknb-bot.service",
			"_SYSTEMD_INVOCATION_ID=" + bot.InvocationID,
		], { encoding: "utf8", timeout: 10000, maxBuffer: 4 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"] });
		result.authenticated = /Telegram bot authenticated: @your_bot;/.test(journal);
		result.toolsEnabled = /Isolated execution tools enabled:\s*true\b/.test(journal);
		result.usageMultiplier14 = /usage multiplier:\s*1\.4(?:\s|$)/m.test(journal);
		result.noErrors = !/(?:^|\n)(?:[A-Za-z_$][\w.$]*Error|Error|UnhandledPromiseRejection|Traceback)\b|\b(?:error|exception|failed|uncaught|unhandled|fatal)\b|could not be (?:started|configured)/i.test(journal);
		result.noConflict = !/\b409\b|terminated by other getUpdates request|Conflict:/i.test(journal);
	} catch {
		// Keep all log checks false if the journal cannot be read.
	}
}

const [identity, webhook] = await Promise.all([telegramRead("getMe"), telegramRead("getWebhookInfo")]);
result.usernameMatched = identity?.is_bot === true && identity.username === (process.env.TELEGRAM_BOT_USERNAME || "your_bot");
result.noWebhook = webhook?.url === "";
const finalBot = serviceState("deepseeknb-bot.service");
result.botStableAfterChecks = result.botActive && result.botProcessPresent
	&& /^[a-f0-9]{32}$/.test(bot?.InvocationID ?? "")
	&& /^\d+$/.test(bot?.NRestarts ?? "")
	&& finalBot?.ActiveState === "active"
	&& finalBot.InvocationID === bot.InvocationID
	&& finalBot.MainPID === bot.MainPID
	&& finalBot.NRestarts === bot.NRestarts;
result.productionDataDir = result.botStableAfterChecks && productionDataDirectory(finalBot.MainPID);
result.passed = Object.values(result).every((value) => value === true);
process.stdout.write(JSON.stringify(result) + "\n");
process.exitCode = result.passed ? 0 : 1;
