# 全仓库架构与模块地图（各个地方干什么的）

本文档完整梳理整个项目**每一个目录、每一个配置文件、每一个核心模块**的作用与数据流向，方便快速看懂系统全貌、定位问题与二次开发。

---

## 一、顶层目录总览

```text
telegram-ai-bot-opensource/
├── .env.example                 # 全量环境变量模板（Token、上游、提示词、技能扫描、支付、并发）
├── package.json / package-lock.json # Node.js >= 22 (ESM) 项目依赖清单
├── README.md                    # 项目总览与保留/脱敏说明
├── DEPLOY_GUIDE.md              # 从零到生产上线的完整部署指南
├── ARCHITECTURE.md              # 本文档（各个地方干什么的详细地图）
│
├── prompt-data/                 # 【自定义提示词数据目录】（完整原样盲保留）
│   ├── prompt-custom.json       # 宿主机加载的提示词 JSON 原件（通过 DSH_CUSTOM_PROMPT_CONFIG 指向）
│   └── prompt-custom.txt        # 纯 UTF-8 文本副本（便于自行维护编辑）
│
├── skills/                      # 【完整技能库目录】（从生产沙箱镜像完整盲提取）
│   ├── deepseeknb-skills/       # 10 套实用技能（代码构建、文档PDF、图表、前端、OCR、音视频、REA等，16文件）
│   └── artex-skills/            # 完整扩展技能库（148 文件，覆盖多类专业工具链）
│
├── bin/                         # 【宿主机辅助工具】
│   ├── skill_disclosure_scan.py         # 附件/输出防技能文件泄露 Python 扫描器
│   └── protected-artifact-digests.json  # 受保护技能文件的哈希摘要清单
│
├── config/                      # 【配置与模板目录】
│   ├── telegram-tools.cordis.yml        # 隔离容器 Agent 工具与技能插件配置
│   ├── telegram-chat-only.cordis.yml    # 纯聊天模式（无工具）配置
│   ├── dsh-prompt-custom-slot.json      # 容器侧提示词占位槽位（映射到容器 /app/config/）
│   ├── skill-disclosure-corpus.json     # 防技能泄露匹配语料库
│   ├── upstreams.example.json           # 多上游 OpenAI 兼容网关配置模板
│   ├── bot-hot-config.example.json      # 热配置模板（模型白名单、回退链、功能开关、媒体单价、公告）
│   ├── okpay.example.json               # OKPay 支付商户配置模板
│   └── topup-menu-overrides.example.json# 充值菜单按钮/链接热覆盖模板
│
├── container-overlay/           # 【容器覆写层】构建沙箱镜像时覆写进容器 /app 的全部代码与配置
│   └── app/
│       ├── config/telegram-tools.cordis.yml  # 容器实际加载的 Cordis 配置（挂载全部技能与插件）
│       └── src/                              # 容器专属插件与安全护栏（22 个文件，含从线上镜像补齐的 14 个模块）
│           ├── telegram-workspace-jail.js    # 工作区路径越狱拦截（限制访问 /user/workspace）
│           ├── telegram-artex-tools.js       # 扩展技能工具注册入口
│           ├── artex-tool-core.js / artex-policy.js # 扩展技能执行核心与策略
│           ├── telegram-ondemand-tools.js    # 按需工具懒加载器（大幅减少上下文膨胀）
│           ├── telegram-smart-agent.js       # 智能任务规划与子代理并发编排
│           ├── telegram-memory-tools.js      # 模型可调用的长期记忆读写工具
│           ├── skill-execution-guard.js      # 技能执行阶段门禁
│           ├── remote-file-tools.js / remote-ghidra.js # 远端文件与分析卸载工具
│           ├── dsh-input-bounded-compaction.mjs / input-bounded-compaction-core.mjs # 有界输入压缩器
│           ├── prompt-continuity-compaction.mjs # 上下文压缩后保持自定义提示词连续性
│           ├── attachment-recovery.js        # 附件异常恢复
│           ├── runtime-model-capacity.js     # 容器侧模型上下文容量表
│           ├── sdk-profile-guard.mjs         # SDK 运行配置防篡改护栏
│           ├── playwright-mcp-catalog.json   # 浏览器自动化工具目录
│           ├── dsh-custom-prompt-policy.js   # 容器侧自定义提示词策略
│           ├── self-target-guard.js / self-target-hosts.json # 容器防自探测/SSRF 名单
│           └── target-guard-runtime.js / target-public-icp.js # 目标地址校验与公网备案辅助
│
├── deployment/                  # 【Linux 生产隔离基础设施脚本】
│   ├── runtime-broker.py        # 核心！宿主机 root 容器隔离调度守护进程（监听 Unix Socket 启停用户容器）
│   ├── tools-network.py         # 创建隔离 Docker 网络与 iptables 防宿主机/内网探测规则
│   ├── Dockerfile.tools         # 构建沙箱基础镜像
│   ├── Dockerfile.refresh       # 叠层增量刷新镜像脚本
│   ├── install-tools-services.py# 自动安装 systemd 隔离服务脚本
│   ├── activate-tools.py / set-bot-task-capacity.py # 切流与动态并发调优脚本
│   ├── python-worker-sitecustomize.py # 容器内 Python 多进程池内存限额补丁
│   ├── TOOLS.md                 # 容器安全隔离架构文档
│   └── probe-*.py/.mjs, smoke-tools.mjs, verify-*.mjs, debug-tools.mjs, test-runtime-broker.py # 探活、冒烟与验收脚本
│
└── src/                         # 【宿主机 Bot 主业务源码目录】（全部模块详述见下文）
```

---

## 二、全链路请求、提示词注入与计费流程

```text
[1] Telegram 消息进入 src/bot.js
     ├─ rmb-input-shield.js        # 拦截卡密明文防止进入聊天历史
     ├─ membership-gate.js         # 群成员强校验（带持久化缓存，毫秒放行）
     ├─ human-verification-gate.js # 新用户人机算术题验证
     ├─ user-access.js             # 黑名单 / 临时封禁 / 白名单门禁
     └─ update-dispatcher.js       # 同用户串行、多用户并发分发

[2] 普通 AI 对话执行（turn-runner.js + token-billing.js）
     ├─ isolated-runtime.js ──▶ Unix Socket ──▶ deployment/runtime-broker.py ──▶ 唤醒用户独立 Docker 容器
     ├─ 容器内加载技能（telegram-skill-autoload.js + skills/）与提示词占位槽位（dsh-prompt-custom.js）
     ├─ 容器向宿主机 src/model-relay.js (:24081) 发起 OpenAI 格式推理请求
     │    ├─ dsh-custom-prompt-host.js # 宿主机实时把占位槽位替换成真实提示词 + 长对话 64KB/4轮滚动重注
     │    ├─ upstream-control.js       # 路由至当前激活上游（支持 429/5xx 自动切换回退模型）
     │    ├─ telegram-stream-display.js# 思考过程与正文节流流式上屏
     │    └─ token-ledger.js           # 按真实 prompt/cached/completion usage 原子扣费入 SQLite
     └─ output-guard-pool.js           # 多线程输出脱敏（屏蔽任何 API Key / Token / 受保护片段回显）
```

---

## 三、`src/` 全部核心模块职责清单（按 9 大子系统分类）

### 1. 主入口、配置与请求调度
| 文件 | 职责 |
|---|---|
| `src/bot.js` | **总入口**：串联环境变量、账本、用户注册表、多上游、模型中继、提示词宿主、技能防护、隔离运行时、支付模块、全部路由与优雅关机 |
| `src/core.js` | 公共基础工具（URL 校验、DNS 缓存安装、错误码集合） |
| `src/hot-config.js` | 秒级热更新配置加载器（`bot-hot-config.json`：模型白名单、回退链、功能开关、媒体单价、公告条） |
| `src/update-dispatcher.js` / `src/background-queue.js` | 用户级串行队列与全局并发背压限流 |
| `src/telegram-api-config.js` / `src/telegram-bot-identity.js` / `src/telegram-dns-cache.js` / `src/telegram-chat-flood.js` | Telegram API 连接配置（支持本地 Bot API）、身份校验、DNS 缓存与 429 冷却感知 |
| `src/startup-errors.js` / `src/error-metadata.js` | 启动报错美化与脱敏错误元数据提取 |

### 2. 自定义提示词插件与技能调度系统（完整保留）
| 文件 | 职责 |
|---|---|
| `src/dsh-custom-prompt-host.js` | **宿主机提示词核心引擎**：读取 `DSH_CUSTOM_PROMPT_CONFIG`，执行占位槽位替换、上下文压缩保留、64KB/4-turn 滚动强化重注与上下文容量预留 |
| `src/dsh-prompt-custom.js` | 容器侧 Cordis 插件：读取 `/app/config/dsh-prompt-custom-slot.json` 注册替换槽位 |
| `src/dsh-custom-prompt-owner.js` | 防止桌面端遗留同名插件重复注册，确保唯一托管源 |
| `src/dsh-custom-prompt-policy.js` | 自定义提示词行为策略（响应语言、任务进度与持久化规则） |
| `src/confidentiality-rule-fingerprints.js` | 保密与防套取规则片段指纹 |
| `src/telegram-skill-autoload.js` | 容器内技能自动加载 Cordis 插件入口 |
| `src/route-policy.js` | 根据用户原始任务文本匹配目标技能路由 |
| `src/stage-policy.js` / `src/stage-load-core.js` / `src/module-catalog.js` / `src/skill-module-index.json` | 技能分阶段按需加载调度器与模块目录索引 |
| `src/skill-phase-policy.js` / `src/skill-phase-guard.js` / `src/skill-execution-guard.js` | 技能执行阶段校验与门禁 |
| `src/skill-disclosure-guard.js` / `src/skill-disclosure-intent.js` / `src/skill-disclosure-policy.js` | 技能文件与提示词防套取、防附件夹带泄露守护系统 |
| `src/telegram-security-tools.js` / `src/security-tool-core.js` / `src/telegram-rea-budget.js` / `src/ghidra-task-policy.js` / `src/ghidra-policy.json` | 专业分析/逆向/安全工具执行预算与安全策略 |

### 3. 模型中继、多上游切换与流式上屏
| 文件 | 职责 |
|---|---|
| `src/model-relay.js` | **宿主机可信模型中继**：作用域隔离 Key、转发上游、真实 usage 采集与中断估算结算、429/5xx 轮内重试与自动降级 |
| `src/relay-authorization.js` / `src/relay-frame-writer.js` / `src/relay-json-client.js` / `src/relay-json-worker.js` | 中继鉴权、SSE 写出及多线程 JSON 编解码 Worker |
| `src/upstream-configuration.js` / `src/upstream-control.js` / `src/upstream-order.js` / `src/admin-test-upstream.js` | 上游加载（默认读取 `.env`，支持多上游配置）、全局热切换、节点排序与管理员测试上游 |
| `src/model-catalog.js` / `src/model-aliases.js` / `src/model-capacity.js` / `src/official-model-contexts.js` / `src/model-policy.js` | 模型目录拉取、别名映射、上下文容量表与下线模型迁移 |
| `src/model-preferences.js` / `src/model-selection-routes.js` / `src/adaptive-effort.js` / `src/model-retry-after.js` | 用户模型/思考强度偏好持久化（含热缓存）与菜单路由 |
| `src/model-status-monitor.js` / `src/model-status-card.js` | 定时模型探活与高清模型状态卡片 PNG 渲染 |
| `src/telegram-stream-bridge.js` / `src/telegram-stream-display.js` / `src/sse-delta-coalescer.js` / `src/telegram-preview-budget.js` / `src/output-continuation.js` | 思考与正文流式桥接、防刷屏编辑节流、长文分段与自动续写 |
| `src/telegram-format.js` / `src/grapheme-tail.js` | Markdown 转 Telegram 安全 HTML 及字素边界截断 |

### 4. Token 账本、计费与 SQLite 高并发存储
| 文件 | 职责 |
|---|---|
| `src/token-ledger.js` | **核心财务账本**：`chargedTokens()` 倍率计费、余额增减、每日签到、邀请奖励、卡密签发/核销、USDT/OKPay 订单状态机 |
| `src/token-billing.js` / `src/turn-usage.js` | 对话轮次可信计费绑定，防止容器侧伪造用量或重复扣费 |
| `src/ledger-sqlite-store.js` / `src/ledger-worker-writer.js` / `src/ledger-persistence-worker.js` / `src/token-ledger-worker*.js` / `src/ledger-json-writer.js` / `src/ledger-storage-admin.js` | SQLite WAL 节点存储 + 独立持久化 Worker 线程（保障高并发写盘不阻塞主进程） |

### 5. 支付充值、裂变奖励与反作弊风控
| 文件 | 职责 |
|---|---|
| `src/usdt-config.js` / `src/tron-usdt-reader.js` / `src/usdt-topup.js` / `src/usdt-topup-routes.js` | TRON TRC20 USDT 自动核销（公链多节点轮询 + 唯一金额尾数防撞） |
| `src/okpay-client.js` / `src/okpay-topup.js` / `src/okpay-topup-routes.js` | OKPay 支付签名、下单与回调核销 |
| `src/rmb-topup-config.js` / `src/rmb-code-format.js` / `src/rmb-redemption-routes.js` / `src/rmb-input-shield.js` | 人民币卡密档位表、格式校验、兑换路由与卡密明文拦截护盾 |
| `src/rewards-panel.js` / `src/daily-claim-display.js` / `src/referral-rewards.js` / `src/referral-milestone-policy.js` | 签到页、邀请绑定与阶梯里程碑奖励 |
| `src/invite-unlimited-promo.js` / `src/unlimited-code-promo.js` | 邀请满额限时无限额度 & 无限兑换码活动 |
| `src/referral-abuse-*.js` (`policy/index/store/worker/monitor/service`) | 刷邀请风控引擎（识别高比例未活跃小号批量刷邀并暂停待审） |

### 6. 用户体系、门禁、人机验证与管理后台
| 文件 | 职责 |
|---|---|
| `src/user-registry.js` / `src/user-registry-worker-*.js` / `src/user-registry-domain-worker.js` | 用户注册表、最后活跃时间与封禁状态（SQLite 持久化） |
| `src/user-access.js` / `src/timed-ban-store.js` | 准入控制与定时封禁存储 |
| `src/membership-gate.js` | 强制进群校验引擎（含持久化成员证明热缓存、退群实时吊销、SWR 刷新） |
| `src/human-verification-gate.js` / `src/human-verification-store.js` | 新人加减乘算术题人机验证与已验证用户热缓存 |
| `src/admin-auth.js` / `src/admin-panel.js` / `src/admin-routes.js` / `src/broadcast-service.js` | 管理员面板、查/调余额、封禁、切换上游与限速全员广播 |

### 7. 面板交互、16 国语言与极致响应优化
| 文件 | 职责 |
|---|---|
| `src/i18n.js` / `src/topup-i18n.js` / `src/user-language.js` | 16 国语言全量翻译包与用户语言选择 |
| `src/main-panel.js` / `src/main-panel-routes.js` / `src/user-commands.js` / `src/quick-actions.js` | 主菜单、全部斜杠命令、AI 回复底栏快捷操作按钮 |
| `src/panel-callbacks.js` / `src/panel-navigation-guard.js` / `src/panel-edit-proof.js` / `src/panel-operations.js` / `src/panel-refresh-coalescer.js` | 面板防连点防乱序、原地编辑 400 自动恢复与刷新合并 |
| `src/telegram-panel-timing.js` / `src/telegram-panel-ingress-timing.js` / `src/telegram-performance-diagnostics.js` / `src/callback-receipts.js` / `src/message-receipt.js` | 全链路面板耗时监控与回调/消息幂等回执 |

### 8. 容器运行时、多会话、记忆、附件与多模态
| 文件 | 职责 |
|---|---|
| `src/isolated-runtime.js` / `src/isolated-dsh-launcher.js` / `src/broker-harness-client.js` / `src/broker-client-hot-adapter.js` | 宿主机与 `runtime-broker.py` 通信及容器内 Agent JSON-RPC 桥接 |
| `src/runtime-lifecycle.js` / `src/runtime-turns.js` / `src/idle-runtime-pressure.cjs` | 空闲容器自动休眠回收与内存压力治理 |
| `src/turn-runner.js` / `src/harness-turn.js` / `src/turn-deadline.js` / `src/longform-runner.js` / `src/longform-progress.js` / `src/goal-wait.js` / `src/tool-progress.js` | 对话轮次执行、超时控制与长任务进度推送 |
| `src/task-control-routes.js` / `src/task-persistence-policy.js` / `src/task-priority.js` / `src/stop-directive.js` | “停止任务”按钮、中断指令与任务持久化策略 |
| `src/conversation-history.js` / `src/conversation-autostart.js` / `src/conversation-reset*.js` / `src/reset-*.js` | `/clear` 清空对话与工作区原子重置 |
| `src/user-profile-ext.js` / `src/conversation-memory.js` / `src/telegram-memory-tools.js` / `src/user-scheduler.js` | 多会话槽位、人设模式、跨会话长期记忆与用户定时提醒任务 |
| `src/workspace-files.js` / `src/export-doc.js` / `src/public-share.js` | 工作区文件浏览下载与回复导出排版文档 |
| `src/media-commands.js` / `src/voice-stt.js` / `src/telegram-image-input.js` / `src/telegram-download.js` | AI 绘画 `/draw`、文字转语音 `/speak`、语音识别 STT 与图片压缩 |
| `src/telegram-artifacts.js` / `src/artifact-outbox.js` / `src/telegram-artifact-tools.js` / `src/file-worker-*.js` / `src/file-memory-budget.js` / `src/scoped-file-tools.js` / `src/remote-file-tools.js` | 容器产物回传网关、上传并发限流与大文件内存预算 |
| `src/telegram-public-web-search.js` / `src/telegram-playwright-browser.js` / `src/telegram-smart-agent.js` | 公网网页搜索、Playwright 无头浏览器与智能子代理编排 |

### 9. 输出防泄露与网络目标护栏
| 文件 | 职责 |
|---|---|
| `src/sensitive-output.js` / `src/output-guard-config.js` / `src/output-guard-pool.js` / `src/output-guard-worker.js` | 多线程输出实时脱敏池（自动拦截 Bot Token、API Key、受保护提示词与技能片段回显） |
| `src/telegram-output-guard.js` | 挂钩 Telegraf 发消息接口，对所有发出文本统一做脱敏兜底 |
| `src/self-target-guard.js` / `src/self-target-hosts.json` | 拦截容器向宿主机 IP、内网段与云元数据发起 SSRF 探测 |
| `src/target-*.js` / `src/telegram-target-guard.js` / `src/download-browser.js` / `src/123pan-download.js` / `src/icp-browser.js` | URL 解析、目标合规与地区校验及安全下载辅助 |

---

## 四、常见二开修改速查表

| 需求 | 修改位置 |
|---|---|
| 调整 Token 扣费倍率、每日签到与邀请额度 | `src/token-ledger.js`（第 15–73 行 `DAILY_TOKENS` / `INVITE_TOKENS` / `chargedTokens`） |
| 修改或替换自定义系统提示词 | 编辑 `prompt-data/prompt-custom.json` 中的 `text` 字段（并保持 `DSH_CUSTOM_PROMPT_CONFIG` 指向该文件） |
| 新增或增删技能（Skills） | 在 `skills/deepseeknb-skills/` 或 `skills/artex-skills/` 中增删技能目录并重新构建沙箱镜像 |
| 调整 USDT / 人民币充值档位 | `src/usdt-config.js`（`USDT_TIERS`）、`src/rmb-topup-config.js`（`RMB_TIERS`） |
| 调整画图/TTS/STT 单价或开放模型列表 | `TELEGRAM_DATA_DIR/bot-hot-config.json`（改完 1 秒热生效，无需重启） |
| 修改客服/群组/发卡网/收款钱包/Bot 用户名 | `.env` 对应环境变量（无需改代码） |
| 修改 16 国语言面板文案 | `src/i18n.js`、`src/topup-i18n.js` |
