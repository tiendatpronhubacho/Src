export const REFERRAL_CAMPAIGN_ID = "invite-milestones-20261021-v1";

export const LEGACY_REFERRAL_MILESTONE_TIERS = Object.freeze([
	{ threshold: 10, rewardTokens: 15000000 },
	{ threshold: 20, rewardTokens: 35000000 },
	{ threshold: 30, rewardTokens: 50000000 },
	{ threshold: 50, rewardTokens: 75000000 },
	{ threshold: 70, rewardTokens: 100000000 },
	{ threshold: 100, rewardTokens: 300000000 },
].map((tier) => Object.freeze(tier)));

const V2_REFERRAL_MILESTONE_TIERS = Object.freeze([
	{ threshold: 10, rewardTokens: 10000000 },
	{ threshold: 20, rewardTokens: 15000000 },
	{ threshold: 30, rewardTokens: 20000000 },
	{ threshold: 50, rewardTokens: 35000000 },
	{ threshold: 70, rewardTokens: 55000000 },
	{ threshold: 100, rewardTokens: 100000000 },
].map((tier) => Object.freeze(tier)));

const V3_REFERRAL_MILESTONE_TIERS = Object.freeze([
	{ threshold: 10, rewardTokens: 10000000 },
	{ threshold: 20, rewardTokens: 15000000 },
	{ threshold: 30, rewardTokens: 25000000 },
	{ threshold: 50, rewardTokens: 40000000 },
	{ threshold: 70, rewardTokens: 60000000 },
	{ threshold: 100, rewardTokens: 100000000 },
].map((tier) => Object.freeze(tier)));

export const REFERRAL_MILESTONE_TIERS = Object.freeze([
	{ threshold: 10, rewardTokens: 15000000 },
	{ threshold: 20, rewardTokens: 25000000 },
	{ threshold: 30, rewardTokens: 45000000 },
	{ threshold: 50, rewardTokens: 60000000 },
	{ threshold: 70, rewardTokens: 80000000 },
	{ threshold: 100, rewardTokens: 150000000 },
].map((tier) => Object.freeze(tier)));

export const REFERRAL_MILESTONE_TIER_HISTORY = Object.freeze([
	LEGACY_REFERRAL_MILESTONE_TIERS,
	V2_REFERRAL_MILESTONE_TIERS,
	V3_REFERRAL_MILESTONE_TIERS,
	REFERRAL_MILESTONE_TIERS,
]);
