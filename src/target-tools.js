import { isIP } from "node:net";
import { domainToASCII } from "node:url";

const SCANNERS = new Set("nmap masscan naabu httpx nuclei sqlmap ffuf feroxbuster dirsearch nikto wpscan gobuster katana whatweb testssl testssl.sh".split(" "));
const VALUE_FLAGS = new Set("-u --url --target --targets -target -targets -host --host -h --hostname -d --domain -s --server".split(" "));
const NON_TARGET_FLAGS = new Set("-o -oA -oN -oG -oX -oJ --output -p --ports --port -T --threads -t --template --templates -w --wordlist -l --list -H --header --headers --data --data-raw --data-binary --cookie --cookies -r --request-file --config --script --script-args --script-args-file -c --proxy --user-agent -A --rate -rate --timeout -timeout -x --exclude --exclude-ports -iL -iR".split(" "));
const HTTP_VALUE_FLAGS = new Set("-o --output -D --dump-header -H --header -d --data --data-raw --data-binary --data-urlencode -F --form -b --cookie --cookie-jar -A --user-agent -e --referer -u --user -U --proxy-user -x --proxy -X --request -K --config --resolve --connect-to --connect-timeout --max-time --cacert --cert --key --post-data --post-file --header --user-agent --referer --directory-prefix -P --input-file -i".split(" "));
function boundedTargets(targets) {
  if (targets.size > 128) throw Object.assign(new Error("网站目标过多，请拆分为每次不超过128个目标。"), { code: "TARGET_TOOL_TOO_MANY" });
  return [...targets];
}

export function toolArguments(value) {
  if (value && typeof value === "object" && !Array.isArray(value)) return value;
  if (typeof value === "string") { try { return JSON.parse(value); } catch {} }
  return {};
}

/** Accept a whole target only. Paths, source code and arbitrary result prose are not domains. */
export function normalizeToolTarget(value) {
  if (typeof value !== "string" || value.length > 4096) return undefined;
  let text = value.trim().normalize("NFKC");
  if (!text || /[\s\u0000-\u001f]/.test(text)) return undefined;
  if (/^[a-z][a-z\d+.-]*:\/\//i.test(text)) {
    try {
      const url = new URL(text);
      if (!["http:", "https:", "ftp:", "ssh:"].includes(url.protocol)) return undefined;
      text = url.hostname.replace(/^\[|\]$/g, "");
    } catch { return undefined; }
  }
  const range = /^(.*)\/(\d{1,3})$/.exec(text);
  if (range && isIP(range[1]) && Number(range[2]) <= (isIP(range[1]) === 4 ? 32 : 128)) return text.toLowerCase();
  if (/^\[[a-f\d:]+\](?::\d+)?$/i.test(text)) text = text.slice(1, text.indexOf("]"));
  if (isIP(text)) return text.toLowerCase();
  text = text.replace(/:\d+$/, "").replace(/\.$/, "");
  if (isIP(text)) return text;
  text = domainToASCII(text).toLowerCase();
  if (!text.includes(".") || text.length > 253 || !/^[a-z\d.-]+$/.test(text)) return undefined;
  if (text.split(".").some((part) => !/^[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?$/.test(part))) return undefined;
  return text;
}

function add(set, value) { const target = normalizeToolTarget(value); if (target) set.add(target); }

/** A bounded lexer, never shell evaluation. Keep command boundaries and omit heredoc bodies. */
function lexShell(command) {
  const source = String(command).slice(0, 131072), tokens = [], heredocs = [];
  let value = "", quote, escaped = false, delimiter;
  const push = () => {
    if (value) {
      const token = { kind: "word", value };
      tokens.push(token);
      if (delimiter) { heredocs.push({ value, tabs: delimiter === "<<-", token }); delimiter = undefined; }
    }
    value = "";
  };
  for (let index = 0; index < source.length && tokens.length < 8192; index++) {
    const char = source[index];
    if (escaped) { if (char !== "\n") value += char; escaped = false; continue; }
    if (char === "\\" && quote !== "'") { escaped = true; continue; }
    if (quote) { if (char === quote) quote = undefined; else value += char; continue; }
    if (char === "'" || char === '"') { quote = char; continue; }
    if (char === "#" && !value) { while (index < source.length && source[index] !== "\n") index++; index--; continue; }
    if (char === "\n") {
      push(); tokens.push({ kind: "operator", value: ";" });
      // The shell reads all pending heredoc bodies after the command line.
      for (const document of heredocs.splice(0)) {
        let found = false; const body = [];
        while (index + 1 < source.length) {
          const begin = index + 1, newline = source.indexOf("\n", begin), end = newline < 0 ? source.length : newline;
          const line = source.slice(begin, end).replace(/\r$/, "");
          index = newline < 0 ? source.length : newline;
          const content = document.tabs ? line.replace(/^\t+/, "") : line;
          if (content === document.value) { found = true; break; }
          body.push(content);
        }
        document.token.body = body.join("\n");
        if (!found) index = source.length;
      }
      continue;
    }
    if (/\s/.test(char)) { push(); continue; }
    if (";|&()<>".includes(char)) {
      push(); let operator = char;
      if (source[index + 1] === char && "|&<>".includes(char)) operator += source[++index];
      if (operator === "<<" && source[index + 1] === "-") operator += source[++index];
      tokens.push({ kind: "operator", value: operator });
      if (operator === "<<" || operator === "<<-") delimiter = operator;
      continue;
    }
    value += char;
  }
  push(); return tokens;
}
export function shellTokens(command) { return lexShell(command).map((token) => token.value); }

function binary(token) { return String(token).split(/[\\/]/).at(-1).toLowerCase().replace(/\.py$/, ""); }
const COMMAND_BOUNDARY = new Set([";", "|", "||", "&", "&&", "(", ")"]);
function shellCommands(command) {
  const tokens = lexShell(command), commands = []; let words = [];
  const push = () => { if (words.length) commands.push(words); words = []; };
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index];
    if (token.kind === "operator") {
      if (COMMAND_BOUNDARY.has(token.value)) { push(); continue; }
      // A redirection filename/delimiter is data, including a heredoc delimiter.
      if (/^[<>]/.test(token.value)) {
        if (/^\d+$/.test(words.at(-1) ?? "")) words.pop();
        if (tokens[index + 1]?.kind === "word") {
          if (typeof tokens[index + 1].body === "string") (words.documents ??= []).push(tokens[index + 1].body);
          index++;
        }
      }
      continue;
    }
    words.push(token.value);
  }
  push();
  return { commands, standalone: commands.length === 1 && !tokens.some((token) => token.kind === "operator" && ["|", "||", "&", "&&", "(", ")", "<<", "<<-"].includes(token.value)) };
}
function invocation(words) {
  for (let index = 0; index < words.length; index++) {
    const token = words[index];
    if (/^[a-z_][a-z\d_]*=/i.test(token)) continue;
    if (["sudo", "env", "command", "exec", "python", "python2", "python3"].includes(binary(token))) continue;
    if (["-u", "--user", "-g", "--group"].includes(token)) { index++; continue; }
    if (token.startsWith("-")) continue;
    return { binary: binary(token), args: words.slice(index + 1), documents: words.documents ?? [] };
  }
}
function invocations(command, depth = 0) {
  const commands = shellCommands(command).commands.map(invocation).filter(Boolean);
  if (depth >= 3) return commands;
  for (const item of [...commands]) if (["sh", "bash", "dash", "zsh", "ksh"].includes(item.binary)) {
    for (const document of item.documents) commands.push(...invocations(document, depth + 1));
    const option = item.args.indexOf("-c");
    if (option >= 0 && item.args[option + 1]) commands.push(...invocations(item.args[option + 1], depth + 1));
  }
  return commands;
}
export function scannerCommand(command) { return invocations(command).some((item) => SCANNERS.has(item.binary)); }

/** Only scanner targets, rather than every URL embedded in a shell script. */
export function scannerTargets(command) {
  const targets = new Set();
  for (const item of invocations(command)) {
    if (!SCANNERS.has(item.binary)) continue;
    const tokens = item.args;
    for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index];
    const eq = /^([^=]+)=(.*)$/.exec(token);
    if (eq && VALUE_FLAGS.has(eq[1])) { add(targets, eq[2]); continue; }
    if (VALUE_FLAGS.has(token)) { add(targets, tokens[++index]); continue; }
    if (NON_TARGET_FLAGS.has(token)) { index++; continue; }
    if (token.startsWith("-")) continue;
    // Nmap-like positional target lists; filenames and shell expressions are rejected.
    for (const target of token.split(",")) add(targets, target);
    }
  }
  return boundedTargets(targets);
}

/** Direct HTTP navigation targets; quoted payloads/configs are not targets. */
export function httpCommandTargets(command) {
  const targets = new Set();
  for (const item of invocations(command)) {
  const client = item.binary, tokens = item.args;
  if (!["curl", "wget"].includes(client)) continue;
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index];
    if (token === "--url") { add(targets, tokens[++index]); continue; }
    if (token.startsWith("--url=")) { add(targets, token.slice(6)); continue; }
    const eq = /^([^=]+)=/.exec(token);
    if (eq && HTTP_VALUE_FLAGS.has(eq[1])) continue;
    if (HTTP_VALUE_FLAGS.has(token) && !(token === "-i" && client === "curl") || token === "-c" && client === "curl" || token === "-O" && client === "wget") { index++; continue; }
    if (/^https?:\/\//i.test(token)) add(targets, token);
  }
  }
  return boundedTargets(targets);
}

function browserTool(name) { return /(?:^|__)browser_[a-z_]+$/.test(name); }
function fetchTool(name) { return /(?:^|__)web_fetch$/.test(name); }
function commandOf(arguments_) { return arguments_.command ?? arguments_.cmd ?? arguments_.script ?? ""; }

export function extractToolTargets(name, input) {
  const arguments_ = toolArguments(input); const targets = new Set();
  if (fetchTool(name) || /(?:^|__)browser_navigate$/.test(name)) add(targets, arguments_.url);
  if (/^(?:bash|exec_command|shell|run_shell_command)$/.test(name)) for (const target of [...scannerTargets(commandOf(arguments_)), ...httpCommandTargets(commandOf(arguments_))]) targets.add(target);
  return [...targets];
}

function outputTexts(result) {
  const texts = [];
  for (const block of result?.content ?? []) if (block?.type === "text" && typeof block.text === "string") texts.push(block.text);
  const value = result?.value;
  for (const key of ["stdout", "output"]) if (typeof value?.[key] === "string") texts.push(value[key]);
  return texts.map((text) => text.length > 262144 ? text.slice(0, 262144) + "\n[target-output-truncated]" : text);
}

function browserMetadataTargets(text, targets) {
  const lines = text.split(/\r?\n/); let fenced = false, metadata = /^- Page URL:/.test(lines[0] ?? "");
  for (const line of lines) {
    if (/^\s*(?:```|~~~)/.test(line)) { fenced = !fenced; continue; }
    if (fenced) continue;
    if (/^### (?:Page|Browser state)\s*$/.test(line)) { metadata = true; continue; }
    if (/^- Page Snapshot:|^### (?:Snapshot|Page Snapshot)/.test(line)) return;
    if (metadata) {
      const match = /^- Page URL:\s*(https?:\/\/\S+)\s*$/.exec(line);
      if (match) { add(targets, match[1]); return; }
      if (/^### /.test(line) || line.trim() && !/^- Page (?:Title|URL):/.test(line)) metadata = false;
    }
  }
}

function optionValues(args, long, short) {
  const values = [];
  for (let index = 0; index < args.length; index++) {
    const token = args[index];
    if (token === "--") break;
    if (token === long || token === short) { values.push(args[++index]); continue; }
    if (token.startsWith(long + "=")) values.push(token.slice(long.length + 1));
    else if (short && token.startsWith(short) && token.length > short.length) values.push(token.slice(short.length));
    else if (HTTP_VALUE_FLAGS.has(token) || ["-w", "--write-out", "--url"].includes(token)) index++;
  }
  return values;
}
function curlHeaderOutput(args) {
  for (let index = 0; index < args.length; index++) {
    const token = args[index];
    if (token === "--") break;
    if (token === "--head" || token === "--include" || /^-[a-zA-Z]*[Ii][a-zA-Z]*$/.test(token)) return true;
    if (HTTP_VALUE_FLAGS.has(token) || ["-w", "--write-out", "--url"].includes(token)) { index++; continue; }
  }
  return optionValues(args, "--dump-header", "-D").some((value) => ["-", "/dev/stdout", "/proc/self/fd/1"].includes(value));
}
/** Only prefix HTTP header blocks produced by a header-output option, never body lines. */
function headerTargets(text, targets) {
  const lines = text.split(/\r?\n/); let index = 0;
  while (index < lines.length && !lines[index].trim()) index++;
  while (index < lines.length) {
    const status = /^HTTP\/(?:\d+(?:\.\d+)?)\s+(\d{3})\b(.*)$/i.exec(lines[index++]);
    if (!status) return;
    for (; index < lines.length && lines[index].trim(); index++) {
      const location = /^location:\s*(https?:\/\/\S+)\s*$/i.exec(lines[index]);
      if (location && /^3/.test(status[1])) add(targets, location[1]);
    }
    // A final 200 response can have arbitrary HTTP-looking examples in its body.
    if (!/^[13]/.test(status[1]) && !/connection established/i.test(status[2])) return;
    while (index < lines.length && !lines[index].trim()) index++;
  }
}
function curlWriteOutTargets(args, text, targets) {
  for (const format of optionValues(args, "--write-out", "-w")) {
    if (typeof format !== "string" || format.startsWith("@")) continue;
    if (format.includes("%{json}")) {
      // write-out is emitted after the body: only its final JSON line is metadata.
      const tail = text.trimEnd().split(/\r?\n/).at(-1);
      try {
        const value = JSON.parse(tail);
        for (const key of ["url_effective", "redirect_url"]) add(targets, value?.[key]);
      } catch {}
      continue;
    }
    const fields = [];
    const literal = format.replace(/\\n/g, "\n").replace(/\\r/g, "\r");
    let pattern = "", offset = 0;
    for (const match of literal.matchAll(/%\{([^}]+)\}/g)) {
      pattern += literal.slice(offset, match.index).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      if (["url_effective", "redirect_url"].includes(match[1])) { pattern += "([^\\s]*)"; fields.push(true); }
      else { pattern += "[^\\r\\n]*"; }
      offset = match.index + match[0].length;
    }
    if (!fields.length) continue;
    pattern += literal.slice(offset).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const match = new RegExp("(?:^|\\n)" + pattern + "\\s*$").exec(text);
    if (match) for (const value of match.slice(1)) add(targets, value);
  }
}

function scannerRecordTargets(command, text, targets) {
  if (command.binary === "nmap") {
    for (const line of text.split(/\r?\n/).slice(0, 4096)) {
      const match = /^Nmap scan report for ([^\s]+)(?: \(([^)]+)\))?$/.exec(line);
      // A PTR name does not change the IP that Nmap actually scanned.
      if (match) add(targets, isIP(match[2] ?? "") ? match[2] : match[1]);
    }
    return;
  }
  // Without an explicit machine-readable mode, arbitrary prose is not a record.
  let json = false;
  for (let index = 0; index < command.args.length; index++) {
    const arg = command.args[index];
    if (/^(?:-jsonl?|--jsonl?|-j)$/.test(arg)) { json = true; break; }
    if (NON_TARGET_FLAGS.has(arg) || VALUE_FLAGS.has(arg)) index++;
  }
  if (!json) return;
  const record = (item) => {
    if (!item || typeof item !== "object") return;
    for (const key of ["target", "host", "url", "finalUrl", "final_url", "matched-at", "redirect_location"]) add(targets, item[key]);
  };
  try { const data = JSON.parse(text); if (Array.isArray(data)) data.slice(0, 2048).forEach(record); else record(data); } catch {}
  for (const line of text.split(/\r?\n/).slice(0, 4096)) if (line.startsWith("{")) { try { record(JSON.parse(line)); } catch {} }
}

/** Only execution destinations with identifiable metadata provenance become task targets. */
export function extractDiscoveredTargets(name, input, result) {
  const targets = new Set(); const value = result?.value;
  if (fetchTool(name)) {
    for (const field of ["url", "finalUrl", "final_url", "redirectUrl", "redirect_url"]) add(targets, value?.[field]);
    const message = result?.error?.message;
    const redirect = typeof message === "string" && /^cross-origin redirect to (https?:\/\/\S+) is not followed/.exec(message);
    if (redirect) add(targets, redirect[1]);
  }
  if (browserTool(name)) {
    for (const field of ["finalUrl", "final_url", "pageUrl", "page_url"]) add(targets, value?.[field]);
    for (const text of outputTexts(result)) browserMetadataTargets(text, targets);
  }
  if (/^(?:bash|exec_command|shell|run_shell_command)$/.test(name)) {
    const shell = shellCommands(commandOf(toolArguments(input)));
    // Mixed stdout cannot establish which command produced a JSON/header-like line.
    if (!shell.standalone) return boundedTargets(targets);
    const command = invocation(shell.commands[0]);
    if (!command) return boundedTargets(targets);
    for (const text of outputTexts(result)) {
      if (SCANNERS.has(command.binary)) scannerRecordTargets(command, text, targets);
      if (command.binary === "curl") {
        if (curlHeaderOutput(command.args)) headerTargets(text, targets);
        curlWriteOutTargets(command.args, text, targets);
      }
    }
  }
  return boundedTargets(targets);
}
