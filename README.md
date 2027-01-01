# Telegram 全能 AI 助手机器人（完整功能 · 精准脱敏公开版）

本源码包基于线上最新稳定生产版本完整导出，**完整保留全部核心功能、全部技能体系（Skills）、技能分阶段自动加载与防泄露体系、以及自定义提示词（Custom Prompt）插件与配置**，仅精准剔除了服务器隐私与个人运营凭据，可直接用于公开分享与二次部署。

---

## 保留项 vs 脱敏项清单

### 100% 完整保留
- **完整技能体系 (`skills/` + `src/` 技能调度 + `bin/` 扫描器 + `config/skill-disclosure-corpus.json`)**
  - `skills/deepseeknb-skills/`：10 套实用技能包（代码构建校验、文件/数学处理、数据分析绘图、前端构建、文档 PDF、图像 OCR、音视频工具、REA 等）
  - `skills/artex-skills/`：完整扩展技能库（148 个文件）
  - 完整技能自动加载、路由策略、阶段守卫与防泄露扫描体系（`telegram-skill-autoload.js`、`route-policy.js`、`stage-policy.js`、`skill-phase-policy.js`、`skill-disclosure-guard.js` 等）
  - 完整容器侧插件覆写层（`container-overlay/app/`，含补齐的 14 个容器内专属模块）
- **完整自定义提示词插件 (`prompt-data/` + `src/dsh-custom-prompt-*.js` + `src/dsh-prompt-custom.js`)**
  - 宿主机级槽位替换、上下文压缩保留与 64KB / 4-turn 滚动强化重注引擎
  - `prompt-data/prompt-custom.json` 与 `prompt-data/prompt-custom.txt` 原件已盲打包保留（`config/dsh-prompt-custom-slot.json` 配套完整）
- **完整商业化与高并发主系统**
  - 多模型/多上游热切换、限流/5xx 无缝自动回退、流式思考与正文分离上屏
  - 高并发 SQLite WAL Token 账本（缓存感知计费：工具 `3.2 / 5.0 / 15.0`，纯文本 `11.0x`）
  - 每日签到、邀请好友奖励、邀请阶梯里程碑、刷邀请风控、限时无限额度活动
  - USDT (TRC20) 自动核销、人民币卡密兑换、OKPay 支付（可选）
  - 16 国语言极速面板（多层持久化热缓存）、多对话槽位、长期记忆、定时任务、AI 绘画 / TTS / STT、工作区文件管理与管理员控制台

### 精准脱敏剔除（仅剔除敏感项）
- 已清除全部真实生产服务器 IP / 子网（`self-target-guard.js`、`self-target-hosts.json`、`target-guard-runtime.js`、`file-worker-client.js`）
- 已清除全部真实 TRC20 收款钱包地址（改为 `.env` 的 `TELEGRAM_USDT_RECEIVER`，保留波场公开 USDT 合约地址）
- 已清除私有上游中转域名与 API Key（`src/upstream-configuration.js` 已改造为直接读取 `.env` 任意 OpenAI 兼容接口 + 可选多上游配置）
- 已清除真实发卡网链接、管理员数字 ID、真实 Telegram 群组/频道/客服号与 Bot 用户名（全部改为 `.env` 环境变量）
- 已剔除 `node_modules`、旧版 `vendor`、运行态 SQLite 用户账本数据、`__pycache__` 与历史 `.cow-` 冗余备份

---

## 目录速览

| 目录 / 文件 | 用途 |
|---|---|
| `src/` | 宿主机机器人全部主源码（入口 `src/bot.js`，含全部技能调度与提示词注入引擎） |
| `prompt-data/` | 自定义提示词原件（`prompt-custom.json` / `prompt-custom.txt`） |
| `skills/` | 完整技能库（`deepseeknb-skills/` + `artex-skills/`，构建沙箱镜像时打入容器） |
| `config/` | Cordis 引擎配置、提示词槽位、技能语料库与 4 份示例 JSON 模板 |
| `bin/` | 技能防泄露 Python 扫描器与受保护产物摘要 |
| `container-overlay/` | 构建用户隔离沙箱容器时覆写进 `/app` 的完整配置与 14+ 容器专属插件 |
| `deployment/` | Linux 生产部署基础设施（`runtime-broker.py` 隔离容器调度、`tools-network.py` 网络隔离、`Dockerfile.tools`、探活脚本） |
| `.env.example` | 完整环境变量配置模板（复制为 `.env` 后填入你自己的 Token/API/钱包） |
| `DEPLOY_GUIDE.md` | **从零到生产上线的完整部署指南** |
| `ARCHITECTURE.md` | **各个目录、配置文件与全量源码模块详细功能说明** |

---

## 快速开始

1. 先阅读 **[DEPLOY_GUIDE.md](./DEPLOY_GUIDE.md)** 按步完成环境准备、`.env` 配置、Docker 沙箱镜像构建（含技能目录打包）与 Systemd 托管。
2. 需要了解每个文件干什么、如何修改倍率/价格/提示词/技能，请阅读 **[ARCHITECTURE.md](./ARCHITECTURE.md)**。
