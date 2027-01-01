// Coalesce only additive text deltas. Protocol/accounting observations belong
// before this transport boundary and must still inspect every original packet.
const PACKET_KEYS = new Set(["id", "object", "created", "model", "system_fingerprint", "service_tier", "choices", "usage"]);
const CHOICE_KEYS = new Set(["index", "delta", "finish_reason", "logprobs"]);

function classify(packet) {
  if (!packet || typeof packet !== "object" || Array.isArray(packet)) return;
  if (!Array.isArray(packet.choices) || packet.choices.length !== 1) return;
  if (Object.hasOwn(packet, "usage") && packet.usage !== null) return;
  const packetKeys = Object.keys(packet);
  for (let i = 0; i < packetKeys.length; i++) {
    const key = packetKeys[i];
    if (!PACKET_KEYS.has(key)) return;
    if (key === "choices") continue;
    const val = packet[key];
    if (val === null) continue;
    const kind = typeof val;
    if (kind !== "string" && kind !== "number" && kind !== "boolean") return;
  }
  const choice = packet.choices[0];
  if (!choice || typeof choice !== "object" || Array.isArray(choice)) return;
  if (choice.finish_reason != null) return;
  if (Object.hasOwn(choice, "logprobs") && choice.logprobs !== null) return;
  if (Object.hasOwn(choice, "index") && (!Number.isSafeInteger(choice.index) || choice.index < 0)) return;
  const choiceKeys = Object.keys(choice);
  for (let i = 0; i < choiceKeys.length; i++) if (!CHOICE_KEYS.has(choiceKeys[i])) return;
  const delta = choice.delta;
  if (!delta || typeof delta !== "object" || Array.isArray(delta)) return;
  const deltaKeys = Object.keys(delta);
  for (let i = 0; i < deltaKeys.length; i++) {
    const key = deltaKeys[i];
    if (key !== "content" && key !== "reasoning_content" && key !== "function_call") return;
  }
  if (Object.hasOwn(delta, "function_call") && delta.function_call !== null) return;
  if (Object.hasOwn(delta, "content") && typeof delta.content !== "string") return;
  if (Object.hasOwn(delta, "reasoning_content") && typeof delta.reasoning_content !== "string") return;
  const hasContent = typeof delta.content === "string" && delta.content.length > 0;
  const hasReasoning = typeof delta.reasoning_content === "string" && delta.reasoning_content.length > 0;
  if (deltaKeys.length === 1 && deltaKeys[0] === "function_call") return { packet, packetKeys, choice, choiceKeys, noop: true };
  if (hasContent === hasReasoning) return;
  const field = hasContent ? "content" : "reasoning_content";
  return { packet, packetKeys, choice, choiceKeys, deltaKeys, field, text: delta[field] };
}

function sameEnvelope(left, right) {
  const lp = left.packetKeys;
  const lc = left.choiceKeys;
  if (lp.length !== right.packetKeys.length || lc.length !== right.choiceKeys.length) return false;
  for (let i = 0; i < lp.length; i++) {
    const key = lp[i];
    if (!Object.hasOwn(right.packet, key) || key !== "choices" && left.packet[key] !== right.packet[key]) return false;
  }
  for (let i = 0; i < lc.length; i++) {
    const key = lc[i];
    if (!Object.hasOwn(right.choice, key) || key !== "delta" && left.choice[key] !== right.choice[key]) return false;
  }
  return true;
}

function compatible(left, right) {
  const ld = left.deltaKeys;
  if (left.field !== right.field || !sameEnvelope(left, right) || ld.length !== right.deltaKeys.length) return false;
  for (let i = 0; i < ld.length; i++) {
    const key = ld[i];
    if (!Object.hasOwn(right.choice.delta, key) || key !== left.field && left.choice.delta[key] !== right.choice.delta[key]) return false;
  }
  return true;
}

export function createSseDeltaCoalescer({ write, signal, onError = () => {}, maxDelayMs = 20, maxBytes = 8192,
	setTimer = setTimeout, clearTimer = clearTimeout, now = () => performance.now() } = {}) {
	if (typeof write !== "function" || !signal || typeof signal.addEventListener !== "function"
		|| !Number.isInteger(maxDelayMs) || maxDelayMs < 1 || maxDelayMs > 20
		|| !Number.isInteger(maxBytes) || maxBytes < 1 || maxBytes > 8192) throw new TypeError("Invalid SSE coalescer options");
	let pending, timer, lane, failed, stopped = false, detached = false;
	let mergedPackets = 0, droppedNullPackets = 0;
	let tail = Promise.resolve();
	function stopTimer() { if (timer !== undefined) clearTimer(timer); timer = undefined; }
	// A completed tool call may close only the downstream socket. Preserve the
	// upstream usage drain: queued continuations silently stop forwarding, while
	// a real signal abort or writer failure still follows the failure path.
	function detach() { detached = true; stopTimer(); pending = undefined; lane = undefined; }
	function cancel() { stopped = true; stopTimer(); pending = undefined; lane = undefined; signal.removeEventListener("abort", cancel); }
	function check() {
		if (failed) throw failed;
		if (stopped || signal.aborted) throw signal.reason instanceof Error ? signal.reason : new DOMException("Stream cancelled", "AbortError");
	}
	function fail(error) {
		if (failed) return;
		failed = error; cancel();
		// Preserve the original write failure even if an optional reporter fails.
		try { onError(error); } catch {}
	}
	function send(frame) {
		const operation = tail.then(() => { check(); if (!detached) return write(frame); });
		tail = operation;
		void operation.catch(fail);
		return operation;
	}
	function flush() {
		stopTimer();
		const current = pending; pending = undefined;
		if (!current) return tail.then(check);
		const frame = current.parts.length === 1 ? current.raw : "data: " + JSON.stringify({ ...current.shape.packet,
			choices: [{ ...current.shape.choice, delta: { ...current.shape.choice.delta, [current.shape.field]: current.parts.join("") } }] }) + "\n\n";
		return send(frame);
	}
	async function push(packet, raw) {
		// A timer can flush while the upstream iterator waits. Await that same
		// serialized sink before accepting more bytes, preserving backpressure.
		await tail; check();
		if (detached) return;
		if (pending && now() >= pending.deadline) { await flush(); if (detached) return; }
		const shape = classify(packet);
		if (shape?.noop) {
			if (lane && sameEnvelope(lane, shape)) { droppedNullPackets = Math.min(Number.MAX_SAFE_INTEGER, droppedNullPackets + 1); return; }
			await flush(); lane = undefined; return send(raw);
		}
		if (!shape) { await flush(); lane = undefined; return send(raw); }
		if (!lane || !compatible(lane, shape)) {
			await flush(); lane = shape;
			return send(raw); // First text and every phase/metadata transition.
		}
		const encodedTextBytes = Buffer.byteLength(JSON.stringify(shape.text)) - 2;
		// compatible() proves that only this text field changes. Cache the fixed
		// serialized envelope length lazily, without extra work on the first frame.
		if (lane.canonicalOverhead === undefined) lane.canonicalOverhead = Buffer.byteLength("data: " + JSON.stringify(packet) + "\n\n") - encodedTextBytes;
		const canonicalBytes = lane.canonicalOverhead + encodedTextBytes;
		if (pending && pending.bytes + encodedTextBytes > maxBytes) { await flush(); if (detached) return; }
		if (canonicalBytes > maxBytes || Buffer.byteLength(raw) > maxBytes) { await flush(); return send(raw); }
		if (pending) { pending.parts.push(shape.text); pending.bytes += encodedTextBytes; mergedPackets = Math.min(Number.MAX_SAFE_INTEGER, mergedPackets + 1); }
		else {
			pending = { shape, raw, parts: [shape.text], bytes: canonicalBytes, deadline: now() + maxDelayMs };
			// One non-sliding timer per buffer: continuing arrivals cannot delay it.
			timer = setTimer(() => { timer = undefined; void flush().catch(fail); }, maxDelayMs);
			timer?.unref?.();
		}
	}
	signal.addEventListener("abort", cancel, { once: true });
	if (signal.aborted) cancel();
	return { push, flush, detach, cancel, stats: () => ({ mergedPackets, droppedNullPackets }) };
}
