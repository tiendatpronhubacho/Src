const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

/** Return the same complete trailing graphemes as a reverse scan, in UTF-16 units. */
export function graphemeTail(source, limit) {
	if (limit <= 0 || !source) return "";
	let start = Math.max(0, source.length - limit);
	if (start === 0) return source;
	const boundary = graphemes.segment(source).containing(start);
	if (boundary.index < start) start = boundary.index + boundary.segment.length;
	return source.slice(start);
}
