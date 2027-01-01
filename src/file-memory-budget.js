import { freemem } from "node:os";

const MiB = 1024 * 1024;
function pressure() { return Object.assign(new Error("File processing memory pressure"), { code: "MEMORY_PRESSURE", status: 503 }); }
/** Byte reservations only: no global job-count limit. availableMemory includes the process/cgroup ceiling. */
export function createFileMemoryBudget({ limitBytes = 192 * MiB, reserveBytes = 128 * MiB,
	availableMemory = () => typeof process.availableMemory === "function" ? process.availableMemory() : freemem() } = {}) {
	if (!Number.isSafeInteger(limitBytes) || limitBytes < 1 || !Number.isSafeInteger(reserveBytes) || reserveBytes < 0) throw pressure();
	let retained = 0;
	return {
		claim(initial = 0) {
			let bytes = 0, released = false;
			const lease = {
				resize(next) {
					if (released || !Number.isSafeInteger(next) || next < 0) throw pressure();
					const increase = next - bytes;
					if (increase > 0) {
						const available = availableMemory();
						if (!Number.isFinite(available) || retained + increase > limitBytes || retained + increase > Math.max(0, available - reserveBytes)) throw pressure();
					}
					retained += increase; bytes = next;
				},
				release() { if (!released) { released = true; retained -= bytes; bytes = 0; } },
			};
			lease.resize(initial); return lease;
		},
	};
}
