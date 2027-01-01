# Tekon 现行产品范围

2027-01-01 · 适用 `v0.51.0`，当前版本以根 `package.json` 为准 · [文档总索引](../README.md) · [用户手册](../manual/tekon-user-manual.md) · [运行时合同](../technical/tekon-runtime-contract.md) · [运行控制设计](../design/tekon-run-control-design.md) · [ADE 产品蓝图](tekon-ade-product-blueprint.md)

> 本文只记录已落地、有代码与验收证据支撑的能力和当前未开放项。Tekon 的长期定位（跨设备、跨 Agent 的多角色工作流 ADE）、分期路线与目标对象模型见 [ADE 产品蓝图](tekon-ade-product-blueprint.md)，蓝图中的规划项不构成当前能力承诺。

## 用户与价值

Tekon 面向需要把研发需求推进到可审阅交付材料的仓库维护者。用户提出目标、确认计划与风险，Tekon 按工作流把任务拆给不同角色，并为每个节点选择本机已安装的 Agent（Claude Code、Codex、Antigravity `agy` 等）执行；节点在隔离 worktree 或只读快照中运行，Tekon 收集 Artifact、Gate、交接文档、Audit、diff 和 PR 准备包。用户依据证据决定是否创建 PR、合入和上线。

适合边界清楚、能用仓库命令验证的功能开发、缺陷修复、测试、文档和调研任务。自 `v0.51.0`（M4-G2）起，Tekon 已落地 ADE 蓝图 M1a–M3 与 **M4-G0 + M4-G4 + M4-G2**：**M1a 本地 ADE 核心**、**M1b 随身控制面与飞书 IM**、**M2/M4-G0/M4-G4 跨 OS 分布式执行节点网（`tekon worker` 含一等执行位置自动派发 `placement`、跨边界三元组审批、增量 Git Bundle 回写与并行混合 Fan-in 汇合、实时脱敏进度、单任务取消与 Run 取消下传、心跳登录态、失败现场保留与 WIP 分支拉回、以及 `execution_token_v1` 停止回执与人工退出确认快照）+ L2 工具同步 + Run 级硬熔断**、**M4-G2 受限 `orchestrator` 主控主体与 8 条受控主控命令（`tekon orchestrator`、默认拒绝隔离、权威确定性优先失败分类、正交人工提问与双层审计链）**，以及 **M3 开放 ACP 生态、强容器沙箱、多用户 5 角色 RBAC、跨任务项目记忆、Eval 模型推荐、实时流式 Steer、脱敏只读导出与可恢复留存清理**。剩余未开放能力（含 M4-G3/G1 规划项与容器/宿主进程安全限制）见下文[尚未开放与独立工作项](#尚未开放与独立工作项)；`v0.48.1` 起 Web 设置归并为 `工作流`、`角色`、`环境与工具`、`远程与 IM`、`节点与治理` 5 个页签，旧设置路由自动映射。

## 已开放的路径

| 场景 | 用户操作与得到的结果 | 判断结果 |
| --- | --- | --- |
| 受控交付 Deliver | Web 入口或 `tekon run` 默认进入轻量 `lightweight-delivery`（plan→实现→人工确认）；`standard-delivery` 等其他内置或自定义模板需显式选择 | 审阅角色产物、Gate 和 diff；Run 通过不等于 PR/CI 已就绪。能否交付由冻结计划中的模板 `delivery:` 声明裁决：五个产代码模板可按自身声明走向 PR，轻量/plan-only/goal 没有声明，结构性不可交付、不会自动产出 PR，Web Prepare 按钮禁用并显示原因 |
| 开放 ACP 生态、强容器沙箱、团队 RBAC 与治理（M3） | Web「设置 → 节点与治理」（旧路由 `/settings/ecosystem` 自动映射）或 CLI（`tekon user` / `memory` / `export` / `retention` / `eval recommend`）：一键探测本机 ACP 服务端握手（实测 `agy acp --stdio`）、查看容器强隔离预检、管理 5 角色团队成员及角色派生令牌、沉淀跨任务项目记忆、按 Eval 推荐模型、导出带 SHA-256 `manifest.json` 的脱敏只读 Run 证据包及执行 3 态可恢复生命周期留存清理 | 自定义 ACP 规格仅读取用户级 `~/.tekon/agents.yaml`；强容器模式（`sandboxMode: 'container'`）在无 Docker/Podman/Apple container 时按 fail-closed 拒跑绝不降级至宿主机；多项目成员令牌自动取最小角色且禁用原子吊销全部关联主体；实时流式 Steer 需经协议协商与显式 ACK 确认且定向约束严格隔离于目标节点；留存清理通过 SQLite `retention_locks` 互斥、3 态隔离提交并永久保留 `audit_events` 哈希链 |
| 跨 OS 分布式执行节点、一等执行位置与 L2 工具同步（M2 + M4-G0 + M4-G4） | 在任意 macOS / Linux / Windows 主机通过一次性注册码（`tekon worker token-create` / `enroll` / `start`）纯出站接入 Hub（零入站端口）；工作流节点与角色支持声明 `placement`（`local`/`pin`/`prefer`/`any-remote`）由调度器直接自动派发至远端 Worker（不再借道外部交接），在 Web 工作台或 CLI（`tekon worker approve`）执行三元组跨边界审批，并支持 `cancel` / `progress` / `pull-wip` / `show-attempt` / `ack-exit` / `ack-legacy` / `ack-exception`、`project relocate-lock` 及 `tekon tool list\|add\|remove\|sync` | 专用 `worker` Principal 硬隔离控制面 RPC 与 SSE；全部任务信封经 Hub Ed25519 签名并受 Worker 本地 `~/.tekon/worker.yaml` 策略硬上限约束；Hub→Worker 下发初始代码快照（128 MiB 上限、SHA-256 与提交双校验）；Worker 隔离 `GIT_DIR`/`GIT_WORK_TREE` 执行后经 `writeback_v1` 回传 `sourceCommit..head` 增量 Git Bundle（20 MiB 上传上限），串行提升交付分支、并行混合波次按 `writeScope` 互斥并在 `merge` 节点自动 Fan-in 汇合展示于 Run Diff；支持 `execution_token_v1` 停止回执、分维度补报与 v12 遗留预占自动恢复 |
| 主控命令接口与 `orchestrator` 主体（M4-G2） | Web「设置 → 远程与 IM → 访问令牌」或 `tekon orchestrator token create\|list\|revoke` 签发绑定指定项目的 `tko_...` 主控令牌；外部或自动化主控通过 `tekon orchestrator cmd <status\|propose-blueprint\|revise-blueprint\|retry-node\|reassign-node\|pause\|cancel\|ask>` 或 8 条白名单 RPC 操作 Run，人工在工作台蓝图卡片、提问卡片或 `tekon orchestrator answer` 确认与答复 | 主控主体默认拒绝所有非白名单 RPC、`/api/worker/*` 与 `/api/sessions/*`，不可审批、确认蓝图、push/创建 PR、跨信任域批准或跨项目访问，所有越权/吊销拦截写入 Hub 哈希审计链；所有变更命令强制幂等键与版本 CAS，蓝图提议与修订一律落入人工确认并显示唯一主控来源徽章；重试与改派仅允许瞬时故障（429/5xx/网络/租约过期），确定性失败（认证/额度/权限/未安装/上下文超限/超时）严格拒绝并转人工 |
| Run 级硬熔断（M4-G0） | 发起 Run（`tekon run --max-tokens/--max-cost/--max-attempts/--max-reassignments/--max-fanout`）或运行中通过 `tekon run budget` / Web 任务详情查看与调整 Run 级预算上限 | 统一按 token、估算费用、attempt 次数、改派次数与并行扇出数实施预占与实结（含本地容灾链、返工循环与跨库远端 Worker Outbox）；触顶确定性将 Run 转入 `paused`（`budget_exceeded`）并通知人工，永不自动放宽 |
| 随身控制与飞书 IM（M1b） | `tekon pair create` / `tekon device list\|revoke` 或 Web「设置 → 远程与 IM」生成单次配对链接（`#pair=`），手机 PWA 自动兑换并在「待我处理」跨项目收件箱轻量审批/约束注入；Web Push 仅发脱敏标题与状态；`tekon im` 与飞书纯出站长连接支持指令与交互卡片，`tekon im config` 或同一页签可保存飞书 Profile 与自动连接，`tekon ui --lark` 简写启动 | 远程非回环监听强制原生 TLS，反代限回环 + HTTPS `--public-url`；远程高危动作（如创建 PR）须经服务端钉扎 `(projectId, action, resourceId)` 的 Passkey 二次强认证；IM 端硬拒绝高危动作且所有操作写入带 `deviceId`/`surface` 的审计链 |
| 多项目 Hub 与作用域令牌 | 单 `tekon ui` 进程纳管 `~/.tekon/hub/hub.sqlite` 注册的多仓库（Web 切换器或 `tekon project add\|list\|remove`）；签发/吊销作用域令牌（`read/operate/approve/admin` + `projectIds` + `ownerSessionOnly`） | 跨项目请求必须携带有效 Principal 并通过物理仓库指纹校验；旧项目/角色数据接口统一要求 Session 鉴权；吊销后立即返回 401 并切断对应 SSE |
| 多 Agent 工作台与并行 DAG | Web 工作台按节点混排不同 Provider，内置 `devflow`（含 `architect` 角色）、`deep-research`、`quick-dev` 等模板；支持 `dependsOn` + `writeScope` 写域互斥校验的并行 `worktree` 波次与隔离 detached Fan-in 合并 | 节点卡片显示驱动、模型、耗时、Token、缓存命中率与费用；写域重叠在准入期静态阻断，合并冲突暂停保护人工现场，最终通过前校验全量祖先覆盖 |
| 统一 L1 工具链与自动容灾 | `tekon skill\|mcp` 与 Web「设置 → 环境与工具」统一管理 `~/.tekon/tools/tools.lock.json`；角色可绑定技能/MCP 及备选模型链，遇到 429/503/限额触发熔断与备选切换 | 切换备选前对脏工作树做严格 UTF-8 校验与 `0o600` 本地无损归档再重置；人工接管或含二进制/非 UTF-8 路径时 fail-closed 保留现场 |
| Code Diff 审阅与逃生舱 | Web 展示结构化 Run/Node/Live Code Diff，支持行级批注草稿、原子批次打回返工（返工后行号自动迁移），以及一键在本地 IDE/终端或 SSH 远程打开当前 worktree | 批注打回同事务绑定 `triggered_attempt_generation` 与单飞防重；逃生舱仅 `ownerSessionOnly` 可用；人工编辑过的 worktree 受 `releaseLease`/`cleanupRun` 默认保护 |
| 动态编排与 5 级绑定 | 编排角色消费脱敏探测目录（剔除未就绪与 `dsh-headless`）生成蓝图（最多 2 次纠偏），并按「节点显式 > 角色默认 > 编排推荐 > 系统默认」+ 能力/只读准入绑定 Agent/模型/Effort | 每版蓝图与探测目录哈希留存于 `blueprint_versions`；用户可编辑、确认执行或另存为模板 |
| 上下文与协同 | 节点之间通过通用交接摘要和固化文档（按版本保存，支持 Diff、Pin、安全导出）传递信息；支持锚定压缩与归档挂载、同角色会话复用、确认点、定点上游返工、单节点换模型重试、运行完成后的多轮追问 | 上下文检查器展示节点实际收到的上下文；同角色复用默认无状态，显式 `reuse` 需同时满足四个条件才走增量 Prompt |
| 跨 Agent 外部交接 | 节点可声明 `requires` 与 `executionTarget`（`local`/`external`/`human`）。路由顺序为本机确定性模拟器 CLI > 本机 Agent > 外部交接；缺少能力时生成交接包并暂停在 `awaiting_external`，在 Web 卡片或 `tekon handoff show\|export\|submit\|reject` 回传结果和截图/录屏/日志 | 回传会校验 `handoffToken`、有效期、输入指纹/提交绑定、幂等键并做凭据扫描；证据通过后续跑下游。`external` 节点可由匹配的在线 Worker 自动认领（回传同样不含代码改动），否则需人工把任务包交给外部执行端 |
| 可靠发起 | 审阅执行计划、仓库检查和风险后提交；保存 Request ID | 同一意图重试会找回原 Run/Session/Job；“已受理”和“已执行”分开展示 |
| 中断与恢复 | 暂停请求在活动步骤边界生效；取消记录意图并停止受管理执行；显式恢复原 Run | 查看持久状态、旧 Job 退出证据和当前恢复结果；退出状态未知时需人工检查确认 |
| 审批与交付 | 查看证据后批准 human gate 或工作台确认点（带版本 CAS，过期返回 `CHECKPOINT_STALE`）；准备 PR 包；显式批准 push/创建 PR | 审批记录、实际运行状态、PR URL 和 CI 证据分别核对 |
| 执行回溯与审计 | 每次节点、规划、追问、外部交接尝试都落盘脱敏 Prompt 与 `context-manifest.json`，关键状态写入 `audit_events` 哈希链 | `verifyDetailed` 区分“链完整但没有覆盖”和“有效覆盖”；回溯证明执行记录，不证明产物正确 |
| Goal 实验 | `--goal` 使用内置 Goal 模板；实验性 DSH 只用于此路径 | 单次目标结果，不冒充完整 Deliver 或持续对话 |
| 观察与诊断 | Session feed、工作台时间线与上下文抽屉、Run 详情、审批、交付和 eval 页面；`tekon doctor` 与 Web「设置 → 环境与工具」显示本机 Provider 版本、登录状态与模型清单 | feed 是观察投影；结论以领域记录和实际产物为准 |

Profile `human-web` 保留人工点；`autonomous-delivery` 在常驻服务中可自动准备已通过运行的交付包，但不会自动 push 或创建 PR。CLI 退出后不承诺后台自动准备。Goal 不绕过 Deliver 的治理要求来生成已验证的交付结论。

## 已接入的 Provider

| Provider | 状态与边界 |
| --- | --- |
| `claude-code` | 原生 CLI；`workspace: none` 只读节点禁用 `Edit`/`Write`/`NotebookEdit`，Bash 只放行 `git status/diff/log`，采用 stdout + 末尾交接块输出契约 |
| `codex` | 原生 CLI，默认输出 JSON；只读节点使用 `--sandbox read-only`；协议错误统一拦截，不降级为成功 |
| `agy`（Antigravity） | 原生 CLI，经 stdin `stream-json` 传入 prompt；支持模型与 6 档 Effort；只读节点使用 `--sandbox --mode plan`，可写节点用 `--mode accept-edits --add-dir`（拒绝软链与越界目录）；非只读 `on-request` 审批桥尚未映射为交互弹窗，按 fail-closed 拒绝 |
| `acp`（通用 ACP 协议） | 标准 JSON-RPC 2.0 NDJSON stdio 客户端（`initialize` 严格校验 `protocolVersion: 1`、`session/new`/`session/resume`、`session/prompt` 严格校验 `stopReason`、`session/cancel` 与协商确认的 `session/steer`）；只读节点以 `-32001 READ_ONLY_SANDBOX_DENIED` 拒绝服务端写操作回调；本机已实测 `agy acp --stdio`（Antigravity ACP Server 1.6.5） |
| `dsh-headless` | 实验性，默认关闭，网络不受限，只能在 Goal 下使用，需显式确认 |
| 自定义 Agent | 只能从 `~/.tekon/agents.yaml` 扩展；项目内 `.tekon/config.yaml` 不能注入可执行命令 |

## 人工控制与失败恢复

push、创建 PR、合入、上线及高危动作保留人工控制。网络不受约束的 Provider 必须显式确认，确认记录写入运行记录。Provider 报错不能降级为 mock 成功；退出码 0 也不能替代 Artifact、Gate 和 readiness 检查。

发起结果未知时，先查原 Request ID，不另建重复任务。目录未就绪时保留身份，修复目录后按原请求恢复。暂停不会立即冻结操作系统进程；取消回执不证明所有进程都已退出。租约过期的已认领 Job 转为 interrupted，等待显式恢复，不会自动重跑旧 Agent/Gate。恢复确认绑定上一代 Job；审批成功但恢复未受理时，继续处理原 Run。

远程使用只建议通过 SSH 本地端口转发访问回环地址（见[手册 §13.6](../manual/tekon-user-manual.md#136-安全边界与远程访问建议)）；Web 写操作校验会话令牌、Host 白名单和 Origin/`Sec-Fetch-Site`。

## 尚未开放与独立工作项

- **持续协作升级路径与全域权威事件日志**：已开放节点边界约束注入、协商确认的 ACP 实时流式 Steer 与运行完成后多轮追问；完整 Collaborate→Deliver 升级路径（[#19](https://github.com/zesming/tekon/issues/19)）与全域权威事件日志（[#13](https://github.com/zesming/tekon/issues/13)）仍为独立工作项。
- **DSH 新发行版本与完整依赖树验收**：[#17](https://github.com/zesming/tekon/issues/17)。tested CLI pin 保持 `0.1.2-alpha.3`，不代表整棵传递依赖树已锁定。
- **宿主容器运行时前提**：强容器沙箱（`sandboxMode: 'container'`）依赖执行机已安装可用的 Docker、Podman 或 Apple `container` 运行时；未安装时按 fail-closed 拒绝降级执行（本次 macOS 验收宿主未安装容器守护进程，强容器执行路径已通过生产执行器集成测试验证，真实容器守护进程端到端压测待具备容器运行时的宿主机补齐）。
- **Worker 执行网与 M4 后续分期未开放项（`v0.51.0` 现状，M4-G0 + M4-G4 + M4-G2 已补齐代码回写、进度上报、取消下传、登录态探测、排队时限、失败现场 WIP、Run 级硬熔断、引擎节点一等自动派发与主控命令接口/`orchestrator` 主体）**：
  - **事件驱动重规划与常驻主控会话（待 M4-G3 / G1）**：领域事件唤醒自动重规划与单调风险包络自动应用（M4-G3），以及常驻主控薄会话/三视图主控工作台（M4-G1）按 M4 后续分期推进。
  - **强容器模式真实 Agent 凭据与出网白名单限制**：默认 `--network=none`；容器只挂载单任务隔离工作区叶子目录，并拦截 `OPENAI_`、`ANTHROPIC_`、`GEMINI_`、`GOOGLE_`、`GH_` 等前缀的环境变量，即使打开网络，claude、codex、agy 也无法认证（把凭据打进镜像等于泄露）。打开 `allowContainerNetwork` 后的网络在 Docker/Podman 上为 `bridge`、在 Apple container 上为 `default`，等于不受限出网，并非端点白名单。
  - **宿主进程模式同 UID 凭据隔离边界**：宿主进程模式下拦不住 Worker 上的 Agent 自行执行 `gh` 推送：`gh` 登录态在 `~/.config/gh`，同一用户的进程都能读到。建议在 Worker 使用独立低权限系统用户或不在 Worker 上登录 `gh`。
  - **传输延迟边界**：Worker 与 Hub 仍为纯出站轮询（领任务/心跳/续租/进度上报），取消与进度在下一轮询或上报周期生效，未引入下行长连接推送。
- **外部副作用硬 fencing**：现有 SQLite owner fence 保护其覆盖的写入，但不能停止已逃逸进程或撤回外部动作。`roles/*/tools.yaml`、`permissionProfile` 和 workflow helper 主要提供角色提示和顶层命令策略；强隔离请使用 Worker `sandboxMode: 'container'`（当前只适合不调用模型 API 的执行器，见上方 Worker 缺口）。

## 证据与发布口径

[正式审阅入口](../reviews/current.md)记录各轮结论与边界。[v0.51.0 M4-G2 主控命令接口与 orchestrator 主体验收](../reviews/2027-01-01-v0.51.0-m4-g2-acceptance.md)覆盖受限 `orchestrator` 主体、8 条受控主控命令、权威失败分类与正交人工提问、全仓 315 个测试文件回归及隔离本地 Hub + 编译 CLI + 内置浏览器端到端实测（`run_m4g2_live_01` / `prn_orch_7affbf3eb689` / `403` 越权拦截 / `401 TOKEN_REVOKED`）；[v0.50.0 M4-G4 Worker 一等执行位置验收](../reviews/2026-12-31-v0.50.0-m4-g4-acceptance.md)覆盖 Codex `gpt-6.3-astra` 独立方案与代码复审清零（`APPROVE / Must Fix: 0`）、全仓 310/310 自动化回归以及内置浏览器 + 远端 Linux `dbc` 跨设备串行闭环（`run_fb4483ab-5b5`）与并行 Fan-in 汇合 Run Diff 实测（`run_6f2e18b1-1bf` / `83d363cd7a3e9a1ca968b38c6c9bd1351d0097b0`）；[v0.49.0 M4-G0 Worker 增量回写闭环与 Run 级硬熔断验收](../reviews/2026-12-30-v0.49.0-m4-g0-acceptance.md)覆盖 Codex `gpt-6.3-astra` 多轮独立对抗复审清零（`APPROVE / Must Fix: 0`）、全仓自动化回归以及 macOS Hub + 内置浏览器 + 远端 Linux `dbc`（`traex` ACP v1 + `DeepSeek-V4.1-Flash-1214`）真实增量 Git Bundle 回写落盘验收（`wjob_c6ead817-a28` / `12ea764f16b14ab836e11803dc695f945dd8943e`）；[v0.47.0 M3 开放生态、强沙箱与团队治理验收](../reviews/2026-12-30-v0.47.0-m3-acceptance.md)覆盖 Codex `gpt-6.3-astra` 6 轮对抗复审清零（9 → `0` `APPROVE`）、Issue #50 生产依赖审计清零、全仓自动化与 Playwright 回归及内置浏览器 + 本机真实 `agy acp --stdio` 握手实测；[v0.46.0 M2 跨设备执行网与 L2 工具同步验收](../reviews/2026-12-29-v0.46.0-m2-acceptance.md)覆盖 M2 全流程实测；[v0.45.0 M1b 随身控制与飞书 IM 验收](../reviews/2026-12-29-v0.45.0-m1b-acceptance.md)覆盖 M1b 桌面与移动 PWA 实测；[v0.44.0 M1a ADE 核心闭环验收](../reviews/2026-12-29-v0.44.0-m1a-acceptance.md)覆盖 M1a D1–D6 与真实自举运行 `run_4d5fd9d2-56a`；[v0.43.0 三端原生协同验收](../reviews/2026-12-29-v0.43.0-native-tri-agent-acceptance.md)覆盖三端原生协同实机运行 `run_a77da32b-eb2`；早期第 26/27 轮正式验收保留在[验收索引](../reviews/current.md#保留的正式验收与发布证据)。单元测试、真实 SQLite 竞争、真实进程 e2e、Chromium 交互和真实 Provider 任务各自证明的范围不同；mock 或只读 smoke 不能替代真实交付。没有 push/PR/CI 的样本不能宣称 readiness 全部通过；浏览器视口矩阵不等于读屏、其他 OS 或生产负载验收。

历史方案与过程记录不再作为当前能力承诺，需要时可从 Git 历史检索；正式验收和发布证据保留在 `docs/reviews/`。
