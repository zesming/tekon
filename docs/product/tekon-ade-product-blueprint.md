# Tekon 跨设备 × 跨 Agent ADE 产品蓝图

维护日期：2026-12-30 · 对齐基线：`v0.47.0` · 状态：M0 / M1a / M1b / M2 / M3 全里程碑已落地（见[现行产品范围](tekon-current-product-scope.md)与[验收索引](../reviews/current.md)）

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
  H -->|"出站长连接 · 签名 Job 信封 (M2)"| W1["Worker: Mac mini\nxcrun / claude / codex"]
  H -->|"出站长连接 · 签名 Job 信封 (M2)"| W2["Worker: Linux GPU\nagy / codex / docker"]
  H -->|"出站长连接 · 签名 Job 信封 (M2)"| W3["Worker: Windows\nadb / hdc / desktop"]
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
2. Hub 编排器生成动态蓝图并以飞书交互卡片回传（展示节点角色、所选 Agent 与预计步骤）；用户在飞书卡片点击「批准开始」（低风险动作）。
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
| **`M2`** ✅ `v0.46.0` | **跨设备执行网（Worker Mesh）** | `tekon worker` 跨 OS 守护进程（macOS / Linux / Windows）；出站长连接、签名 Job 信封、心跳租约与本地策略上限；**三层工具环境统一管理**（`tekon skill/mcp/tool install\|update\|remove\|sync` 与 `tools.lock.json` 跨设备对齐，L2 委托系统包管理器，凭据留本机）；能力上报与 4 级能力路由（含动态选设备与跨信任边界审批）；仓库分支/Bundle 同步与二进制证据回传；Worker 自动认领 P1-A 交接包；失联/分区显式恢复 | ≥2 台跨 OS 真实设备（如 Mac + Linux/Win）经 `tool/skill/mcp sync` 拉齐环境并跑通旅程 B；人为断网模拟 Worker 失联 → `interrupted` → 恢复不重复执行 |
| **`M3`** ✅ `v0.47.0` | **开放生态、强沙箱与团队** | **ACP（Agent Client Protocol）通用适配器**；容器/microVM 强隔离 Worker 档位；Hub 多用户 RBAC；跨 Run 项目记忆与基于 Eval 的模型/角色推荐；轮次中途流式 Steer（#14）；完整只读导出与生命周期清理（#18/#33） | 第三方 ACP Agent 无缝接入异构工作流；容器 Worker 阻断越界写与网络出口实测；多用户权限隔离验收通过 |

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
