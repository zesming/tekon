# Tekon 跨设备 × 跨 Agent ADE 产品蓝图

维护日期：2027-01-01 · 对齐基线：`v0.53.0` · 状态：M0 / M1a / M1b / M2 / M3 及 **M4-G0（Worker 增量回写与 Run 级硬熔断）**、**M4-G4（Worker 一等执行位置）**、**M4-G2（主控命令接口与 `orchestrator` 主体）** 已落地。**M4-G3（事件驱动重规划与单调风险包络）** 与 **M4-G1（常驻主控会话和三视图工作台）** 已完成代码实现，正式退出仍待复验（见 §9.7）。现状以[现行产品范围](tekon-current-product-scope.md)与[验收索引](../reviews/current.md)为准

> **边界声明**：本文定义 Tekon 向标准 **跨设备 × 跨 Agent ADE（Agentic Development Environment）** 演进的完整产品方案与分期路线。**本文不构成当前版本的能力承诺**；每项能力均明确标注状态（`已落地 v0.43` / `M1a` / `M1b` / `M2` / `M3`），当前已开放行为以[现行产品范围](tekon-current-product-scope.md)和[正式验收索引](../reviews/current.md)为准。行业对标事实与外部来源详见[2026-12-29 主流 ADE 生态调研](../research/2026-12-29-ade-landscape.md)。

---

## 1. 产品定位与核心价值主张

### 1.1 一句话定位

**Tekon 是自托管的「跨设备 × 跨 Agent 多角色工作流 ADE 控制面」**——把不同厂商的 Agent（Claude Code、Codex、Antigravity 及未来 ACP Agent）和不同操作系统上的自有执行设备（macOS / Linux / Windows），编进一条可追溯、可门禁、可审计的角色工作流，并让用户通过桌面 Web、移动 PWA、IM 或 CLI 在任何设备、任何地点掌控任务进度与关键决策（移动端承担控制入口与人工交接，不作为 Worker 执行宿主机）。

### 1.2 清晰的产品边界（做什么 vs 不做什么）

| 我们聚焦做（ADE 控制面与编排治理） | 我们刻意不做（交给专业工具协作） |
| --- | --- |
| **任务级多角色工作流编排**：静态模板、动态蓝图、DAG 并行分支、异构 Agent 接力 | **代码编辑器 / 完整 IDE**：不重造 VS Code / Cursor / Zed，通过一键逃生舱在本地 IDE 打开对应 worktree |
| **工程化上下文与复用治理**：通用上下文、固化文档版本/Diff/Pin、结构化压缩、只读快照 | **裸终端多路复用器**：不以屏幕镜像/ANSI 猜测替代结构化节点状态与产物契约 |
| **跨设备能力路由与随身控制**：Web / PWA / IM / CLI 统一入口，执行贴近代码与硬件 | **强制上传代码的托管 SaaS 云**：坚持自托管优先，代码、凭据与模型订阅留在用户自有设备上 |
| **可验证治理与人工红线**：门禁、幂等受理、attempt 级复盘、防篡改哈希审计链、分级审批 | **静默越权执行**：push、创建 PR、合入、上线与权限扩大始终保留人工强认证把关 |

### 1.3 三条差异化价值主张

对照市面上主流 ADE（详见[生态调研](../research/2026-12-29-ade-landscape.md)），多数产品停留在「一卡一 Agent 一 worktree」的并行会话管理或「绑定单厂商的远程窗口」。Tekon 的差异化落在三件事：

1. **编排即合同（Orchestration as Contract）**：角色职责、工作流拓扑、固化文档与验证门禁构成显式契约；异构 Agent 之间通过结构化上下文包与版本化文档交接，而不是各聊各的。
2. **执行就近、能力路由（Local-First, Capability-Routed）**：节点按所需能力自动路由至最合适的自有设备（如 Mac 跑 `xcrun` iOS 模拟器、Linux GPU 跑编译训练、Windows 跑 `adb/hdc` 真机）；代码只在用户自有设备间流转、不经第三方托管云，Provider 凭据永不离开所在执行设备。
3. **控制随身、红线不随身（Control Anywhere, Guardrails Enforced）**：在地铁、会议室或另一台电脑上随时查看进度、发起任务、批准常规检查点或紧急刹车；高危外溢动作（push/PR/合入/提权）强制走强认证入口与并发 CAS 校验，全部操作带设备身份写入哈希审计链。

---

## 2. 对标标准 ADE 六大支柱 + Tekon 第七横切面

基于行业主流 ADE 实践（Conductor、Paradev/Superset、Emdash、Vibe Kanban、Claude Code Remote Control & Agent Teams、Codex App/Mobile、Cursor Cloud Agents、Google Antigravity、OpenHands、Happy/amux），Tekon 按「六大标准支柱 + 可验证治理横切面」规划完整能力矩阵：

| 维度 | 标准 ADE 核心要求 | Tekon 当前现状（`已落地 v0.43`） | 目标形态与演进阶段 |
| --- | --- | --- | --- |
| **1. 控制面** | 任务为一等对象、多项目管理、Needs-You 收件箱与状态通知 | 单项目 Web 工作台（42 会话鉴权 RPC）+ CLI + 顶部/右侧进度轨 + 深浅色/三档宽度 | `M1a` 单 Hub 多仓库与多主体范围令牌；`M1b` 移动 PWA + Needs-You 收件箱 + Web Push + IM 网关 |
| **2. 隔离与执行** | 并发互不踩踏、多环境/多机执行与离线恢复 | 每节点 Git worktree、只读节点 Provider 沙箱 + `sourceCommit` 分离快照、租约与 owner fence | `M2` 跨 OS `tekon worker` 守护进程与分支/Bundle 同步；`M3` 容器/microVM 强隔离 Worker 档位 |
| **3. 多 Agent 异构编排** | BYOA、静态与动态编排、节点依赖与并行 | 节点级混排 `claude-code` / `codex` / `agy`；`dsh`（实验，仅 Goal）；静态模板 + 动态蓝图规划（角色与拓扑） | `M1a` 角色完整档案（含模型容灾自动切换）+ 无写冲突 DAG 并行（Fan-out / Fan-in）+ 动态选 Agent；`M2` 动态跨设备路由；`M3` ACP 通用接入 |
| **4. 上下文与记忆** | 项目规范、结构化传递、成本透明、跨任务记忆 | 单一事实源上下文包、固化文档版本/Diff/Pin、4 条件 Delta 复用、自动压缩、缓存/费用归一化 | `M1a` 本机 Skills 统一注入与受控 MCP 按角色挂载；`M2` 跨设备工具/Skills/MCP 声明式版本对齐；`M3` 跨 Run 项目级记忆沉淀 |
| **5. 审阅与逃生舱** | 计划审批、Code Diff 审阅、证据化交付、随时接管 | Markdown 文档与富文本审阅、检查点 CAS、定点返工、单节点换模型重试、二进制证据库、PR 材料准备 | `M1a` 工作区 **Code Diff 审阅器（含行级批注打回）+ 一键 IDE/终端逃生舱**；`M3` 完整导出与生命周期清理 |
| **6. 随时随地协同** | 跨设备查看、发起、审批、远程接入与多端同步 | P1-A 跨 Agent 外部任务交接（Handoff Bundle + 带有效期的回传令牌［哈希存储、恒时比对］+ EvidenceStore）；SSH `-L` 远程访问 | `M1b` 二维码设备配对 + 私网（Tailscale/SSH）默认接入 + 可选零知识 E2E 中继 + 飞书优先 IM 网关；`M2` Worker 自动认领交接 |
| **7. 可验证治理（Tekon 横切）** | 幂等受理、可复盘、防篡改审计、高危人工红线 | Request ID 幂等、代次恢复、Schema v9 双表回溯（脱敏 Prompt + Manifest）、哈希链审计与覆盖率校验 | `M1b` 审计事件绑定设备身份 + 风险分级/Passkey step-up；`M3` 多用户 RBAC 与按 Eval 推荐模型 |

---

## 3. 系统架构与核心对象模型

### 3.1 逻辑架构：控制面、控制入口与执行网分离

```mermaid
flowchart LR
  subgraph Surfaces["控制入口（只控制、不执行，均带设备/主体身份）"]
    W["桌面 Web 工作台 (已落地)"]
    P["移动 PWA · Needs-You (M1b)"]
    I["IM 网关 · 飞书/Telegram/Slack (M1b)"]
    C["本地 CLI (已落地)"]
  end

  Surfaces -->|"私网 TLS / 零知识 E2E 隧道 · 范围令牌"| H["Tekon Hub 自托管控制面\n多仓库注册 · 工作流调度 · 上下文与文档 · 哈希链审计"]

  H -->|"本地执行 (已落地)"| L["Hub 本机 Agent\nClaude / Codex / AGY"]
  H -->|"出站轮询 · 签名 Job 信封 (M2)"| W1["Worker: Mac mini\nxcrun / claude / codex"]
  H -->|"出站轮询 · 签名 Job 信封 (M2)"| W2["Worker: Linux GPU\nagy / codex / docker"]
  H -->|"出站轮询 · 签名 Job 信封 (M2)"| W3["Worker: Windows\nadb / hdc / desktop"]
  H -->|"Handoff Bundle + 带有效期回传令牌 (已落地)"| EX["外部交接\n人工 / 未托管桌面端"]
```

### 3.2 核心对象清单与落地状态

| 对象 | 产品语义 | 状态 |
| --- | --- | --- |
| **Hub & Project** | 自托管中心控制面与多仓库注册表（单 Hub 管理多个本地/远端项目与统一收件箱） | 单仓库 `已落地 v0.43`；多仓库常驻 Hub + 多主体鉴权 `M1a` |
| **Task（Run）** | 用户的单个目标任务，带 Request ID 幂等受理与完整生命周期状态 | `已落地 v0.43` |
| **WorkflowTemplate / Blueprint** | 静态可复用模板或动态生成的版本化蓝图（`blueprint_versions`），含 Phase / Node 与依赖边 | 静态/动态串行 `已落地 v0.43`；DAG 并行 `M1a` |
| **Role（角色 / Agent 人格）** | 类比传统工作流中的「一个人」：职责与系统 Prompt、主选模型与 `fallbacks` 容灾链、Skills、受控 MCP、能力标签与纪律边界；支持全局（`~/.tekon/roles/`）+ 项目覆盖 | 基础角色与默认绑定 `已落地 v0.43`；完整装备、全局库与容灾链 `M1a` |
| **ToolRegistry & Lock** | 声明式工具/Skills/MCP 注册表与版本锁（`tools.lock.json`），统一安装/更新/卸载/巡检，凭据留在各设备本地 | 本机注册与按角色挂载 `M1a`；跨 OS Worker 同步对齐 `M2` |
| **AgentProfile** | 某执行端上实际探测到的 Agent 驱动、可用模型、Effort 与登录态 | 本机探测 `已落地 v0.43`；按 Worker 上报 `M2` |
| **Device / ControlSurface** | 已配对的浏览器、手机 PWA、CLI 或 IM 绑定身份，含可吊销凭证与权限范围 | `M1a`（基础主体模型）/ `M1b`（配对与管理） |
| **Worker** | 运行 `tekon worker` 的跨 OS 执行节点，上报能力清单、健康心跳、信任级与本地策略上限 | `M2` |
| **ExternalHandoff & Evidence** | 面向人工或未托管桌面端的结构化交接包与二进制证据（截图/录屏/日志） | `已落地 v0.43`；Worker 自动认领 `M2` |
| **Attempt / AuditEvent** | 每次节点、规划、追问与交接的不可变回溯档案及防篡改哈希审计链 | `已落地 v0.43`；附设备归因 `M1b` |

---

## 4. 核心机制：静态指定 × 动态编排的「四维正交绑定」

为满足用户既能**精确指定**某个节点用什么角色/模型/设备，又能把编排决策**交给编排者动态安排**的核心诉求，每个工作流节点拆解为四个正交维度：

| 绑定维度 | 可配置内容 | 静态指定状态 | 动态编排状态 |
| --- | --- | --- | --- |
| **1. Role（角色）** | 角色职责、系统 Prompt、期望固化文档 | `已落地 v0.43` | `已落地 v0.43`（动态蓝图规划角色与节点序列） |
| **2. Agent（模型）** | 驱动（`claude-code` / `codex` / `agy` / ACP）、模型名、Effort 档位 | `已落地 v0.43` | `M1a`（编排器按任务语义与探测结果选型）；`M3` 结合历史 Eval 推荐 |
| **3. Placement（执行端）** | `local` / `worker:<id>` / 按 `requires` 能力路由 / `external` / `human` | `local`/`external`/`human` `已落地 v0.43`；指定 Worker `M2` | `M2`（按在线 Worker 能力 × 信任级 × 负载自动选点，缺能力降级外部交接） |
| **4. Isolation & Gate（隔离与门禁）** | `workspace`（`none` 只读快照 / `worktree` / 容器）、确认点、命令与治理门禁 | `none`/`worktree` 与 Gate `已落地 v0.43`；容器 `M3` | 由模板与仓库画像规则决定，**绝不自动降级** |

### 4.1 四条不可违背的编排与路由规则

1. **明确优先级**（当前已落地节点级覆盖与角色默认绑定；完整五级优先级链随 `M1a` / `M2` 落地）：`节点显式指定 > 模板声明 > 角色默认值 > 动态路由策略 > 系统默认`。
2. **硬绑定（`pin`）vs 软偏好（`prefer`）**（当前已落地「本机确定性工具 > 本机 Agent > 外部交接」三级能力路由；完整 `pin`/`prefer` 语义、已配对 Worker 与跨信任边界确认随 `M1a` / `M2` 落地）：
   - `pin`（硬指定）：指定 Agent 或设备离线/不可用时直接 fail-closed 报错或暂停等待人工处理，绝不私自替换；
   - `prefer`（软偏好）：允许按路由链自动回退——**本机确定性工具（`xcrun`/`idb`/`adb`/`hdc`）> 同机 Agent > 已配对 Worker > 外部交接**——回退决策必须显式记录，**跨越信任边界（如本机转远端 Worker）须人工确认**。
3. **动态结果先冻结、再执行**（角色与拓扑动态蓝图冻结及人工编辑 `已落地 v0.43`；Agent 选型 `M1a`；设备分配与运行中重路由 `M2`）：任何由编排器动态生成的拓扑、角色、Agent 或设备分配，都会落盘为新的 `blueprint_versions` 供用户审阅与局部改配（如一键把某节点从 `claude` 换成 `codex`，或指定到 `mac-mini`），确认后才进入执行；运行中发生重路由也会生成新蓝图版本留痕。
4. **隔离与门禁永不降级**（全期设计约束，随各期落地与验收）：Placement 和 Agent 可按策略回退，但 `Isolation & Gate`（只读沙箱、worktree 隔离、人工确认点、交付声明门禁）**在任何回退或重路由中均不得自动放宽**。

### 4.2 DAG 并行与人机介入边界（`M1a` / `M1b` / `M3`）

- **无写冲突 Fan-out + 显式 Fan-in（`M1a`）**：同一工作流内，只读节点（如多维度调研、安全审阅 + 性能审阅）或写入路径声明互不相交的节点可并行执行；并行分支必须经显式汇合节点（Merge Role）合并上游多份 handoff 与分支提交，遇到 Git 冲突一律交人工裁决，不静默自动合并；并发度受 Provider 限流与单任务成本预算约束。
- **两层人工 Steer**：
  - `已落地 v0.43` → `M1b`（节点边界 Steer 与随身延伸）：本机工作台已支持暂停、定点打回上游返工及运行完成后多轮 `followUp`；`M1b` 新增**从任意已配对控制入口（PWA / IM）在节点边界注入新约束（steer）**，并将暂停、返工与完成后追问统一延伸至移动端与 IM；
  - `M3`（轮次中途 Steer）：依赖 SDK / ACP 持续流式会话（[#14](https://github.com/zesming/tekon/issues/14)），支持在 Agent 单轮思考中途实时纠偏。

### 4.3 角色即「一个人」与三层工具环境治理（`M1a` / `M2`）

日常编排中，**每个 Role 就是一个完整配置的 Agent（类比研发流水线中的一个人）**：内聚岗位 Prompt、大脑（主选模型 + `fallbacks` 容灾链）、装备（`skills`、`mcps`、`requires`）与纪律边界（只读/可写与命令策略）。工作流模板只需指派角色即可运行，特殊任务再按需做节点级覆盖。

- **全局复用与防 RCE 边界（`M1a`）**：角色支持全局库（`~/.tekon/roles/`）与项目级覆盖（`.tekon/roles/`）；**项目仓库 `.tekon/` 仅允许按 ID 引用用户已在 `~/.tekon/` 信任注册的 MCP/Tool，严禁由项目仓库直接注入可执行命令或 MCP 启动参数**。
- **三层工具统一管理策略**（能统一就统一，厂商私有插件不强行逆向维护）：

| 层级 | 管理对象 | Tekon 策略 | 落地阶段 |
| --- | --- | --- | --- |
| **L1：全托管（强统一）** | **Skills**（纯文本 SOP 目录）、**MCP Server 注册表** | `tekon skill/mcp install\|update\|remove\|sync`，维护声明式清单与 `tools.lock.json`；本机按角色动态注入/挂载（如 Claude `--mcp-config`、Codex `-c mcp_servers`，不支持动态挂载的驱动在预检明示），跨设备 Worker 一键拉齐版本 | 本机 `M1a`；跨设备同步 `M2` |
| **L2：声明 + 委托** | **Agent CLI 本体**（`claude`/`codex`/`agy`）与 **系统 CLI 工具**（`gh`/`rg`/`xcrun`/`adb`/`uv`） | 不自造包管理器；维护轻量版本要求、探测命令与跨 OS 配方，`tekon tool doctor/sync` 统一巡检并经确认后委托 `brew`/`npm`/`uv`/`winget` 安装升级 | `M2` |
| **L3：只读探测或放弃** | **各 Agent 自身私有插件**（如 Claude Marketplace、AGY 插件、Codex 私有扩展） | 能收口为标准 Skill/MCP 的归入 L1；纯私有插件仅做 `tekon doctor` 只读探测或薄调用官方现成 CLI，无公开稳定 CLI 接口则直接放弃统一管理 | 随各期按需 |

> **凭据隔离不变式**：工具清单与版本锁可从 Hub 同步至各 Worker，但 MCP / Provider 的 API Key 与 OAuth 凭据永不同步，始终留在各设备本地环境变量或系统 Keychain，仅同步所需凭据变量名用于预检提示。

### 4.4 模型与服务可用性容灾（Backup 自动切换，`M1a`）

为防止长工作流（尤其远程/无人值守任务）在某节点遭遇限额或服务端故障而整条卡死，每个角色可配置有序 `fallbacks` 备选链与成本倍率上限（`maxCostMultiplier`）：

1. **精准触发边界**：
   - **触发 Backup**：服务端 5xx / 网关超时、429 限流或配额耗尽、网络不可达、模型下线或无权限、Provider CLI 启动级故障；
   - **绝不自动切换**：代码单测/产物/Gate 失败、权限或沙箱拦截（防止借降级绕过安全门禁）、用户主动暂停/取消、上下文超窗（走压缩而非盲切）。
2. **退避 + 熔断 + 默认自动切换**：主模型先做 1–2 次短指数退避重试；仍失败则对该 `(driver, model)` 启用短时熔断冷却（默认 5 分钟，避免同 Run 后续节点反复撞墙），随后按 `fallbacks` 顺次切换。**默认策略为 `cross_provider` 自动切换**（受 `maxCostMultiplier` 预算限制；单角色或单节点可显式覆盖为 `pin` / `same_provider` / `ask`）。
3. **三条容灾红线**：
   - **安全与隔离永不降级**：只读节点绝不能降级至无法保证只读沙箱或网络不受限（如 `dsh`）的驱动；跨信任边界（如本机转远端 Worker）仍须人工确认。
   - **干净重放与脏工作区重置**：Backup 作为全新 `execution_attempt` 强制走无状态全量 `fallbackPrompt`（不复用旧驱动线程）；若可写 `worktree` 节点中途失败且留有未提交脏文件、无法继续，先将该失败尝试的脱敏 diff 快照归档进复盘证据，再**自动 `git reset` 回该节点 `baseHead` 用 Backup 模型从头干净重跑**，绝不在半成品上叠加修改。
   - **全程透明可回溯**：UI 节点卡片清晰标出故障原因与切换轨迹，写入 `execution_attempts`、`blueprint_versions` 与 `audit_events` 哈希链；若整条备选链全部不可用，优雅暂停在 `interrupted` 并通过 PWA / IM 推送提醒人工选型续跑。

---

## 5. 典型端到端用户旅程

### 旅程 A：通勤手机发起 → 家中 Mac 执行 → 桌面/手机审阅交付（`M1a` + `M1b`）

1. 用户在地铁上打开已配对的 **手机 PWA**，从统一项目列表选中仓库，输入需求并选择静态 `quick-dev` 模板（或交由编排器动态生成蓝图）。
2. 家中常驻的 **Tekon Hub（Mac mini）** 受理任务，节点 1（Claude 只读调研）完成后，手机收到 **Web Push（仅含任务名与「待确认」状态）**。
3. 用户打开 PWA「Needs You」收件箱，阅读渲染后的 Markdown 调研摘要，批准常规检查点；节点 2（Codex 在独立 worktree 编码）与节点 3（AGY 基于 `sourceCommit` 只读快照评审）自动跑完。
4. 用户在手机浏览精简 **Code Diff 摘要**与 Gate 绿灯结果；若想修改某处实现，直接在该行留评打回返工，或回到电脑一键 **Open Worktree in IDE** 接管；最终「创建 PR」需经 **Passkey/生物识别强认证 + CAS** 确认，动作连同设备身份写入哈希审计链。

### 旅程 B：一个需求、三台跨 OS 设备按能力自动协同（`M2` + `已落地 P1-A`）

1. 用户在 MacBook 浏览器发起「多端登录页重构与三端真机回归」任务，静态指定设计角色用 Claude、编码角色用 Codex，三端回归节点仅声明 `requires` 能力标签：
   - iOS 回归节点（`requires: [xcrun]`）→ 自动路由至办公室 **Mac mini Worker** 执行模拟器截图；
   - Android 回归节点（`requires: [adb]`）→ 自动路由至 **Windows 测试机 Worker**；
   - HarmonyOS 回归节点（`requires: [hdc]`）→ 当前无在线 HarmonyOS Worker，按回退链自动降级为 **P1-A 外部交接**。
2. 手机 PWA 收到交接提醒，测试人员领取任务包完成真机录屏并上传至 EvidenceStore；三台设备的产物与二进制证据自动汇聚到同一 Run 的审计记录与验收报告中。

### 旅程 C：飞书群聊触发动态调研与轻量审批（`M1b`）

1. 用户在飞书私聊或授权群组中 `@Tekon 调研大型代码仓知识图谱方案`，IM 网关（**纯出站长连接**，无需暴露公网端口）核验发言人身份在 allowlist 后将意图送达 Hub。
2. Hub 编排器生成动态蓝图并以飞书交互卡片回传（展示节点角色、所选 Agent 与预计步骤）；用户打开主控台深链，核对当前版本，在 Web 或 PWA 亲自确认。旧飞书卡片也无法批准蓝图。
3. 工作流自动混排 AGY（资料检索）、Claude（方案起草）、Codex（对抗评审）完成研究，将固化 Markdown 方案摘要与 Web 详情深链回帖；若涉及 push/PR 等高危动作，飞书卡片明确禁止直接批准，仅提供跳转强认证 Web/PWA 的深链。

---

## 6. 安全、权限与人工控制红线

跨设备与随身控制显著扩大了攻击面，以下 7 条红线在全演进周期内**不可妥协**：

1. **默认回环、零公网裸奔**：Hub 默认只监听 `127.0.0.1`；远程控制优先走私网隧道（Tailscale / WireGuard / SSH）+ Hub 自有 TLS。若启用可选的零知识 E2E 中继，App Shell 必须绑定 Hub 源或做完整性校验，防止恶意中继向 PWA 注入脚本窃取端到端密钥。
2. **零信任设备配对与最小分权**：客户端经二维码/一次性码配对获取独立密钥与可吊销令牌，按设备授予细粒度范围（只读查看 / 常规审批 / 发起任务 / 管理员）；Passkey（WebAuthn）绑定稳定 Hub 源（RP ID）避免多域名失效。
3. **IM 网关纯出站与身份绑定**：飞书事件长连接、Slack Socket Mode、Telegram long polling 均仅建立出站连接，不开放公网 Webhook 端口；所有 IM 指令须映射已绑定的 Tekon 主体并过 allowlist。
4. **Worker 永不被 Hub 提权**：`tekon worker` 只发起出站连接、只执行经 Hub 签名的 Job 信封，且受 Worker 本地策略文件（允许的仓库、驱动、沙箱档位与网络策略）硬上限约束；Provider API Key / OAuth 凭据永不离开所在 Worker。
5. **风险分级审批**：暂停与取消属于安全刹车，任意已配对入口立即可用；push、创建 PR、合入、上线、权限扩大、无网络约束 Provider、`danger-full-access` 必须在强认证入口（Passkey / 设备生物识别 step-up）+ CAS 确认，**IM 默认无权批准高危动作**。
6. **诚实的沙箱与数据最小化**：在 `M3` 容器/microVM Worker 落地并完成验收前，文档与 UI 始终如实声明 `tools.yaml` / `permissionProfile` 不是 OS/网络硬沙箱；推送通知（含 iOS 16.4+ 添加到主屏后的 Web Push）仅携带任务标题与状态，绝不携带源码或 Prompt。
7. **全链路可归因审计与分区安全**：所有远程发起、审批、暂停、证据上传均携带 `deviceId / surface / principal` 写入 `audit_events` 哈希链；Worker 失联或网络分区沿用租约超时 → `interrupted` → 显式恢复，绝不静默重跑有副作用节点。

---

## 7. 分期演进路线图与验收门禁

| 里程碑 | 阶段主题 | 核心交付范围 | 阶段退出验收口径 |
| --- | --- | --- | --- |
| **`M0`（基线对齐）** ✅ `v0.43.1` | **产品口径对齐** | 刷新[现行产品范围](tekon-current-product-scope.md)至 `v0.43.0`；沉淀[ADE 生态调研](../research/2026-12-29-ade-landscape.md)与本产品蓝图，整合清理历史过程文档 | 文档事实与代码一致、链接完整、MD/HTML 同步 |
| **`M1a`** ✅ `v0.44.0` | **标准 ADE 单机核心** | 单 Hub 多仓库注册与多主体范围令牌基础；**角色完整档案**（全局 `~/.tekon/roles/` + 项目覆盖、本机 Skills 统一注入与受控 MCP 按角色挂载）；**模型可用性容灾**（`fallbacks` 默认 `cross_provider` 自动切换、短时熔断、成本倍率上限、脏 `worktree` 归档脱敏 diff 后重置回 `baseHead` 重跑）；**工作区 Code Diff 审阅器（含行级批注打回）**；一键 `Open Worktree in IDE / Terminal` 逃生舱（宿主本地打开，移动端给出 `ssh://`/`vscode-remote` 深链）；无写冲突 **DAG 并行分支（Fan-out + 显式 Fan-in）**；动态蓝图扩展支持 Agent/模型推荐 | 单 Hub 管理 ≥2 个真实仓库；实测模拟主模型 429/不可用自动切 Backup 且脏 worktree 干净重置留档；浏览器内完成行级 Diff 批注打回与 DAG 并行评审合并；全量单测与 Playwright E2E 绿灯 |
| **`M1b`** ✅ `v0.45.0` | **随身控制面（Anywhere Access）** | 二维码设备配对与可吊销分权令牌；响应式 **移动 PWA**（Needs-You 收件箱、Diff/Gate 摘要、Web Push［含 iOS 16.4+ 添加到主屏］）；私网（Tailscale/SSH）接入指引 + 可选零知识 E2E 中继；**IM 网关（飞书优先** + 通用 `IMChannelAdapter` 预留 Telegram/Slack）；风险分级审批与 Passkey step-up；跨控制入口节点边界约束注入（steer）及既有暂停/返工/追问延伸；审计事件带设备归因 | 真机手机经 PWA 完成旅程 A（含 step-up 确认）；飞书完成旅程 C 且高危动作在 IM 被硬拒；审计链含设备 ID 且完整校验通过 |
| **`M2`** ✅ `v0.46.0` | **跨设备执行网（Worker Mesh）** | `tekon worker` 跨 OS 守护进程（macOS / Linux / Windows）；出站轮询、签名 Job 信封、心跳租约与本地策略上限；**三层工具环境统一管理**（`tekon skill/mcp/tool install\|update\|remove\|sync` 与 `tools.lock.json` 跨设备对齐，L2 委托系统包管理器，凭据留本机）；能力上报与 4 级能力路由（含动态选设备与跨信任边界审批）；Hub→Worker Bundle 下发与二进制证据回传（代码回写见 §9 G0）；Worker 自动认领 P1-A 交接包；失联/分区显式恢复 | ≥2 台跨 OS 真实设备（如 Mac + Linux/Win）经 `tool/skill/mcp sync` 拉齐环境并跑通旅程 B；人为断网模拟 Worker 失联 → `interrupted` → 恢复不重复执行 |
| **`M3`** ✅ `v0.47.0` | **开放生态、强沙箱与团队** | **ACP（Agent Client Protocol）通用适配器**；容器/microVM 强隔离 Worker 档位；Hub 多用户 RBAC；跨 Run 项目记忆与基于 Eval 的模型/角色推荐；轮次中途流式 Steer（#14）；完整只读导出与生命周期清理（#18/#33） | 第三方 ACP Agent 无缝接入异构工作流；容器 Worker 阻断越界写与网络出口实测；多用户权限隔离验收通过 |
| **`M4`**（五期代码已落地：`G0` ✅ `v0.49.0`、`G4` ✅ `v0.50.0`、`G2` ✅ `v0.51.0`、`G3` `v0.52.0`、`G1` `v0.53.0` 待正式复验） | **双层主控 Hub × 远端 Worker 协同** | 已落地 **G0**（Worker 增量回写、Run 级硬熔断、进度/取消/登录态/WIP 接管）、**G4**（Worker 一等执行位置、引擎自动派发与混合并行 Fan-in）、**G2**（受限 `orchestrator` 主体、8 条带幂等与版本 CAS 的主控命令、权威失败分类与正交人工提问）。另有 **G3 实现候选**（事件驱动单 Owner 唤醒、单调风险包络与受控自动重规划，验收待复验）；G1 接入常驻主控会话与三视图，详见 §9 | 见 §9.7 各阶段退出口径 |

**M2 勘误（`v0.48.2`）**：M2 已落地派发、执行、签名信封、租约与证据回传，但 Worker 上可写任务的代码改动目前不会回传 Hub（执行目录在任务结束时删除，回传只有摘要、文档和证据），引擎节点也不会自动派发到 Worker。这些缺口连同其他已知问题列在[现行产品范围](tekon-current-product-scope.md#尚未开放与独立工作项)，补齐工作归入 §9 的 G0。

---

## 8. 默认产品决策记录（可随业务反馈调整）

| 决策议题 | 推荐默认 | 说明与可调整空间 |
| --- | --- | --- |
| Hub 与中继部署 | **严格自托管 Hub + 私网优先 + 可自部署 E2E 中继** | 代码与凭据不出自有设备；未来可按需提供可选托管中继，但不强制绑定 |
| 移动端形态 | **M1b 先做响应式 PWA** | 零商店审核、覆盖 iOS/Android/iPad/桌面；待高频使用后再评估原生 App 包装 |
| IM 首发渠道 | **飞书优先**，同步抽象 `IMChannelAdapter` | 贴合当前团队日常协同习惯，后续低成本扩展 Telegram / Slack / 企微 |
| 团队多用户 RBAC | **置于 M3** | M1–M2 先把个人跨设备、多 Agent 协同打磨到极致，避免过早引入账号复杂度 |
| M1 交付节奏 | **拆分为 M1a（ADE 核心）+ M1b（随身控制）** | 降低单期风险，先解决日常 Code Diff/并行/多仓/角色装备与容灾痛点，再叠加移动与 IM 控制面 |
| 角色模型容灾策略 | **默认 `cross_provider` 自动切换** | 配置 `fallbacks` 后遇 429/5xx/断网经退避与熔断自动切备选，受 `maxCostMultiplier` 与安全不降级约束；单角色/节点可覆盖为 `pin` / `same_provider` / `ask` |
| 可写节点故障留脏文件 | **归档脱敏 diff 后自动重置回 `baseHead` 重跑** | 避免 Backup 模型在半成品上叠加修改；失败现场以脱敏补丁留档供复盘 |
| 工具与 Agent 私有插件治理 | **三层分层治理（L1 全托管 / L2 委托包管理器 / L3 私有插件不强管）** | Skills 与 MCP 由 Tekon 统一安装与跨设备锁版本；CLI 工具声明+委托系统包管理器；厂商私有插件仅探测或放弃，不硬维护私有目录 |
| 主控 Agent 的权限（M4） | **Agent 只提议，状态机裁决** | 主控 Agent 是控制面的客户端，只能对已确认蓝图中的节点发起派发或改派；拿不到审批、push、PR 和扩权能力 |
| 跨机产物转接（M4） | **Hub 裁决内容 hash，PR 只做最终交付** | 节点间代码走 Worker→Hub 增量 git bundle；GitHub、对象存储等外部平台只负责搬运，不作为事实源或节点间总线 |
| 多主 / Mesh（M4） | **不做** | 用冷备 Hub 与分层委派满足“换主控”的需要；只守住 §9.6 的三条边界 |

---

## 9. M4 规划：双层主控 Hub × 远端 Worker 协同

> M4 五期已有代码实现。G0、G4、G2 已验收，G3、G1 的证据与缺口见 §9.7。外部载体、分层委派和冷备仍属远期。现状事实与缺口以[现行产品范围](tekon-current-product-scope.md)和[运行时合同](../technical/tekon-runtime-contract.md) §12–§13为准。

### 9.1 定位与原则

Hub 分两层：**主控 Agent**负责理解目标、拆解任务、建议委派、诊断失败、与用户对话；**确定性控制面**负责状态机、调度准入、通信、数据与审计。原则是 **Agent 只提议，状态机裁决**：主控 Agent 是控制面的客户端，不嵌在控制面内部，所有动作经命令接口提交，与人工操作走同一套准入、CAS 和审计。主控 Agent 崩溃、限额或下线时，在跑的 Run 照常推进或安全暂停，不会卡死或越权。

用户只与主控对话（指令面）。Worker 主动出站注册、领取任务、上报进度，在本机环境执行，结果经 Hub 校验后转接。

### 9.2 职责边界

| 必须由控制面硬控 | 交给主控 Agent |
| --- | --- |
| 状态迁移、幂等、租约与 fence、取消 | 任务拆解与蓝图起草 |
| 准入：写域互斥、并发度、Run 级预算与扇出上限 | 角色、模型、执行设备的推荐（属于 `prefer`） |
| 路由硬约束：能力、Worker 本地策略、信任域、`pin` | 失败诊断与重规划提议 |
| Gate、产物 schema 校验与容灾触发分类 | 进度汇报与歧义澄清 |
| 高危动作审批、凭据、审计哈希链 | 以 reviewer 节点形式做语义评审 |

### 9.3 主控命令契约

1. **命令面收口**：主控 Agent 使用独立的 `orchestrator` 主体，只能调用带类型的命令（提议或修订蓝图、对已确认节点请求重试或改派、暂停、取消、向用户提问、查询状态）。每条命令带幂等键与期望版本（变更命令须提供具体整型期望版本，复用现有 `decision_version` / `attempt_generation` CAS；首次只读状态查询允许显式传入 `expectedDecisionVersion: null` 以发现当前版本，后续受检查询传具体整型版本）。
2. **只派已确认的节点**：派发与改派只针对已确认蓝图中的节点，任务载荷由服务端从冻结计划生成，Agent 只提供节点 ID 与设备偏好。现有接受自由 prompt 的 `worker.enqueueJob` 不向 `orchestrator` 主体开放。
3. **无高危工具**：工具集中没有审批、push、创建 PR、跨信任域批准与扩权；这些审批只绑定人类主体。改派到跨信任域 Worker 时仍生成待人工审批的任务。
4. **风险包络单调**：M4-G3 只允许对已锁定动态 Run 运行时修订。校验以最近一次 `source = confirmed` 的人工批准蓝图为能力基线，并以当前持久化节点定义核对已通过、运行中、活跃或处于确认门禁的节点。候选必须在剩余预算内，不得扩大写权限、写域、执行器或信任域，不得放宽执行位置约束和容灾策略。全本机基线要求新增和换名节点也显式保留本机限制。删除显式本机限制、新增自动容灾执行器，或同时删除失败节点并新增远端节点，均需人工审阅。未通过的 `confirmAfter` 门禁及其对下游的约束不可移除或绕过。新增或换名的可写节点须依赖所有尚未通过的基线确认点。候选超出基线或无法证明安全时暂停在 `blueprint_review`，记录结构化原因，由 Owner 人工确认。
5. **失败分类门控**：只有瞬时类失败（网络、429、租约丢失）可以自动改派；未安装、未登录、配置无效、本地策略拒绝等确定性失败直接转人工，复用现有 Provider 失败分类。
6. **Run 级硬熔断**：按 token、费用、attempt 次数、改派次数与扇出数设上限，触顶进入暂停并通知人。它也为现有容灾链与返工循环兜底，是主控 Agent 上线的前提。
7. **单 owner 与无记忆决策**：编排以带租约的单 owner Job 只在 Hub 进程内运行；每一轮从数据库投影重建事实，由领域事件唤醒（节点失败、租约丢失、Gate 失败、等待外部交接），不轮询。会话记忆只服务对话体验，不作为决策依据。
8. **不可信输入隔离**：Worker 回传的摘要与文档来自另一台机器，作为不可信数据进入主控上下文，不能借此获得任何额外能力。

### 9.4 产物转接

所有产物描述为“类型、内容 hash、大小、位置”。控制消息始终走 Hub，大载荷只传引用；**接受哪个 hash 由 Hub 裁决**，外部平台只负责搬运。

| 载体 | 适用场景 | 约束 |
| --- | --- | --- |
| 内联 / EvidenceStore | 摘要、文档、截图、日志 | 现有能力 |
| Hub→Worker git bundle | 下发代码上下文 | 现有能力，128 MiB 上限（`v0.49.0` 独立于上传限额） |
| **Worker→Hub 增量 git bundle** | 回传可写节点的代码改动（默认，✅ `v0.49.0` G0 已落地） | 只含 `sourceCommit..head`（20 MiB 上限）；基线必须等于 `sourceCommit`；只能快进到 `tekon/<run>/<node>`；按节点写域复核路径并做凭据扫描；之后走现有提升、Gate、Diff 审阅与人工 PR |
| 预签名对象存储 URL | 超过 20 MiB 的录屏、数据集 | Hub 按任务签发短时效、只写一次的 URL，回传后校验 sha256；Worker 不持有长期 Drive/S3 凭据 |
| 中转镜像仓库 | Worker 无法直连 Hub、跨组织协作 | 只能是独立镜像仓库（关闭 CI/Actions、不含生产 secrets、可整体吊销，绝不推主仓）。GitHub 官方文档证实 [Deploy Key](https://docs.github.com/en/authentication/connecting-to-github-with-ssh/managing-deploy-keys) 与 [Fine-grained PAT](https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/managing-your-personal-access-tokens) 均为仓库级权限、不支持按 ref 授权；[Rulesets](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-rulesets/about-rulesets) 仅作用于 `refs/heads/*` 与 `refs/tags/*`（不支持自定义 `refs/tekon/*` 命名空间），因此隔离必须依赖独立中转仓（或自托管 bare 仓）并在镜像仓按需对默认分支加 Ruleset 保护 |
| GitHub PR | 最终交付 | 由 Hub 在 Gate 通过后准备、人工批准创建；不作为节点间总线 |

不把 PR 或云盘当节点间总线的原因：每台 Worker 都要持有写凭据，与“push / 创建 PR 由人工控制”的红线冲突；分支与草稿 PR 泛滥、触发 CI 成本、通知越过主控直达人；ref 可被强推、云盘文件可变，审计链会断。

### 9.5 单入口与三面控制

主控台承接目标、步骤、预算与人工确认。节点状态显示本机、远端执行器、负载与路线，提供改派、脱敏进度和接管。交付审阅按项目和 Run 隔离变更、批注、Gate 和人工 PR 操作。运维面（Worker 健康、排障）与 Worker 机主的本地否决面（本地策略硬上限）本来就是双人控制。

| 级别 | 谁来处理 | 内容 |
| --- | --- | --- |
| L0 | 主控 Agent | 在预算内自动重试瞬时失败 |
| L1 | 用户经主控 | 排空、吊销、改派；查看脱敏进度与日志 |
| L2 | Worker 本机操作员 | 本机状态、日志与诊断；失败现场按时效保留，权限 `0o700` |
| L3 | 用户经 Hub | 拉回半成品代码作为工作中分支接管 |

Worker 心跳需按执行器上报登录状态，路由排除已登出的 Worker；新增无进展超时与“需要 Worker 本机人工处理”状态。

### 9.6 Mesh：不做，只守三条边界

多主的根本障碍是单写者 SQLite、Hub 本地仓库路径、线性审计哈希链，以及 Worker 钉死的 Hub 地址与签名公钥。当前只守三条边界：

1. Worker 只依赖版本化的 `/api/worker/*` 协议与签名信封，不触碰 Hub 数据库；Hub 本机执行与远端执行在“执行位置”接口层统一，各自实现，本机不改成 bundle 往返。
2. 产物按 sha256 内容寻址，Run、节点、attempt、Job 的 ID 全局唯一。
3. 主控 Agent 只经命令接口访问状态机。

签名公钥支持轮换（卫生项），但不做多签发者。“Worker 升格为主控”用两种方式满足：**冷备 Hub**（`hub.sqlite` 备份与签名密钥轮换流程），以及**分层委派**（Worker 本机运行一个 Tekon 承接子 Run，子 Run 结束时把审计链头 hash 与产物清单锚定到父 attempt）。

### 9.7 分期与退出口径

| 阶段 | 内容 | 退出口径 |
| --- | --- | --- |
| **G0** 补齐 M2 ✅ `v0.49.0` | Worker→Hub 增量 bundle 回写；`pin` 未命中时阻断并加排队时限，超时转人工；Run 级硬熔断；心跳上报登录状态；单任务取消与 Run 取消下传；有界脱敏的任务进度上报；失败现场保留与 WIP 分支拉回；产品范围勘误 | 已通过：跨设备真机 `dbc-traex`（`traex` ACP + `DeepSeek-V4.1-Flash-1214`）增量回写落盘与全量测试/Codex 独立复审清零 |
| **G4** Worker 一等执行位置 ✅ `v0.50.0` | 调度器按 `pin` / `prefer` / `any-remote` 自动把引擎节点派发到 Worker，不再借道外部交接；支持工作台直达跨边界三元组审批、串行回写提升、并行混合 Fan-in 汇合、`execution_token_v1` 停止回执与分维度预算恢复 | 已通过：无人工入队完成跨设备 `dbc` 串行闭环（`run_fb4483ab-5b5`）与并行隔离分支 Fan-in 汇合 Run Diff（`run_6f2e18b1-1bf`），全量 310/310 回归与 Codex 独立终审清零 |
| **G2** 主控命令接口 ✅ `v0.51.0` | `orchestrator` 主体与 §9.3 命令集（Hub Schema v7 / Project Schema v14、8 条白名单 `orchestrator.*` 命令与 `tekon orchestrator` CLI、流式确定性优先失败分类、正交 `askHuman`/`answerQuestion` 与 Web 主控令牌/徽章/提问卡片） | 已通过：越权调用 `task.confirmBlueprint` 返回 `403` 并落盘 Hub 审计链，令牌吊销立即返回 `401 TOKEN_REVOKED`，内置浏览器 + CLI 全链路实测（`run_m4g2_live_01`）与 315 个测试文件回归通过 |
| **G3** 事件驱动重规划 `v0.52.0` 实现候选 | Hub 进程内单 Owner 由领域事件唤醒并从持久化状态重建决策；动态 Run 运行时修订按人工确认基线和当前受保护节点定义校验风险包络，包络内自动应用，扩大或不可证明时暂停 `blueprint_review` 并记录结构化原因。瞬时故障只有在预算、Worker 能力与退出证明允许时才重试或改派；确定性故障与无法证明的远端退出转人工。等待结算由后续领域事件继续收敛，不依赖全域事件日志（#13） | 退出口径：瞬时与确定性故障经真实 Hub 事件路径分别触发自动改派与人工处理；自动修订不能绕过节点执行约束、确认门禁、预算或当前调度代次；风险扩大保留可查原因并由人工确认。G1 独立评审已复核 G3 的四处修复及测试断言，完整回归、真实网络监听与 AGY 实测仍待完成，详见 [v0.52.0 验收记录](../reviews/2027-01-01-v0.52.0-m4-g3-acceptance.md) |
| **G1** 常驻主控会话 `v0.53.0` 实现候选 | Hub v8 薄会话、飞书与 Web/PWA 三视图。对话记忆只用于展示，状态和权限逐次查询。 | 从手机或飞书完成同一 Run 的目标、蓝图、人工确认、执行与交付审阅。评审提出的五处功能问题已修订，实际入口、浏览器和独立复审仍待完成，见 [v0.53.0 验证记录](../reviews/2027-01-01-v0.53.0-m4-g1-acceptance.md)。 |
| 远期 | 外部载体适配、分层委派、冷备 Hub；全域事件日志（#13）作为重放与迁移前提 | 按需立项 |

### 9.8 已知限制

- 容器模式目前只适合不调用模型 API 的执行器，真实 Agent 既缺出网也缺凭据：默认 `--network=none`，容器只挂载工作区并拦截模型与代码托管凭据类环境变量，即使打开网络，claude、codex、agy 也无法认证；把凭据打进镜像等于泄露。受控凭据注入是待补项。
- 现有 `allowContainerNetwork` 打开后使用的“受限”网络在 Docker/Podman 上实际是 `bridge`、在 Apple container 上是 `default`，等于不受限出网。按模型端点设出口白名单是待补项。
- 宿主进程模式下，Tekon 拦不住 Worker 上的 Agent 自行执行 `gh` 推送：`gh` 登录态在 `~/.config/gh`，同一用户的进程都能读到，只剔除环境变量挡不住。可行缓解是使用独立系统用户、不在 Worker 上登录 `gh`、容器内不挂载宿主 home。
- Worker 通信仍为出站轮询（单任务取消与 Run 取消下传已在 `v0.49.0` 落地，于下一次续租或进度上报生效）。轮询延迟在个人规模可接受，后续再评估下行推送通道。
