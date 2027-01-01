# Tekon 运行时与 Harness 集成合同

2027-01-01 · 适用 `v0.53.0`（当前版本以根 `package.json` 为准）· 状态：现行维护合同（§13 中 G0/G4/G2 已验收，G3、G1 已实现且待复验）；验证结果见[正式审阅入口](../reviews/current.md) · [文档总索引](../README.md) · [ADE 产品蓝图](../product/tekon-ade-product-blueprint.md)

本文归并已落地的计划受理、Session/Job、运行控制和 Provider 边界。产品范围见[产品说明](../product/tekon-current-product-scope.md)，操作见[手册](../manual/tekon-user-manual.md)。规范描述预期不变式，不以本文代替发布验收。

## 1. 执行入口与事实源

CLI/Web 通过 `SessionService` 和默认 workflow executor 共享运行语义；workflow-run、workflow-resume、goal-run 属于运行执行 Job，readiness/delivery 等 automation 属于独立操作域。控制一个 Run 时不得误伤其他 Run；恢复时比较新旧执行 Job，不将 automation 算作该 Run 的旧执行。

`workflow_instances`、Node/RoleRun、`jobs`、Artifact、Gate、Audit、Delivery 等持久领域记录是相应事实源。`session_events` 是观察投影；新 Session 的三个开场事件具有下述原子保证，后续事件按尽力交付处理，可能缺失。Event Bus 通知失败不能推翻已持久化领域结果。

Profile 只改变允许的策略，不替代安全权限。`autonomous-delivery` 只在长驻服务中自动准备已通过运行的材料；远端写仍需显式批准。内置 Goal 模板仅豁免必须包含 reviewer 节点的要求，其他治理约束仍生效；普通 Deliver 模板不适用此豁免。

角色目录中的 `tools.yaml` 与 `permissionProfile` 主要用于 prompt summary、顶层命令策略和界面提示；workflow helper 使用的 `defaultCommandPolicy` 也不等于 Provider 内部工具的执行沙箱。CommandGateway、工作树、顶层 human gate 和 delivery 审批只覆盖 Tekon 管理并能观测到的动作；当前测试验证的是编译结果和顶层调用路径，不能据此宣称阻断 Agent 在 Provider 内部自行执行 `git`、`gh` 或其他外部工具。OS 隔离、网络出口和所有外部副作用仍是独立风险边界。

Claude workflow 将 `commandPolicy` 与 Provider `permissionProfile.tools` 相交，Tekon 仅为双方允许的以下精确命令新增免审批规则：`npm test`、`npm run test/build/lint/typecheck`，对应的 pnpm 直接命令与 run 形式，以及 `git status/diff/log`。这里斜线表示分别列出的命令，不是通配授权；这些规则不自动涵盖额外参数。Claude 内置只读规则与宿主权限配置仍可能独立批准其他命令。显式 deny 继续拒绝，`requiresHumanApproval` 转为 Claude 原生 ask；当前没有将原生 ask 接到 Web 人工决定的桥，遇到未获准命令可能失败或等待至超时。自定义 args 不得覆盖权限模式、工具规则或额外目录。获准脚本仍能执行仓库代码；该配置不提供 OS、网络或子进程隔离。角色 `tools.yaml` 仍只作为节点提示，不等于这些运行时规则。

资料事实：Claude 的 `acceptEdits` 不自动批准普通 shell 命令，headless 支持显式工具授权；内置工具与 MCP 分别配置。参见 [程序化执行](https://code.claude.com/docs/en/headless)、[权限规则](https://code.claude.com/docs/en/permissions)和 [CLI 参数](https://code.claude.com/docs/en/cli-reference)。上述有限候选交集是 Tekon 的实现选择，不是 Claude 提供的完整沙箱。

Claude 子进程使用精确环境（[claude-code-support.ts](../../packages/core/src/runtime/claude-code-support.ts)）：只保留 PATH、HOME、临时目录、语言、SHELL、登录用户（USER、LOGNAME）、代理变量、`NODE_EXTRA_CA_CERTS` 和 `ANTHROPIC_*`、`CLAUDE_*`，其他 Provider 的凭据、`AWS_*` 和 `NODE_OPTIONS` 不传。Codex 子进程同样使用精确环境（[codex-adapter.ts](../../packages/core/src/runtime/codex-adapter.ts)），只保留基础变量、`OPENAI_API_KEY`、`OPENAI_BASE_URL`、`CODEX_HOME`、代理变量和 `NODE_EXTRA_CA_CERTS`；`--profile` 只在仓库配置 `providers.codex.profile` 后传入，升级前的 v1 快照恢复时仍用 `internal`。两者都可通过 `providers.<provider>.passthroughEnv`（[tekon-config.ts](../../packages/core/src/config/tekon-config.ts)）追加变量名：名字须为大写，改变加载方式或由 Tekon 控制的名字（`PATH`、`SHELL`、`NODE_*`、`LD_*`、`DYLD_*`、`GIT_*`、`TEKON_*`、`PYTHON*` 等）被拒绝，Tekon 自己的变量最后写入，不能被覆盖。透传名单随 Provider 快照冻结，恢复不读当前配置；审计只记名字。Gate 命令走 CommandGateway 默认环境，拿不到这些变量；Provider 在节点里执行的命令继承 Provider 的环境，能读到。资料事实：[Claude 认证优先级](https://code.claude.com/docs/en/authentication)中 API key 优先于订阅登录，所以 shell 设了 `ANTHROPIC_API_KEY`、`ANTHROPIC_AUTH_TOKEN` 或 `CLAUDE_CODE_OAUTH_TOKEN` 时 Claude 节点会用它们；Tekon 不做认证配置。

### 1.1 已归并的架构决策

| 决策 | 当前合同 |
| --- | --- |
| 执行权威 | CLI/Web 可各自运行 Runtime；SQLite owner fence、状态 CAS 和 Git expected-old OID 只保护各自覆盖的写入。single-owner daemon 仍是演进方向，不是当前部署前提。 |
| Session 事实源 | 持久 Run/Node/Job/Artifact/Gate/Audit/Delivery 是领域事实源；`session_events` 只做观察投影，完整模型历史、durable inbox 和全域 outbox 尚未实现。 |
| Harness 接入 | headless 只用于 experimental Goal；SDK 与 ACP 是不同控制面，不能把 SDK 的初始化/提示接口解释成持续协作或完整权限合同。 |
| 高风险动作 | push、创建 PR、合入、上线及权限扩大保留人工控制；Gateway 与角色提示不能扩大为 OS/provider 沙箱。 |
| Collaborate 与导出 | 运行完成后多轮追问（`followUp`）、节点边界约束注入、经协议协商与显式确认的 ACP 实时 steer，以及脱敏只读 Run 证据包导出已开放；完整 Collaborate→Deliver 升级（#19）与全域权威事件日志（#13）仍为独立工作项，不能由 Session feed、分页或新接口名称推断已完成。 |

PMO 的流程检查点提示将已通过或跳过的可见 Gate 结果以 JSON 提供，包含持久记录中的 nodeId、gateType、gateKey 和 status；模型必须逐字复制稳定 key，缺失时登记 missingInformation，不能重构或缩写。process-completeness 仍按真实节点、产物与 Gate 状态精确验证。评审返工生成的节点把产物和 Gate 结果记在原节点上，原节点 Gate 会重跑，所以只检查返工节点的状态，不单独要求它的产物和 Gate 证据。QA 的 AC 证据继续使用 gateResultId，不能与 gateKey 混用。

Provider 子进程成功退出与产物导入成功分开判断。manifest 缺失、格式/schema 不合法和必需产物缺失必须保留可诊断的失败原因，沿既有 Agent 失败事件与节点审计传播；诊断采用受控摘要，不回显完整产物或解析器携带的输入值。严格导入、超时与取消判定保持原有语义，不自动修补 JSON 或绕过 Gate。格式提示只能减少生成错误，不能保证模型输出合法。

Provider 进程失败按原因归类（[provider-diagnostics.ts](../../packages/core/src/runtime/provider-diagnostics.ts)）：未安装、未登录或凭据无效、配置无效、非零退出、超时（总时长或无进展）、用户取消、Tekon 停止时中断、等待审批。登录类错误按各 Provider 自己的报错原文匹配；只有派生进程返回的 ENOENT 且工作目录存在时才算未安装。分类只读日志末尾的有限字节；未登录使用固定说明，只有非零退出附一行经脱敏并截断的 Provider 输出，附一条下一步。进程失败时以进程原因为准，缺失的产物只是结果；Claude 退出 0 但结果标记错误且缺产物时按该错误归类。分类、说明和下一步写入 `node.interrupted`、`gate.execution.error`、`gate.repair.failed`、`gate.rework.review.re-execute.failed` 审计与会话 `agent/error`；修复节点遇到未安装、未登录或配置无效时不再继续重试；CLI `run`、`status` 和 Web 事件流只展示最近一次恢复之后的原因。状态机不变：节点执行的确定性失败仍是 `interrupted`，不自动重试；自动修复节点的确定性失败按修复耗尽处理，运行停在 `blocked`，CLI 直接给出对应的下一步。修复或评审重跑失败后又成功时，旧的失败不再作为原因显示。

启动、恢复和批准恢复前检查 Provider（[provider-probe.ts](../../packages/core/src/runtime/provider-probe.ts)）：启动时在准备运行之前检查，准备时读取的仓库事实仍在检查之后读取；命令不在 PATH 中时拒绝，不受理运行、不入队，批准路径在记录决定之前拒绝。未检测到登录只返回警告。Claude 认证方式来自 `claude auth status --json` 的登录状态与认证方式字段，在内存中解析，不经网关落盘；Codex 只检查 `OPENAI_API_KEY` 与 `CODEX_HOME/auth.json` 是否存在。每次检查把认证类别与透传变量名写入 `provider.preflight` 审计。透传变量名同时写入运行开始和每次恢复的 `workflow/started` 会话事件，Web 事件流在这一行显示。探测在系统临时目录中执行，不读取仓库内的 Provider 设置。认证类别是推断，凭据可能来自探测看不到的位置，以实际运行结果为准。

## 2. RunPlan v3 与检查绑定

[run-plan.ts](../../packages/core/src/workflow/run-plan.ts)保存完整模板、workflow/goal 模式、Provider/确认上下文及受模板引用的仓库命令描述符。v3 追加 `repoCommands`，记录来源、命令、适用性或缺失决定；模板内联命令优先，无 commandRef 的模板不依赖未使用的仓库配置。

canonical JSON 只排除顶层 digest，保留嵌套同名字段；顶层 input/options/plan 摘要必须一致；不一致时，在产生任何运行目录、DB 或 Audit 副作用之前拒绝该计划。恢复验证持久计划、模式、完整性与允许派生的修复/返工节点，不能仅校验模板名称。

Web 公开预览只返回可审阅摘要，以及每项检查的来源与计划执行或跳过方式，不泄漏原始命令、args、env 或不适用理由。逐项比较只在同服务实例及同上下文有效；配置变更需刷新后重新确认，不自动接受新 digest。

| executionBinding | 合同 |
| --- | --- |
| frozen | 有效 v3，执行/恢复/修复/返工使用受理时检查记录，执行前仍做完整性校验 |
| legacy-unbound | v1/v2/无快照兼容路径；commandRef 仍解析当前配置，v2 内联命令保持已存模板值；不自动升级 |
| invalid | 记录无效，拒绝依此执行，保留原 Run 供核查 |
| unknown | 暂不可读或无法识别，不宣称冻结；由服务端继续校验 |

绑定不冻结 package scripts 正文、测试代码、PATH 二进制、依赖和宿主环境。要使用新检查配置，应明确发起新任务。

## 3. 原子 Admission 与请求账本

[admission-store.ts](../../packages/core/src/db/admission-store.ts)以物理仓库作用域、Request ID 和规范化意图摘要识别请求。意图包含需求/引用、模式、模板、Profile、Provider、超时、脏工作区与网络确认等显式参数，实现不得用白名单静默丢弃意图字段。Request ID 为 8–128 个字符，由 ASCII 字母、数字、下划线或短横线组成。

Run 领域记录、必需治理 Audit、Session、`session/created` / `workflow/started` / `user/message`、初始 Job 和请求记录在同一 SQLite 事务提交；失败全回滚。相同身份和意图重试返回原 Run/Session/Job，不重复开场事件；意图不同返回 `REQUEST_ID_CONFLICT`。常规 Audit 追加也在事务内分配单调时间，并将上一条记录的 hash 写入新记录的 prevHash，避免多连接追加分叉。

目录准备在事务后执行，`filesState` 为 pending/ready/recovery_required。只有 ready 的初始 Job 可认领；已受理不等于已执行。目录恢复沿用原身份和初始 Job，不复活 cancelled/passed/failed。查询仅观察，不负责修复文件；原请求重试或服务启动恢复处理文件准备。

浏览器侧另有请求账本，保存在当前标签页 sessionStorage，按物理仓库与凭据指纹隔离，仅存作用域/意图指纹、requestId 和受理状态，不存正文或 token。认证 token 由独立认证功能保存。未知结果保留原身份，not-found 不是未受理证明。已经收到确认后，本地记录或导航失败不能撤销确认；页面保留原 Run/Session 入口。存储不可用或账本损坏在 Run 请求发出前阻止提交。

## 4. SQLite owner fence 与关闭

[JobRunner](../../packages/core/src/session/job-runner.ts)原子 claim queued Job，续租并以 owner/status 条件更新 checkpoint/settle。生产执行链通过 AsyncLocalStorage 把 Job/owner 作用域带入 [WriteQueue](../../packages/core/src/db/write-queue.ts)，[withOwnedWrite](../../packages/core/src/session/session-store.ts)在同库写事务中复核所有权再执行同步持久化写。失去 owner 或离开允许状态的旧执行无法写入该作用域保护的领域表。进程内 token 额外隔离本地执行代次。

事件订阅者启动独立 automation 操作，不继承发布者租约；否则原 Job 完成后，其租约不再允许写入，会错误阻断后续 readiness/delivery 投影。租约过期的已认领 Job 转 interrupted，不自动重放 Agent/Gate；queued 未认领路径独立处理。

Job 记录发起方 origin（`cli` 或 `web`；升级前写入的行，origin 为 null）。CLI 的 runner 只认领本进程发起或恢复的 jobId；Web 认领时排除 origin 为 `cli` 的 Job，null 照常认领。恢复时，若该 Run 最新的 queued Job 是受理 Job，或由另一端（origin 不同）排队，或恢复方是 CLI（每个 CLI 进程只认领自己的 jobId），就在同一事务内把 origin 改为恢复方并复用它，因此 CLI 受理后退出、还没执行的 Job 可由 Web 恢复执行，反过来也一样，另一条 CLI 命令也能接手；Web 重复恢复返回已有的活跃 Job。认领的 UPDATE 会再检查一次 origin，交接和认领同时发生时，被排除的一方认领不到。升级前启动的 Web 进程在重启前不按 origin 过滤。

续租：setInterval 心跳与每轮 poll 共用 `renewOwnedLeaseIfOlder`，按 owner 和 running/paused/cancelling 条件更新；租约未超过阈值时不写库，失去所有权时 fence 本地执行。每轮 poll 在开始时取时钟，先续租本进程持有的 Job，再回收租约早于 cutoff 的 Job，cutoff 为开始时间减 leaseTtl。两轮 poll 之间（上一轮结束到本轮开始）或单轮 poll 内的间隔超过 (leaseTtl − heartbeat) / 2 时，视为本进程曾被挂起并记下这段间隔；此后一个 heartbeat 内，cutoff 再减去这段间隔，即按没有发生挂起来判定其他 owner 的租约，不算这段间隔也已过期的 Job 照常回收。新的间隔替换旧的，持续变慢的 poll 最多推迟一个间隔的回收。回收事件带 `reason: lease-expired`、`previousOwner`、`lease` 与 `cutoff`（判定所用的截止时间）。限制：多进程时，一个进程被挂起与它已退出无法区分；时钟回拨会推迟回收；leaseTtl 不大于 heartbeat 时不做挂起检测。

命令输出：网关把子进程的 stdout/stderr 经脱敏流按行写入日志（`\n`、`\r\n`、单独的 `\r` 都是行尾），单行上限 1MB，超出时在上限内最近的空白处切开；流式脱敏与 `redactSecrets` 共用一个行处理器，结果逐字相同，阻断用的检测规则不变。输出过程中 progress.json 最多每秒写一次，心跳和结束时照常写。

进程组回收：registry 的句柄带启动时间。心跳与 poll 续租时把本 Job 的进程组（pgid 即 detached 子进程的 pid，加启动时间）写入 `jobs.process_groups`。`interruptStale` 在 CAS 成功的同一事务里读出并清空它，只返回给完成回收的一方；事务外用 `LC_ALL=C ps -o lstart=` 核对首进程启动时间（误差 2 秒内），一致才对整个进程组发 SIGTERM，宽限 5 秒后 SIGKILL，SIGKILL 前用同一口径再核对一次启动时间，首进程已退出或启动时间不符则放弃升级并记 `escalation-skipped`，`stop()` 时立即补发未到期的 SIGKILL（同样先核对）。损坏的 startedAt 记录按 `start-time-mismatch` 处理，不发信号。每个进程组的结果写 `job.process-group` 审计：`signalled`、`killed`、`escalation-skipped`、`start-time-mismatch`（pid 已被复用）或 `leader-gone`。限制：spawn 后到下一次续租之间被强杀的进程没有记录；首进程已退出的组不处理；平台没有 `ps`（如 Windows）时无法核对，全部按 leader-gone 跳过，遗留进程需人工清理。

关闭顺序为停止新轮询/claim、等待在途工作、超时 abort 与终止受管理进程，再进行有硬上限的 drain。JobRunner.stop 在硬截止时间后中断未结算执行、清理本地执行 token 并返回；单独调用 stop 不关闭写队列。CLI/Web 组合根在 runner.stop 返回后、关闭 SQLite 前调用 db.markClosed() 设置 closed 栅栏，再调用 db.close()；WriteQueue 通过 isClosed 检查拒绝迟到写入。硬超时和 closed 栅栏都不是物理退出证明。

CLI/Web 仍可各自运行 Runtime；这不是 repo daemon 独占锁。SQLite 写 fence、状态 CAS 和 Git expected-old OID 各有范围，不能保证 OS 逃逸进程、任意文件写入或所有外部副作用都被物理隔离。旧文档“没有持久写 fencing”的判断已过期，“全副作用 fencing 已完成”的判断同样不成立。

## 5. 暂停、取消与退出证据

暂停记录 Run/Job 控制意图，活动 Agent/Gate 可继续至检查边界；回执不是即时进程冻结。初始 queued Job 被认领时若 Run 已暂停，认领方跳过 Agent/Gate 并将该 Job 结算为 done，Run 保持 paused。恢复若赶在认领前，可在原子入队事务内复用仍 queued、属于该 Run 的原 Admission Job 并解除暂停。事务必须同时复核 Run 非终态、原 Job 身份与状态；若原 Job 已结算为 done，则走正常恢复入队，若已有活跃 owner 则返回 active-job。禁止依据事务外旧读取返回已 done 的 Job，也不得产生两个活动执行 Job。

取消先以终态 CAS 记录持久意图，passed/failed 赢家保持原结果。控制投递失败保留同 Run 重试入口，并由分批巡检补发；巡检游标到末尾后从头继续，单项失败不阻塞后续项；取消生命周期事件与 Session 状态在同库事务内协调，不重复追加已有事件。API 回执分别报告取消已记录、投递/观察待恢复及终态竞争，不宣称所有进程停止。

| Job exitEvidence | 证明范围 |
| --- | --- |
| never-started | 新版入队/Admission 原子记录的未开始事实；claim 原子清空；不能从历史 queued 推断 |
| managed-handles-closed | 生产执行 Promise 已排空，且该 Job scope 的全部受管理句柄已收到 close |
| null/缺失 | 未确认；历史 abortState=stopped、租约过期、kill 返回或 unregister 都不补造证据 |

Registry 按 Job scope 隔离，旧代 close/kill 不污染新代。退出证据只覆盖 Tekon 管理的句柄；人工检查确认写 Audit，不伪造物理退出证据。

## 6. 显式恢复与代次确认

`enqueueIfNoActiveByRunId` 在 `BEGIN IMMEDIATE` 内复核 Session→Run、Run 终态、最新执行 Job、确认身份和活动 Job，再完成恢复状态交接与入队。queued 复用是同一事务中的特例。执行 Job 按 createdAt/id 稳定排序，新代创建时间严格晚于前代，automation 不参与代次。唯一的终态旁路是显式失败重试：入队作业携带 `resume_options.retry=true` 且 Run 为 `failed` 时放行入队与认领（`claimNext` SQL 同形校验 `json_extract(resume_options,'$.retry')=1`），`passed`/`cancelled` 即使带 retry 标记仍拒绝，普通作业的终态守卫不变。

| 返回结果 | 行为 |
| --- | --- |
| enqueued | 已受理新 Job，或复用符合条件的初始 queued Job；不证明模型已开始 |
| active-job | 已有 queued/running/paused/cancelling 执行 Job，不重复入队 |
| terminal | passed/cancelled 不可复活；failed 的裸恢复同样拒绝，仅显式 `retry` 入口可重新驱动 |
| exit-unconfirmed | 旧执行退出未知，需检查并显式确认 |
| stale-confirmation | previousJobId 已过期，刷新后重新确认 |

历史 interrupted 无 Job 时需显式 `previousJobId=null`；CLI 使用字面 `none`，不能用省略代替。人工确认必须同时带 confirmStopped 和当前 previousJobId。恢复权交接收敛遗留 running Node/RoleRun 为 interrupted，保留 worktree 与已完成 Agent 证据；已完成 Agent 的待执行 Gate 从 Gate 位置继续。

正常关闭宿主在首次 Gate 执行中打断命令时，保留已完成 Agent、原工作树和 awaiting-gate 节点，Run 记 interrupted；显式恢复只继续 Gate。关停或取消信号优先于迟到的成功/失败结果，不因此启动修复、耗尽重试或提交工作树。被终止的 Gate 尝试可以保留 failed 结果，以 `gate.execution.interrupted` 关联停止原因；它不等于一次真正的质量失败。

返工后重新执行 reviewer 时，其工作树保留至该节点全部 Gate 通过，再由 NodeExecutor 统一提交释放。修复意图刚写入而原工作树仍有效时，优先使用经校验的原租约。自动修复已完成后的 Gate 中断，通过同 Run 的最后修复意图、失败 Gate、确定性修复节点及工作树租约恢复关联；后续重新执行原节点创建的租约优先于历史修复。真实 Gate 执行前必须找到合法的活动工作树；错误关联、歧义或缺失证据明确阻断，不回退主仓库。

若关停发生在工作树已提交释放、节点尚未完成的窗口，只有该次执行完整的 promoted→released 审计证据才允许完成收尾；不承诺撤回已经完成的 Git 写入。修复执行本身未完成时保留实际未完成状态，不承诺跳过 Agent。

原节点从 blocked/interrupted 重跑 Agent 时，复用同 Run、节点和角色的未释放直接租约，保持工作树、分支、baseHead 与未提交修改；repair alias 不作为原节点租约复用。直接租约的缓存与冷恢复均校验唯一性、角色及最新创建事件标识，冲突明确失败，不自动挑选或释放旧租约。CLI 以 Job 终态和 Run 状态共同决定退出码，failed/interrupted/cancelled Job 即使留下 running Run 也返回非零并给出日志入口。

普通修复 Agent 异常与关停分别处理：原有提交释放流程成功且仍有重试预算时，从当前 Run 分支为原节点创建新工作树，再进入 awaiting-gate 执行复查。新工作树已创建、节点仍为 needs-revision 时，只有最新 Agent 已完成、租约属于原节点，且该租约创建事件晚于最后修复失败与最后修复意图，才恢复为 Gate checkpoint；后续修复意图会撤销该资格。复查通过即可正常收尾，失败则继续剩余修复预算；该复查被关停后，新引擎沿持久租约恢复 Gate。工作树提交或释放失败保留真实错误并中止，不吞掉异常后继续，也不开放主仓库回退路径。

运行清理（`tekon clean`、Web `project.clean`）只处理 passed/failed/cancelled 且没有任何类型活跃 Job 的 Run，并且只看为当前仓库路径记录的租约（仓库被移动后，旧路径的租约不列出、不处理）：对未释放租约执行 `worktree remove --force` 并标记释放（目录已不存在时记为 missing），执行 `worktree prune`，再删除租约记录的 `tekon/<runId>/` 节点分支（须通过分支名校验，不存在时记为 missing）。worktree 没能移除时保留它检出的分支；列不出现有分支时记为失败，跳过删分支。每步幂等，单项失败不中断后续步骤，只写 `run.cleanup` 审计，不改 Run 状态；不触碰 `tekon-delivery/*`、`.tekon/runs/<run>/` 证据、审计和不在租约表里的目录。预览和列表只读，不往运行目录写命令输出。同一进程内同一 Run 的清理串行执行。

Web/CLI 审批后恢复共用守卫：能预见退出风险时不写审批；审批写入后发生竞争时返回“审批已记录，运行尚未恢复”，不谎报审批回滚或执行已开始。Run 详情和 Session 用同快照 `getRunRecovery` 展示取消与恢复状态，不从缺失 SSE 或无活跃 Job 推导退出。

**显式失败重试（`retry`）**：`failed` 仍是终态——`isTerminalWorkflowStatus` 不变，裸 resume 继续抛 `WorkflowTerminalError`；离开终态只有一条状态机开口 `failed→running`（Run 级与 Node 级同形），且只能由独立入口 `engine.retryRun` 经 CAS 驱动。retryRun 先校验 Run 为 failed（否则 `RETRY_NOT_FAILED`；passed/cancelled 由 SessionService 判为 terminal），再做受理就绪检查与执行计划完整性校验，CAS 失败时让步于并发终态写入，成功后写审计 `run.retried`（`fromStatus`/`toStatus`）并无 resumeOptions 执行计划：已 passed/skipped 节点自然跳过、不重复调用 Agent，failed 节点及其后继重新执行——新建 RoleRun，工作树租约按节点执行器既有规则处理（同节点仍活动的未释放租约复用以保留工作树现场，已释放或不存在时新建）。重试沿用冻结计划与 Provider 快照，不重读 repo-profile/Provider 配置，也不改模板结构；配置类根因须发起新运行。`run.retried` 与 `run.resumed` 同为失败原因的代际边界，重试之前的失败不再作为当前原因展示。重试次数无硬上限；running/paused/cancelling 作业存在时事务返回 active-job 拒绝入队，而 CLI 入队后认领前崩溃留下的 queued 作业由事务 handover 复用（与 resume 同一机制），不产生无恢复手段的孤儿死结。该入口目前为 CLI（`tekon retry`）与 core 合同，Web 入口另行交付。

## 7. Session 观察合同

事件携带 schema version、sessionId、单调 seq、时间、payload、visibility/modelVisible 和可选关联来源。未知事件可忽略；`modelVisible: true` 表示该事件可进入模型上下文，不保证模型实际看到了完整历史。legacy adapter 将一次 `runAgent` 映射为一个 Step，合成 Tool 与 Artifact 摘要；DSH 使用官方最终 assistant 文本。工作台已支持运行完成后的多轮 `followUp`，节点边界约束注入与协商确认的 ACP 实时 steer 见现行产品范围；逐块模型原文 streaming 与持续会话恢复仍未开放。

SSE 使用 token 鉴权和物理仓库 scope，先订阅后回放，按 sinceSeq/Last-Event-ID 去重追平。在线回放有界，超预算明确告知切换最近记录；历史仍可分页。首连/重连及治理变更触发领域快照刷新，迟到响应不能覆盖新状态。分页、事件 replay 和 API 字段不代表完整导出、durable inbox 或权威上下文重建。

## 8. DeepSeek Harness 集成与上游资料

事实基线：上游源码核对至 [d347e703](https://github.com/deepseek-ai/deepseek-harness/tree/d347e703908d0406b7a7ef80e3a0e594d86b2215)。GitHub 已有 [0.1.3-alpha.1 Release](https://github.com/deepseek-ai/deepseek-harness/releases/tag/dsh-v0.1.3-alpha.1)，截至 2026-09-06，对应 npm 查询返回 E404；源码、GitHub Release、可安装发行包是不同证据。Tekon tested CLI pin 保持 `0.1.2-alpha.3`，其内部包依赖使用 `^0.1.2-alpha.3`，固定顶层 CLI 版本不能锁定整棵依赖树。

资料事实：[headless 参考](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.1.2-alpha.3/apps/cli/reference/README.md)提供一次 task、最终 stdout 及 stderr 日志；[SDK application profile](https://github.com/deepseek-ai/deepseek-harness/tree/d347e703908d0406b7a7ef80e3a0e594d86b2215/packages/bundle/sdk-app)暴露 initialize、session/prompt、shutdown，不提供 cancel、session/close 或权限问答合同；[ACP profile](https://github.com/deepseek-ai/deepseek-harness/tree/d347e703908d0406b7a7ef80e3a0e594d86b2215/packages/bundle/acp-app)是不同控制面，不能将其 Session 能力归给 SDK。

对 Tekon 的推断：现有 AgentAdapter 的一次性边界适合 experimental Goal-only headless，不足以承担持续协作。SDK/ACP 应独立比较控制、事件、恢复、权限与生命周期后做真实纵向验证，不能由新增接口或源码同步推断兼容完成。

运行护栏：DSH 默认关闭，网络出口不受限，需显式知情确认；preflight 与正式 Run 关闭内置 telemetry。内置 metadata probes 使用临时 cwd、DSH_HOME/DSH_AGENTS_HOME 和最小环境，完成后清理；正式 Run 使用精确白名单。它们不是 OS sandbox，同 UID 二进制仍可能读宿主文件，正式 Run 的 worktree .env、代理和凭据来源需要独立评估，参见上游 [Safety](https://github.com/deepseek-ai/deepseek-harness/blob/d347e703908d0406b7a7ef80e3a0e594d86b2215/SAFETY.md)。

DSH 要求 Node `^22.19.0 || >=24.0.0`，Tekon 主合同为 `^20.19.0 || >=22.12.0`，两者不能混用；Tekon preflight 对不满足其 DSH 宿主策略的版本先行拒绝。兼容性升级按 [#17](https://github.com/zesming/tekon/issues/17)保存实际完整依赖树/lock、包来源和 integrity，再做 Wrapped L2 与真实模型 L3；跳过 preflight 版本检查不等于受支持的升级路径。

## 9. 验证边界与文档维护

验证需覆盖受理回滚/并发重试、计划漂移/历史兼容、取消补偿/终态赢家、真实 SQLite 多连接 owner 竞争、Job scope 退出、确认过期/无 Job、queued 暂停的认领交错、工作台双层上下文与外部交接校验以及 CLI/Web 恢复。真实进程用例证明执行与退出边界；真实 Provider 交付还需 Artifact、实际 Gate、同 Run 中断恢复、Audit 和 eval，不以 mock 代替。

早期技术方案、架构草案、ADR 与 PR #37 全面审查的有效结论已全部归并至本合同及产品、设计、手册固定入口，重复过程正文已从工作树移除；需要追溯历史讨论时可从 Git 历史检索，正式验收证据保留在 `docs/reviews/`。未实现的持续协作能力、Worker 执行网已知缺口与 M4 双层主控规划统一在[现行产品范围](../product/tekon-current-product-scope.md)与[ADE 产品蓝图](../product/tekon-ade-product-blueprint.md)中标注。

## 10. 工作台回溯、只读隔离与跨 Agent 能力交接合同（v0.42.0 / Schema v9）

1. **双表回溯与审计链覆盖**：保持历史 `role_runs` 外键与恢复约束不变，Schema v9 增量引入 `execution_attempts`（`kind = node | planning | followup | repair | external`，允许 `node_id = null`）、`provider_invocations`、`blueprint_versions`、`external_tasks` 与 `evidence_items`。每次执行落盘 `.tekon/runs/<runId>/attempts/<attemptId>/prompt.redacted.md` 与 `context-manifest.json`（位于 4 段 `outputDir` 之外，保住 Codex 路径合同）。工作台关键决策经 `audit_events` 哈希链留档，`audit.verifyDetailed(runId)` 区分链完整但零覆盖（`coverageStatus: 'empty'`）与有效覆盖（`'present'`）。
2. **上下文效率与增量复用**：同角色默认无状态（`auto` 走稳定前缀以命中 Provider Prompt Cache）；仅 `contextMode: 'reuse'` 且同时满足匹配键（driver/model/effort/systemPromptHash/workspaceMode）一致、非 `worktree`、5 分钟 TTL 与无中途压缩/返工四条件时走 Delta Prompt。Claude 与 Codex 的缓存命中率统一归一至 `[0, 100]`，并保留 `cacheWriteTokens` 与 `costUsd`；适配器 `--resume` 回退收窄至显式 `session_not_found` 失败。
3. **只读沙箱、源码快照与确认点 CAS**：`workspace: 'none'` 节点由适配器强制只读沙箱（Codex `--sandbox read-only`，Claude 禁用 `Edit`/`Write`/`NotebookEdit` 且 Bash 白名单收敛至 `git status/diff/log`，AGY `--sandbox` 配合会话级只读规则）；上游 `worktree` 节点提升提交后记录 `workflow_instances.source_commit`，下游只读节点自动挂载该提交的 detached 只读工作树并在 `finally` 释放。`approveCheckpoint` 按 `decision_version` / `expectedNodeId` / `expectedAttemptGeneration` 做 CAS 校验，过期拒绝为 `CHECKPOINT_STALE`（HTTP 409）。
4. **跨 Agent 外部任务交接（P1-A）**：沿用封闭 `workflow_instances.status = 'paused'`，扩展 `pause_reason = 'awaiting_external'`。能力路由遵循「本机确定性模拟器 CLI（`xcrun`/`idb`/`adb`/`hdc`） > 本机 Agent 能力 > 外部交接」。`external_tasks` 经 `offered → submitted → verified → completed`（或 `rejected`/`expired`/`cancelled`）流转，回传强制验证 `handoffToken` 的 SHA-256 恒时比对、有效期、输入指纹/提交绑定、幂等键与凭据扫描；二进制证据经 `EvidenceStore` 落盘 `.tekon/runs/<runId>/evidence/<sha256>.<ext>`（拒软链/越界，单文件 ≤20MB、单次 ≤50MB）。
5. **原生 Antigravity（`agy`）适配器与只读输出契约（v0.43.0）**：`agy` 注册为内置 Provider，默认采用 `--input-format stream-json --output-format stream-json` 经 stdin 传入 prompt 以避免大上下文触发 argv `E2BIG`（历史 `arg-append` 快照路径按完整 `-p=<prompt>`+NUL 强制 96 KiB 跨平台 UTF-8 字节上限预检，超限报 `AGY_PROMPT_TOO_LARGE` 且不静默截断），支持 6 档 `--effort`、`--model`、`--resume` 与基于结构化错误/stderr 的 `session_not_found` 全量回退（严格限定缺失主语为 `session`/`thread`/`conversation`，排除权限/认证/429/API key/token 错误并覆盖 exit-0 协议错误）。`agy` 适配器按 Provider 身份拒绝任意未受控自定义 `args`（不依赖命令名 basename），合并 `permissionProfile.sandbox === 'read-only'` 与 `readOnlyWorkspace` 取最严只读姿态（`--sandbox`、会话设置 `agentMode: ""`、拒绝 `write_file(*)`、仅列出只读检查命令，不传 `--add-dir`）；可写工作区仅支持 `approval !== 'on-request'`（`--mode auto --sandbox`，由终端沙箱和 AGY 决定命令能否自动运行），当可写节点声明 `approval === 'on-request'` 时按 fail-closed 拒绝（`AGY_APPROVAL_UNSUPPORTED`，因 `agy --mode` 仅支持 `plan`/`accept-edits`/`auto` 而无独立逐项审批标志，不留继承外部自动编辑配置的窗口）；可写 `--add-dir` 统一 `realpathSync` 祖先规范化并按平台路径分隔符逐段校验无 `..` 穿越与软链逃逸。[AGY 执行模式](https://antigravity.google/docs/cli/modes/)受平台和账号策略限制，自动模式不可用时可能退回默认审批模式。[无头执行](https://antigravity.google/docs/cli/headless/)无法取得交互批准时工具仍可能被拒绝。Tekon 不使用全局跳过权限选项，CLI 的[工具规则](https://antigravity.google/docs/permissions/?tab=cli)不等同于操作系统级只读挂载。所有 Provider 探测与 preflight 均按 Provider 精确隔离环境变量并通过 `passthroughEnvSchema` 拦截 `NODE_OPTIONS` 等保留变量（AGY 仅放行基础变量、`GOOGLE_API_KEY` 及 `AGY_*`/`ANTIGRAVITY_*`/`GEMINI_*`）。`workspace: none` 只读节点统一采用严格 stdout-only 纯 Markdown + 末尾专用 ```` ```tekon-handoff ```` 围栏契约（不读取输出目录残留文件，绝不触碰正文普通 ```` ```json ```` 块；纯交接块无正文或缺失必选产物时返回失败诊断，合法短正文按非空正常固化）；Web 管理端以纯 React 虚拟 DOM 安全渲染 Markdown（禁止原始 HTML 与 `javascript:`/`data:` 协议链接）。

## 11. M1a ADE 核心闭环合同（v0.44.0 / Schema v10）

1. **多项目 Hub、作用域令牌与统一鉴权**：`~/.tekon/hub/hub.sqlite` 维护 `projects`、`principals` 与 `hub_settings`，通过 Hub 单实例锁（`hub.lock`）防止并发损坏。所有项目与角色数据读取 RPC（含旧版 `project.list/overview/detail`、`role.list/get`）统一升级为 `auth: 'session'`，`auth: 'token'` Body Token 归一化为受限 Principal 后走统一 `authorizePrincipalForProcedure` 校验，匿名回环白名单仅保留 `project.health`、`workflow.list`、`workflow.plan`。历史 `.tekon/web-session.json` 令牌仅限默认项目，不通过 `isHubGlobalAdmin()`；本地逃生舱与高危设置固定要求 `ownerSessionOnly`。每次 RPC 与定时 SSE 均复核仓库物理身份与令牌吊销状态；测试运行环境（`VITEST=true` / `NODE_ENV=test`）自动将 `userHome` 隔离至仓库临时目录，避免污染用户 `~/.tekon/hub/hub.sqlite`。
2. **L1 统一工具链与角色 Persona**：`~/.tekon/tools/tools.lock.json` 统一登记受管 Skills 与 MCP，安装/更新/删除均校验受管根目录及路径组件拒绝符号链接与目录逃逸。MCP 运行时准入冻结允许列表，容灾切换不得扩大已挂载 MCP；Codex 隔离 `CODEX_HOME` 在私有系统临时目录（`0o700`）按 `try/finally` 创建并销毁，绝不写入 `outputDir`。
3. **自动容灾与无损脏工作树保护**：`archiveAndResetDirtyWorktree()` 对 `git status --porcelain=v1 -uall -z` 原始路径字节流、已提交/暂存/未暂存 Diff 以及未跟踪文件执行严格 UTF-8 校验（`fatal: true, ignoreBOM: true`，保留 BOM 与 POSIX 权限位），遇二进制、符号链接、非 UTF-8 路径/内容、超 2 MiB 或 `opened_tree_digest` 变化时按 fail-closed 拒绝重置并保留现场；重置前原子落盘脱敏补丁及 `0o600` 本地无损恢复快照（`.recovery.local.json`）。`releaseLease()` 默认启用脏保护（与 `cleanupRun()` 共用 `isWorktreeDirtyForCleanup()` `-uall -z` 检测），`cleanupRun()` 在 `rev-list` 失败或存在未提升提交时按 fail-closed 保留节点分支。
4. **Code Diff 行级审阅、单飞返工与并行 DAG**：Schema v10 新增 `diff_review_batches` / `diff_review_comments` 及相关状态列；`git-diff.ts` 仅按前两个 `\t` 分割以完整保留含制表符文件名；`commitDiffReviewBatch` 校验幂等语义一致性（`action`/`targetNodeId`/`scopeKind`），`executeReworkFromNode` 以同步进程内单飞锁 + 单 SQLite 事务条件 CAS 绑定 `triggered_attempt_generation`，`rollbackDiffReviewBatch` 严禁回滚已生效批次。DAG 准入使用单遍 Glob 静态写域互斥检查（保留 POSIX 反斜杠字面量）；多层未汇合分支后继（如 `A -> C -> Merge <- B`）延迟提升并由 Fan-in 裁剪冗余祖先分支，在 detached 临时工作树顺序合并并拒绝清理含未暂存人工修改的工作树（`MERGE_WORKTREE_DIRTY` / `MERGE_WORKTREE_EXISTS`），最终通过前强制全量祖先复核。
5. **检查点原子性与外部交接确定性产物**：串行、并行与外部交接的 `confirmAfter` 节点在人工批准前统一保持 `status = 'paused'` 且 `pause_reason = 'confirm_checkpoint'`，审批与 `decision_version` CAS 在单一事务内原子提交，`retryNode` / `reworkFromNode` 显式阻断绕过未审批确认点与未解决合并冲突。外部交接提交时清洗调用方传入的 `__verified*` 保留键并原子预分配确定性产物 ID（`artifact_ext_<externalTaskId>`），崩溃恢复重放按三重绑定（`pause_reason` / `current_node_id` / `attempt_generation`）及预分配 ID 精确幂等补齐，免疫时钟回拨与跨 attempt 误认领。

## 12. M2 / M4-G0 跨设备执行网与 Run 级硬熔断现行合同（v0.46–v0.49）

本节记录已落地行为与现行边界；代码入口为 [worker-daemon.ts](../../packages/core/src/worker/worker-daemon.ts)、[worker-jobs.ts](../../packages/core/src/worker/worker-jobs.ts)、[worker-router.ts](../../packages/core/src/worker/worker-router.ts)、[git-bundle-sync.ts](../../packages/core/src/worker/git-bundle-sync.ts)、[run-budget.ts](../../packages/core/src/workflow/run-budget.ts) 与 `packages/web/src/server/http.ts` 的 `/api/worker/*` 路由段。

1. **通信方向与实时进度**：Worker 不开入站端口，只出站调用 `enroll`、`heartbeat`、`poll`、`job/start`、`job/renew`、`job/progress`、`job/bundle`、`job/artifact`、`job/wip`、`job/complete` 与 `GET tools-lock`。`worker` 主体不能访问控制面 RPC 与 SSE。`progress_v1` 支持有界、经跨块跨行流式状态机脱敏（覆盖多行 PEM 私钥块与单行长度限制）的任务进度上报，并支持无进展超时（`noProgressTimeoutMs`）与 `needs_worker_attention` 状态标记。
2. **任务、租约与取消下传**：任务信封全部执行字段由 Hub Ed25519 签名，Worker 只使用验签后的对象，并受本地 `~/.tekon/worker.yaml` 策略上限约束（空执行器列表拒绝全部任务）。`job/start` 以 `leased → running` CAS 独占启动；续租被拒或本地截止时间到达时立即中止执行。已支持单任务取消（`worker.cancelJob` / `tekon worker cancel`）及 Run 取消向所有在途 Worker 任务自动下传，Worker 在下一次续租或进度上报收到取消指令立即中止。Hub 定时回收过期租约，任务转 `interrupted`，不自动重跑；显式恢复时通过共享跨库三态对账防重复提交。
3. **任务来源与排队超时**：自动入队当前覆盖外部交接（`handoff/offered`）匹配到在线 Worker 时生成的 `handoff_claim` 任务（通用引擎节点自动派发归属 M4-G4）；`human` 节点绝不自动入队。显式 `targetWorkerId` 未命中或能力不满足（含旧 Worker 缺少 `writeback_v1`/`progress_v1`）时直接阻断不静默替换；支持 `queueTtlMs` 排队时限，超时自动转人工关注态。心跳按执行器上报登录状态（`authenticated`/`unauthenticated`/`unknown`）并维持运行时认证失败锁，路由排除已登出 Worker。
4. **代码双向传输与增量回写（`writeback_v1` / `wip_v1`）**：需要代码上下文时，Hub 经 `job/bundle` 下发指定提交的初始代码快照（上限 128 MiB，校验 SHA-256 与提交，失败拒跑）。Worker 在 `~/.tekon/worker/work/` 下为每任务独占创建隔离工作目录（`GIT_DIR` 位于 `GIT_WORK_TREE` 之外且前后做配置/钩子完整性快照，同时兼容云开发机非 root 进程下 root 属主挂载符号链接祖先），可写任务完成后回传 `sourceCommit..head` 增量 Git Bundle（上传上限 20 MiB），经 Hub 单仓写锁与流式 pack 校验（基线一致、纯快进、提交/对象/展开体积/单 blob/diff 上限、节点写域合规、UTF-8 与凭据扫描）后原子落盘受控分支，遇异常零对象污染。失败现场保留于 `~/.tekon/worker/failed/`（`0o700`，过期自动回收）并支持上传 WIP 增量包经 Hub `pull-wip` 拉回为人工工作分支。
5. **Run 级硬熔断（Project Schema v12 / Hub Schema v5）**：每个 Run 按 token、估算费用（USD）、attempt 次数、改派次数与并行扇出数实施硬上限，覆盖本地节点、容灾链、返工循环及远端 Worker Outbox 核算。触顶自动将 Run 转入 `paused`（`pause_reason = 'budget_exceeded'`）并通知人工，永不自动放宽，仅人工显式提高预算或授权后恢复。
6. **强容器模式与现行限制**：`sandboxMode: container` 在没有可用运行时时拒绝执行，不降级到宿主进程；容器挂载严格屏蔽宿主敏感目录与 `~/.tekon`，仅放行精确单任务代码叶子目录 `tekon-wexec-.../workspace`。默认 `--network=none`；`allowContainerNetwork: true` 时 Docker/Podman 使用 `bridge`、Apple container 使用 `default`，即不受限出网，不是端点白名单。容器内不注入任何模型凭据并拦截 `OPENAI_`、`ANTHROPIC_`、`GEMINI_`、`GOOGLE_`、`GH_` 等前缀的环境变量，因此当前只适合不调用模型 API 的执行器。宿主进程模式下，Agent 子进程与 Worker 同一用户，可以读取该用户的 `gh` 登录态（`~/.config/gh`），Tekon 不能阻止其自行推送。

## 13. 双层主控与 Worker 协同合同（G0 / G4 / G2 已验收，G3、G1 实现候选）

本节记录双层主控协同架构合同：其中 `G0`（v0.49.0）、`G4`（v0.50.0）、`G2`（v0.51.0）与 `G3`（v0.52.0，事件驱动单 Owner 唤醒与单调风险包络重规划）实现候选已完成；`G1`（常驻主控薄会话与三视图工作台）于 v0.53.0 接入，产品方案与分期见 [ADE 产品蓝图 §9](../product/tekon-ade-product-blueprint.md)。

### 13.1 主控命令契约

- 主控 Agent 使用独立的 `orchestrator` 主体，只能经带类型的命令访问控制面，不直接写数据库或状态。每条命令带幂等键与期望版本并写审计（变更命令须提供具体整型版本，复用 `decision_version` / `attempt_generation` CAS；首次只读状态查询允许显式传入 `expectedDecisionVersion: null` 以发现当前版本，后续受检查询传具体整型版本）。
- 派发与改派只针对已确认蓝图中的节点；载荷由服务端从冻结计划生成，主体只能提供节点 ID 与设备偏好。`worker.enqueueJob` 不向该主体开放。
- 该主体没有审批、push、创建 PR、跨信任域批准与扩权能力。
- 新蓝图版本自动应用须满足风险包络单调：写域为原范围子集，不新增信任域、执行器或写权限，且在剩余预算内；否则进入人工确认。
- 自动改派只接受瞬时类失败（网络、429、租约丢失）；未安装、未登录、配置无效、本地策略拒绝等确定性失败转人工，沿用 [provider-diagnostics.ts](../../packages/core/src/runtime/provider-diagnostics.ts) 的分类。
- 编排以带租约的单 owner Job 只在 Hub 进程内运行；每轮从持久状态重建事实，由领域事件唤醒（至少一次投递加幂等命令），不依赖 #13 全域事件日志。Worker 回传内容作为不可信数据进入上下文。

### 13.2 Run 级硬熔断

每个 Run 按 token、费用、attempt 次数、改派次数与并行扇出数设上限。触顶时 Run 进入暂停并通知人，不自动放宽。熔断同时覆盖现有容灾链与返工循环，是 13.1 上线的前提。

### 13.3 Worker 进度与增量回写

- 新增有界、脱敏的任务进度上报，复用 `agent-step-events` 的步骤事件；心跳按执行器上报登录状态，路由排除已登出的 Worker；增加无进展超时与“需要 Worker 本机人工处理”状态。
- 可写任务完成后回传 `sourceCommit..head` 的增量 git bundle：基线必须等于 `sourceCommit`；Hub 只做快进落到 `tekon/<run>/<node>`；按节点写域复核改动路径并做凭据扫描；越界或非快进拒收。落地后进入现有提升、Gate、Diff 审阅与人工 PR 流程。
- 显式指定 Worker 未命中时返回阻断，排队超过时限转人工，不回退、不替换。
- 支持单任务取消，Run 取消下传到其在途 Worker 任务；Worker 在下一次续租或进度上报时收到取消并中止。
- 失败现场按时效保留（权限 `0o700`），可经 Hub 拉回半成品作为工作中分支接管。

### 13.4 ArtifactTransport

产物统一描述为类型、内容 sha256、大小与位置。控制消息只走 Hub；载体可以是内联、EvidenceStore、git bundle、受限中转镜像仓库或 Hub 签发的短时效只写一次预签名 URL。是否接受某个 hash 只由 Hub 裁决；GitHub PR 只用于 Gate 之后、经人工批准的最终交付。

### 13.5 三条 Mesh-Ready 不变式

1. Worker 只依赖版本化的 `/api/worker/*` 协议与签名信封；本机与远端执行在执行位置接口层统一，本机保留 worktree 租约、owner fence 与 Gate 直连路径。
2. 产物内容寻址，Run、节点、attempt、Job 的 ID 全局唯一。
3. 主控 Agent 只经 13.1 的命令访问状态机。

签名公钥支持轮换，但只有一个签发者；不做多主、选主或 Worker 间点对点通信。

### 13.6 M4-G3 事件驱动重规划合同（v0.52.0 候选）

1. **事件触发与单 Owner**：Hub 通过节点状态、Run 状态和 Worker 租约/作业事件触发唤醒，并在每个 `(projectId, runId)` 上串行处理。每次决策从持久化投影重建，不依赖常驻主控会话或全域事件日志。项目挂载时做一次补偿扫描；无周期主控轮询。
2. **显式授权与吊销**：自动重规划默认关闭。Owner 必须绑定作用域有效的 `orchestrator` 主体才能开启。每次唤醒重新检查主体有效期、吊销状态和项目范围。主体失效即停止自动操作，且不妨碍用户保存其他 Hub 设置。
3. **已确认基线与节点事实**：人工确认通过 `workbench.blueprint.confirmed` 审计载荷保存解析后的 `envelopeNodes`，运行时修订以最近一条确认载荷作为能力包络基线。对已通过、活跃、运行中或等待人工门禁的节点，自动修订和人工确认均核对当前持久化执行定义，包括合并行为、上下文模式 `contextMode`、产物键 `docKey` 与产物声明 `expectedDoc`。已执行节点不允许通过重新确认改写。缺少可验证基线或受保护节点定义时转人工审阅。
4. **单调风险约束**：自动修订不得扩大写权限或写域，不得新增执行器或信任域，不得放宽 Worker 固定绑定、本机限制、目标 OS、执行目标或容灾策略。删除显式 `local` 需要审阅。若基线全部显式限定本机，新增或换名的节点也须显式保留 `local`。省略位置或指定远端均记录 `TRUST_ZONE_ADDED`。确认快照按有效容灾策略保存允许自动切换的备用驱动集合，修订时只允许保留或收窄。尚未通过的 `confirmAfter` 门禁及其对现有下游节点的依赖必须保留。新增或换名的可写节点必须直接或间接依赖每个未通过的基线确认点，否则记录 `GATE_DOWNGRADED`。风险越界或无法证明时暂停至 `blueprint_review`，将结构化违规原因关联当前蓝图版本；人工确认后保留受保护节点并刷新确认基线。
5. **执行与预算约束**：确定性或无法证明可重试的失败不得通过蓝图修订重新调度。自动改派与重试沿用命令控制面的权威诊断、退出证明和预算准入，包括已结算与已预留额度。若同一修订移除有权威失败记录的节点并新增远端节点，控制面无法确认两项工作相互独立，记录 `REASSIGNMENT_REVIEW_REQUIRED` 并转人工审阅，待审期间不派发也不扣改派额度。替换节点按现有节点和执行历史中的最高代次递增。调度器在读取节点时记录蓝图版本，在本机领取、远端入队、锚定及放置失败写回时核对锁定状态、蓝图版本和节点代次。旧波次的阻断结果不能改写待审状态或发布阻断事件。即使没有执行历史的待执行节点被删除后同名重建，旧波次也会失效并按新依赖重算。
6. **Worker 失败分流**：仅当前代次的权威诊断可以触发自动重调度。旧远端任务尚未启动或已有退出证明，且账务结清后才允许改派。主控复用 Worker 路由器检查项目范围、执行器、认证、能力、系统和写回要求，排除刚失败的设备。
7. **人工权限保持**：自动主控不确认扩大风险包络、不批准检查点、跨信任域或合并冲突，也不修改预算，不执行 push、创建 PR、合入或上线。自动应用、风险审阅及人工答复均通过现有蓝图版本、审计和提问记录留痕。M4-G3 不新增 Project 或 Hub 数据库表与列。

### 13.7 M4-G3 故障分流

| 当前事实或错误码 | 控制面动作 |
| --- | --- |
| `rate-limited`、`provider-unavailable`、`network-unreachable`、`server-timeout`、`lease_expired` | 软偏好且有合格备机时调用 `reassignNode`，否则调用 `retryNode`，沿用原放置约束。Worker 自报故障不能授予可重试资格。 |
| `WORKER_BUDGET_SETTLEMENT_PENDING`、`WORKER_BUDGET_RESERVATION_ACTIVE`、`WORKER_ADJUSTMENT_SETTLEMENT_PENDING`、`WORKER_REASSIGN_INTENT_PENDING` | 等待账务收敛。预算出箱完成会通知对应的项目和 Run，唤醒命令独立取得生命周期锁。 |
| `REMOTE_STOP_IN_FLIGHT`、`NODE_REMOTE_JOB_ACTIVE`、`NODE_OWNERSHIP_ACTIVE`、`WRITEBACK_COMMIT_PENDING` | 在途任务保留原所有权，等待后续事件。版本或代次竞争时放弃旧决策。 |
| `WORKER_PROCESS_EXIT_UNVERIFIED`、`NODE_REMOTE_JOB_UNVERIFIED`、`NODE_PROCESS_EXIT_UNVERIFIED`、永久账务异常 | 不释放所有权，不改派。通过 `askHuman` 请求核查。远端节点仍在 `worker_attention` 时，该阻塞优先于问题状态。 |
| `not-authenticated`、`policy_denied` 等确定性故障或未知诊断 | 直接提问，保持代次。答复后若 Run 仍为 `failed`，Hub 重新评估其他故障。存在开放问题时暂缓提问，命令账本按节点和代次避免答复后或重新挂载时重复提问。 |
| `RUN_BUDGET_EXCEEDED` | 未熔断的准入拒绝转人工提问。已经或刚刚触发硬熔断的 Run 保持 `budget_exceeded`，由预算通知处理。 |

同一 Hub 进程内以项目和 Run 为单位串行评估。域事件可合并，挂载时补扫失败和中断节点。该机制不提供跨进程选主或全域事件重放。

### 13.8 常驻主控会话与人类授权

Hub Schema v8 在 `hub.sqlite` 中新增 `hub_orchestrator_sessions` 和 `hub_orchestrator_turns`。迁移清除旧写入触发器，写者协议最低为 8。项目库保持 v14。序号在即时事务中按会话分配，标题脱敏后限 120 字，轮次限 8192 字，元数据仅留安全摘要。对话历史不参与裁决，每次从项目和可见 Worker 重新投影进度、预算、蓝图、开放提问和在线数。

`orchestratorSession.list/get` 需 read，`create/attachRun/sendMessage` 需 operate。请求的项目标识必须一致。Web 和 PWA 按项目与人类主体隔离，IM 按项目、渠道和聊天复用，每条消息重新验证绑定，轮次记录真实发言主体。Worker 和机器主控不得使用人类会话，原有 8 条机器命令不变。

状态查询先于隐式答复。明确答复携带人类主体和决策版本，多题先消歧。只有人工暂停可从会话恢复。重新规划先进入规划中，生成后再等人工确认。领域调用不跨库持有会话事务，失败写入脱敏提示。回复丢失时先从任务列表核对结果，客户端不自动重发。

主控会话和 IM 均不能确认蓝图。IM 仅允许具备 approve 权限的人显式提交常规检查点版本。风险扩大蓝图由 Owner 确认。创建 PR、调整预算、跨信任域批准要求 Owner 或具有 approve 权限的设备完成绑定项目、动作和 Run 或 Job 的一次性 Passkey 认证。受控动作和拒绝进入 Hub 审计链。交付预检只读，准备材料需 operate。

飞书仅绑定受限的人类令牌。只读查询不写会话或轮次。待答问题进入收件箱、推送和飞书卡片。深链保留项目、Run 和 `view`，完成指向 delivery，Worker 处置指向 nodes，其他状态指向 console。深链本身不授予权限。
