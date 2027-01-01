# 完整部署指南（DEPLOY GUIDE）

本指南覆盖从一台空白 Linux 服务器（推荐 **Ubuntu 22.04 / 24.04** 或 **Debian 12**）到完整生产级上线的全部步骤，包含：**Node.js 依赖安装、环境变量配置、自定义提示词与技能库接线、Docker 隔离沙箱构建、Systemd 服务托管、本地 Telegram Bot API（可选）、三大充值渠道配置、倍率与奖励调整、备份与排障**。

---

## 一、环境与硬件要求

- **操作系统**：Ubuntu 22.04 / 24.04 或 Debian 12（x86_64）
- **最低配置（小规模测试）**：2 vCPU / 4 GB RAM / 30 GB SSD
- **推荐生产配置（百人～数千人并发）**：8+ vCPU / 16–32 GB RAM / 100 GB+ SSD
- **基础软件**：Node.js >= 22（推荐 v24 LTS）、Docker Engine >= 24、Python >= 3.10、`iptables`

---

## 二、准备运行环境与依赖

### 1. 安装系统依赖与 Docker
```bash
sudo apt-get update
sudo apt-get install -y curl git ca-certificates python3 python3-pip docker.io iptables sqlite3
sudo systemctl enable --now docker
```

### 2. 安装 Node.js 24 LTS
```bash
curl -fsSL https://deb.nodesource.com/setup_24.x | sudo -E bash -
sudo apt-get install -y nodejs
node -v   # 确认 >= v22.0.0
```

### 3. 创建低权限运行用户与目录
```bash
sudo useradd -r -m -s /usr/sbin/nologin aibot || true
sudo mkdir -p /opt/aibot /etc/aibot /etc/aibot-prompt /var/lib/aibot /var/lib/aibot-runtime/volumes /run/aibot
sudo chown -R aibot:aibot /var/lib/aibot /var/lib/aibot-runtime /run/aibot
```

### 4. 解压源码并安装 Node 依赖
将本压缩包解压到 `/opt/aibot/app` 后执行：
```bash
cd /opt/aibot/app
npm install --omit=dev
node --check src/bot.js
```

---

## 三、配置文件准备（必做）

### 1. 安放自定义提示词文件（本包已内置原件）
```bash
sudo cp /opt/aibot/app/prompt-data/prompt-custom.json /etc/aibot-prompt/prompt-custom.json
sudo chown aibot:aibot /etc/aibot-prompt/prompt-custom.json
sudo chmod 600 /etc/aibot-prompt/prompt-custom.json
```
> 原理说明：用户隔离容器内只放一个占位槽位（`config/dsh-prompt-custom-slot.json`），真实提示词仅存在宿主机 `/etc/aibot-prompt/prompt-custom.json` 中，由宿主机中继层（`src/model-relay.js` + `src/dsh-custom-prompt-host.js`）在发往上游模型时实时替换，并在长对话/上下文压缩后自动滚动强化重注；容器本身永远读不到明文提示词。

### 2. 创建环境变量文件 `/etc/aibot/bot.env`
```bash
sudo cp /opt/aibot/app/.env.example /etc/aibot/bot.env
sudo chown aibot:aibot /etc/aibot/bot.env
sudo chmod 600 /etc/aibot/bot.env
sudo nano /etc/aibot/bot.env
```

核心必填项（其余参考 `.env.example` 注释）：
```ini
# 1) Telegram Bot 信息（向 @BotFather 申请）
TELEGRAM_BOT_TOKEN=1234567890:你的BotToken
TELEGRAM_BOT_USERNAME=你的机器人用户名_不含@

# 2) 管理员数字 ID（向 @userinfobot 获取）
TELEGRAM_OWNER_USER_ID=你的数字ID
TELEGRAM_ADMIN_USER_IDS=你的数字ID

# 3) 准入方式（二选一）
# 方式 A：强制进群模式（需将机器人设为群管理员）
# TELEGRAM_REQUIRED_GROUP_ID=-1001234567890
# TELEGRAM_REQUIRED_GROUP_URL=https://t.me/your_group
# 方式 B：白名单测试模式
TELEGRAM_ALLOWED_USER_IDS=你的数字ID

# 4) 主上游大模型 API（兼容任意 OpenAI Chat Completions 协议）
TELEGRAM_LLM_BASE_URL=https://api.openai.com/v1
TELEGRAM_LLM_API_KEY=sk-你的APIKey
TELEGRAM_LLM_MODEL=deepseek-chat
TELEGRAM_LLM_CONTEXT_WINDOW=400000
TELEGRAM_LLM_MAX_TOKENS=32768

# 5) 自定义提示词与技能防泄露配置
DSH_CUSTOM_PROMPT_CONFIG=/etc/aibot-prompt/prompt-custom.json
DSH_CUSTOM_PROMPT_PRECEDENCE_ANCHOR=1
TELEGRAM_SKILL_DISCLOSURE_CORPUS=/opt/aibot/app/config/skill-disclosure-corpus.json
TELEGRAM_SKILL_DISCLOSURE_SCANNER=/opt/aibot/app/bin/skill_disclosure_scan.py
TELEGRAM_ARTIFACT_SCAN_ENABLED=0

# 6) 数据持久化目录与隔离模式
TELEGRAM_DATA_DIR=/var/lib/aibot
TELEGRAM_TOOLS_ENABLED=1

# 7) 群组/频道/客服/发卡/USDT（按需填写）
TELEGRAM_COMMUNITY_GROUP_URL=https://t.me/your_group
TELEGRAM_CHANNEL_URL=https://t.me/your_channel
TELEGRAM_SUPPORT_URL=https://t.me/your_support
TELEGRAM_SUPPORT_HANDLE=@your_support
TELEGRAM_RMB_SHOP_URL=https://your-shop.example.com
TELEGRAM_USDT_RECEIVER=T你的TRC20收款钱包地址
```

### 3. 配置热更新文件 `bot-hot-config.json`（推荐）
```bash
sudo cp /opt/aibot/app/config/bot-hot-config.example.json /var/lib/aibot/bot-hot-config.json
sudo chown aibot:aibot /var/lib/aibot/bot-hot-config.json
```
> **提示**：
> - `allowedModels: []` 表示放行上游 `/v1/models` 返回的全部模型；如需限定展示特定模型，填入对应模型 ID 数组即可。
> - `fallbackModels` 为限流/故障时的自动降级模型顺序。
> - 修改该文件 1 秒内热生效，无需重启机器人。

### 4. 配置多上游热切换（可选）
如需在管理员后台一键切换多个中转网关：
```bash
sudo cp /opt/aibot/app/config/upstreams.example.json /etc/aibot/upstreams.json
sudo chown aibot:aibot /etc/aibot/upstreams.json && sudo chmod 600 /etc/aibot/upstreams.json
```
在 `/etc/aibot/bot.env` 中加入 `TELEGRAM_UPSTREAM_CONFIG=/etc/aibot/upstreams.json` 即可。

### 5. 配置宿主机防自探测名单（强烈推荐）
编辑 `src/self-target-hosts.json` 与 `container-overlay/app/src/self-target-hosts.json`，把**你自己服务器的公网 IP** 加入 `ipv4Hosts` / `ipv4Cidrs`，在 `handles` 中填入你自己的 Bot 用户名，并在 `bot.env` 中设置 `TELEGRAM_EGRESS_PUBLIC_IP=你的服务器公网IP`，防止容器内工具向宿主机发起 SSRF 探测。

---

## 四、构建含全部技能的 Docker 隔离沙箱镜像与启动 Broker

本系统采用 **宿主机 + 每用户独立 Docker 容器** 安全架构：
```text
[Telegram 用户]
      │
      ▼
[宿主机 Node.js Bot (src/bot.js)]  ◀── 独占 Bot Token、上游 API Key、提示词明文、SQLite 账本
   ├── Model Relay (:24081)        ──▶ 转发模型请求 + 替换提示词槽位 + 真实 usage 计费
   ├── Artifact Gateway (:24082)   ──▶ 安全传输用户工作区附件
   └── Unix Socket (/run/aibot/runtime.sock)
             │
             ▼
[Root Isolation Broker (deployment/runtime-broker.py)]
             │  为每个用户按需启停隔离容器
             ▼
[用户容器: /user/workspace + /opt/deepseeknb-skills/skills + /opt/artex/skills]
```

### 第 1 步：构建包含全部技能与容器插件的沙箱镜像
将本包内置的 `skills/` 与 `container-overlay/app/` 一并打入 Docker 镜像。你可以在源码根目录新建 `Dockerfile.public-full`（基于 `deployment/Dockerfile.tools` 叠层）：
```dockerfile
# 先用 deployment/Dockerfile.tools 构建基础镜像：
#   sudo docker build -f deployment/Dockerfile.tools -t aibot-tools-base:latest .
# 再叠层打入完整技能库、容器插件与提示词槽位：
FROM aibot-tools-base:latest
COPY container-overlay/app /app
COPY config/dsh-prompt-custom-slot.json /app/config/dsh-prompt-custom-slot.json
COPY skills/deepseeknb-skills /opt/deepseeknb-skills/skills
COPY skills/artex-skills /opt/artex/skills
RUN chmod 0644 /app/config/dsh-prompt-custom-slot.json
```
执行构建：
```bash
cd /opt/aibot/app
sudo docker build -f deployment/Dockerfile.tools -t aibot-tools-base:latest .
sudo docker build -f Dockerfile.public-full -t aibot-tools:latest .
```
> 说明：`container-overlay/app/config/telegram-tools.cordis.yml` 已经默认指向 `/opt/deepseeknb-skills/skills` 与 `/opt/artex/skills`，镜像构建完成后所有技能自动生效。

### 第 2 步：初始化 Docker 隔离网络与防内网规则
```bash
sudo python3 /opt/aibot/app/deployment/tools-network.py
```

### 第 3 步：部署 `aibot-runtime.service`（容器隔离调度服务）
创建 `/etc/systemd/system/aibot-runtime.service`：
```ini
[Unit]
Description=Telegram AI Bot Isolated Runtime Broker
Requires=docker.service
After=docker.service network-online.target

[Service]
Type=simple
ExecStart=/usr/bin/python3 /opt/aibot/app/deployment/runtime-broker.py \
  --socket /run/aibot/runtime.sock \
  --users-root /var/lib/aibot/users \
  --volume-root /var/lib/aibot-runtime/volumes \
  --service-user aibot \
  --image aibot-tools:latest \
  --network deepseeknb-tools
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
```
> 如果修改了 `--socket` 路径（如 `/run/aibot/runtime.sock`），请同步在 `/etc/aibot/bot.env` 中配置 `TELEGRAM_RUNTIME_SOCKET=/run/aibot/runtime.sock`（默认 `/run/deepseeknb/runtime.sock`）。

启动并确认状态：
```bash
sudo systemctl daemon-reload
sudo systemctl enable --now aibot-runtime.service
sudo systemctl status aibot-runtime.service
```

---

## 五、部署机器人主服务（Systemd 托管）

创建 `/etc/systemd/system/aibot.service`：
```ini
[Unit]
Description=Telegram AI Assistant Bot
After=network-online.target aibot-runtime.service
Wants=network-online.target aibot-runtime.service

[Service]
Type=simple
User=aibot
Group=aibot
WorkingDirectory=/opt/aibot/app
EnvironmentFile=/etc/aibot/bot.env
Environment="NODE_ENV=production"
Environment="NODE_OPTIONS=--max-semi-space-size=64 --max-old-space-size=4096"
Environment="UV_THREADPOOL_SIZE=16"
ExecStart=/usr/bin/node /opt/aibot/app/src/bot.js
Restart=always
RestartSec=3
TimeoutStopSec=90

[Install]
WantedBy=multi-user.target
```

启动并实时观察日志：
```bash
sudo systemctl daemon-reload
sudo systemctl enable --now aibot.service
sudo journalctl -u aibot.service -f
```

日志中出现以下关键行即表示部署成功：
- `Global model upstream ready ...`
- `Telegram output guard worker pool ready ...`
- `DSH custom prompt replace mode enabled: true`
- `Telegram bot authenticated: @你的机器人; starting long polling`
- `Token ledger enabled; ...`

---

## 六、可选增强配置

### 1. 部署本地 Telegram Bot API（支持 2GB 文件 + 无中断重启）
1. 在 https://my.telegram.org 申请 `api_id` 和 `api_hash`。
2. 启动本地 Bot API 容器：
   ```bash
   docker run -d --name tg-local-api --restart always \
     -p 127.0.0.1:8081:8081 \
     -e TELEGRAM_API_ID=你的API_ID \
     -e TELEGRAM_API_HASH=你的API_HASH \
     -e TELEGRAM_LOCAL=1 \
     aiogram/telegram-bot-api:latest
   ```
3. 在 `/etc/aibot/bot.env` 中添加 `TELEGRAM_API_ROOT=http://127.0.0.1:8081` 并重启 `aibot.service`。

### 2. 三大充值渠道接入说明
- **USDT (TRC20)**：在 `bot.env` 填写你的 `TELEGRAM_USDT_RECEIVER`，档位在 `src/usdt-config.js` 的 `USDT_TIERS` 中修改。
- **人民币卡密兑换**：在 `bot.env` 填写 `TELEGRAM_RMB_SHOP_URL`，档位在 `src/rmb-topup-config.js` 中修改；可用脚本调用 `createTokenLedger({ file }).issueRmbCode(yuan, { actorId, assertAuthorized: () => true })` 批量发卡（注意发卡时需使用独立 `.mjs` 文件且先短停 Bot 以独占 SQLite 写锁）。
- **OKPay 支付（可选）**：复制 `config/okpay.example.json` 为 `/etc/aibot/okpay.json` 并配置 `TELEGRAM_OKPAY_CONFIG=/etc/aibot/okpay.json`；不填则静默禁用。
- **隐藏某个支付入口**：复制 `config/topup-menu-overrides.example.json`，在 `bot.env` 设置 `TOPUP_MENU_OVERRIDES_FILE` 即可热控开关。

### 3. 修改计费倍率、签到与邀请奖励
打开 `src/token-ledger.js` 第 15–73 行：
- `DAILY_TOKENS = 6000000`（每日签到额度）
- `INVITE_TOKENS = 4000000`（邀请好友额度）
- `chargedTokens()`：当前默认工具调用 `cached 3.2x / uncached 5.0x / completion 15.0x / extra 5.0x`，纯文本/多媒体 `11.0x`。如调整纯文本倍率，同步微调 `bot-hot-config.json` 的 `mediaCosts` 即可保持画图/TTS/STT 单价稳定。

---

## 七、备份与常见排障

### SQLite 账本热备份（不停服）
```bash
sqlite3 /var/lib/aibot/token-ledger.json.sqlite ".backup '/opt/backups/token-ledger-$(date +%F).sqlite'"
sqlite3 /var/lib/aibot/users.json.sqlite ".backup '/opt/backups/users-$(date +%F).sqlite'"
```

### 常见排障速查
| 现象 | 排查方法 |
|---|---|
| 启动报 `INVALID_CUSTOM_PROMPT_CONFIG` | 检查 `DSH_CUSTOM_PROMPT_CONFIG` 指向的文件是否存在、`aibot` 用户是否有读权限（`0600`） |
| 启动报 `INVALID_UPSTREAM_CONFIG` | 检查 `TELEGRAM_LLM_BASE_URL` 与 `TELEGRAM_LLM_API_KEY` 是否正确填写 |
| 技能无法自动触发 | 确认镜像构建时已把 `skills/deepseeknb-skills` 复制到 `/opt/deepseeknb-skills/skills`、`skills/artex-skills` 复制到 `/opt/artex/skills` |
| 启动报输出守卫/语料库路径错误 | 检查 `TELEGRAM_SKILL_DISCLOSURE_CORPUS` 与 `TELEGRAM_SKILL_DISCLOSURE_SCANNER` 路径是否正确 |
| 模型列表为空 | 检查 `/var/lib/aibot/bot-hot-config.json` 的 `allowedModels` 是否为空数组 `[]` 或匹配你上游的模型 ID |
| 进群校验一直不通过 | 确认 Bot 在目标群中拥有**管理员**身份且 `TELEGRAM_REQUIRED_GROUP_ID` 带 `-100` 前缀 |
