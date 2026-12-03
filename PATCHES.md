# 9Router minimal maintenance fork

Upstream: decolua/9router. Fork: Yangkuan716/9router, maintenance branch.
Baseline: v0.5.123 / 5ae63d22847e07042e235b40e1d926b65e509013.
2026-12-02: npm latest is 0.5.123 (npm gitHead 6b8b7ceb9f8809b6df73a4c3bf4d6c98295cd734 differs from the tag).

## 核心维护原则

**官方 9Router + Antigravity 必要修复 + OpenAI 协议兼容修复 + Codex 额度重置修复。**

本分支不是独立产品，只承担上述三个真实使用场景中上游尚未解决的必要差异。优先使用官方实现和已有配置；不自行维护其他供应商、通用调度、进程管理、完整模型目录、计费或诊断平台。风险大于收益时停止精简。官方提供等价且可靠的修复后，直接退休相应补丁，不维护永久兼容层。

| 需求 | 保留边界 | 上游参考 / 退休依据 |
| --- | --- | --- |
| Codex 额度重置 | FEFO 选择有效卡，确认账户与卡 ID，同一兑换复用幂等 ID；持久化未决操作，核实同一卡的结果；使用准确的额度时间，仅在可信账号、额度池与锁版本核对后恢复。 | [#4305](https://github.com/decolua/9router/pull/4305), [#4935](https://github.com/decolua/9router/pull/4935), [#5924](https://github.com/decolua/9router/pull/5924)。以原卡兑换、并发、401、未知结果、额度池隔离与外部重置回归为准。 |
| OpenAI | 复用 OpenAI Compatible / Responses 节点；规范端点 URL、保留 reasoning 与工具、严格错误处理；官方 OpenAI 与 Antigravity 复用账户级动态目录；保留有效类别、别名与静态离线回退，不另建模型目录。原生 OpenAI 优先按客户端协议使用官方 Responses 或 Chat，只有流式 Chat 请求注入 stream_options.include_usage。未知能力不作为删除原生请求内容的依据。 | [#5669](https://github.com/decolua/9router/pull/5669)。通过严格兼容节点 URL、参数和响应测试后退休。 |
| Antigravity | 复用原有认证、额度及执行器；优先使用实时上游模型 ID，仅保留有证据的档位别名；模型级额度按上游有效字段解析，不将未知额度当作零，不扩大共享额度池推断；统一流式与非流式用量计算。Responses namespace/custom tool 在已有翻译链中保真，补齐 Gemini 非流式返回及持久工具签名恢复。工具 Schema 仅在 Schema 节点移除 Gemini 不支持的注解（encrypted、cache_control、strict、$id、example），保留同名实际参数及其 required 约束。 | [#5799](https://github.com/decolua/9router/pull/5799), [#5863](https://github.com/decolua/9router/pull/5863), [#5894](https://github.com/decolua/9router/pull/5894), [#4298](https://github.com/decolua/9router/pull/4298), [#4169](https://github.com/decolua/9router/issues/4169), [#5378](https://github.com/decolua/9router/pull/5378)。不引入通用工具管理平台；验证目标路径的工具名、类型、参数和多轮关联后退休。 |

Codex 原生目录：通过独立 `/v1/models/codex` 适配 Codex `model_catalog_url`，复用实时账户目录、现有模型禁用及 API Key 权限过滤。Codex 官方模型保留上游原生元数据；Antigravity 仅发布具备已知能力与可路由档位的模型，使用 Direct 工具模式，不冒充 GPT。不同模型不自动视为等价；已有 Combo 仅在直接路由通过验收后独立退休，不改变通用 Combo 功能。官方提供等价目录后退休此适配。

必要辅助修复：Codex/OpenAI 路径在未知执行结果时禁止重放，明确 SSE 启动过载交给原有账户路由；参考 [#5926](https://github.com/decolua/9router/pull/5926)。参考 [#5829](https://github.com/decolua/9router/pull/5829) 在 Next.js 启动时调用已有 bootstrap。通用正常停止、CLI、托盘及后台任务管理恢复官方行为；退出前应先完成在途任务，不能声称 SIGKILL 能安全排空。

用量继续使用上游记录机制，只保留 Token/实际使用模型的 API 等价计算及必要隐私保护。未知目标模型费率不猜测；其他供应商仍使用上游价格回退。API 估算不是 Codex 订阅账单。自动请求文件诊断停用，请求详情只保存脱敏元数据（即使旧的 ENABLE_REQUEST_LOGS 打开也不生成请求文件）；手动 Translator 保持上游行为。此说明优先于上游文档中相关诊断描述。

## 使用和更新

- OpenAI 官方 Responses：原生 OpenAI Provider 按客户端协议使用官方端点；既有 OpenAI Compatible 节点继续按其显式配置运行。不将付费 API 加入订阅 Combo。Codex 原生目录接入只调整客户端目录及认证配置，保留现有角色和沙箱约束。
- 保留现有 npm CLI、端口、DATA_DIR、配置、账号和启动方式。使用官方 npm run cli:pack 打包，启动使用 --skip-update，避免直接覆盖为官方 npm 版本。
- 官方稳定版本更新时从新标签验证上述需求，已解决的补丁不再移植。未解决且仍有真实需要的才移植。候选在隔离数据库及模拟上游验证，CLI 打包和启动通过后才替换维护分支；真实生产切换独立执行。
- 不自动兑换重置卡，不使用真实凭据执行付费测试，不增加 CI 费用。

旧版七专项的自有生命周期及精细执行统计不再是现役维护范围；历史 Git 仅作回滚证据，不是新版本约束。
