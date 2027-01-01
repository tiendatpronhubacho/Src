export const LEGACY_RMB_TIERS = Object.freeze([
	{ yuan: 36, tokens: 1_000_000_000 },
	{ yuan: 67, tokens: 2_300_000_000 },
	{ yuan: 137, tokens: 5_000_000_000 },
	{ yuan: 203, tokens: 8_000_000_000 },
	{ yuan: 268, tokens: 11_000_000_000 },
	{ yuan: 338, tokens: 14_500_000_000 },
	{ yuan: 535, tokens: 24_000_000_000 },
].map(Object.freeze));

export const RMB_TIERS = Object.freeze([
	{ yuan: 36, tokens: 700_000_000 },
	{ yuan: 67, tokens: 1_500_000_000 },
	{ yuan: 137, tokens: 3_200_000_000 },
	{ yuan: 203, tokens: 5_000_000_000 },
	{ yuan: 268, tokens: 6_800_000_000 },
	{ yuan: 338, tokens: 8_800_000_000 },
	{ yuan: 535, tokens: 14_500_000_000 },
].map(Object.freeze));

export const RMB_TIER_TOKEN_HISTORY = Object.freeze(
	Object.fromEntries(
		RMB_TIERS.map(({ yuan, tokens }) => {
			const legacy = LEGACY_RMB_TIERS.find((t) => t.yuan === yuan)?.tokens;
			return [yuan, Object.freeze(legacy !== undefined && legacy !== tokens ? [tokens, legacy] : [tokens])];
		}),
	),
);
