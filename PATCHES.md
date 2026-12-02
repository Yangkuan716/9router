# 9Router 维护补丁

上游为 `decolua/9router`，通过 `upstream` 读取。个人 Fork 为 `Yangkuan716/9router`，通过 `origin` 发布。正式维护分支为 `maintenance`。

当前基线为 Git 标签 `v0.5.123`，提交 `5ae63d22847e07042e235b40e1d926b65e509013`。2026-12-02 核对时，npm `latest` 为 0.5.123，包元数据的 `gitHead` 为 `6b8b7ceb9f8809b6df73a4c3bf4d6c98295cd734`。GitHub 的 Latest Release 指针仍指向较旧的 `v0.5.35`，本轮以官方最高稳定标签和 npm 版本为基线依据。

## 核心维护原则

**官方 9Router + 必要的 Codex 修复 + OpenAI 协议兼容修复。**

本 Fork 是临时补丁维护分支，不是独立产品。官方负责产品演进、通用功能和其他供应商维护；本分支只保留实际使用所必需、尚未由上游可靠解决的修复，以及支撑这些修复的最小安全与正确性机制。

- 优先采用官方原生实现和既有配置；不因社区存在问题就扩大自有维护范围，不重复开发上游已有能力。
- 以最小必要上游差异为目标，优先减少自有职责和需要长期修改的文件，而不是单纯追求代码行数减少。
- 每次官方稳定版本更新，逐项核查本表。官方行为经验证已等价或更可靠时，直接恢复官方实现、退休相应自有补丁；不得为保留自有实现而维护永久兼容层。
- 仅当实际需求、可靠性和长期维护收益有证据支持时继续精简。若删除或替换的风险大于收益，保留现有实现并停止该项精简；不为减法再引入新机制。
- 不主动扩大修复或开展无关重构。必要功能与安全边界不因追求最小差异而退化。

| 编号 | 缺陷与补丁 | 上游依据及状态 | 主要回归测试与退休条件 |
| --- | --- | --- | --- |
| F01 | `f5602cde`, `30e80871`, `0dd70b8a`, `c112b143` 保留卡 ID、适用类型、状态及到期时间。人工确认绑定账户和目标卡，按同一请求 ID 兑换，先记录操作再发请求。结果不明时以原卡的上游状态对账。 缺失到期字段与明确无到期限制分开处理，未知有效期的卡不可兑换。 | [OpenAI Codex 后端客户端](https://github.com/openai/codex/blob/main/codex-rs/backend-client/src/client/rate_limit_resets.rs) 支持指定 `credit_id` 的兑换。 | `codex-reset-credits.test.js`。官方实现通过并发、重复提交、401 刷新、未知结果和禁止替换卡的回归时退休。 |
| F02 | `1ebc5bda`, `971cd034`、`a5b5702e`, `0dd70b8a`, `9607f5f2` 将账号和额度池绑定到有来源的锁。额度复核在选择互斥锁外进行，合并并行查询，限制频率，并在数据库事务内核对锁版本。可信的 Codex 恢复时间按原值保存。 已验证恢复且没有其他有效锁时恢复官方完整错误状态清理。 | [#4305](https://github.com/decolua/9router/pull/4305)、[#4935](https://github.com/decolua/9router/pull/4935)、[#5914](https://github.com/decolua/9router/issues/5914) 均开放。已审查[社区源码补丁](https://github.com/sparkling/ruflo-source-patch/commit/6e64161356aa49c6ce0eeb1f1984c665f1d04714)。 | `codex-quota-recovery.test.js`、`codex-reset-credits.test.js`。官方实现通过内外部恢复、历史锁隔离、严格快照、锁更新竞争和并行选择测试时退休。 |
| F03 | `caf44f45` 按请求协议选择 OpenAI 官方端点，Responses 用嵌套推理字段，Chat 使用原生字段。兼容节点规范化路径。增加经官方文档核实的 GPT-6.2 Sol 与 Astra API 目录。 | [#5669](https://github.com/decolua/9router/pull/5669)、[#3183](https://github.com/decolua/9router/pull/3183)、[#3154](https://github.com/decolua/9router/issues/3154) 均开放。[OpenAI 模型文档](https://developers.openai.com/api/docs/models/gpt-6.2-sol)。 | `openai-native-wire.test.js`、`thinking-budget-max-level.test.js`、`thinking-unified.test.js`。官方实现通过严格原生端点、参数保真和兼容节点 URL 回归时退休。 |
| F04 | `e7f239a8` 修复 Responses MCP namespace 在非原生转换中的展开与还原。工具别名按请求分配，保留工具调用 ID、参数和多轮关联。保留 Responses Lite 的串行限制。 | [#5883](https://github.com/decolua/9router/issues/5883)、[#5885](https://github.com/decolua/9router/pull/5885)、[#5799](https://github.com/decolua/9router/pull/5799) 均开放。 | `openai-responses-namespace-roundtrip.test.js`、`openai-wire-integration.test.js`、`codex-gpt6-lite.test.js`。官方实现通过三种返回路径、工具重名、跨轮调用和 Lite 回归时退休。 |
| F05 | `bee39f3c`, `54e8a249`、`bad9b207`、`0062d459`, `51675fb9`, `1e0d2dab` 尽早交付 SSE 启动事件。仅在 Codex、OpenAI 和 OpenAI 兼容节点路径上限制重放，只对可确认尚未执行的失败交给路由处理；其他供应商保留上游恢复行为。记录取消并将结果未知的受保护请求失败交回客户端。参数类 400 由请求承担。 SSE 首事件探测跳过纯注释及无数据帧，保留已开始执行时的防重放边界。 | [#5923](https://github.com/decolua/9router/issues/5923)、[#5926](https://github.com/decolua/9router/pull/5926) 均开放。 | `chat-replay-safety.test.js`、`combo-empty-failover.test.js`、`account-fallback-4xx.test.js`。官方实现通过首事件、启动过载、取消、未知结果和禁止重放测试时退休。 |
| F06 | `3fb42148`, `971cd034`、`d45dfa0e`, `302ddf61` 通过 Next instrumentation 启动后台服务。standalone 入口在关闭监听并等待连接结束后清理后台任务和 SQLite。 关闭 SQLite 前等待现有请求详情与用量写入完成（`db-write-drain.test.js`）。 | [#5829](https://github.com/decolua/9router/pull/5829) 开放。 | `app-lifecycle.test.js` 及 standalone API-only 冷启动和停止测试。官方实现通过构建期、API-only、重复初始化及退出回归时退休。 |
| F07 | `3ed52a10`, `446b3549`, `51675fb9`, `68d6c7bf` 更新可核实费率，在适用模型上处理长上下文费率，并按供应商 Token 语义归一化用量。明确标注未知成本和 API 等价估算。保存有限的执行状态、耗时和诊断元数据。 | [OpenAI 价格](https://developers.openai.com/api/docs/pricing)、[Sol 长上下文费率](https://developers.openai.com/api/docs/models/gpt-6.2-sol)、[Gemini Token](https://ai.google.dev/gemini-api/docs/generate-content/tokens)、[Gemini 价格](https://ai.google.dev/gemini-api/docs/pricing)。 | `usage-billing-safety.test.js`、`usage-privacy.test.js`、`cached-token-usage.test.js`。官方实现通过账单公式、未知值显示、真实及估计 Token、错误状态、执行记录及日志脱敏回归时退休。 |

## 跟随上游版本

1. 获取上游标签和稳定版本，核对 npm 版本、标签 SHA 与更新日志。从新标签创建 `upgrade/vX.Y.Z` 临时分支。
2. 逐项读取本表的上游代码和回归测试。若官方行为已等价，直接在新基线验证并记录补丁退休。仍存在缺陷时，只移植必要提交并更新测试与表中的 SHA。
3. 使用隔离数据目录和模拟上游运行定向测试、主要单元测试及 standalone 构建。遇到套件失败时，同条件复跑上游基线，区分固有失败和候选回归。
4. 验证 API-only 启动、正常停止与重启，再把升级分支集成到 `maintenance`。保留上个已验收 SHA 供比较和回滚。生产切换是独立工单。
5. Fork Actions 保持关闭。候选通过本地验证后发布到 `origin/maintenance`，仅发布已核对的提交。

`codex-reset-credits` 的 POST 使用同一连接 GET 返回的 `account` 和 `nextCredit.id`，提交体字段为 `account`、`creditId`。如果兑换结果未知，服务保留 pending 并阻止该账户的新兑换。原卡仍有效时，GET 提供 `resumableCredit`；用户重新确认原卡后提交 `resume: true`，仅复用原请求 ID、原账户及原卡。并行兑换、替换卡和自动重放均被阻止。原卡缺失或终态不明时继续核对上游；原操作未知时的 401 不会清除 pending。依据：[官方 Codex 幂等键契约](https://github.com/openai/codex/blob/cd9a09e7f655bda4044bba9a87cb81c249f8fa32/codex-rs/app-server-protocol/schema/typescript/v2/ConsumeAccountRateLimitResetCreditParams.ts)。

有可信来源的 Codex 额度锁可提前查询恢复状态，客户端重查提示最多 30 秒；持久化锁仍按上游真实到期时间处理，历史无证明的锁保持原规则。SSE 明确首帧过载由账户路由处理，不在 Codex 执行器内重复发送。正常停止等待正在执行的刷新、自动探测和超时额度查询中的凭据保存，不再由 HTTP 排空期限强制截断 OAuth 刷新。

维护范围以实际 Codex、OpenAI 官方及兼容节点需求为主：其他供应商沿用上游执行与故障恢复机制，不因社区问题自动扩大补丁范围。未知执行结果与已开始交付的受保护请求不重放。明确的 HTTP 200 JSON 错误在这些路径上按失败处理，不清除账户健康状态。额度复查优先选择最久未复查的合格账户，复用现有限频时间，不新增队列；原兑换幂等返回 `already_redeemed` 时按已完成处理。

退休精细重试计数及跨路由统计状态，保留每条执行记录、请求状态、延迟、Token 和 API 等价成本。费用使用标准 API 估算，不维护促销时间表或供应商完整账单规则；特殊费率由既有价格覆盖机制处理。

自动请求文件诊断已退休，保留上游调用接口但不生成或清理日志目录。请求详情仅保存有限元数据，沿用官方记录数量配置；读取不触发删除，历史详情内容仍被屏蔽。ENABLE_REQUEST_LOGS 仍按既有优先级控制 SQLite 请求详情。手动 Translator 工具不变。 上游多语言文档中有关自动请求文件日志的说明不适用于本维护分支。成本统计使用可核实的公开标准费率，实际供应商账单可能包含处理档位、缓存留存、工具或其他费用。Codex 订阅额度由 Codex 用量接口单独管理。
