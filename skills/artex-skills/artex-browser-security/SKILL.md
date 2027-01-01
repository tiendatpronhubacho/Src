---
name: artex-browser-security
description: "审阅 DOM Clobbering、postMessage、Service Worker、CSS 数据边界及前端 source-to-sink；用于前端代码、浏览器记录和隔离页面。Review browser-side security boundaries, including DOM and worker evidence found mid-task."
---

# 浏览器侧边界评估

## 输入和范围

输入是已有前端代码、HTML、CSP、浏览器控制台/网络记录、HAR，或隔离测试页面。记录真实 origin、iframe 层级、浏览器版本、页面加载阶段和测试身份。只在隔离页面或授权测试账号中使用无害标记，不读取用户凭据或向外部收集端发送内容。

## 分析顺序

1. 建立输入到使用点的数据流：URL、DOM 属性、消息、存储或服务端数据怎样经过解析、校验、净化，最后到 HTML、脚本、导航、样式或网络操作。出现危险 API 名不等于存在可控数据路径。
2. DOM Clobbering：检查依赖元素 `id/name` 的命名访问、隐式全局变量、表单属性访问和不可信 DOM 结构。核对产生的对象类型是否被安全转换，以及是否实际影响敏感使用点；属性名称碰撞本身只算线索。
3. postMessage：检查接收端 origin 的精确比较、预期 source 窗口、消息 schema、动作权限；发送端检查 targetOrigin 与目标窗口。跨源消息或通配 targetOrigin 不单独构成数据泄露，需确定真实数据和可达接收方。
4. Service Worker：核对 script URL、来源、响应类型、安全上下文、scope、Service-Worker-Allowed、注册路径、生命周期及当前页面 controller。正常站点 worker 和成功注册都不等于越权；关注不可信输入能否改变控制范围或合成请求/响应。
5. CSS：区分用户可控样式、选择器能观察的数据位置、资源加载通道与 CSP。颜色变化或 URL 出现在样式文本不足以证明数据传递；用本地合成标记与本地记录确认浏览器是否产生预期请求。
6. 前端模板与 HTML 使用点：区分文本转义、HTML 净化、模板编译和框架属性绑定，记录库版本及调用位置。不根据模板表达式样式或算术回显直接推断任意脚本执行。

## 受控验证与判定

- 保留一份未经修改的干净页面/浏览器上下文作负对照；验证只在单独测试上下文进行。
- 用无害独特标记验证数据流，保存输入、DOM/消息事件、调用栈及可观察结果。证明注入需到达相关使用点，证明越权需越过明确的 origin/对象/动作权限边界。
- postMessage 对比预期来源与非预期的隔离测试来源，不向真实用户窗口发送消息。
- Worker 测试须确认实际 controller 和 scope；结束后注销本次测试注册、清理本次缓存并复核恢复。不得在共享生产 origin 上留存 worker。
- 本地浏览器事件与本地网络日志可以提供证据；无需强制外部 OOB 服务。没有外部回连不能单独排除全部 DOM 问题。

结论区分可疑数据流、已确认代码缺陷和受控环境重现；只发生在手工 DevTools 修改自身页面的效果，不能当作他人可触发漏洞。

## 工具和中途调用

先使用 `artex_capabilities`，有浏览器工具时按需加载 `artex-playwright-cli`；没有时继续静态分析并列明缺少的运行证据。库版本线索可用 `artex_search` 与 `artex_record`，遵循实时 schema。

中途出现 DOM、postMessage、CSS 或 worker 线索时可加载本技能。若线索转到 Next.js、API 或代码审计，通过原生 `skill` 选择已注册专项；仅真实返回正文才报告已调用。不配置额外代理或外部收集服务。

## 来源

参考 `uphiago/recon-skills` 提交 `fd7e2e8105e8c83c5a3820bfd67082a754a69ac0` 的 `redteam/hunt-dom/SKILL.md`；改为本地无害标记与真实浏览器证据，删除真实令牌提取和“所有情况必须外部回连”的要求。Worker 条件参考 `https://developer.mozilla.org/en-US/docs/Web/API/ServiceWorkerContainer/register`。
