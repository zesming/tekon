# 变更日志

## 0.53.0 — 2027-01-01（M4-G1 实现候选）

- Web 工作台增加主控台、节点状态、交付审阅三视图。任务链接可直达节点处置或代码审阅，支持选择改派目标、批注返工和人工创建 PR。
- Hub Schema v8 保存按项目及主体或聊天隔离的主控会话。可从 Web、PWA 或飞书提交目标、查进度、调整计划和回答提问。Project Schema 仍为 v14。升级前备份 Hub，旧写者不能写入升级后的库。
- 飞书不再接受蓝图确认，旧卡片和 `/approve-plan` 也只引导到 Web。普通检查点保留显式版本审批。风险扩大蓝图交由 Owner，创建 PR、跨域派发批准及调整预算要求 Owner 或绑定目标的 Passkey 强认证。
- 修复 Hub 下交付预检、材料准备的权限校验，补齐待答问题通知。验证进度见 [M4-G1 记录](docs/reviews/2027-01-01-v0.53.0-m4-g1-acceptance.md)。

## 0.52.0 — 2027-01-01（实现候选，验收待复验）

- **M4-G3 里程碑 — 事件驱动主控重规划与单调风险包络**：
  - 已确认动态 Run 支持 `orchestrator.reviseBlueprint` 运行时修订。控制面以最近一次人工确认蓝图作为风险基线，并结合持久化节点事实校验写域、执行权限、门禁和受保护节点；包络内修订自动应用并保留已通过或活跃节点，替换节点推进 attempt generation。风险扩大或无法证明安全时暂停至 `blueprint_review`，保存结构化原因，仍由人工确认。
  - Hub 进程内事件唤醒采用每 Run 单 Owner 串行决策，主体显式绑定并在每次唤醒时重新验证。瞬时故障按 Worker 准入与退出证明重试或改派；确定性故障、预算拒绝和无法证明远端退出的故障交由人工处理；运行中结算等状态按后续领域事件继续收敛。
  - Web 设置页提供自动主控主体选择与失效提示，任务详情显示自动应用来源及风险审阅原因。无需新增数据库迁移，也不增加全域事件日志或常驻主控会话。
- 修复连续删增节点时旧波次抢跑的问题。新增写节点须依赖未完成的确认点。显式本机限制、自动容灾驱动、受保护节点上下文与产物定义均纳入修订检查。
- 全本机计划中的新增和换名节点须显式保留本机限制。移除失败节点同时新增远端节点须人工审阅。旧波次的放置失败不再覆盖待审蓝图。多个节点失败时，答复后主控继续处理下一个故障。
- AGY 可写节点采用沙箱自动模式执行常规命令。只读节点显式使用审核模式并拒绝文件写入，配置要求逐次批准的可写任务继续拒绝启动。

## 0.51.0 — 2027-01-01

- **M4-G2 里程碑 — 主控命令接口与受限 `orchestrator` 主体**：
  - **独立受限 `orchestrator` 主体与默认拒绝鉴权（Hub Schema v7 / Project Schema v14）**：
    - 新增 `kind = 'orchestrator'` 专用主控主体（`tko_...` 令牌前缀、一次性明文展示、禁止 `*` 全部项目授权、单次最长 90 天、最多绑定 16 个项目）及管理接口 `orchestratorAdmin.issueToken` / `listTokens` / `revokeToken` / `listAudit` / `verifyAudit`。
    - 控制面 RPC、`/api/worker/*` 与 `/api/sessions/*` 对 `orchestrator` 实施默认拒绝，仅放行 8 条白名单 `orchestrator.*` 命令；严禁审批检查点、确认蓝图、push/创建 PR、跨信任域批准或扩权；全部越权与吊销调用写入防篡改 Hub 哈希审计链（`hub.orchestrator.denied`）。
  - **8 条受控主控命令、幂等裁决与正交人工提问（`@tekon/core` / `@tekon/web` / `@tekon/cli`）**：
    - 新增 `orchestrator.queryStatus`、`proposeBlueprint`、`reviseBlueprint`、`retryNode`、`reassignNode`、`pauseRun`、`cancelRun` 与 `askHuman`（配合 `task.answerQuestion`），统一在项目生命周期锁与单事务内校验幂等键载荷哈希（`IDEMPOTENCY_CONFLICT`）、`decision_version` / `attempt_generation` CAS 及 `orchestrator_post_commit_outbox` 跨库补偿。
    - 蓝图提议与修订落入 `blueprint_review` 人工确认并记录主体来源；`retryNode` / `reassignNode` 严格限定瞬时故障白名单（`rate-limited` / `provider-unavailable` / `network-unreachable` / `server-timeout` / `lease_expired`），拒绝一切确定性失败并计入 `maxReassignments` 预算。
    - `askHuman` 与现有暂停/审查阻塞态正交共存，支持冻结与退租未启动 Worker 租约并在人工答复或过期清理后恢复排队与预算预留复用；新增 `tekon orchestrator token|audit|answer|cmd` CLI 子命令与 Web「设置 → 远程与 IM → 访问令牌」主控令牌管理、任务主控蓝图来源徽章及待人工答复提问卡片。
  - **权威失败分类与执行边界统一加固**：
    - 统一 `claude-code`、`codex`、`agy`、`dsh-headless` 与 `acp` 适配器的权威失败分类与流式完整 stderr 扫描，保留 Codex 结构化 `error.code` 与 ACP 截断前错误分类，彻底隔离普通 stdout 展示回流并确保确定性错误（权限拒绝、未安装、认证、额度耗尽、上下文超限、超时）始终优先于瞬态 429/5xx。
    - 统一本地节点、ACP 与 DSH 启动屏障及运行态准入检查（覆盖全部非 `running` 暂停态），并在失败重放前对 worktree Git 重置加锁保护现场。
  - **实机闭环验收**：
    - 完成全仓构建、类型检查与全量回归测试（315 个测试文件，3,164+ passed）及隔离本地 Hub + 编译 CLI + 内置浏览器实机验收（`run_m4g2_live_01` / `prn_orch_7affbf3eb689` / `403 ORCHESTRATOR_RPC_FORBIDDEN` / `401 TOKEN_REVOKED` / 审计链 `valid: true` / 0 控制台错误），完整证据与已知限制归档于 [v0.51.0 M4-G2 验收归档](docs/reviews/2027-01-01-v0.51.0-m4-g2-acceptance.md)。

## 0.50.0 — 2026-12-31

- **M4-G4 里程碑 — Worker 一等执行位置（统一本机/远端调度抽象与跨库强一致性加固）**：
  - **节点执行位置声明与调度器自动派发（`@tekon/core` / `@tekon/web`）**：
    - 工作流模板节点与角色新增 `placement`（`local` / `pin` / `prefer` / `any-remote`）及 `targetOs`、`preferredLabels`、`requiresCapabilities` 约束，随任务启动快照冻结；调度器通过 `PlacementDispatcher` 与 `PlacementHubBridge` 直接将远端节点自动入队为引擎托管任务（`managed_by = 'engine'`），按 `dispatchKey` 幂等锚定并支持在 Web 工作台或 CLI（`tekon worker approve`）执行三元组跨边界审批，不再借道 `external_tasks` 外部交接。
    - 串行远端可写节点通过 `tekon-gen/<run>/<node>/g<gen>` 增量回写并原子提升交付分支 `refs/heads/tekon-delivery/<run>`；并行混合波次（远端 + 本机）按 `writeScope` 互斥并在下游 `merge: true` 节点统一 Fan-in 汇合，Run Diff 直接展示两侧交付变更并标注部分远端交付状态。
  - **跨库账务核销、协议能力演进与锁域保护（Project Schema v13 / Hub Schema v6）**：
    - 新增 `execution_token_v1` 协议能力与专用 `POST /api/worker/job/stop-status`、`POST /api/worker/job/stop-ack` 停止回执链路，支持按维度（tokens / cost）补报 `worker_usage_adjustment`、累计 Token 溢出拦截（`BUDGET_USAGE_OVERFLOW`）与分作用域轮转游标出箱结算。
    - `openTekonDatabase` 复用跨进程快照锁句柄并强化锁域唯一绑定与同步事务约束；新增 `tekon project relocate-lock` 锁域迁移、v12 遗留本机预占自动隔离恢复（`local_invocation_leases`）以及受权限保护的尝试观察快照与人工退出确认命令（`tekon worker show-attempt`、`ack-exit`、`ack-legacy`、`ack-exception`）。
    - Web 工作台新增预算熔断恢复卡片（按未知 Token / 未知费用分维度显式复选确认、支持调整 `maxParallelFanout` 与解除预算限制并带 `expectedBudgetFactVersion` 恢复运行）。
  - **独立对抗审阅与跨设备实测验收**：
    - 经 Neon × Partner 架构设计协作及 Codex `gpt-6.3-astra` 多轮独立对抗方案与代码审阅最终清零（**`APPROVE / Must Fix: 0`**）；全仓构建、类型检查与全量自动化回归通过（310/310 文件，3,119 passed）；完成内置浏览器操作本地 Hub + 远端 Linux `dbc`（`wkr_4c9ce58b-6d5`）跨设备引擎自动派发串行闭环（`run_fb4483ab-5b5`）与并行隔离分支 Fan-in 汇合 Run Diff 核验（`run_6f2e18b1-1bf` / `83d363cd7a3e9a1ca968b38c6c9bd1351d0097b0`，控制台与 HTTP >= 400 均 0 错误），完整证据与已知限制归档于 [v0.50.0 M4-G4 验收归档](docs/reviews/2026-12-31-v0.50.0-m4-g4-acceptance.md)。

## 0.49.0 — 2026-12-31

- **M4-G0 里程碑 — 补齐 M2 Worker 增量回写执行闭环与 Run 级硬熔断**：
  - **Worker→Hub 增量 Git Bundle 回写与防污染落盘（`@tekon/core` / `@tekon/web`）**：
    - Worker 执行目录迁移至 `~/.tekon/worker/work/` 并严格隔离 `GIT_DIR` 与 `GIT_WORK_TREE`，执行前后校验 `config`/`hooks`/`info`/`commondir` 完整性防篡改；云开发机兼容 root 属主且父目录不可非 root 写入的系统挂载符号链接祖先（如 `/home/<user> -> /data00/home/<user>`），强容器沙箱精确仅放行单任务隔离代码叶子目录 `tekon-wexec-.../workspace`；Hub→Worker 初始仓库快照上限独立为 128 MiB（`MAX_REPO_SNAPSHOT_BUNDLE_BYTES`），Worker→Hub 增量回写/WIP/证据上传保持 20 MiB 硬上限（`MAX_WORKER_ARTIFACT_BYTES`）。
    - 可写任务完成后回传 `sourceCommit..head` 增量 Git Bundle（协议能力 `writeback_v1`），Hub 在单仓互斥写锁与流式 pack 边界校验下验证基线一致、纯快进、提交数/对象数/展开体积/单 blob/diff 上限、节点写域合规、UTF-8 编码与全量凭据扫描，仅验证全通过后原子更新目标分支（`tekon/<runId>/<nodeId>` 或独立手动分支）并在跨库三态事务内完成落盘与审计，遇任何异常零对象污染。
  - **Run 级硬熔断与跨设备预算 Outbox 核算（Project Schema v12 / Hub Schema v5）**：
    - SQLite 幂等升级至 Project Schema v12（`run_budgets`、`run_budget_events`、`run_budget_reservations`）与 Hub Schema v5（`hub_worker_job_progress`、`hub_worker_budget_outbox` 及取消/队列超时/无进展/回写/WIP 扩展列）。
    - 统一按 token、估算费用（`USD`）、attempt 次数、改派次数与并行扇出数实施 Run 级硬上限预占与实结；覆盖本地工作流、模型容灾链、返工循环与远端 Worker 任务；触顶自动将 Run 转入 `paused`（`pause_reason = 'budget_exceeded'`）并通知人工，永不自动放宽，仅人工显式提高预算或授权后恢复。
  - **单任务取消、Run 取消下传、实时脱敏进度流与失败现场 WIP 接管**：
    - 新增 `POST /api/worker/job/progress`（`progress_v1`）、`POST /api/worker/job/wip`（`wip_v1`）与单任务取消（`worker.cancelJob` / `tekon worker cancel`）；Run 取消自动下传所有在途 Worker 任务，Worker 在续租或进度上报时立即收到中止信号；流式日志经跨块跨行状态机脱敏（完整覆盖多行 PEM 私钥块、大小写折叠与单行长度上限）。
    - 心跳按执行器上报登录态（`authenticated`/`unauthenticated`/`unknown`）并持久化运行时认证失败锁防误派；显式 `targetWorkerId` 未命中按阻断或 `queueTtlMs` 超时转人工（绝不静默替换）；新增无进展超时（`noProgressTimeoutMs`）与 `needs_worker_attention` 状态；失败现场保留于 Worker 本机 `~/.tekon/worker/failed/`（`0o700`，默认 24 小时清理），可经 Hub `tekon worker pull-wip` / `worker.pullWip` 拉回半成品为隔离工作分支供人工接管。
  - **ArtifactTransport 描述符与 CLI/Web 交互**：
    - 统一产物描述符（类型、SHA-256、大小、载体位置）并在提交与恢复全链路校验；CLI 新增 `tekon worker cancel`、`tekon worker progress`、`tekon worker pull-wip`、`tekon run budget` 及 `tekon run --max-tokens/--max-cost/--max-attempts/--max-reassignments/--max-fanout`；Web 节点管理与任务详情同步展示预算进度、跨边界审批、取消与进度日志。
  - **独立对抗审阅与跨设备真机验收**：
    - 经 Neon × Opus 架构设计协作及 Codex `gpt-6.3-astra` 多轮独立对抗代码审阅清零（最终 **`APPROVE / Must Fix: 0`**）；全仓构建、类型检查与全量回归通过；完成 macOS arm64 本地 Hub + 内置浏览器审批 + 远端 Linux x86_64 `dbc`（`dbc-traex` / `traex` ACP v1 + `DeepSeek-V4.1-Flash-1214`）真机跨设备快照拉取、ACP 写文件、增量 Git Bundle 回写落盘（`wjob_c6ead817-a28` / `12ea764f16b14ab836e11803dc695f945dd8943e`）全链路验收，完整证据归档于 [v0.49.0 M4-G0 验收归档](docs/reviews/2026-12-30-v0.49.0-m4-g0-acceptance.md)。

## 0.48.2 — 2026-12-30

- **文档勘误与 M4 双层主控协同规划（仅文档，运行行为与 0.48.1 一致）**：
  - **现行范围勘误**：说明 Worker 可写任务的代码改动不回传 Hub（`git_bundle` 产物类型仅预留）、引擎节点不会自动派发到 Worker、通信为出站轮询且没有进度上报、没有单任务取消且 Run 取消不下传到 Worker、只探测执行器命令不探测登录态、显式指定 Worker 未命中时无排队时限、没有 Run 级硬熔断、容器模式下真实 Agent 既缺出网也缺凭据且联网选项实际为不受限出网，以及宿主进程模式下拦不住同一用户读取 `gh` 登录态；设置页说明对齐 0.48.1 的 5 页签；用户手册容器沙箱段补充同一限制。
  - **ADE 产品蓝图 §9**：新增 M4「双层主控 Hub × 远端 Worker 协同」规划，包括 Agent 只提议、状态机裁决，主控命令收口与风险包络单调，Run 级硬熔断，Worker 增量 git bundle 回写与 ArtifactTransport（PR 只做最终交付），指令面单入口与 L0–L3 逃生舱，不做 Mesh 的三条边界、冷备 Hub 与分层委派，以及 G0→G4→G2→G3→G1 分期。
  - **运行时合同**：新增 §12 M2 执行网现行合同与 §13 双层主控目标合同；刷新过期的 steer 与导出口径。
  - **运行控制设计**：对齐 0.48.1 界面减法与 5 页签，新增 M4 主控界面规范，链接交互式设计稿 `docs/design/tekon-orchestrator-workbench-design.html`。

## 0.48.1 — 2026-12-30

- **Web 工作台全站界面减法与布局精简重构**：
  - **首页与待处理弹窗去冗余**：移除首屏装饰 Logo、与框内模板下拉完全重复的 4 胶囊行、厚框步骤预览与冗余宽度按钮，前置检查告警条按钮降级为次级描边，让输入区与提交按钮成为唯一主视觉焦点；「待处理」弹窗去除嵌套卡片与冗余文字按钮，改用扁平分割行与紧凑图标操作。
  - **设置页 8 页签归并为 5 页签并消除嵌套与黑话**：整合为 `工作流`、`角色`、`环境与工具`、`远程与 IM`、`节点与治理`（保留 `/settings/tools`、`/settings/tokens`、`/settings/ecosystem` 旧路由双向平滑映射）；`角色` 页重构为主从双栏布局（消除 6 卡 7 蓝按钮墙与模型下拉折行）；`工作流` 节点与全部列表改为扁平分割行并采用自适应单行/双行网格；全面移除解释性段落、`L1/L2`/`readOnlySafe`/`Ed25519`/`tools.lock.json`/`prj_xxx` 等工程黑话及重复的「外观主题」下拉，统一中文权限与项目范围标签。
  - **响应式与前端健壮性加固**：修复桌面端冗余汉堡按钮特异性覆盖（`.wb-icon-btn.wb-menu-btn`）、390px 窄屏设置页签竖排挤压、901–1120px 工作流步骤裁切与 `prefers-reduced-motion` 支持；补齐项目治理切换代次隔离（`scopeGenRef`）、工具库并发锁与错误提示及令牌变更与飞书白名单实时同步。
  - **验证与审查**：经内置浏览器全站前后对比实测（1280×860 浅/深色 + 390×844 窄屏，零控制台报错）、Codex（`gpt-6.3-astra`）3 轮独立复审归零（`5 → 2 → 0`，**`APPROVE / Must Fix: 0`**）、Playwright 10/10 与全仓 `pnpm build && pnpm typecheck && pnpm test --run` 回归通过。

## 0.48.0 — 2026-12-30

- **飞书 IM 启动命令精简、Hub 持久化配置与 Web 快捷配置 / 热切换**：
  - **Hub 持久化与 fail-closed 防护（`@tekon/core`）**：`HubSettings`（`~/.tekon/hub/hub.sqlite`）新增 `larkProfile` 与 `larkAutoStart`（默认 `false`）持久化字段，以及非持久化的 `larkProfileError` 诊断字段；`updateHubSettings` 全程运行于 SQLite `BEGIN IMMEDIATE` / `SAVEPOINT` 写事务并原子追加审计链；遇到任何损坏行（截断 JSON、`null`、数组、显式 `larkProfile: null`、非法 profile 或类型损坏的数值/布尔字段）时严格 fail-closed（`larkAutoStart: false`、绝不静默降级至宿主机默认机器人），拦截一切非修复写入（`HUB_SETTINGS_CORRUPTED`）且仅允许 Owner（`owner-local` / `owner-session`）执行显式修复（`OWNER_SESSION_REQUIRED`）；新增 `listLarkCliProfiles()` 探测本机 `lark-cli profile list` 并仅返回脱敏安全元数据；`LarkCliImAdapter` 通过双参数 `.then(cleanup, cleanup)` 追踪在途出站发送并在 `stop()` 中统一等待，确保热切换机器人时零交叠、零未处理拒绝。
  - **CLI 启动参数精简与 `tekon im config`（`@tekon/cli`）**：`tekon ui` 新增简写参数 `--lark`、`--lark <profile>`、`--lark=<profile>` 与 `--no-lark`（100% 兼容 `--im-lark` / `--im-lark-profile`，严格校验参数冲突与已知字符串选项槽位，并在配置自动连接后日常仅需运行 `tekon ui`）；新增 `tekon im config [--profile <name>] [--auto-start | --no-auto-start] [--json]` 查看与写入持久化配置；`tekon im status` 与 `tekon im send-test` 自动按 `--profile > TEKON_LARK_PROFILE > 已保存 larkProfile > 默认` 继承生效配置，遇损坏配置 fail-closed 拦截。
  - **Web「设置 → 设备与 IM」快捷配置与无重启热切换（`@tekon/web`）**：新增 `im.updateConfig`（`admin` + `ownerSessionOnly`）并扩展 `im.status` 返回配置与 Owner 专属脱敏 Profile 列表；Hub 串行队列 `runLarkOp` 统一串行化 `im.updateConfig`、`hub.updateSettings`（触及飞书字段）、`im.startLark`、`im.stopLark` 与 `im.sendTest`，运行中切换机器人时先等待旧适配器与在途出站发送完全停止再原子切换并热重启；Web「设置 → 设备与 IM」新增紧凑飞书快捷配置栏（本机 `lark-cli` Profile 下拉选择、启动 `tekon ui` 自动连接勾选、保存热生效、当前机器人徽章与损坏配置一键重置）。
  - **验证与独立审查**：经 Codex（`gpt-6.3-astra`）6 轮独立对抗复审归零（`4 → 3 → 3 → 2 → 2 → 0`，最终 **`APPROVE / Must Fix: 0`**）；完成本机真实 `lark-cli` Profile（`cli_a92ab34ba878dbcb` 默认 + `tekon` 糖糕）内置浏览器端到端验收（保存热切换、刷新持久化、零控制台报错、宽窄屏零横向溢出）与全仓 `pnpm build && pnpm typecheck && pnpm test --run` 回归。

## 0.47.2 — 2026-12-30

- **飞书独立 Profile 隔离（`lark-cli --profile`）、网关生命周期加固与真机双向实测验收**：
  - **多机器人 Profile 隔离与 CLI / Hub 透传**：新增 `assertSafeLarkProfile`、`resolveLarkProfile` 与 `assertSafeLarkTarget`，在 `probeLarkCliStatus`、`LarkCliImAdapter`（事件消费、文本/卡片发送与回复、Card 2.0 回调更新）、`tekon im status|send-test --profile <name>` 及 `tekon ui --im-lark-profile <name>` / `TEKON_LARK_PROFILE` 全链路透传 `--profile`，使 Tekon 可在独立飞书机器人应用与独立 Event Bus 上运行，零干扰宿主机原有默认 `lark-cli` 助手；发送目标按 `ou_` 自动选择 `--user-id`、其余选 `--chat-id`，统一拒绝前导 `-`、空白及控制字符（并在 Hub 侧将非法 `TEKON_LARK_PROFILE` 隔离在 IM 诊断路径，不阻塞未启用 IM 的 Hub 启动）。
  - **冷启动防竞态与严苛生命周期状态机**：
    - `LarkCliImAdapter.start()` 改为顺序启动：先启动 `im.message.receive_v1` 并等待其严格就绪后再启动 `card.action.trigger`，彻底消除 `lark-cli` 独立 Event Bus 冷启动双消费者竞态退出（`code=3`）。
    - `isLarkConsumerReadyStderrLine` 收紧为纯 ASCII 整行白名单语法（仅允许已知日志前缀、成对引号与安全元数据键，拒绝 `[event] started bus daemon`、`listening`、`ready=false`、`ready check started`、`[status=waiting] ready` 等误导日志）；stdout 仅在成功解析有效非错误事件后作为就绪证明，启动期事件进入有界缓冲（上限 128），启动失败即刻丢弃且零延迟业务副作用。
    - 同时监听子进程 `exit` 与 `close`（防继承 stdio 延迟掩盖崩溃）、按 `startGeneration` 严格隔离启动任务与在途处理器集合，`stop()` 同步将自身 teardown 注册入 `pendingTeardowns` 以确保并发 `stop()` 与崩溃后关闭均完整等待历史代处理器结束且绝不污染新一代 `lastError`。
  - **认证探活精准诊断与安全降级**：`probeLarkCliStatus` 默认调用 `auth status --json --verify` 解析 `appId`、`appName` 与 camelCase `identities.bot.openId`，仅依据进程启动 `err.code === 'ENOENT'` 判定未安装；仅在无结构化失败响应、无认证/凭证/其他旗标错误且确为精确 `--verify` 不支持或严格传输/DNS 离线错误时才降级为本地 `auth status --json`；同步修正手册 §13.9 飞书命令参数示例。
  - **真实飞书机器人联调与独立审阅归档**：在隔离 `lark-cli` Profile `tekon`（飞书应用「糖糕」`cli_aa43610b9cb81cc1`、独立 Event Bus）上完成真机端到端双向闭环（未绑定拦截 `hub.im.unauthorized` → 活体绑定 → `/list` → `/run 飞书双向联调测试` 创建 `run_06d24e17-ac9` 并推送 Card 2.0 交互卡片 → 飞书客户端点击「确认执行计划」按钮触发 `card.action.trigger` 与 `hub.im.blueprint_confirmed` 驱动任务进入执行，全程 `lastError: null` 且默认助手零受影响）；经 Codex (`gpt-6.3-astra`) 7 轮独立对抗复审清零至 **`APPROVE / Must Fix: 0`**，完整证据归档于 [v0.47.2 真实飞书机器人隔离联调验收归档](docs/reviews/2026-12-30-v0.47.2-lark-live-acceptance.md)。

## 0.47.1 — 2026-12-30

- **真实跨 OS 物理机、双容器运行时（Apple `container` 1.8.0 + Linux Docker 29.7.2）与双 ACP 服务端（`agy acp` + `traex acp`）实测补强**：
  - **Apple `container` 1.8.0 强沙箱兼容与非 root `RLIMIT_NPROC` 落地（macOS arm64）**：`detectContainerRuntimes` / `detectContainerRuntimesAsync` 与 Worker 能力探测共用 `parseContainerProbeOutput('container', ...)`，改用 `container system status` 并严格要求显式 `status running`（彻底消除未启动时退出码 0 / 空输出 / 未知输出的误报）；`buildHardenedContainerArgs` 为 Apple `container` 适配 `--network=default`（受限网络）、正整数 `--cpus`、`--ulimit nproc` 替换 `--pids-limit`、移除不兼容的 `--security-opt`，并强制通过 `parseSafeUidGid` 数值校验的非 root `--user`（默认 `65534:65534`，拒绝 `0:0`/`00:0` 及越界值），使 Linux 访客内核 `RLIMIT_NPROC` 真正生效（本机实测 `0700` 工作目录 RO/RW 与 `nproc=32` 进程上限截断通过）。
  - **Linux Docker / Podman 用户命名空间精确映射**：`detectContainerRuntimes` 通过 `{{.ServerVersion}}|{{json .SecurityOptions}}` 与 `{{.Version.Version}}|{{.Host.Security.Rootless}}` 严格解析 4 态 `userNamespaceMode`（`direct` / `rootless` / `userns-remap` / `unknown`），按首个 `|` 完整切分拒绝尾部垃圾误判；仅在确认为 `direct` 未重映射 rootful Docker/Podman 时自动注入宿主 `--user uid:gid`（修复 `--cap-drop=ALL` 下 `0700` 宿主工作目录权限报错且不遗留 root 文件），Rootless Podman 改用 `--userns=keep-id`，Rootless / `userns-remap` / `unknown` Docker 绝不盲注。
  - **ACP v1 协议规范兼容与安全加固**：
    - `assertSafeAcpCommand` 拒绝相对路径，`resolveTrustedAcpExecutable` 通过 `realpathSync` + `dev:ino` 祖先目录比对（免疫 macOS APFS / Windows 大小写绕过与指向工作树的软链）+ POSIX `X_OK` 普通文件校验，并在裸命令 PATH 解析中默认排除 `process.cwd()` 与工作树；`probeAcpAgent` / `probeAcpAgentSync` / `AcpStdioClient` 全链路共享。
    - `session/resume` 严格仅按 ACP v1 `sessionCapabilities.resume` 声明触发（移除 `loadSession` 隐式授权），支持规范允许的空对象 `{}` 响应（适配 Linux `dbc` 上的 `traex acp serve` `0.225.0`），并拒绝缺失/`null`/非对象结果及不一致的 `sessionId`（`ACP_SESSION_MISMATCH`）。
    - 新增共享防崩溃 `classifyJsonRpcFrame` + `parseStrictJsonRpcResult`（统一同步/异步非法帧 fail-closed 策略、`jsonrpc === "2.0"`、`result`/`error` 互斥与恶意对象防护）、`AcpStdioClient` stdio 管道 `EPIPE` 防崩溃监听、`session/request_permission` 重复 `optionId` 冲突即取消、以及 `probeAcpAgentSync` 的 `SIGKILL` 硬超时边界；支持用户级 `~/.tekon/agents.yaml` 配置 `defaultAcpAgent` 且保留自定义空 `args: []`。
  - **Worker 能力探测一致性与 CLI 软链入口修复**：`probeLocalWorkerCapabilities` 在 `sandboxMode: 'container'` 下不再误报 `acp`，在非容器模式下通过 `probeAcpAgentSync` 完成有界 ACP v1 握手校验，`enrollWorkerWithHub` / `TekonWorkerDaemon` / `createProductionWorkerExecutor` 全链路统一传递 `userHome`；修复 `packages/cli/src/index.ts` 通过 `realpathSync` 校验主入口，解决 Linux 软链 `/home`（如 `dbc`）及全局软链安装下静默退出无输出问题。
  - **独立审阅与双机实测归档**：经 Codex (`gpt-6.3-astra`) 多轮对抗复审收敛至 **`APPROVE / Must Fix: 0`**；全仓 `pnpm typecheck` 3/3 + `pnpm test --run` **301/301（3,060 passed / 1 skipped）**；完成本机 macOS arm64 Apple `container` 1.8.0 + `agy acp --stdio` 1.6.5 与远端 Linux x86_64 `dbc` Docker 29.7.2 + `traex acp serve` 0.225.0 跨物理机 HTTPS TLS + Git Bundle 端到端实测，详见 [v0.47.1 真实跨 OS 与双容器/双 ACP 验收归档](docs/reviews/2026-12-30-v0.47.1-real-host-cross-os-acceptance.md)。

## 0.47.0 — 2026-12-30

- **ADE M3 收官里程碑 — 开放 Agent 生态（ACP）、强容器沙箱、多用户团队 RBAC、项目记忆、Eval 模型推荐、脱敏导出与可恢复留存清理（并关闭 Issue #50）**：
  - **开放 Agent 生态（ACP JSON-RPC 2.0）与实时流式 Mid-Turn Steer（#14）**：新增通用 ACP NDJSON stdio 适配器（`acp-adapter.ts`）并注册内置 `acp` 驱动，实测本机 `agy acp --stdio`（Antigravity ACP Server `1.6.5`）握手通过；`probeAcpAgent` 与执行路径共享 `validateAcpInitResponse()` 严格校验 `protocolVersion === 1`，强制校验真实 `sessionId` 与 `stopReason`（`cancelled`/`refusal`/`max_tokens` 绝不按成功放行），只读节点以 `-32001 READ_ONLY_SANDBOX_DENIED` 拒绝服务端写操作回调，自定义 ACP 声明仅从用户级 `~/.tekon/agents.yaml` 加载；新增 `ActiveTurnSteerHub`（`turn-steer.ts`），仅在协商 `steer: true` 并获 `session/steer` 显式 ACK 时实时投递；`task.steer` 支持可选 `nodeId`，并行多节点缺省 `nodeId` 返回 `STEER_NODE_REQUIRED`，定向注入禁止静默扩大为全局队列，且在 `buildNodeContextPackage` 与 `compactContext` 中严格隔离节点专属约束。
  - **强容器沙箱隔离（Docker / Podman / Apple `container`）**：新增 `container-sandbox.ts` 与 `createProductionWorkerExecutor` 独立容器执行分支（`--rm`、`--init`、`--network=none`、`--read-only`、`noexec,nosuid` `/tmp`、`--cap-drop=ALL`、`--security-opt=no-new-privileges:true`、阻断敏感目录/软链挂载及 `TEKON_*`/`AWS_*`/`OPENAI_*` 等高敏宿主环境变量），与 `readOnly: true` 严格正交（`:ro` 挂载并通过 stdin 传入 Prompt）；宿主机未安装容器运行时按 fail-closed 拒跑绝不降级至宿主机进程；HTTP 预检采用非阻塞缓存异步探测（`detectContainerRuntimesAsync`）。
  - **Hub Schema v4 多用户团队 RBAC**：`hub.sqlite` 幂等升级至 Schema v4（新增 `hub_users`、`hub_project_memberships` 及 `user_id` 关联列）；新增 5 角色模型（`owner`/`admin`/`maintainer`/`operator`/`viewer`）与项目级覆盖，严格防提权与最后活跃 Owner 保护；多项目令牌自动取各项目最小角色；禁用用户原子吊销其全部关联 Principal/Worker 并切断活跃 SSE，并在 `verifyPrincipalToken` / `isPrincipalActive` 实时复核用户状态。
  - **Project Schema v11 跨任务项目记忆与 Eval 模型推荐**：`tekon.sqlite` 幂等升级至 Schema v11（新增 `project_memory_entries`、`retention_purges`、`retention_locks`）；跨任务项目记忆（`project-memory.ts`）写入前强制凭据扫描拦截敏感信息，节点执行前**先冻结注入记忆再落盘 Prompt/Manifest 证据**并一致复用至重试与模型容灾；`recommendModelsGroupedByRole` 采用全量无截断聚合 + 拉普拉斯平滑与实时熔断降权，先统计总样本数再按角色独立截取 Top-K。
  - **脱敏只读 Run 证据包导出与 3 态可恢复生命周期留存清理（#18 / #33）**：`run-export.ts` 在单事务一致快照内解析生产 `ArtifactStore` 相对路径、校验原始 64 位 SHA-256 后执行二次脱敏与大小写无关防碰撞命名，生成 `manifest.json` 支持离线防篡改校验；`retention-policy.ts` 默认 Dry-Run，硬保护活跃任务、未释放/人工改动 worktree 与待处理交接，`--apply` 经 SQLite `retention_locks` 零竞态 `IMMEDIATE` 锁、`lstatSync` 严格 `ENOENT`（含根目录悬空软链拦截）与 3 态隔离协议（`quarantined -> purged_pending_rm -> purged`）安全回收产物目录并永久保留 `audit_events` 哈希链。
  - **Web、CLI 与 Issue #50 安全依赖修补**：Web 新增「设置 → 生态与治理」（`/settings/ecosystem`）8 号页签（含显式目标项目选择器）；CLI 新增 `tekon user`、`tekon memory`、`tekon export`、`tekon retention` 与 `tekon eval recommend`；升级 `vite@^7.3.8`、`react-router@^7.18.5`、`semver@^7.8.6` 与 `pnpm.overrides["semver@^6.3.0"] = ">=6.3.2"`，生产依赖审计 0 已知漏洞通过（Fixes #50）。
  - **独立对抗审查与验收**：经 Codex (`gpt-6.3-astra`) 6 轮连续对抗复审清零（9 Must Fix 逐轮收敛 `9 → 8 → 3 → 3 → 2 → 0`，最终 **`APPROVE / Must Fix: 0`**）、全仓自动化回归（301/301 文件 3,058 passed、Playwright 10/10、`audit-production` 0 漏洞）及内置浏览器 + 本机真实 `agy acp --stdio` 握手实测，完整证据归档于 [v0.47.0 M3 验收报告](docs/reviews/2026-12-30-v0.47.0-m3-acceptance.md)。

## 0.46.0 — 2026-12-29

- **ADE M2 里程碑 — 跨 OS 分布式执行节点网（`tekon worker`）与 L2 工具同步**：
  - **Hub Schema v3 与纯出站跨 OS Worker 注册/隔离**：`hub.sqlite` 幂等升级至 Schema v3（新增 `hub_worker_enrollments`、`hub_workers`、`hub_worker_jobs`、`hub_worker_artifacts`，支持 `trust_zone`、跨边界审批绑定、跨库交接提交意图列与 `(project_id, run_id, request_id)` 持久化去重唯一索引）；新增专用 `PrincipalKind: 'worker'`（`tkw_` 前缀，硬拒绝访问全部 `/api/rpc` 与 SSE，仅限 `/api/worker/*`）；一次性 CAS 注册码（`wrk_...`）拒绝旧版单仓库兼容会话、兑换时复验签发人并封顶有效期，非回环 Hub 强制 `https://` 与 `redirect: 'error'`；`worker-credentials.json` 采用 `lstatSync` 悬空软链检测与 `0o600` 原子替换；通用 `revokeHubPrincipal` 事务内联动吊销关联 Worker 并中断活跃任务。
  - **Ed25519 签名信封、本地策略硬上限与 4 级能力路由**：Hub 原子创建 `0o600` Ed25519 签名密钥对（`worker-signing.json`），将全部权限/路由/执行字段纳入签名，Worker 仅消费验签解析对象；本地 `~/.tekon/worker.yaml` 实施硬策略天花板（空 `allowedExecutors` 拒绝全部任务、注册 `--read-only`/`--max-concurrency` 持久化交集）；实现 Journey B 4 级能力路由（显式绑定 → 动态能力/OS/标签/负载匹配 → Hub 权威 `trustZone` 跨边界互斥审批 → 回退 P1-A 外部交接），路由预览严格预过滤项目可见性防信息泄露，`human` 节点绝不自动入队，节点写权限严格源自运行时 `workspace !== 'none'`。
  - **独占租约状态机、跨设备 Git Bundle 传输与跨库三态对账**：拆分独占首次启动 `POST /api/worker/job/start`（`leased -> running` CAS）、周期续租 `POST /api/worker/job/renew` 与本地租约截止强制中止（失联/停机迟到轮询确定性零执行）；新增鉴权代码快照端点 `POST /api/worker/job/bundle`（受控临时具名引用 `refs/tekon-tmp/bundle-*` 支持任意历史 `sourceCommit`、流式 20 MiB 限流、祖先无软链校验、不可变临时副本防 TOCTOU 与 fail-closed 拒跑）；产物上传采用每上传独占 nonce 路径 + 单事务租约/配额校验/哈希链审计原子落盘 + `completed`/`failed` 全路径完整性校验；CLI 与 Web 共享跨库三态对账入口 `resumeOrReconcileWorkerJob()`（显式白名单 `offered|rejected|expired`、条件 CAS 与轮转游标，彻底消除跨库崩溃窗口的重复执行）。
  - **L2 系统 CLI 工具跨设备对齐（`tools.lock.json` + `tekon tool`）**：扩展 `tools.lock.json` 与 `sanitizeToolsLockForTransport()` 严格字段白名单（含 key/id 一致性与官方 `semver` 范围校验）；引入正式依赖 `semver@^7.8.2` 统一支撑完整 npm SemVer 范围、部分版本、预发布与完整 token 边界版本提取；`allowedTools` 严格同时绑定 `(id, binary)`，`executeDelegatedCliToolInstall()` 默认 fail-closed 并通过 `allowedInstallSpecs` 4 元组白名单彻底阻断远端包身份替换。
  - **CLI 与 Web 管理端**：新增 `tekon worker list|status|token-create|enroll|start|drain|resume|revoke|jobs|resume-job`（JSON 出口统一脱敏）与 `tekon tool list|add|remove|sync`；Web 新增「设置 → 执行节点」（`/settings/workers`）7 号页签，支持接入码生成、在线节点状态与排空/恢复/吊销、远端任务队列审批与恢复及 L2 CLI 工具登记管理。
  - **独立对抗审查与验收**：经 Codex (`gpt-6.3-astra`) 7 轮连续对抗复审清零（27 Must Fix 逐轮收敛 `27 → 16 → 9 → 5 → 4 → 1 → 0`，最终 **`APPROVE / Must Fix: 0`**）、全仓自动化回归（298/298 文件 3,045 passed、Playwright 10/10）及内置浏览器 + 真实出站 macOS/arm64 `tekon worker` 守护进程全流程实测，完整证据归档于 [v0.46.0 M2 验收报告](docs/reviews/2026-12-29-v0.46.0-m2-acceptance.md)。

## 0.45.0 — 2026-12-29

- **ADE M1b 里程碑 — 随身控制面与飞书 IM 双向控制（Anywhere Access）**：
  - **Hub Schema v2 与零信任设备配对**：`hub.sqlite` 幂等升级至 Schema v2（新增 `hub_pairing_sessions`、`hub_devices`、`hub_push_subscriptions`、`hub_webauthn_credentials`、`hub_passkey_reg_challenges`、`hub_stepup_challenges`、`hub_stepup_grants`、`hub_im_bindings`、`hub_im_dedup`、`hub_im_task_routes`，审计表新增 `device_id` / `surface` 归因字段）；单次 CAS 配对码严格防提权并拒绝空 `scopes`/`projectIds`，支持 `POST /api/pair/redeem` 速率限制（10 次/分钟）、`#pair=` 自动兑换（持久化于 `localStorage` 而 Owner `#token=` 严格保留于 `sessionStorage`）、活跃时间追踪与原子吊销（1s SSE 即时断连）；新增 `tekon pair create` 与 `tekon device list|revoke` CLI。
  - **安全网络边界与远程 TLS 强制护栏**：`tekon ui` 新增 `--host`、`--tls-cert`、`--tls-key`、`--trust-proxy`、`--public-url`、`--allowed-hosts`、`--im-lark`；非回环监听强制原生 TLS、`--trust-proxy` 严格限定回环且要求 `https://` `--public-url`，反代或存在 `Forwarded`/`X-Forwarded-*` 头时禁用匿名回环白名单；Origin 校验同时比对 scheme 与 host；所有 `hub.rpc.*` 审计事件写入真实设备与端面归因。
  - **响应式移动 PWA、Needs-You 收件箱与 RFC 8291 Web Push**：提供 `/manifest.webmanifest`、`/icon.svg` 与 `/sw.js`（`tekon-shell-` 静态壳缓存、永不缓存 `/api/*`、固定状态枚举通知文案与同源 `/tasks/` 路径校验）；移动端（`≤768px`）提供底部导航栏与零横溢响应式布局，新增跨项目「待我处理」收件箱弹窗（支持请求级 `projectId` 覆盖与部分不可达告警）；`web-push.ts` 落地 `0o600` VAPID 密钥、红线 #6 脱敏载荷、完整 RFC 8291 §4 / RFC 8188 `aes128gcm` 加密、128-bit BigInt CIDR IPv6（含完整 IANA `2001::/23`、`3fff::/20`、`5f00::/16`）与 IPv4 SSRF 过滤、`agent: false` 单次连接隔离 DNS 钉扎与端到端截止时间；同步提供 ECDH P-256 + HKDF-SHA256 + AES-256-GCM 零知识中继与 App Shell SHA-256 SRI 原语（`e2e-relay.ts`）。
  - **风险分级审批与 W3C WebAuthn Level 3 Passkey Step-Up**：`risk-policy.ts` 实现三级风险评估与完整 WebAuthn 注册/断言验签（纯 Node CBOR 解析 `attestedCredentialData` 提取 `credentialId` 与 COSE EC2 P-256 公钥、事务内首次 Passkey 竞态门禁、签名计数器严格单调递增、服务端钉扎 `(projectId, action, resourceId)` 挑战）；任务顶栏与 Delivery 页提供可达「创建 PR」按钮并接入 Passkey 二次强认证；前端多阶段操作钉扎起始 `token + projectId`，并在身份/项目/任务切换时完整清空草稿与证据附件并重挂设置页。
  - **蓝图并发 CAS 与终态事件收口**：`updateBlueprint` / `confirmBlueprint` / `saveTaskAsTemplate` 全部纳入单事务版本 CAS 校验并返回冻结快照；统一发出终态 `workflow/status` 驱动实时 Web Push 与 IM 卡片通知；新增 `task.steer` 节点边界约束注入。
  - **飞书（Lark）纯出站长连接 IM 双向控制**：新增通用 `IMChannelAdapter` 与基于本机 `lark-cli` 的纯出站 `LarkCliImAdapter`（零公网 Webhook 端口，含启动就绪超时 fail-closed、严格 `botOpenId` @提及匹配、SQLite 持久化去重、Card 2.0 交互卡片与敏感 Token 脱敏、未知群聊 fail-closed 路由校验）；支持 `/list`、`/status`、`/run`、`/pause`、`/resume`、`/approve <runId> v<N>`、`/approve-plan`、`/steer`；**高危动作（创建 PR/push/merge/逃生舱）在 IM 硬拒绝**，仅提供跳转强认证 Web/PWA 的深链；新增 `tekon im status|bind|unbind|send-test` CLI 与 Web「设置 → 设备与 IM」6 号页签。
  - **独立对抗审查与验收**：经 Codex (`gpt-6.3-astra`) 9 轮连续对抗复审清零（17 Must Fix 逐轮清零至 **`APPROVE / Must Fix: 0`**）、全仓自动化回归（295/295 文件 3,039 passed、Playwright 10/10）及内置浏览器桌面端 + 移动 PWA（`390×844`）配对/吊销全流程实测，完整证据归档于 [v0.45.0 M1b 验收报告](docs/reviews/2026-12-29-v0.45.0-m1b-acceptance.md)。

## 0.44.0 — 2026-12-29

- **ADE M1a 里程碑 — 本地 ADE 核心闭环（D1–D6）**：
  - **D1 Hub 多项目管理与作用域令牌**：新增 `~/.tekon/hub/hub.sqlite` 与 Hub 锁，单 `tekon ui` 进程支持多仓库注册、切换与严格仓库身份复核（`X-Project-Id`）；新增 `principals` 作用域令牌体系（`read / operate / approve / admin` + `projectIds` 绑定 + `ownerSessionOnly` 高危隔离 + 吊销即时失效 + SSE 定期复核）；旧版项目/角色数据读取接口（`project.list/overview/detail`、`role.list/get`）全部升级为 Session 鉴权，`auth: 'token'` Body Token 统一归一化为 Principal 授权。新增 `tekon project list|add|remove` 与 `tekon token list|create|revoke` CLI。
  - **D2 统一 L1 工具链（Skills/MCP）与角色 Persona**：新增 `~/.tekon/tools/tools.lock.json` 锁文件与受管 Skill/MCP 注册表（路径穿越与符号链接防逃逸、运行时准入冻结 MCP 集合）；角色支持全局/项目双作用域（`tekon role --global`）、完整 Persona 配置（`skills`、`mcps`、`fallbacks`、`fallbackPolicy`、`maxCostMultiplier`）；新增内置 `architect` 角色与 `devflow`（研究→架构→实现→独立对抗评审）工作流模板；新增 `tekon skill list|add|update|remove` 与 `tekon mcp list|add|remove` CLI。
  - **D3 模型可用性自动容灾与脏工作树无损归档重置**：新增熔断器（`circuit-breaker.ts`）、模型计费倍率表（`model-pricing.ts`）与自动容灾执行器（`failover-executor.ts`，支持 `same_provider` / `cross_provider` / `ask` / `off` 策略、只读能力一致性校验与 429/503/限额分类）；切换备选前强制执行 `archiveAndResetDirtyWorktree()`——字节级严格 UTF-8 校验（保留 BOM 与 POSIX 权限位、拒二进制/软链/非 UTF-8 路径）、脱敏前 `0o600` 本地无损恢复快照（`.recovery.local.json`）及人工接管保护（`opened_tree_digest` + 默认保护 `releaseLease` / `cleanupRun` 共享 `-uall -z` 脏检测）。
  - **D4 工作区 Code Diff 审阅器与 IDE/终端逃生舱**：SQLite 幂等升级至 Schema v10（新增 `diff_review_batches`、`diff_review_comments` 及多列扩展）；新增 NUL 分隔 `git-diff.ts` 精确解析（含 `\t` 文件名与重命名）、行级批注草稿/原子批次提交（同事务绑定 `triggered_attempt_generation` + 单飞互斥防并发重复返工 + 返工后行号自动迁移）、以及本机/SSH 远程 IDE 与终端一键逃生舱（`escape-hatch.ts`，仅限 `ownerSessionOnly`）；`tekon clean` 保护未提交人工修改与未提升分支（提供 `--force` 显式覆写）。
  - **D5 DAG 并行波次与 Fan-in 确定性合并**：新增静态写域互斥校验器（`write-scope.ts`，单遍 Glob 编译与 POSIX 反斜杠保真）与 DAG 拓扑波次调度；支持并行 `worktree` 节点按 `maxParallel` 并发执行、多层 DAG（如 `A -> C -> Merge <- B`）延迟提升与冗余祖先裁剪、隔离 detached 合并工作树顺序 Fan-in（`merge-coordinator.ts`，冲突暂停、未暂存人工修改保护 `MERGE_WORKTREE_DIRTY`、幂等崩溃续接与最终交付前全量祖先校验）。
  - **D6 动态探测投影、5 级 Agent 绑定与工作台体验打磨**：动态规划器消费脱敏探测目录（`probe-projection.ts`，剔除未就绪与 `dsh-headless`）并执行 5 级绑定优先级（节点显式 > 角色默认 > 编排推荐 > 系统默认 + 能力/只读准入）；强化 `confirmAfter` 串行/并行/外部交接检查点事务原子性与预分配确定性外部产物 ID（`artifact_ext_<taskId>`）；Web 新增左下角项目切换器、5 页签设置面板（工作流/角色/Agent/工具/令牌）、Code Diff 抽屉、熔断状态横幅以及截断 NDJSON 过程日志友好格式化（`trace-format.ts`）。
  - **独立对抗审查与验收**：经 Codex (`gpt-6.3-astra`) 10 轮对抗代码复审（20 Must Fix 逐轮清零至 **`APPROVE / Must Fix: 0`**）、全仓自动化回归（291/291 文件 3,028 passed、Playwright 10/10）、真实本机多端自举运行（`run_4d5fd9d2-56a`）及内置浏览器全流程实测，完整证据归档于 [v0.44.0 M1a 验收报告](docs/reviews/2026-12-29-v0.44.0-m1a-acceptance.md)。

## 0.43.1 — 2026-12-29

- **跨设备 × 跨 Agent ADE 产品方案重构与全仓文档整合**：
  - 新增 [ADE 产品蓝图](docs/product/tekon-ade-product-blueprint.md)（同步人审 HTML）与 [2026-12-29 主流 ADE 生态调研快照](docs/research/2026-12-29-ade-landscape.md)，确立自托管「跨设备 × 跨 Agent 多角色工作流 ADE 控制面」定位、四维正交绑定模型（`Role × Agent × Placement × Isolation&Gate`）、7 条安全红线及 `M1a`/`M1b`/`M2`/`M3` 分期路线。
  - 将 [现行产品范围](docs/product/tekon-current-product-scope.md)、[运行控制设计](docs/design/tekon-run-control-design.md)、[运行时合同](docs/technical/tekon-runtime-contract.md)、[验收索引](docs/reviews/current.md)、[文档总索引](docs/README.md) 及全部同步 HTML 人审版统一刷新至 `v0.43.x` 现行事实（对齐多 Agent 工作台、完成后 `followUp`、原生 `agy` 与外部交接边界）。
  - 归并并清理工作树残留过程文档（`docs/design/tekon-cockpit-mockup.html`、`docs/reviews/2026-11-05-project-audit.*`、`docs/reviews/2026-11-14-claude-provider-acceptance.*`），历史过程记录统一保留于 Git 历史。

## 0.43.0 — 2026-12-29

- **原生 Antigravity Desktop (`agy` CLI) 驱动与探测**：
  - 新增 `agy` 原生适配器（`packages/core/src/runtime/agy-adapter.ts`）并注册至 `ProviderRegistry` 与 `defaultCommandPolicy`，支持 `--output-format json`、模型与 6 档 Effort（`none/low/medium/high/xhigh/max`）透传、只读沙箱（`--sandbox --mode plan`）与可写模式（`--mode accept-edits --add-dir`）、精确环境变量隔离、`session_not_found` 回退重放完整 `fallbackPrompt` 及缓存/Token 归一化解析。
  - 本机 Agent 探测（`agent-discovery.ts` / `provider-probe.ts` / `tekon doctor`）新增原生 `agy` 探测，自动解析 `agy models` 可用模型列表并在 Web 工作台显示 Antigravity 图标。
- **Web 管理端安全 Markdown 富文本渲染与外部节点交互修复**：
  - 新增零依赖、纯 React 虚拟 DOM 的 XSS 安全 Markdown 渲染组件（`MarkdownContent.tsx`），支持标题、表格、代码块、列表/任务列表、引用、行内代码、加粗/斜体/删除线与安全链接（拒绝 `javascript:` / `data:` 协议），应用于节点结论正文、固化文档阅读器、外部交接 `task.md` 预览及归档/上下文条目，完整适配浅色与深色模式。
  - 修复外部交接节点在 `awaiting_external` 时卡片副标题误显示「等待上游节点完成」及模型标签/执行回溯误回退显示默认本地模型的问题。
- **Claude CLI 只读节点输出契约修复与 CLI 源码运行改进**：
  - 修复 `workspace: none` 只读节点在 `Claude Code` 禁用 `Write/Edit/NotebookEdit` 的同时仍要求写入 `$TEKON_OUTPUT_DIR/*.md` 导致的权限冲突与冗余重试：只读节点改为明确的 stdout-only Markdown + 末尾 `json` 交接块契约，运行时自动解析 `summary`/`docTitle`/`docSummary` 并剥离尾部元数据块后再固化文档。
  - `resolveTekonRoot()` 在未设置 `TEKON_HOME` 且无 `~/.tekon` 时自动回退识别当前 CLI 所在的 monorepo 源码根目录，源码目录可直接运行 `tekon ui`。

## 0.42.0 — 2026-12-29

- **P0 上下文效率、审计追溯与执行安全加固**：
  - **上下文与复用纪律（T1–T15）**：同角色复用默认无状态（`auto` 走稳定前缀重建，`reuse` 需显式声明且同时满足匹配键一致、`workspace !== 'worktree'`、5 分钟 TTL 与无中途压缩/返工四条件，命中时仅发增量 Delta Prompt）；收窄 `claude-code`/`codex` 的 `--resume` 回退仅限 `session_not_found` 类错误，杜绝普通任务失败双倍重跑；Codex 默认 `outputFormat` 切为 `json` 并修复单行非协议 JSON（如动态蓝图）误判为空；统一 Claude（`input + cache_read + cache_creation`）与 Codex 的缓存命中率口径（≤100%），记录 `cacheWriteTokens` 与 `costUsd`；未 Pin 附件按 `index` 交付且索引项附相对路径与 `sha256`；`isolated` 节点同时隔离同辈 `handoff` 与挂载归档；结构化压缩保留多行要点、按剩余内容重算真实 `windowTokens` 并在节点边界自动触发 `compactThreshold`；返工自动 `superseded` 旧交接并重置受影响角色会话，重试同步清理旧 `artifact-manifest.json`；超长交接摘要附加显式 `[已截断]` 标记；追问（`followUp`）校验驱动一致、走增量 Prompt、回写新 `providerThreadId` 并计入尝试与用量；动态规划注入 `task_attachments` 并在 `blueprint_versions` 完整留存 `summary`/`reason`；空 `providerOverrides` 归一化为 `undefined`。
  - **Schema v9、双表回溯与审计链**：SQLite 幂等升级至 Schema v9，新增 `execution_attempts`、`provider_invocations`、`blueprint_versions`、`external_tasks`、`evidence_items` 五张表与向后兼容增量列（零改动历史 `role_runs` 约束）。每次节点、动态规划、追问与外部交接执行均落盘脱敏 Prompt（`prompt.redacted.md`）与 `context-manifest.json`；工作台关键状态变迁全部写入 `audit_events` 哈希链，`audit.verifyDetailed(runId)` 区分空覆盖（`empty`）与有效覆盖（`present`）；`approveCheckpoint` 增加 `decision_version` / `expectedNodeId` / `expectedAttemptGeneration` CAS 守卫（过期返回 `CHECKPOINT_STALE` / HTTP 409）。
  - **只读沙箱与源码快照隔离**：`workspace: none` 节点强制启用只读沙箱（Codex `--sandbox read-only`，Claude 将 `Edit/Write/NotebookEdit` 并入 `--disallowedTools`）；上游 `worktree` 节点提升提交后记录 `workflow_instances.source_commit`，下游 `workspace: none` 节点（如 `quick-dev` 评审）自动挂载该提交的独立 detached 只读快照，不再误读主仓未提交脏文件。
- **P1-A 跨 Agent 能力交接（External Task + 二进制 EvidenceStore + CLI + Web）**：
  - **能力声明与路由**：角色、发现代理与工作流节点支持声明 `capabilities`、`requires` 与 `executionTarget`（`local | external | human`），遵循「确定性本地模拟器 CLI（`xcrun`/`idb`/`adb`/`hdc`） > 本机 Agent 能力 > 外部任务交接」优先级。
  - **External Task 状态机与 Handoff Bundle**：新增暂停原因 `awaiting_external` 与 `offered → submitted → verified → completed`（及 `rejected`/`expired`/`cancelled`）状态机；自动生成 `.tekon/runs/<runId>/handoffs/<requestId>/` 交接包（`task.md`、`handoff-request.json`、`context-manifest.json`），回传强制校验加密 `handoffToken`（SHA-256 恒时比对）、有效期、输入指纹/提交绑定、幂等键与凭据扫描；内置二进制 `EvidenceStore`（`.tekon/runs/<runId>/evidence/<sha256>.<ext>`，单文件 ≤20MB / 单次 ≤50MB、拒绝软链与越界）承载截图/录屏/日志。
  - **CLI 与 Web 工作台**：新增 `tekon handoff show|export|submit|reject` 命令行工具及真实进程 E2E 测试；Web 新增 `handoff.get|export|submit|reject` 与 `task.attempts|attemptDetail|auditSummary` 会话鉴权 RPC，工作台时间线支持跨 Agent 交接卡片（一键复制任务包、上传截图/日志证据、回传续跑或驳回），上下文抽屉展示执行回溯、脱敏 Prompt 与审计链覆盖状态。

## 0.41.0 — 2026-11-20

- **多 Agent 工作台与编排引擎精简重构**：
  - **Core（`@tekon/core`）**：SQLite 幂等升级至 Schema v8（新增 `task_attachments`、`task_context_entries`、`role_sessions`、`context_archives`、`user_preferences`、`follow_up_turns` 6 张表及向后兼容增量列，保持既有闭集枚举不变）；新增本机 Agent 探测注册表（`createAgentDiscoveryRegistry`，60s 缓存、严格 ≤5s 超时上限、仅从 `~/.tekon/agents.yaml` 扩展自定义 Agent、项目 `.tekon/config.yaml` 维持 `.strict()` 防 RCE）；新增节点级多 Provider 解析器（`createProviderAdapterResolver`）与任务编排运行时（`createWorkbenchRuntime`），消除单运行单驱动限制，支持跨 Provider 混排、快照冻结隔离、确认点与定点上游返工（`needs-revision` + `attempt_generation`）、单节点局部换模型重试、协作暂停/恢复/排队约束/二次确认不可逆终止、动态蓝图规划（2 次自动纠偏 + 失败回退 + 编辑 + 另存为模板）及完成后多轮追问。
  - **双层上下文与产物协议**：Single Source of Truth `buildNodeContextPackage` 同时驱动执行 Prompt 与前端透视；支持通用上下文（goal/handoff/constraint/rework）+ 固化 Markdown 文档跨节点 `(run_id, doc_key)` 版本管理、行级 LCS Diff、Pin 置顶、控制字符清洗导出、锚定历史压缩（保留目标与最近 2 轮并真实计算窗口占用）与可逆归档挂载；同角色会话自动续接支持显式 `reset` 覆盖并隔离跨驱动 `providerThreadId`；通用输出摄入（`general-output.ts`）对 `handoff.json` 与 `<docKey>.md` 强制软链/越界拒绝与 `redactSecrets` 脱敏，三条执行路径统一对齐 Codex 适配器 4 段 `.tekon/runs/<runId>/<nodeId>` 目录契约。
  - **内置通用角色与线性模板**：新增 `explorer`、`designer`、`coder`、`orchestrator` 通用角色与 `deep-research`（4 节点：调研→初稿→独立评审→终稿）、`quick-dev` 线性工作流模板，增量兼容保留 `reviewer` 与全部历史交付模板/角色。
  - **Web 工作台（`@tekon/web`）**：新增 42 个会话鉴权（`auth: 'session'`）工作台 RPC，完整保留全部 38 个历史后端 RPC；前端重构为 Semi Design 浅色/深色双主题双栏工作台（零新增 npm 依赖、严格生产 CSP `script-src 'self'` 零内联脚本），提供默认收起的顶部点线进度条（支持应用内切换右侧竖向进度轨与窄屏 ≤900px 自动回落）、3 档内容宽度切换（正常 760px / 宽 1080px / 全宽 100%，零横向溢出且保留表单草稿）、全场景 Agent 品牌 SVG 图标与级联 `Agent → Model → Effort` 选择器、去框化时间线、文档/上下文右侧抽屉与 `Esc` 分层关闭；旧 `/sessions/*` 与 `/advanced/*` 路由平滑重定向至 `/`。
- **文档、CI 与自举验证**：
  - 用户手册新增 **§13 多 Agent 工作台与部署指南**（MD + HTML 同步），提供一键安装/升级、源码构建、本机 Agent 配置、macOS `launchd` / Linux `systemd` 常驻服务及 SSH 远程安全访问指南；同步更新 `README.md`、`docs/README.md` 与 `docs/reviews/current.*`。
  - `.github/workflows/ci.yml` 补充 `bash -n scripts/update.sh` 语法检查，并在 `web-e2e` job 中显式构建 `@tekon/core` 与 `@tekon/web` 生产包再运行 Playwright E2E。
  - 完成真实本机 `claude-code` `2.1.327` 双节点自举验证（`run_2195c05b-218`，真实捕获并修复空 `commandPolicy.allow` 生产缺陷），归档至 `docs/reviews/2026-11-20-tekon-v2-bootstrap.md`（及 HTML）。

## 0.40.0 — 2026-11-19

- 声明式交付证据（PD-21）：工作流模板新增顶层 `delivery:` 块声明「是否可交付 + 所需证据」，裁决依据从模板名称改为运行受理时冻结的计划快照（`plan_snapshot`，sha256 摘要），运行途中改 YAML 不影响在途运行。五个产代码内置模板补齐声明：`standard-delivery`（build/lint/test + 五类治理门禁 + QA 签署 + 安全扫描 + 验收证据）、`bugfix`/`standard-feature`（命令门禁 build/lint/test，另有 QA 签署与安全扫描要求）、`test-improvement`（命令门禁额外含 e2e）、`docs-update`（命令门禁仅 build/lint，另有 QA 签署与安全扫描要求）；`goal`、`plan-only`、`lightweight-delivery` 不声明、结构性不可交付。schema 在归一化双收口（`normalizeWorkflowTemplate` 与 `normalizeExecutableTemplate`）强制：门禁类型必须属内置枚举、声明的门必须在节点中真实存在、数组去重、`deliverable:false` 不得携带 requirements，非法模板两条路径均报 `INVALID_WORKFLOW_TEMPLATE`。
- Pre-PR readiness 重写为声明驱动：命令门禁按「每节点 + gateKey」取最新结果裁决（skipped 且 not-applicable 视为满足，零结果判缺失），治理门禁按类型集合语义；模板未要求的维度以「模板未要求」通过而非标红。快照缺失、旧 V1、损坏或摘要/投影被篡改一律 fail-closed 为单一 `delivery-not-declared` 失败检查、绝不抛错击穿 review 面。check id 改名 `standard-delivery-template`→`delivery-declared`、`standard-governance-gates-passed`→`governance-gates-satisfied`，旧 id 在 Web 标签库保留为历史事件别名。
- **行为变化（S2）**：升级前创建的旧运行没有带声明的冻结快照，升级后按不可交付处理，需换用可交付模板重新发起运行才能 prepare/创建 PR；自定义模板同样需显式补 `delivery:` 声明。
- Web：Delivery 页 Dry-Run 删除自研宽松判定，改调 core `evaluatePrePullRequestReadiness` 单一事实源，响应携带逐项 `readinessChecks`；Prepare PR 按钮按 `readiness.ready` 禁用，禁用时内联展示首个失败检查的中文标签与建议；Run 详情 DeliveryTab 新增「交付落点与下一步」卡片（交付分支/基线、各节点 worktree 及释放状态、diff 概览、PR 包与 body 文件路径、下一步命令），数据来自 review surface 新增的 `worktrees` 字段并经 RPC 合约校验。
- CLI：`tekon delivery prepare` 与 `tekon run` 结束输出追加「交付指引」块（分支/base/worktree/diff/落点/下一步），命令建议复用 core `nextCommandsFor` 不另起判定；diff 可用时追加本地 `git merge tekon-delivery/<runId>` 合入提示。本批不新增 git 回送命令（脏工作区/in-place/非 Git 场景需独立设计），已在 devflow backlog 与手册 §5.4「未来条目」登记，指引不承诺不存在的动作。
- 测试：core 新增交付声明 schema 19 测、快照完整性回归（旧 V2/V3 投影兼容、声明改动改摘要、篡改 fail-closed）、readiness 43 测（每节点裁决、双节点 3/4 计数、坏快照、goal/deliverable:false/零准则边界、gateKey 去重与治理门 latest-wins、冻结独立性）与 surface worktree 租约映射测；模板布尔证据要求与静态门禁交叉校验（validate 期拒绝不可满足声明）。Web API 新增不可交付模板 dryRun 用例与 Playwright 4 项（禁用原因、DeliveryTab 指引卡含阻断态与未 prepare 态、Prepare 启用态真实点击、390px 窄屏无横向溢出），另增 check-labels 漂移防护与指引卡纯函数单测；CLI 新增交付指引纯函数 10 测、不可交付 run 的 prepare 中文阻断进程内测，release-flow e2e 补 bugfix 审批后端到端 prepare。手册（§4.7/§5.4/§5.10/§6.14）、README 与产品范围 md+html 同步声明式交付模型；术语统一为「QA 签署」，CLI prepare 阻断错误中文化（含补救路径，不再直出英文技术串）。

## 0.39.2 — 2026-11-19

- 回退未合入的 0.39.1 依赖归类尝试，恢复 `vite`/`@vitejs/plugin-react` 在 web `dependencies` 的生产依赖定位。0.39.1 曾把二者移到 `devDependencies` 以让 `pnpm audit --prod` 排除其传递依赖 picomatch（GHSA-fc5q-39xc-vjpf），但该判断不成立：`packages/web/src/server/http.ts` 在 `tekon ui` dev 模式经 `await import('vite')` 动态加载 Vite 中间件并启用 React 插件，二者是真实运行时依赖；`runtime-audit-scope.test.ts` 也以合同测试钉住「manifest 与 lock importer 均属生产依赖」。回退后产品行为与 0.39.0 完全一致（构建产物哈希不变），仅版本号前向递增以保持历史单调。
- picomatch ReDoS 公告仍在，但它只经构建/开发链进入、非浏览器运行时面，且 Dependency audit 是不阻塞合并的非必需检查；在 npm 发布含修复的 picomatch 版本前维持现状，待上游补丁后升级，不在审计中静音高危项。

## 0.39.0 — 2026-11-18

- 新增轻量默认工作流 `lightweight-delivery`（PD-08）：plan→implement→confirm 三阶段、pm-plan/rd-implement/human-confirm 三节点，只保留两个 `schema` 门禁与一个人工 `human` 门禁，产出 demand-card、code-changes 两个产物。human-confirm 是无产物输出的纯人工确认节点，跨阶段 `dependsOn` 实现节点，驳回经 PD-18 `reworkTargetNodeId: rd-implement` 回到 RD 返工；节点重试 maxAttempts 2、固定退避 250ms。小改动不再承担 `standard-delivery` 的 16 节点/44 门禁成本。
- 新增 `DEFAULT_WORKFLOW_TEMPLATE_ID = 'lightweight-delivery'` 常量并加入内置模板联合类型，作为运行缺省唯一事实源：core 的 admission-store（3 处回落）、workflow engine 回落，CLI 的 `run`/`doctor`/`workflow preflight`，以及 Web 的 workflow/project 路由与受理信封统一改用该常量。`standard-delivery` 不再是隐式默认，需在模板列表显式选择；`workflow init --from` 脚手架刻意保留 `standard-delivery` 作复制源（生成完整可裁剪模板），与运行缺省默认分离。draft shape 的受控模板联合同步收录新 id。
- CLI `run` 模板生效优先级明确为「显式 `--template` > 已塑形需求卡 `recommendedTemplate` > 缺省默认」。生效模板只在新受理分支内惰性解析、经 `startRun` 通道绑定；**受理信封（requestId + 需求哈希双键）保持常量、绝不因模板回落重建**——同一 Request ID 重放时即使需求卡已删除/修改也不会触发 `REQUEST_ID_CONFLICT`，沿用首次执行绑定的模板，修复了分支内重建信封导致重放永久哈希冲突的缺陷。
- Web 首页 SessionComposer 新增运行模式/工作流模板/执行代理三选：抽 `use-run-plan-selection` 共享 hook（agent 常量、默认代理解析、Goal/DSH 互斥、全量入参 planKey），StartRunForm 高级表单改为复用同一套常量与约束，两个入口行为对齐。切换任一选择都以全量入参重查 `workflow.plan`，查询缓存按入参区分不串用；Goal 模式禁用模板且请求不带 template/profile，选 `dsh-headless` 自动切 Goal 并清空模板；提交时默认留空不带 template（服务端回落轻量默认），显式选择则随受理载荷上报。
- 产品边界登记：轻量模板只有 schema+human 门禁，无命令型门禁、五类治理门禁、安全扫描与验收证据，Pre-PR readiness 9 项中 6 项结构性恒红（模板、命令门禁、验收证据、QA 签署、治理门禁、安全扫描），`ready` 恒 false，`delivery prepare`/`create-pr` 前置拦截——默认模板不会也无法自动产出 PR，需要可审 PR 必须显式 `standard-delivery`。
- 测试：core 新增轻量模板结构/目录/常量单测 6 项与真实内置模板引擎 e2e 2 项（暂停→驳回触发 rd-implement 返工、驳回标记进 prompt、返工审计事件→再暂停→批准 passed 的完整人工环，以及一次通过路径）；CLI 新增真实进程 e2e 6 项（默认轻量、显式模板、Draft 采用、覆盖、Goal、删 Draft 同 runId 重放）；Web 新增 Playwright 三选 e2e 4 项（默认渲染、全量入参刷新与缓存命中、Goal/DSH 互斥、受理载荷 template 取舍）；既有 run-cli/write-auth/workflow-inspect 断言升级为显式 `standard-delivery` 口径。另新增轻量模板 readiness 6 项恒红边界回归（精确钉住 6 红/3 绿 id 集合，防默认模板悄悄变得可交付）。
- 修复 Node 24 下角色物化的进程级硬崩（CI Verify 红灯根因）：`materializeProjectRole` 原直接 `fs.cpSync(..., {recursive:true})` 复制内置角色目录，当目录权限被撤（如 `chmod 0o000`，根目录或嵌套 `skills`/`knowledge` 子目录）时，Node 24 的 native `directory_iterator` 抛出的 C++ `filesystem_error` 会逃逸 N-API 绑定边界，JS try/catch 无法捕获而 `SIGABRT`（vitest 表现为无 JS 错误的 `Worker exited unexpectedly`，全部测试仍过但步骤失败）；Node 20/22/26 同路径正常抛 JS `EACCES`。现 cpSync 前用纯 libuv JS 系 API（`readdirSync` + `accessSync`，不走 native 迭代器）对整棵角色树递归预检，任一不可读项即在创建临时目录前 fail-closed 抛可读 `ROLE_DIR_INVALID`、无残留；覆盖根目录与嵌套子目录两类撤权，最小复现脚本与 Node 24/26 双版本验证通过，并经负向用例证实撤掉递归预检会在 Node 24 复现 SIGABRT。
- 修复 CLI `run` 结果行模板错报：采纳 Draft `recommendedTemplate` 回落时，执行与落库用的是生效模板，但 stdout「模板:」行原来打印受理信封里的静态缺省（误报 `lightweight-delivery`）。改为从持久化计划快照 `planSnapshot.template.id` 回读实际生效模板（fresh 受理与重放路径一致），快照异常时安全回落到信封模板；展示与执行、审计、plan_snapshot 重新对齐。

## 0.38.0 — 2026-11-18

- Web Config 页整改（PD-11）：删除与真实 `constraints.yaml` 结构不符的静态 Constraints tab（页面、路由、导航与死样式一并清理，旧 URL 落到 404 页）；Roles 页从「只读项目目录、新项目误显示 No roles configured」改为列出内置+项目角色并集（6 个内置角色不再隐形），每行标注来源（内置 built-in/项目 project），overview 角色计数同口径修复。
- 角色 prompt 可在 Web 查看与编辑：列表 DTO 仍保持 strict 不携带 prompt（既有防泄漏回归不变），新增显式 `role.get`（返回生效候选的 systemPrompt 与来源）和 `role.updatePrompt`（会话 token 鉴权）两个 RPC。编辑内置角色不会修改安装目录，而是在 `.tekon/roles/<id>/` 物化整目录项目级覆盖（复制 agent.yaml/tools.yaml/skills/knowledge，保证 `loadRole` 三级解析合同不被半成品破坏），运行时项目覆盖优先；项目角色直接改写其 system.md。
- 角色写原语下沉 core（新 `role/project-overrides.ts`）：`listAvailableRoles`/`readRolePrompt`/`materializeProjectRole`/`writeProjectRolePrompt`，CLI `tekon role create` 重构为薄封装共用同一实现，输出、错误文案与重复创建拒绝行为保持不变（真实进程 e2e 锁定）。物化走临时目录 + 原子 rename，失败清理不留残留，重复调用幂等。
- 写路径安全闸门对齐 demand.ts 范式：`.tekon` 父目录与 roles 目录 lstat 拒软链、realpath 严格锚定 `<repo>/.tekon/roles` 防父目录软链逃逸、角色目录 containment、system.md 文件本体写前 lstat 拒软链；角色 id 经 kebab-case schema 校验，prompt 限非空且 ≤64 KiB（按 UTF-8 字节计）。RPC 语义校验在 handler 内完成，非法/未知 id 与解析失败均给中文 4xx/404 而非英文模板；仅存在于 user 级的角色不经 Web RPC 直读。
- 测试：core 新原语 18 测（含五类软链/逃逸对抗夹具、原子性与重试、字节边界）、Web RPC 8 测（并集、token 鉴权、落盘且内置零改动、中文错误、user 级隔离、非法 prompt 零副作用）、Playwright 编辑旅程与 Constraints 移除断言；旧 role.list/overview/contract-strict 断言升级为并集口径，安全断言保留。

## 0.37.0 — 2026-11-18

- 角色 `tools.yaml` 工具策略从「仅 prompt 提示」升级为运行时 fail-closed 强制（PD-10 10a-2）。角色声明的 `deny`/`requiresHumanApproval`/`network`/工作目录约束现在真正参与命令裁决，不再依赖 agent 自觉。
- 新增纯函数 `mergeRoleAndGatePolicy`/`mergeCwdScope`（core 导出）：角色策略与门禁策略按候选 A 合并——`deny`/`requiresHumanApproval`/`allow` 取并集、`network` 取最严（disabled>restricted>enabled）、工作目录走语义 containment 交集（取能容纳执行 cwd 的唯一最窄 scope，无 scope 容纳时 fail-closed，杜绝朴素数组交集在 worktree 场景误杀）。角色 `deny` 不可被门禁手写授权（PD-04）覆盖；固定拒绝规则（危险 rm/force push/shell 元字符/网络）仍在裁决最前端先生效。
- 两条执行通道统一收口：命令网关（gate-runner 门禁命令、resume 确定性失败判定）按「拥有该 gate 的节点」角色合并策略（返工取 targetNode 角色，不串用评审节点）；适配器通道在现有 `AgentRunInput.commandPolicy` 上逐节点不可变合并（node/rework/repair 四调用点经 `agentInputForLease` 单点覆盖，不 mutate run 级单例）。
- preflight/doctor 接入同一角色策略：新增 `resolved-approval-required` 预检状态（复用网关同一 `matchesAny` 判定），消除「预检 resolved、运行 blocked-for-approval」的审批双标；角色在预检与运行期经同一 `loadRole` 层级解析。
- 安全：角色 `tools.yaml` 损坏/加载失败时节点 fail-closed，不回落基线继续跑；角色策略生效写 `role.tool-policy.applied` 审计（含 source 与约束规模），可追溯。
- 已知边界（设计登记）：codex/dsh 的会话内工具域与审批无原生强制（claude 经 `--settings` 落地），但网关层 blocked-for-approval 与网络/deny 约束对三 provider 一致；角色文件运行时读盘不进冻结计划，跨 resume 一致性依赖文件未被修改。
- 测试：新增合并函数 14 测（含归因判别，证明拒绝来自角色而非固定规则）、真实命令网关 e2e（角色 deny 端到端 rejected）、适配器注入/空 allow 不塌缩/双节点不可变/fail-closed e2e、resume 角色 parity、preflight 审批 parity。

## 0.36.0 — 2026-11-17

- 工作流模板可浏览、可校验、可轻量脚手架（PD-07 CLI 部分、CD-20）：`tekon workflow list` 每行输出 `id [builtin|project]` 来源标记，并在浏览阶段对每个模板跑非抛出的解析探针——解析失败的模板不再被静默丢弃，而是附 `invalid: <可读原因>`，写错的模板不必等到 `run`/`show` 才暴露；错误消息折叠为严格单行（YAML 语法错误自带的多行代码片段也不例外），保住一行一模板的脚本解析合同，完整多行诊断交给 `validate`。探针为显式 opt-in（`listWorkflowCatalog({ validate: true })`），既有调用方（含 Web 模板列表与 CLI 其他路径）不传该选项，目录扫描的零副作用形状不变。
- `tekon workflow show <name>` 由只给 id/name/阶段数三行改为节点化完整结构：逐阶段列出节点角色、工作区模式、内联提示词、产物类型与门禁（命令型门禁带 `commandRef`），不读模板 YAML 源码就能学写法。
- 新增 `tekon workflow validate <name>`：独立校验模板文件，成功退出 0 并输出阶段/节点数，失败退出 1 并给中文可读原因与修复指路，可直接用于脚本。core 同步导出非抛出的 `validateWorkflowTemplateFile`、判别联合 `WorkflowTemplateValidation` 与统一错误翻译 `readableWorkflowTemplateError`/`formatZodIssues`。
- CD-20 全链路消除裸校验器输出：`show`/`preflight`/`run`/`doctor` 共用的 `loadWorkflowByName` 现在把 zod 校验错误翻译为「字段路径: 中文原因」单行（invalid_type/too_small/too_big/unrecognized_keys/invalid_value 枚举/invalid_union 联合/invalid_format 标识符/superRefine custom 门禁均有中文映射，枚举错误附允许值列表），YAML 语法错误折叠为单行中文；zod 通过后的语义校验错误（重复阶段/节点 ID、重复 gateKey、未知 dependsOn 依赖、产物引用非法、保留产物类型误用等十余族）经展示层翻译表统一中文化，内部 throw 的英文稳定标识保持不变以免影响既有机器断言。模板名不存在时统一提示用 `workflow list` 查看可用名称——不再抛英文 ENOENT/EISDIR/EACCES，也不回显 CLI 安装目录这类仓库外路径。
- `tekon workflow create <name> --minimal` 生成单阶段、单实现节点加人工门禁的最小合法脚手架，不必再从重量级 `standard-delivery` 复制裁剪；不带 `--minimal` 时仍按 `--from`（默认 standard-delivery）复制既有模板，同传两个冲突选项时提示 `--from` 被忽略。create 现拒绝覆盖已存在的模板文件（需先手动删除或换名）；`--from` 来源模板不存在时给中文指路而非英文 ENOENT，且失败不留目标文件或空目录副作用。
- 模板目录扫描接受符号链接（`.yaml`/`.yml`）：项目可用软链共享同一份工作流模板，链接模板与普通模板一样出现在 `list`/`show`/`validate` 中并参与有效性探针。**统一软链信任边界（对所有命令一致）**：core 导出 `inspectTemplateSymlink`，在任何 `readFileSync` 之前做 lstat+realpath containment 校验，链接目标必须位于该模板目录内——目录扫描的取名读取与解析探针、按名加载器 `loadWorkflowTemplate`（Web/goal 路径）、CLI `loadWorkflowByName`（show/preflight/run/doctor 汇聚点）与显式 `validate` 全部共用同一闸门。指向目录外（含随 git 提交进入仓库的恶意软链）或断开的链接一律拒绝读取：list 标记为无效条目，显式命令直接报中文错误，杜绝仓库外文件内容经 YAML 解析错误片段或条目字段回显（覆盖自动枚举与用户点名两条路径）。Web 两个 `loadProjectWorkflowIfPresent` 直读助手（workflow/project 路由的 plan/run 模板加载）此前绕过按名加载器，本批同样接入闸门并有 RPC 级回归（越界软链经 `workflow.plan` 被拒且不回显外部内容）。目录内合法软链（含嵌套）正常放行，共享用法不受影响；EISDIR/EACCES/ELOOP 等异常均给中文错误而非裸 errno。断链、越界、目录链接、按名/显式加载/Web RPC 拦截均有回归用例并断言不泄漏外部内容。已知残留：lstat/realpath 与读取之间存在本地单用户模型下可接受的 TOCTOU 窗口，注释中登记。
- 修复 argv 解析隐患：统一从子命令后的完整 tail 解析选项，模板名只取 parseArgs 规范化后的位置参数。旧实现的原始 argv 解构有两类错位——`workflow list --repo <path>` 这类标志紧跟子命令的写法，`--repo` 被吞进名称位导致 parseArgs 见不到 repo、静默回落当前工作目录（项目模板不可见）；`workflow show --repo <path> <name>` 这类标志位在位置参数之前的写法，`--repo` 会被误当模板名去找 `--repo.yaml`。现在 `select` 之外的五个子命令对两种参数顺序行为一致，无位置参数的 `preflight` 正确回落 `standard-delivery`。手册新增 §6.3.1（Markdown 与 HTML 人审版同步），并顺手修正手册封面历史版本号。

## 0.35.0 — 2026-11-17

- 角色支持声明 Provider 覆盖（PD-10 第一批）：项目/内置角色 `agent.yaml` 新增可选 `model`、`effort`、`driver` 三个厂商中立的开放字符串字段，不写时沿用运行级 Provider 默认值，行为零变化。覆盖按节点在执行期读取角色文件（与 `system.md` 热更同语义，不进冻结计划），经适配器翻译成 harness 参数——claude-code 的 `model` 翻译为受控 `--model`；codex 的 `model` 翻译为 `--model`、`effort` 翻译为受控 `model_reasoning_effort`。三个字段在进入任何子进程 argv 前经统一字符白名单校验（字母/数字开头，仅含字母数字、连字符、点、下划线，长度 ≤64），在解析层与两个适配器构建层双点拦截，杜绝选项与 Shell 元字符注入。适配器无法 honor 的字段在节点启动前显式报错而非静默丢弃：claude-code/dsh-headless 不支持 `effort` 报 `ROLE_OVERRIDE_UNSUPPORTED`；角色 `driver` 与运行级 Provider 不符报 `ROLE_DRIVER_MISMATCH`（同一运行不能按节点切换 harness）；非法值报 `ROLE_OVERRIDE_INVALID`。每次解析送达适配器的覆盖写入审计事件 `role.provider-overrides` 可追溯（是否真正生效以适配器执行结果为准）；`mock` 适配器忽略所有覆盖。合同 5 由 `it.fails` 占位转为真实回归（核心 expected fail 归零）。角色工具策略 `tools.yaml` 的运行时强制执行仍为后续批次。

## 0.34.0 — 2026-11-17

- 终态 failed 运行支持显式重试（PD-17 步 3）：新增 `tekon retry [--run-id <runId>]`——运行因门禁重试耗尽（模板声明 `onExhausted: fail`）等原因收敛为终态 `failed` 后，裸 `tekon resume` 仍按终态拒绝，确认失败原因排除后可用 retry 只重跑失败节点：CAS 把运行与失败节点从 `failed` 置回 `running`（状态机仅开放 `failed→running` 一条开口，`failed` 仍属终态），审计事件 `run.retried` 记录 `fromStatus`/`toStatus`；已 `passed`/`skipped` 节点由执行计划自然跳过、不重复调用 Agent，只有失败节点及其后继重新执行（新建角色执行记录，仍活动的工作树租约复用以保留现场）。重试沿用受理时冻结的计划与 Provider 快照，不改变模板结构；退出码与 `run`/`resume` 同一合同。
- 重试入口的状态守卫：只接受 `failed` 运行——`passed`/`cancelled` 按终态拒绝，`blocked`/`interrupted`/`paused` 报 `RETRY_NOT_FAILED` 并提示改用 resume，存在执行中作业时拒绝入队。重试选项经 `jobs.resume_options.retry` 持久化跨进程传递，入队与 claim 两道终态守卫同步开放 failed-retry 旁路（普通终态作业仍被拦截，retry 标记不能复活 passed/cancelled），作业执行器据此改走独立的 `engine.retryRun` 而非 resume 路径；CLI 入队后认领前崩溃留下的 queued 作业在下一次 retry 时由事务自动交接复用，不形成孤儿死结。`run.retried` 同步接入会话事件投影（Web 会话流以“受控交付已重试”标题区分重试代际）。
- 手册 §6.10.1 文档化 `tekon retry` 的用法、边界与与 `--rebind`/新运行的选择，并同步故障处理表与 HTML 人审版。

## 0.33.0 — 2026-11-17

- 修复配置后可在同一运行内采用新绑定（PD-05）：运行默认仍按受理时冻结的绑定恢复，但 `tekon resume` 与 `tekon status` 现在会只读探测并提示当前仓库配置与冻结绑定的分项差异（agent、provider、repo-profile 命令），不改变绑定；新增 `tekon resume --rebind [--agent <name>]` 显式采用当前配置——用冻结模板原字节与当前仓库事实重新捕获自洽的执行计划（新 digest），在一个事务内替换 `plan_snapshot`/`plan_digest` 与 Provider 快照，并重写尚未终态节点（含历史返工节点）的物化门禁，已通过节点的历史门禁结果与审计链保持不变，重绑定记录在审计事件 `run.rebound`（含新旧 digest 与脱敏分项差异）。终态运行与有活跃 Job 的运行拒绝重绑定；只重绑定 agent/Provider/门禁命令，模板结构变更仍需新运行。`tekon review` 的 missing-command Triage 改指 `--rebind`，不再建议与手册矛盾的旧路径。角色指令（`.tekon/roles/<role>/`）本就运行时读盘，修改后普通 resume 即生效，无需重绑定。
- 多人工门禁按 gateKey 精确关联返工（独立审查加固）：同一节点挂多个 human gate 时，被驳回的门禁结果必须与声明 `reworkTargetNodeId` 的门禁按稳定 gateKey 匹配，不再可能借用另一个门禁的返工目标发起错误返工并卡死运行；补纯判定与引擎级 e2e 及变异证据。
- `--rebind` 独立审查加固：重绑定事务内复查活跃作业，消除前置检查与事务之间的 TOCTOU 窗口（`REBIND_ACTIVE_JOB`）；零差异重绑定只跑安全守卫、跳过写入与审计噪声；补含人工返工节点的重绑定回归与审计脱敏（`[REDACTED_*]`）专门 e2e。
- Web 决策输出接口补齐 `requestNote` 字段声明，修复静态类型门禁（运行时 mapper 已输出该字段）。

## 0.32.0 — 2026-11-17

- CLI 退出码区分“卡住”的运行（CD-23）：`tekon run` / `tekon resume` 结束时按工作流终态返回退出码——`0` passed；`1` failed/interrupted/cancelled；`2` blocked（节点被确定性问题卡住，需先修复配置或环境）；`3` paused（等待人工确认）。此前 blocked 和 paused 都返回 `0`，脚本或 IM 集成会把“等待处理”误判为成功。`tekon status` 等只读命令退出码不变。
- 返工目标改为声明驱动（CD-14）：changes-requested 返工只读取评审产物 `reviewProcess.targetNodeId`（independent-review 门禁已校验其连通性、角色与产物类型），删除“取最后一个 passed 节点”的启发式回退——评审产物缺少合法目标时直接按门禁耗尽处理（blocked），不再可能重跑错误节点；六种评审产物类型一视同仁，不再只认三类白名单。返工反馈现在携带评审标题、正文、摘要、决定和完整 findings 列表，而不是固定英文句或被截断的 JSON 头部。
- 返工失败路径不再产生孤儿记录或掩盖真实原因（CD-33）：返工 agent 或评审节点重跑失败时，对应 role_run 立即标记 interrupted（旧实现留在 running）；评审重跑失败改为向上抛错由节点执行器统一收敛，消除 `illegal workflow transition` 二次异常；目标门禁抛错时清理租约别名，避免后续被 `active execution lease required` 掩盖真实门禁错误。三种失败注入均有 e2e 覆盖并验证 resume 可恢复。
- 恢复 blocked 运行不再盲目重跑 agent（PD-31）：新增确定性失败白名单——最近一次门禁失败为 `missing-command`、`rejected` 或 `unsupported-gate` 且失败条件在当前配置下仍成立时，resume 不创建 role_run、不调用 agent，节点保持 blocked 并输出原因与下一步（审计事件 `node.resume-skipped-deterministic`）；条件已消失或分类不在白名单（如 `exit-code`、`invalid-artifact`、`timeout`、`human-rejected`）时照常重跑，且重跑提示词注入最近一次门禁失败的类型与分类。新增 `tekon resume --gates-only`（Web `project.resume` 同步支持 `gatesOnly`）：只重跑门禁不重跑 agent，选项经新增的 `jobs.resume_options` 列持久化跨进程传递；节点无完成 agent 记录时以 `GATES_ONLY_NO_AGENT_RUN` 拒绝。
- 人工驳回接入返工链路（PD-18）：human gate 支持模板字段 `reworkTargetNodeId` 声明返工目标（解析期校验为节点直接上游，内置 bugfix/plan-only 已声明）；驳回后 resume 按声明对目标节点返工，决策备注作为反馈注入返工提示词，返工后重跑评审并产生新的 pending 决策（同一驳回只返工一次），不再盲目重跑被驳回的评审节点。人工决策新增 `request_note` 列与 `requestNote` 字段，把门禁请求上下文与决策备注分离，approve/reject 覆盖备注不再破坏审批摘要的命令/风险解析（旧行自动回落 note）。执行计划完整性校验接受 human-rejected 作为合法返工授权来源；合同 6 由 `it.fails` 占位转为真实 e2e 回归。
- 独立审查加固（同次发布）：人工返工补发 `gate.rework.attempt` 审计事件，动态返工节点由此通过二次 resume 的计划完整性校验（此前返工后再次恢复必然 `nodes.unproven` 卡死）；人工返工失败与 `--gates-only` 守卫拒绝都把工作流/节点收敛回 interrupted/blocked，不再谎报 running；完整性校验新增 human 返工目标与模板 `reworkTargetNodeId` 一致性断言；spawn 前取消的门禁归类为 `cancelled` 而非 `rejected`，不再被 resume fail-fast 误判为确定性策略拒绝；已物化冻结门禁的 missing-command 提示改指 `--rebind`/新运行而非死路；Web 决策投影顶层 `requestNote` 旧行回落与 core 对齐。

## 0.31.0 — 2026-11-16

- 工作流角色和产物类型开放命名（PD-06 子项 1–3）：模板里的 `role` 和产物 `type` 不再限制在内置枚举，任何 kebab-case 标识符（如 `writer`、`essay`、`weekly-report`）都能声明并在节点间传递；内置研发角色和 21 种内置产物保留专用校验，自定义产物类型回落通用 Markdown payload 校验（仍要求非空 title/body）。`ci-status` 改为显式的交付保留类型，agent 产物清单继续拒绝声明，安全边界从“枚举漏配的意外保护”变为明确规则。
- 节点支持自带 `prompt` 字段：模板节点可声明提示词，经执行计划落库到 nodes 表（新增可空 `prompt` 列，旧库自动加列），运行时注入该节点的 agent 提示词，resume 后保持一致。
- 角色管理放开自定义名字（PD-10 角色名部分）：`tekon role create <name>` 对非内置名字生成最小角色脚手架（agent.yaml + system.md），内置角色仍走整目录复制；`tekon role show goal` 不再被 CLI 的枚举副本拒绝；`role list` 能列出项目目录下的自定义角色，非标识符目录忽略。角色 ID 必须是小写字母开头的 kebab-case 标识符。
- 返工一致性：声明了节点 `prompt` 的节点被 changes-requested 返工时，节点指令在同进程返工提示词、落库返工节点和 resume 重建计划三条路径保持一致，评审反馈在节点指令之上叠加；自定义角色在 role-scope 门禁上 fail-closed（现役引擎与 legacy registry 两套实现均有测试守护）。
- 模板解析期直接拒绝把交付保留类型 `ci-status` 声明为节点产物，报错说明该类型由 Tekon 交付机制自产；Web 角色列表与 CLI 复用同一 kebab-case 标识符过滤，不再显示 `.DS_Store` 类非角色目录。
- 删除从未实现的 `parallel` 阶段字段（CD-24）：旧模板里残留的 `parallel` 键会被接受但忽略，解析结果、运行计划和发起页不再出现"并行阶段"标识，阶段始终按依赖顺序串行执行；节点级 `dependsOn` 不受影响。
- reviewer 节点与 Gate 变为可选（PD-06 子项 4）：不再要求模板必须包含 reviewer，产出 `code-changes` 的节点也不再强制带 build/lint 门禁，治理约束完全由模板自身内容表达；旧的 `governance` 字段保留解析兼容但不再生效。内置交付模板的角色、产物和门禁不变。
- 产品合同同步（PD-06 子项 5、CD-39）：AGENTS.md 把"角色/产物/Gate 是产品合同"改写为"内置模板的默认约束"，补全 core 模块描述；README 与产品范围文档去掉"固定流程/固定模板"表述，反映可自由定义的工作流模板。
- 手写仓库命令视为授权（PD-04）：门禁要执行的用户手写命令（模板内联或 repo-profile 绑定）自动进入该门禁的命令授权，`python3`、`make` 等非 Node 仓库的工具不再被固定 allow-list 拒绝；shell 元字符、网络命令、递归强制删除、force push 等固定拒绝规则仍然先生效。新增共享裁决函数，CLI `workflow preflight` 与运行期 Gateway 使用同一判定，预检的 `rejected` 状态能准确预测运行期结果，不再"预检 resolved、运行被拒"。
- 受理期阻断缺失命令（PD-04）：新运行所需的必填 `commandRef` 在 repo-profile 中缺失时，受理直接失败并给出补全或标记 `notApplicable` 的修改示例，不创建运行、不调用 agent（CLI 与 Web 均生效，Web 返回 400）；`security-scan` 缺失有内置扫描兜底，不阻断；历史冻结计划的执行语义不变。
- 旧计划兼容（CD-24 修复补强）：在 `parallel` 字段删除前冻结的 v2/v3 计划快照（含真实 R27 归档证据）仍可正常校验和恢复——投影对比前对称剔除遗留的 `parallel` 与 `digest` 键，计划摘要（digest）仍按冻结原字节做哈希认证，防篡改能力不降级；校验通过后回传的是经认证的冻结 digest 而非重投影的新 digest，因此 DB 级恢复链（`validateAndBuildExecutionPlan` 的 plan.digest 复核）与 `classifyExecutionBinding` 仍识别原计划身份（v3=frozen、v2=legacy-unbound），不会误判 invalid，历史冻结计划的执行语义保持不变。
- 预检/运行裁决一致性补强（PD-04）：CLI `workflow preflight` 对 `commandRef` 解析出的非基线工具（如 `python3`、`make`）现在与运行期同判为已授权（resolved），不再出现"预检 rejected、运行放行"；`preflight` 与 `doctor` 的门禁分类改为直接复用运行期 `commandBindingBehavior` 规则，human/schema/independent-review 等语义门禁携带的命令引用（缺失或已解析）统一显示 `not-command-gate`，不再误报 missing 或对永不执行的命令做网关拒绝，与受理期阻断规则严格对齐。
- 节点工作区三态（CD-09）：模板节点可声明 `workspace: worktree`（默认，隔离工作树，历史行为）| `in-place`（直接在仓库工作区执行，不建 worktree，支持非 git 目录）| `none`（禁止改源码）。文件权限不再从 `code-changes` 产物推断，而由该声明驱动：agent 提示词的源码编辑指引、finalize 裁决都按 workspace 生成；内置 Goal 模板显式声明 `none`，保留其历史只读语义。`none` 节点违规改源码时 finalize 抛可恢复错误（不进终态、不释放租约，审计事件带改动路径、工作树/快照位置与恢复指引），用户回滚后 resume 直接重试 finalize 而**不再重跑 agent**；同一节点首次 agent 失败/中断后再执行时，已释放的合成租约会被重新激活并为 none 节点重拍源快照基线，none 强制力在新一代执行中依然生效、带 gate 节点也不会因租约失活而卡死；合成租约（in-place/非 git none）在 release 后冷启动 resume 幂等复用、不报主键冲突，终态证据被正确识别。非 git 目录用文件快照（相对路径 + sha256 + 权限位，排除 `.git`/`.tekon`/`node_modules`）做源修改比对；worktree/repair 在非 git 目录抛可读的 `WORKSPACE_GIT_REQUIRED` 而非原始 git fatal。旧库自动加 `nodes.workspace` 列并默认 `worktree`，旧冻结计划快照缺省补 `workspace` 且 digest 防篡改不降级。`in-place` 与无交付分支的非 git 运行，PR 交付前置拦截（`DELIVERY_WORKSPACE_UNSUPPORTED`）。

## 0.30.0 — 2026-11-13

- Web 运行控制：blocked、interrupted、pending 等任何非终态运行都能在 Web 上直接取消（以前只有 running、paused 可以），interrupted 状态统一显示“已中断，需恢复”，不再出现“待输入/等待输入”这类与详情页不一致的标签；会话列表和运行表共用同一套状态标签，每个运行只显示一个徽章。
- Web 默认代理：发起运行不再写死 `codex`，改为读取仓库 `.tekon/config.yaml` 的 `defaultAgent`（与 CLI 一致，未配置时默认 `claude-code`），发起表单用服务端返回的默认代理初始化；预览和受理按同一代理计算，计划摘要一致。
- Web 写权限：Web 发起的写节点与 CLI 使用同一基线（`acceptEdits` 加角色的 `--disallowedTools`），headless 下普通文件编辑不再被只读默认拒绝；只读的 draft 路径不变。旧版本 Web 运行的快照仍是只读 `on-request`，恢复到写节点时会提示新建运行。
- Web 审批队列：`/advanced/approvals` 列出当前项目下所有运行的待审批决定，不再只看最新一个运行；每条决定带所属运行和恢复信息，按各自的 runId 批准或拒绝。在会话侧栏批准或拒绝后，全局审批队列现在同步刷新，不再显示已决定的陈旧条目。
- Web 运行前检查：发起和恢复运行后，若未检测到登录或有其他非阻断预警，会在页面提示，并列出透传的环境变量名；Provider 未安装等硬性失败仍在发起前直接拒绝。
- Web 受理预检：`.tekon/config.yaml` 写错时，计划预览、运行受理和受理指纹三个入口统一返回 400 并带 `TEKON_CONFIG_INVALID` 前缀（以前受理指纹入口只给泛化服务错误），空的代理名在 HTTP 入口即被拒绝。
- Web 就绪度：运行详情顶部徽章反映任务本身是否通过（工作流结果），交付包、PR 准备、PR 创建、远程 CI 等交付阶段在没有证据时显示“未开始”，不再计入失败；QA 签收和安全扫描属于任务结果，未通过仍计为失败。
- Web 进度页：移除恒为空的“命令进度”卡片（其只扫描运行根目录，而进度文件实际写在 commands/gates/节点目录），保留工作流进度和门禁时间线；`progress.list` 接口保留给其他调用方。
- `/advanced` 旧仪表盘移除，访问时直接重定向到 `/advanced/runs` 运行列表。
- 节点和命令的输出脱敏后按行实时写入日志，运行中可以用 `tail -f` 查看，内存占用不再随输出总量增长；单行上限 1MB，超出时分段写入。跨数据块的中文等多字节字符不再乱码。
- `progress.json` 在持续输出时最多每秒更新一次，心跳和结束时照常写入。
- Tekon 进程被强制结束后留下的 agent 等子进程，会在另一个 Tekon 进程回收该任务时结束：核对启动时间一致后先 SIGTERM，5 秒后 SIGKILL，结果写入运行审计 `job.process-group`。进程启动后不到一个心跳就被结束的、以及首进程已退出的进程组不处理，见手册 §7。
- 脱敏：值写在键的下一行时（如 `password:` 换行后的值）也会脱敏；私钥块每行带前缀（`cat -n`、`grep -A`、时间戳）时整块替换。

## 0.29.0 — 2026-11-12

- 新增 `tekon clean [--run-id <id>] [--dry-run] [--yes]`：清理已结束（passed、failed、cancelled）且没有未结束任务的运行留下的 worktree，以及运行租约记录的节点分支 `tekon/<runId>/…`。不带 `--run-id` 时先列出，加 `--yes` 才执行；`--dry-run` 只预览。保留 `tekon-delivery/<runId>` 交付分支、`.tekon/runs/` 下的证据、审计记录和不属于任何运行租约的目录；运行结束时不会自动清理。未结束的运行不能清理，报错且不改动。结果写入运行审计 `run.cleanup`，个别项目没清理掉时退出码为 1，运行状态不变。
- Web `project.clean` 按同样规则清理，确认字面量改为 `'clean-terminal-runs'`，支持 `dryRun`，返回各项数量（以前固定拒绝）。
- 动态工作流预览不再在系统临时目录留下目录。
- 任务认领：CLI 只执行自己发起或恢复的任务，不再自动接手 Web 或其他 CLI 进程排队的任务（包括 Web 的自动交付准备）；Web 不接手 CLI 发起的任务。CLI 受理后退出、还没执行的运行，可以再用 `tekon resume` 或在 Web 上恢复后执行；Web 排队的任务在 CLI 恢复时也一样。升级前排队的任务照常可由 Web 执行。升级后请重启已在运行的 `tekon ui`：旧版本的服务仍会接手 CLI 的任务。
- 租约：进程被挂起（休眠、调试器暂停）超过租约时间再恢复时，先续租自己的任务，并给其他进程一个心跳的时间续租，再回收过期任务，不再把自己仍在执行的任务判为中断。中断事件记录原因、原 owner、租约时间和判定所用的截止时间。限制：同一仓库同时有两个 Tekon 进程时，一个被挂起与它已经退出无法区分，另一个仍会在租约过期后把任务标为中断，可按手册 §7.1 恢复；系统时钟往回调会推迟回收。

## 0.28.0 — 2026-11-11

- 运行前检查：新增 `tekon doctor`，列出配置、每个 Provider 是否安装和认证方式（不显示账号信息）、默认 workflow 的检查命令，只报告不修改。CLI 和 Web 发起、恢复运行前都会检查 Provider：命令不在 PATH 里时直接拒绝，不创建运行；批准人工 Gate 时先检查再记录决定。CLI 在没检测到登录时提示，并写出认证方式和透传的变量名；Web 事件流在运行开始和恢复时列出透传的变量名。
- 失败原因：Provider 失败按原因归类（未安装、未登录或凭据无效、配置无效、非零退出、超时、取消、Tekon 停止时中断、等待审批），`run`、`status` 和 Web 事件流写明原因和下一步，只有非零退出、超时和 Tekon 停止时中断先建议 `tekon resume`。自动修复节点遇到未安装、未登录或配置无效时不再重复尝试，原因同样显示。Claude 退出 0 但结果标记错误时按该错误归类。`run` 的第一行按结果写已完成、已暂停、中断、失败或已取消；`review` 在运行未完成时先说明，并列出各节点状态，没执行到的显示“未执行”。
- 仓库配置：`.tekon/config.yaml` 统一读取，YAML 写错、字段名拼错或值不对时直接报错，不再静默回退。CLI 在未配置 `defaultAgent` 时默认用 `claude-code`（以前是 `codex`；Web 发起的运行暂时不读 `defaultAgent`，仍默认 `codex`）。`init` 写入 PATH 里第一个找到的 Provider（先 `claude` 后 `codex`），已有的 `config.yaml` 不再覆盖。
- Provider 环境：新增 `providers.<provider>.passthroughEnv`，把指定的环境变量名额外传给 Provider；会改变程序加载方式或由 Tekon 控制的变量不能透传。Codex 改为只收到固定的一组变量加透传变量。
- 行为变化：Codex 不再默认带 `--profile internal`，需要时在配置里写 `providers.codex.profile: internal`；升级前启动的运行恢复时仍用 `internal`。`codex.profile` 必须以字母或数字开头。升级后请重启已在运行的 `tekon ui`。退回旧版本后，0.28.0 创建的运行不能恢复，需要重新发起。
- 修复两个评审要求返工同一节点时返工节点 ID 冲突的问题；升级前因此中断的运行可以直接恢复。

## 0.27.1 — 2026-11-11

- 开发命令：`pnpm test --run` 先构建全部包再跑测试，命令行的真实进程测试总用最新产物，不用再另跑 `pnpm --filter @tekon/cli test:e2e`（Web 的 Playwright 测试仍单独运行）；`__manual__` 目录仍不进默认入口。
- 内部清理（不改变运行行为）：Gate 引擎接口只保留执行检查，自动修复节点的创建移到工作流内部；测试共用一份假 Codex，并新增假 Claude 和隔离 PATH 与环境变量的命令行运行助手，供后续测试使用；Web 测试数据可以按需关掉检查、交付和审计数据。

## 0.27.0 — 2026-11-09

- 安全加固：
  - 日志、事件和产物的凭据识别规则补全并分为两档：高精度规则会拒绝写入产物、让安全扫描 Gate 失败；较宽的规则只做脱敏，覆盖带键名的密码、token、Cookie、命令行参数等任意长度的值，尽量不改写函数调用、比较、类型注解和占位符（只影响日志展示）。Web 界面先走同一套规则再做自己的脱敏。
  - `tekon init` 在 git 仓库里把 `.tekon/` 写入 `.git/info/exclude`（已被忽略时不写，写不进去时只警告），不改 `.gitignore`；已初始化的项目可在仓库根目录执行 `echo '.tekon/' >> "$(git rev-parse --git-path info/exclude)"` 补上（重新 `init` 会重写 `config.yaml`）。
  - Web 服务只响应发往 `localhost`、`127.0.0.1`、`::1` 的请求，所有接口都校验来源，通过局域网 IP、反向代理域名或云 IDE 端口转发访问会返回 403（SSH 等转发到本机 localhost 不受影响）；会话令牌校验合并为一份。
  - `tekon ui` 默认直接服务构建好的页面，使用不允许内联脚本的 CSP；Vite 开发模式改为 `TEKON_WEB_DEV=1` 时启用。

## 0.26.4 — 2026-11-09

- 修复开发依赖的已知漏洞：vitest 和 `@vitest/coverage-v8` 升到 4.1.12（随之移除有漏洞的 tinypool、minimatch、brace-expansion），删除已无作用的 brace-expansion override；vitest 与 coverage 插件同钉 4.1.12，coverage 显式列出源文件以保留未测文件。只影响开发和测试，不影响安装后的 `tekon`。
- 适配 Vitest 4：对已是 mock 的方法再 `vi.spyOn` 会返回同一个 mock，`gate-shutdown` 测试改为直接包装底层实现，避免递归。

## 0.26.3 — 2026-11-09

- 升级有已知漏洞的依赖：vite 7.3.7、zod 4.6.7、source-map-js 1.2.2，生产依赖审计恢复为 0 条。
- CI 精简为一个 workflow，`CI OK` 汇总全部任务作为合入检查；Playwright 固定在 `ubuntu-24.04` 运行。
- 依赖审计只在依赖、审计脚本或 workflow 变化时运行，不再拦截无关 PR；新公布的漏洞由 Dependabot 告警提示。
- CI 只测 Node `engines` 下限 `20.19.0`、`22.12.0` 和主版本 24，不再单独测 `22.19.0`（DSH 的宿主下限仍由 DSH preflight 检查）。
- 开发命令：`pnpm lint` 现为 `pnpm -r typecheck` 的别名（内置模板的 lint 门禁使用它），子包不再各自定义 `lint`。

## 0.26.2 — 2026-11-09

- 修复 Claude Code 节点在 macOS Keychain 登录下报未登录：Claude 子进程现在会收到登录用户、代理变量、`NODE_EXTRA_CA_CERTS` 以及 `ANTHROPIC_*`、`CLAUDE_*` 变量。
- 行为变化：以前 key 会被剔除，Claude 总用订阅登录；现在 shell 里有 `ANTHROPIC_API_KEY`、`ANTHROPIC_AUTH_TOKEN` 或 `CLAUDE_CODE_OAUTH_TOKEN` 时，Claude 会改用它们，计费方式和账号会随之改变。Claude 在节点里执行的命令（包括免审批的 `npm test`、`npm run build`）也能读到这些变量；Tekon 自己运行的检查命令仍拿不到。处理不信任的仓库时，不要在 shell 里放 key。
- 修复默认 `standard-delivery` 流程中，评审提出修改并返工成功后，run 卡在 PMO 流程检查点的问题。返工节点的产物和检查结果记在原节点上，流程完整性检查不再要求返工节点单独提供证据，返工节点仍须完成。

## 0.26.1 — 2026-09-08

- 产物导入失败保留可诊断的原因，区分缺失 manifest、非法格式/schema 与必需产物缺失；补齐 JSON 序列化提示和历史租约冲突的人工处置说明，保持严格校验与原恢复边界。
- 明确发布问题的影响与阻断条件，在默认入口披露本轮 Codex/DSH 真实验收缺口；补丁不承诺模型永远生成合法产物，也不自动裁决历史租约冲突。

## 0.26.0 — 2026-09-08

- 运行概览合并重复检查列表，失败项优先展示，保留通过计数、建议和全部证据；运行操作回执在通知消失后仍可查看。
- 修复审批备注的可访问名称、异步错误通知语义，以及窄屏门禁诊断的长文本裁切。
- 人工审批使用 pending 状态比较交换，阻止重复或并发审批覆盖已记录决定；Codex/Claude adapter 透传取消信号。
- Claude workflow 为 policy 与 profile 同时允许的有限验证命令生成精确工具授权，保留拒绝/人工审批规则，阻止自定义参数覆盖权限。
- 草稿 AI 澄清显式关闭模型内置与 MCP 工具，移除跳过审批的调用，并修复 Claude JSON 结果解包；失败继续回退静态澄清。
- 阻塞节点重试复用原工作树租约，保留修改并严格拒绝冲突身份；CLI run/resume 在后台任务失败、中断或取消时返回非零及日志指引。
- 合并重复产物类型推导和纯函数测试，修正 macOS 路径别名导致的回归误报。
- PMO 流程检查点直接获得带稳定 gateKey 的 Gate JSON，QA 测试计划明确 method 枚举，减少字段口径错配；保留严格 schema/完整性校验及 QA 的 gateResultId 证据格式。
- 精简角色与仓库指令，明确节点产物协议和 Gate 验证分工；现行文档统一到产品、设计、运行时合同和手册，历史评审保留正式证据索引与 Git 快照。
- 角色工具提示、顶层命令治理与 Provider/宿主隔离分别说明；完整外部副作用隔离不属于本版承诺。验收范围与限制见发布审核记录。

## 0.25.1 — 2026-09-07

- 保留用户手册 12 章与原有小节结构，重写操作说明，纠正草案、Provider 与恢复相关旧用法。
- 重做手册 HTML：浅色排版、章节目录、连续阅读、代码复制与窄屏布局；正文与 Markdown 同步。
- 精简 README，以流程图、操作表和 Web 实际截图介绍上手路径；完整参数与限制转到手册和产品范围。

## 0.25.0 — 2026-09-07

- 修复初始 queued Job 暂停后的恢复竞争：原子复核后复用仍排队的原 Job；已排空时按正常恢复入队，终态和已有活动执行保持不变。
- Run/Session/列表共用暂停与恢复请求反馈，错误保持可见，终态竞争反馈在控件移除后仍可查看。
- 修复 Web 证据链接仅改变地址片段、未打开实际内容的问题：定位产物、门禁日志、审计事件及交付章节，缺失或读取失败时显示原因。
- 修复窄屏检查证据与长链接裁切，以及侧栏显示断点处运行列表撑出页面的问题；列表保留局部横向滚动。
- 新增手册暂停、取消与恢复章节；归并产品范围、运行时与 Web 运行控制合同并提供 HTML，已完成过程计划移出工作树，历史证据链接保留固定快照。
- DSH tested CLI pin 仍为 `0.1.2-alpha.3`；顶层版本不锁定传递依赖树，新版完整树及 L2/L3、持续协作、完整导出继续独立验收。
- 正常关停打断 Gate 时保留已完成 Agent 和对应工作树，显式恢复从 Gate 继续；已完成自动修复的工作树关联支持服务进程重启后恢复，缺失或歧义时明确阻断。关停/取消不再被误判为质量失败而触发自动修复。主动取消仍为 cancelled 终态，不可恢复。

## 0.24.1 — 2026-09-06

- 修复初始 queued Job 被暂停后仍执行的路径：暂停状态下排空初始 Job 而不运行 Agent/Gate，保留原 Run 供显式恢复。

## 0.24.0 — 2026-09-06

- 取消意图已持久化但控制投递或观察更新失败时，允许同 Run 重试，并由有界后台巡检补发；取消生命周期事件与 Session 状态在同库事务内协调。
- 过期的已认领 Job 转为 interrupted，不自动重跑。退出证据按 Job 记录，历史 stopped 或租约过期不冒充进程退出。
- Web 与 CLI 恢复入口要求确认未知退出的旧 Job；CLI 增加 `--confirm-stopped` / `--previous-job-id`，历史无 Job 使用 `none`。审批已记录但恢复被竞争拒绝时，分别报告两个结果。
- 运行详情和 Session 使用一致的持久恢复信息，保留取消重试与错误说明；通知增加常驻 Live Region，手册补齐 3 秒二次取消确认。
- DSH tested pin 保持 `0.1.2-alpha.3`。完整导出、ACP 持续协作与生命周期安全清理仍未开放；测试与真实 Provider 验收结果以本轮正式报告为准。

## v0.23.1

- **当前页保留已确认回执**：已受理或等待目录恢复的请求，不再因账本重读、另一任务提交、迟到查询或原请求重试失败而丢失 Run/Session 观察入口；目录修复后仍可按原 ID 重试恢复。
- **本地失败不等于受理失败**：浏览器记录更新失败时保留服务端确认，查询其他请求不会抹掉当前未知请求的错误；切换仓库作用域后，旧请求不会因新账本读取失败而留在页面。
- **导航失败可恢复**：默认入口等待异步导航结果，失败时保留输入和原会话入口，显示脱敏提示；导航期间后来编辑的内容不会被旧回调清空。

## v0.23.0

- **发起前检查配置**：Web 默认入口和高级表单展示逐项检查的来源、执行或跳过方式以及缺少命令的情况。点击“刷新检查配置”可查看哪些检查变化；刷新后仍需审阅并再次提交。服务重启或切换上下文后不沿用旧比较结果，配置读取失败时提示先修正文件。
- **执行沿用受理时的检查**：新运行保存实际使用的仓库命令、来源、不适用与缺失决定，后续执行、恢复、修复重试和返工沿用这份记录。普通 CLI 在启动请求时捕获配置；修改当前仓库配置不会替换已受理运行的检查。该绑定不冻结脚本正文、PATH 二进制、依赖或宿主环境。
- **历史绑定状态可见**：Run/Session 详情和 CLI `status` 显示检查绑定状态。历史 v1/v2/无快照运行保留兼容路径，不自动升级；其中使用 `commandRef` 的检查仍按当前配置解析。无效或暂不可识别的记录不会显示为已冻结。
- **目录恢复明确已受理**：目录 `pending` 显示“已受理，等待目录就绪”，`recovery_required` 显示“已受理，等待目录恢复”；任务尚未执行。查询失败保留已经确认的受理身份；结果仍未知时继续查询或重试原请求。
- **列表与审批自动追平**：Session 列表在事件流首次连接、重连后读取最新状态；另一入口的审批决定或新增审批会更新详情卡片。读取期间收到新变化时，旧响应不会盖住新状态。事件日志仍可能缺失后续事件，不能用于完整重建所有运行。

## v0.22.0

本轮完善执行计划绑定、请求身份与启动恢复。以下为功能变更说明；验收和 CI 结果以本轮正式报告为准。

### 用户可见改进

- **原请求可重试**：普通 workflow/Goal 启动前打印 Request ID，CLI 增加 `--request-id`。同一提交意图重试返回原 Run/Session/Job；不同意图复用标识返回 `REQUEST_ID_CONFLICT`，需要另建任务时使用新标识。
- **受理与执行状态分开**：目录未就绪时保留运行身份，显示“创建失败需恢复（尚未执行）”；`status` 增加受理状态、文件状态及 requestId。原请求重试，或启动相应 CLI 命令/Web 服务时恢复目录；未就绪 Job 不被认领，恢复不复活取消或终态运行。
- **Web 待确认请求可找回**：默认入口和高级表单共享查询、同意图重试和计划过期处理。当前标签页的 sessionStorage 账本仅存作用域指纹、意图指纹、requestId 和受理状态，不存需求正文或 token；查询暂未找到记录仍保留原请求身份。
- **完整计划绑定**：RunPlan v2 绑定完整模板、执行模式与确认参数，运行恢复校验持久计划和合法派生节点。预览过期时提示刷新并重新确认；公开预览只展示摘要，不返回内联命令配置。
- **连接状态独立呈现**：凭据与 Provider 分别显示，Provider 可显示检查中、可用、不可用或检查失败，并提供检查时间和重试；按服务端过期时间刷新，凭据有效不等于 Provider 可用。
- **仓库别名兼容**：Web 使用仓库物理路径确定作用域，同仓库历史 alias Project/Workspace 和 Session 保持可见；列表及事件订阅兼容这些历史身份，不合并或重写 ID。
- **预览边界明确**：CLI `--dry-run` 仅支持 `--dynamic`；普通 workflow/Goal 的 dry-run 在初始化前拒绝，动态路径仍不开放实际执行。

### 工程与合同

- **原子受理与审计**：Run 领域记录、必需治理 Audit、三个 Session 开场事件、初始 Job 和请求账本在同一 SQLite 事务内提交；目录准备后置并可恢复。常规 Audit 追加也在事务中分配单调时间和链头，避免跨进程追加分叉。后续 Session 事件仍属 best-effort 投影，不扩张为全域 outbox。
- **运行时依赖审计集合修正**：Web 正常启动使用的 `tsx`、`vite`、`@vitejs/plugin-react` 归入 dependencies，让生产依赖审计覆盖实际启动链；保留无有效审计结果即失败的策略。此调整不代表发现了新的具体漏洞。
- **保留长期边界**：DSH tested pin 仍为 `0.1.2-alpha.3`；持续协作、OS 级隔离、完整导出/retention/purge、全域事件事实源及全部执行环境绑定仍属于后续范围。

## v0.21.0

本轮依据第二十二轮复审收口可确定性验证的安全与合同缺口。DeepSeek Harness tested pin 继续保持 `0.1.2-alpha.3`；官方 `0.1.3-alpha.1` 仅作为 ACP/SessionHandle 后续技术输入，不据“最新”直接升 pin。

### 用户可见改进

- **物理清理入口 fail-closed**：Web `project.clean` 与 CLI `tekon clean` 暂停全部物理删除。Web 在认证、确认字面量、runId 格式和仓库 scope 校验后记录 `project.clean.suspended` Audit，再返回 `CLEAN_SUSPENDED`；CLI 固定 exit 1、只写 stderr。run/worktree 目录均保持不变，完整 export/retention/purge 继续由 #18/#33 承担。
- **连接状态不再等待可选 DSH**：`project.health` 只验证 Web Session token；TopBar 在凭据有效后通过独立、受认证且有界缓存/single-flight 的 `project.providerHealth` 异步获取 dsh-headless 可用性。Provider 失败不会把有效凭据误显示为无效，原始进程错误、路径和代理信息不会返回浏览器。
- **计划摘要拒绝静默漂移**：`SessionService` 顶层 `planDigest` 进入 `WorkflowEngine.prepareRun`；input/options/canonical plan 的 digest 在任何目录、数据库或 Audit 副作用前做一致性校验，不一致返回 `PLAN_DIGEST_MISMATCH`。

### 工程与合同

- **Production Audit 分类重试**：CI 改由可测试脚本解析 pnpm 10.12.1 JSON；只有有效零漏洞结果成功。已确认 Advisory、零退出但空/坏 JSON和未知错误立即失败，只有无有效结果的 timeout/DNS/reset/HTTP 5xx 可重试一次。
- **Node floor 精确验证**：兼容矩阵从 minor 浮动值改为精确 `20.19.0`、`22.12.0`、`22.19.0`，Node 24 保持 `24.x` 最新补丁，并在 setup 后断言实际解析版本。根 `engines` 范围本轮不变；Node 23/25/26/future major 不因开放上界被表述为已验证。
- **正式文档恢复双格式**：第二十二轮报告与本轮执行方案均提供同步 Markdown/HTML，人审版本不再以减少镜像为由违反仓库交付规则。

## 历史更新记录

[0.20.6 及更早版本的完整记录](https://github.com/zesming/tekon/blob/86a3d48fcf54ea663b1ce3bdf86595187a425d1e/CHANGELOG.md#v0206)保留在固定 Git 快照中，包括当时的验证范围、失败记录及复审批注。旧的 Unreleased 和多轮评审过程不再混入当前发布清单。

现行能力、限制与技术决策以[文档索引](docs/README.md)为准；历次正式验收见[证据索引](docs/reviews/current.md)。历史结论不代表本次版本已经验收。
