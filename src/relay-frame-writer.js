// Review helper only. Requires one serialized writer for this response.
// No watchdog, retry, SSE rewriting, or billing behavior is implemented here.
const KINDS = new Set(['text', 'reasoning', 'tool', 'finish', 'usage', 'done', 'other']);
const cancelled = () => Object.assign(new Error('REQUEST_CANCELLED'), { code: 'REQUEST_CANCELLED', status: 499 });

export function createFrameWriter(res, signal, { onError } = {}) {
  let disposed = false;
  let terminalError;
  let current;
  const stats = {
    writeWaitCount: 0,
    writeCallbackRescueCount: 0,
    writeWaitMs: 0,
    maxWriteWaitMs: 0,
    pendingFrameKind: undefined,
    pendingSinceMs: undefined,
    writeWaitOutcome: undefined,
    writeWaitStartWritableLength: undefined,
    writeWaitEndWritableLength: undefined,
  };
  // Match relay cancellationFailure(): preserve explicit watchdog reason codes,
  // while a default DOM AbortError remains an ordinary request cancellation.
  const abortError = () => signal.reason?.code && /^[A-Z][A-Z0-9_]{0,63}$/.test(signal.reason.code)
    ? signal.reason : cancelled();
  function length() {
    const value = res.writableLength;
    return Number.isFinite(value) && value >= 0 ? value : undefined;
  }
  function complete(op, error, outcome) {
    if (op.done) return;
    op.done = true;
    op.error = error;
    op.outcome = outcome;
    if (op.waiting) {
      const elapsed = Math.max(0, performance.now() - op.startedAt);
      stats.writeWaitMs += elapsed;
      stats.maxWriteWaitMs = Math.max(stats.maxWriteWaitMs, elapsed);
      stats.writeWaitOutcome = outcome;
      if (outcome === 'callback') stats.writeCallbackRescueCount++;
      stats.writeWaitEndWritableLength = length();
      stats.pendingFrameKind = undefined;
      stats.pendingSinceMs = undefined;
    }
    if (current === op) current = undefined;
    if (error) op.reject?.(error);
    else op.resolve?.();
  }
  function fail(error, outcome) {
    if (disposed || terminalError) return;
    terminalError = error;
    if (current) complete(current, error, outcome);
    // A late error after write=true cannot reject the already returned write.
    // Route it to request cancellation; telemetry must not throw into transport.
    // The relay's onError must call disconnected(), preserving accepted-tool
    // usage-tail draining. It must not unconditionally abort that upstream.
    // An explicit request abort is already handled by the owner, not disconnect.
    if (outcome !== 'abort' && !signal.aborted) {
      try { onError?.(error, outcome); } catch { /* observer only */ }
    }
  }
  function unusable() {
    if (signal.aborted) return abortError();
    if (res.destroyed || res.writableEnded) return cancelled();
    return undefined;
  }
  function drained() {
    if (disposed || terminalError || !current) return;
    const error = unusable();
    if (error) { fail(error, 'closed'); return; }
    // A synchronous drain inside write() can belong to earlier queued chunks.
    // Do not use that event alone to release a newly backpressured chunk.
    if (!current.returned) { current.earlyDrain = true; return; }
    complete(current, undefined, 'drain');
  }
  const closed = () => fail(cancelled(), 'close');
  const errored = () => fail(cancelled(), 'error');
  const aborted = () => fail(abortError(), 'abort');
  res.on('drain', drained);
  res.on('close', closed);
  res.on('error', errored);
  signal.addEventListener('abort', aborted, { once: true });
  if (signal.aborted) aborted();
  else if (res.destroyed || res.writableEnded) closed();

  function write(frame, kind = 'other') {
    if (disposed) throw terminalError ?? cancelled();
    if (terminalError) throw terminalError;
    const unavailable = unusable();
    if (unavailable) { fail(unavailable, 'closed'); throw unavailable; }
    if (current) throw Object.assign(new Error('FRAME_WRITE_CONCURRENT'), { code: 'FRAME_WRITE_CONCURRENT' });
    const op = { done: false, returned: false, earlyDrain: false, waiting: false };
    current = op;
    let accepted;
    try {
      accepted = res.write(frame, error => {
        if (disposed) return;
        if (error) { fail(cancelled(), 'callback-error'); return; }
        // An old successful callback must never release a newer false write.
        if (current !== op || op.done) return;
        const unavailable = unusable();
        if (unavailable) fail(unavailable, 'closed');
        else complete(op, undefined, 'callback');
      });
    } catch {
      fail(cancelled(), 'write-throw');
    }
    op.returned = true;
    if (terminalError) throw terminalError;
    if (accepted) {
      if (current === op) current = undefined;
      return undefined;
    }
    stats.writeWaitCount++;
    if (!op.done && op.earlyDrain && res.writableNeedDrain === false) complete(op, undefined, 'drain');
    if (op.done) {
      stats.writeWaitOutcome = op.outcome;
      if (op.error) throw op.error;
      return undefined;
    }
    op.waiting = true;
    op.startedAt = performance.now();
    stats.pendingSinceMs = op.startedAt;
    stats.pendingFrameKind = KINDS.has(kind) ? kind : 'other';
    stats.writeWaitStartWritableLength = length();
    // Only backpressured writes allocate a Promise. No per-frame listeners.
    return new Promise((resolve, reject) => { op.resolve = resolve; op.reject = reject; });
  }
  function snapshot() {
    return {
      ...stats,
      writableLength: length(),
      writableNeedDrain: typeof res.writableNeedDrain === 'boolean' ? res.writableNeedDrain : undefined,
      pendingWrite: Boolean(current?.waiting),
      pendingWriteMs: current?.waiting ? Math.max(0, performance.now() - current.startedAt) : 0,
    };
  }
  function dispose(error = cancelled()) {
    if (disposed) return;
    disposed = true;
    terminalError ??= error;
    if (current) complete(current, terminalError, 'dispose');
    res.removeListener('drain', drained);
    res.removeListener('close', closed);
    res.removeListener('error', errored);
    signal.removeEventListener('abort', aborted);
  }
  return { write, snapshot, dispose };
}
