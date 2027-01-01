// Ledger snapshots contain JSON data only. Keep bounded record-group stringify calls
// and bounded output chunks off the long, synchronous whole-ledger path.
// No state is published here: the caller still fsyncs and atomically renames
// the complete temporary snapshot before releasing transaction barriers.
const CHUNK_CHARS = 256 * 1024;
const RECORDS_PER_GROUP = 256;

function object(value) {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function* recordGroups(value) {
	let group = Object.create(null), count = 0;
	for (const key in value) {
		if (!Object.hasOwn(value, key) || value[key] === undefined) continue;
		group[key] = value[key];
		if (++count === RECORDS_PER_GROUP) {
			yield JSON.stringify(group).slice(1, -1);
			group = Object.create(null);
			count = 0;
		}
	}
	if (count) yield JSON.stringify(group).slice(1, -1);
}

function* fragments(value, depth = 0, section = "") {
	// Most top-level sections are maps of immutable records. Payments and referral
	// campaign sections contain one extra map level, which must also be split.
	if (!object(value) || depth >= 2 && !(depth === 2 && ["usdt", "okpay", "referralCampaign"].includes(section))) {
		yield JSON.stringify(value);
		return;
	}
	yield "{";
	let separator = "";
	if ((depth === 1 && !["usdt", "okpay", "referralCampaign"].includes(section)) || depth === 2) {
		// Stringify a bounded record group in native code. Per-record generator
		// delegation would add substantial CPU cost on ledgers with many maps.
		for (const group of recordGroups(value)) {
			yield separator + group;
			separator = ",";
		}
		yield "}";
		return;
	}
	for (const key in value) {
		if (!Object.hasOwn(value, key)) continue;
		const child = value[key];
		if (child === undefined) continue;
		yield separator + JSON.stringify(key) + ":";
		yield* fragments(child, depth + 1, depth === 0 ? key : section);
		separator = ",";
	}
	yield "}";
}

export async function writeLedgerJson(handle, state) {
	let pending = [], chars = 0;
	for (const fragment of fragments(state)) {
		pending.push(fragment);
		chars += fragment.length;
		if (chars >= CHUNK_CHARS) {
			await handle.writeFile(pending.join(""), "utf8");
			pending = [];
			chars = 0;
		}
	}
	pending.push("\n");
	await handle.writeFile(pending.join(""), "utf8");
}
