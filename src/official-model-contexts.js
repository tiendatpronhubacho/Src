// Verified vendor specifications as of 2026-11-19. Unverified channel aliases use the live catalog.
export const OFFICIAL_MODEL_CONTEXTS = Object.freeze([
  {
    "models": [
      "deepseek-v4.1-flash",
      "deepseek-v4-flash"
    ],
    "contextWindow": 1048576,
    "maxOutputTokens": 393216,
    "source": "https://api-docs.deepseek.com/quick_start/pricing/",
    "aliasEvidence": "Official pricing states legacy deepseek-v4-flash requests are served by DeepSeek-V4.1-Flash-1017; upstream Qianfan gateway verified 1,048,576 context / 393,216 output.",
    "checkedAt": "2026-12-01"
  },
  {
    "models": [
      "glm-5.3"
    ],
    "contextWindow": 1000000,
    "maxOutputTokens": 128000,
    "source": "https://docs.bigmodel.cn/cn/guide/models/text/glm-5.3.md",
    "checkedAt": "2026-11-19"
  },
  {
    "models": [
      "glm-5.3-flash"
    ],
    "contextWindow": 1000000,
    "maxOutputTokens": 128000,
    "source": "https://docs.bigmodel.cn/cn/guide/models/vlm/glm-5.3-flash.md",
    "checkedAt": "2026-11-19"
  },
  {
    "models": [
      "glm-5.2"
    ],
    "contextWindow": 1000000,
    "maxOutputTokens": 128000,
    "source": "https://docs.bigmodel.cn/cn/guide/models/text/glm-5.2.md",
    "checkedAt": "2026-11-19"
  },
  {
    "models": [
      "glm-5.1"
    ],
    "contextWindow": 200000,
    "maxOutputTokens": 128000,
    "source": "https://docs.bigmodel.cn/cn/guide/models/text/glm-5.1.md",
    "checkedAt": "2026-11-19"
  },
  {
    "models": [
      "glm-5v-turbo"
    ],
    "contextWindow": 200000,
    "maxOutputTokens": 128000,
    "source": "https://docs.bigmodel.cn/cn/guide/models/vlm/glm-5v-turbo.md",
    "checkedAt": "2026-11-19"
  },
  {
    "models": [
      "minimax-m3"
    ],
    "contextWindow": 1000000,
    "source": "https://platform.minimaxi.com/docs/api-reference/text-anthropic-api.md",
    "checkedAt": "2026-11-19"
  },
  {
    "models": [
      "kimi-k2.6"
    ],
    "contextWindow": 262144,
    "source": "https://platform.moonshot.cn/docs/pricing/chat.md",
    "checkedAt": "2026-11-19"
  },
  {
    "models": [
      "deepseek-v4-pro"
    ],
    "contextWindow": 1000000,
    "maxOutputTokens": 384000,
    "source": "https://api-docs.deepseek.com/quick_start/pricing/",
    "checkedAt": "2026-11-19"
  },
  {
    "models": [
      "minimax-m3.1-flash"
    ],
    "contextWindow": 1000000,
    "source": "https://platform.minimaxi.com/docs/api-reference/text-anthropic-api.md",
    "checkedAt": "2026-11-19"
  },
  {
    "models": [
      "kimi-k3.1-pro"
    ],
    "contextWindow": 1048576,
    "source": "https://platform.moonshot.cn/docs/pricing/chat.md",
    "checkedAt": "2026-11-19"
  },
  {
    "models": [
      "kimi-k3"
    ],
    "contextWindow": 1048576,
    "source": "https://platform.moonshot.cn/docs/pricing/chat.md",
    "modelIdentitySource": "https://platform.moonshot.cn/docs/models.md",
    "checkedAt": "2026-11-19"
  },
  {
    "models": [
      "step-5-preview"
    ],
    "contextWindow": 1000000,
    "maxOutputTokens": 64000,
    "source": "https://platform.stepfun.com/docs/zh/guides/models/step-5-preview.md",
    "checkedAt": "2026-11-19"
  }
]);
