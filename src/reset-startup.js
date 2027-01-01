/** A completed clear may accelerate only its own generation's next runtime startup. */
export function createResetStartupTracker({ isCurrent }) {
	if (typeof isCurrent !== "function") throw new TypeError("Reset startup requires a generation check");
	const pending = new Map();
	return {
		arm(snapshot) {
			if (!snapshot || typeof snapshot.userId !== "string" || !Number.isSafeInteger(snapshot.generation) || snapshot.generation < 0) {
				throw new TypeError("Invalid reset generation");
			}
			if (!isCurrent(snapshot)) return;
			pending.set(snapshot.userId, { userId: snapshot.userId, generation: snapshot.generation });
		},
		capture(userId) {
			const key = String(userId);
			const record = pending.get(key);
			if (record && !isCurrent(record)) {
				pending.delete(key);
				return;
			}
			return record;
		},
		initialized(record) {
			// A late successful init cannot consume a newer reset's reservation.
			if (record && pending.get(record.userId) === record && isCurrent(record)) pending.delete(record.userId);
		},
		invalidate(userId) { pending.delete(String(userId)); },
	};
}
