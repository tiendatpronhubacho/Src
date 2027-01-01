"use strict";

const { createHash } = require("node:crypto");

const INTERVAL_MS = 20_000;
const FRESH_MS = 45_000;
const IDLE_MS = 30_000;
const FAILURE_BACKOFF_MS = 60_000;
const MAX_CLOSES = 2;
const KEY = /^[a-f0-9]{24}$/;
const CONTAINER = /^[a-f0-9]{64}$/;

function validSnapshot(value, timestamp) {
  if (!value || value.version !== 1 || !Number.isSafeInteger(value.observedAtMs)
      || value.observedAtMs > timestamp || timestamp - value.observedAtMs > FRESH_MS
      || !Array.isArray(value.runtimes) || value.runtimes.length > 100_000) return false;
  const keys = new Set();
  const containers = new Set();
  for (const row of value.runtimes) {
    if (!row || typeof row.key !== "string" || !KEY.test(row.key)
        || typeof row.containerId !== "string" || !CONTAINER.test(row.containerId)
        || !Number.isSafeInteger(row.pidsCurrent) || row.pidsCurrent < 0
        || !Number.isSafeInteger(row.pidsMax) || row.pidsMax < 1
        || row.pidsCurrent > row.pidsMax
        || !Number.isSafeInteger(row.pidsEventsMax) || row.pidsEventsMax < 0
        || keys.has(row.key) || containers.has(row.containerId)) return false;
    keys.add(row.key);
    containers.add(row.containerId);
  }
  return true;
}

/** Retire only confirmed-idle runtimes that previously exhausted their PID budget. */
module.exports = function createIdleRuntimePressure({
  holders, lifecycle, readSnapshot, now = Date.now,
  setInterval: schedule = setInterval, clearInterval: unschedule = clearInterval,
  onEvent,
}) {
  if (!(holders instanceof Map) || typeof lifecycle?.close !== "function"
      || typeof readSnapshot !== "function" || typeof now !== "function"
      || typeof schedule !== "function" || typeof unschedule !== "function"
      || (onEvent !== undefined && typeof onEvent !== "function")) {
    throw new TypeError("Invalid idle runtime pressure configuration");
  }
  // Keep an ID's first binding even if the runtime is gone. An old snapshot must
  // never be rebound to the replacement runtime; WeakRef avoids retaining it.
  const bindings = new Map();
  const firstSeen = new WeakMap();
  const retryAfter = new WeakMap();
  const failedRetirements = new WeakMap();
  let stopped = false;
  let flight;

  function event(reason, count = 1) {
    try { Promise.resolve(onEvent?.({ event: "idleRuntimePressure", reason, count })).catch(() => {}); }
    catch {}
  }

  function idle(key, holder, runtime, timestamp) {
    const ownFailure = failedRetirements.get(runtime);
    const retryingOwnClose = ownFailure?.key === key && ownFailure.holder === holder
      && !holder.closing && Boolean(holder.closeError);
    return holders.get(key) === holder && holder.key === key && holder.runtime === runtime
      && holder.started === true && (!holder.retiring || retryingOwnClose) && !holder.pendingReservations
      && !holder.activeLeases && !runtime.busy && Number.isSafeInteger(runtime.lastUsed)
      && timestamp - runtime.lastUsed >= IDLE_MS
      && timestamp >= (retryAfter.get(runtime) || 0);
  }

  async function performScan() {
    let snapshot;
    try { snapshot = await readSnapshot(); }
    catch { event("snapshot-read-failed"); return { checked: 0, retired: 0, failed: 0 }; }
    if (stopped) return { checked: 0, retired: 0, failed: 0 };
    const timestamp = now();
    if (!Number.isSafeInteger(timestamp) || !validSnapshot(snapshot, timestamp)) {
      event("snapshot-rejected");
      return { checked: 0, retired: 0, failed: 0 };
    }
    const index = new Map();
    for (const [key, holder] of holders) {
      if (typeof key !== "string" || !holder || holder.key !== key
          || !holder.runtime || typeof holder.runtime !== "object") continue;
      if (!firstSeen.has(holder.runtime)) firstSeen.set(holder.runtime, timestamp);
      const hashed = createHash("sha256").update(key).digest("hex").slice(0, 24);
      // A hash collision must not authorize either runtime's retirement.
      index.set(hashed, index.has(hashed) ? null : { key, holder, runtime: holder.runtime });
    }
    for (const row of snapshot.runtimes) {
      if (!bindings.has(row.containerId)) {
        const current = index.get(row.key);
        // A snapshot captured before this runtime was first seen may describe
        // its predecessor. Wait for a newly captured snapshot before binding.
        if (current && snapshot.observedAtMs < firstSeen.get(current.runtime)) continue;
        bindings.set(row.containerId, { key: row.key, runtime: current ? new WeakRef(current.runtime) : undefined });
      }
    }
    const work = [];
    for (const row of snapshot.runtimes) {
      if (stopped || work.length >= MAX_CLOSES) break;
      if (row.pidsMax !== 192 || row.pidsEventsMax === 0) continue;
      const current = index.get(row.key);
      const binding = bindings.get(row.containerId);
      if (!current || !binding || binding.key !== row.key || binding.runtime?.deref() !== current.runtime) continue;
      const { key, holder, runtime } = current;
      // No await between the fresh lease/identity check and close(). The real
      // lifecycle marks this exact holder retiring synchronously in close().
      if (!idle(key, holder, runtime, now())) continue;
      let closing;
      try { closing = lifecycle.close(key, runtime); }
      catch (error) { closing = Promise.reject(error); }
      work.push(Promise.resolve(closing).then(() => {
        failedRetirements.delete(runtime);
        retryAfter.delete(runtime);
        event("idle-exhausted-runtime-retired");
        return true;
      }, () => {
        retryAfter.set(runtime, now() + FAILURE_BACKOFF_MS);
        // lifecycle.close leaves a failed holder retiring. Only this module's
        // own failed attempt may be retried; do not touch unrelated retirements.
        failedRetirements.set(runtime, { key, holder });
        event("runtime-close-failed");
        return false;
      }));
    }
    const outcomes = await Promise.all(work);
    return { checked: snapshot.runtimes.length, retired: outcomes.filter(Boolean).length, failed: outcomes.filter((ok) => !ok).length };
  }

  function scan() {
    if (stopped) return flight || Promise.resolve({ checked: 0, retired: 0, failed: 0 });
    if (flight) return flight;
    flight = Promise.resolve().then(performScan).catch(() => {
      event("scan-failed");
      return { checked: 0, retired: 0, failed: 0 };
    }).finally(() => { flight = undefined; });
    return flight;
  }

  const timer = schedule(() => { void scan(); }, INTERVAL_MS);
  timer?.unref?.();
  return {
    scan,
    stop() {
      if (!stopped) { stopped = true; unschedule(timer); }
      return flight || Promise.resolve();
    },
  };
};
