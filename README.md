# 天工 Tekon

**自托管的跨设备 × 跨 Agent 多角色工作流 ADE 控制面（v0.52.0 候选：M1a 本地 ADE 核心、M1b 随身控制/飞书 IM、M2/M4-G0/M4-G4 跨 OS 执行节点网 `tekon worker` 含一等执行位置自动派发、增量回写/并行 Fan-in 汇合、实时进度/取消下传/WIP 接管与 Run 级硬熔断 + L2 工具同步、M4-G2 受限 `orchestrator` 主控主体与 8 条主控命令接口、M4-G3 事件驱动单 Owner 唤醒与单调风险包络重规划（全量回归与独立评审待复验），以及 M3 开放 ACP 生态/强容器沙箱/团队 RBAC/项目记忆/Eval 模型推荐/脱敏导出与留存清理已落地）。**

Tekon 将异构 Agent（原生支持 `claude-code`、`codex`、`agy`、开放 **ACP JSON-RPC 2.0 适配器** 及外部能力交接）按静态模板、并行 DAG 或动态蓝图编入可追溯的角色工作流：通过**单进程多项目 Hub 与多用户 5 角色团队 RBAC / 作用域令牌**、**跨 OS 纯出站执行节点网（`tekon worker`，支持 Ed25519 签名信封、本地策略硬上限、强容器沙箱 `docker/podman/container`、4 级能力路由、双向 Git Bundle 快照与增量回写落盘、流式脱敏进度、单任务取消与 Run 取消下传、心跳登录态探测与失败 WIP 拉回）**、**Run 级五维硬熔断**、**L1/L2 统一工具链与跨设备同步（`tools.lock.json` + `tekon tool sync`）**、**移动端 PWA 与零信任设备配对**、**Passkey 二次强认证与 RFC 8291 Web Push**、**飞书纯出站长连接 IM 网关**、**跨任务项目记忆与 Eval 贝叶斯模型推荐**、**实时流式 Mid-Turn Steer**、**模型自动容灾与无损脏工作树重置**、**Code Diff 行级批注打回与 IDE/终端逃生舱**、**脱敏只读 Run 证据包导出与可恢复留存清理**及**Schema v12 复盘与防篡改哈希审计链**实现受控交付。当前默认 `127.0.0.1` 本地 Hub 运行（远程暴露强制原生 TLS 或回环反代 HTTPS），push、创建 PR、合入和上线始终保留人工强认证控制；完整架构与演进记录见[ADE 产品蓝图](docs/product/tekon-ade-product-blueprint.md)。

[用户手册 & 部署指南](https://htmlpreview.github.io/?https://github.com/zesming/tekon/blob/main/docs/manual/tekon-user-manual.html#13-多-agent-工作台与部署指南) · [文档索引](docs/README.md) · [现行产品范围](docs/product/tekon-current-product-scope.md) · [ADE 产品蓝图](docs/product/tekon-ade-product-blueprint.md) · [v0.52.0 M4-G3 验收](docs/reviews/2027-01-01-v0.52.0-m4-g3-acceptance.md) · [更新记录](CHANGELOG.md)

## 快速开始

需要 Git、npm 和 Node.js（`^20.19.0` 或 `>=22.12.0`）。已测 Node：20.19、22.12、24.x；未列出的版本不代表已获验证。

```bash
curl -fsSL https://raw.githubusercontent.com/zesming/tekon/main/scripts/install.sh | bash
```

按安装输出配置 PATH，并进入**目标 Git 仓库**（默认 worktree 隔离与 PR 交付需要 Git；非 Git 目录也可运行只含 `workspace: in-place`/`none` 节点的工作流，见[手册 §5.4](docs/manual/tekon-user-manual.md#54-workflow)）。`tekon init` 把已安装的 Claude Code 或 Codex 写成默认 Provider（都没有时为 Claude Code），运行前用 `tekon doctor` 检查安装、登录与检查命令（见[手册 §5.7](docs/manual/tekon-user-manual.md#57-provider)）。

```bash
tekon ui                         # 启动本地 Web，按终端链接进入
# 或直接用 CLI
tekon run "为列表增加筛选条件"
```

CLI 不加 `--agent` 时使用 `.tekon/config.yaml` 的 `defaultAgent`（未配置时默认 `claude-code`）；在 Web 工作台可在「设置 → 角色管理」中按角色通过本机探测下拉选择器绑定各自的 Agent、模型与 Effort，并在首页直接选择静态模板或「✦ 动态编排」发起任务。

首次使用时先运行 `tekon init` 与 `tekon doctor` 确认本机 Agent CLI 就绪；更新使用 `tekon update`。CLI 默认运行轻量 `lightweight-delivery`（plan→实现→人工确认），需要完整评审/QA 全链路时显式选择 `standard-delivery`。

## 从需求到交付

```mermaid
flowchart LR
    A[需求与计划] --> B[执行 · 检查 · 审阅]
    B --> C[本地 PR 包]
    C --> D{人工批准}
    D --> E[Push · 创建 PR]
    E --> F[CI · 就绪度评估]
```

| 你要做什么 | 选择的模板 / 模式 |
| --- | --- |
| 完整研发自举闭环（调研→架构→实现→对抗评审） | `devflow`（内置 4 节点 ADE 研发模板，配备 `architect` 角色） |
| 深度技术调研与方案产出（调研→初稿→独立评审→终稿） | `deep-research`（内置 4 节点通用模板，支持跨 Provider 与同角色续接） |
| 快速研发实现与复核 | `quick-dev`（内置线性研发模板） |
| 需求不固定，让编排者自动规划并确认执行步骤 | Web 首页选择 **✦ 动态编排**（支持编辑、重试与另存为模板） |
| 小改动快速实现 + 人工把关（CLI 默认） | `lightweight-delivery` |
| 完整研发交付、需要可审 PR 与 QA 签署 | `standard-delivery`（显式选择） |
| 开发功能 / 修复缺陷 / 补测试 / 改文档 / 只做方案 | `standard-feature` / `bugfix` / `test-improvement` / `docs-update` / `plan-only` |

### 多项目 Hub、ADE 核心能力与本机部署

- **开放 Agent 生态（ACP）、强容器沙箱、团队 RBAC 与生命周期治理（M3）**：新增通用 ACP JSON-RPC 2.0 NDJSON 适配器（实测本机 `agy acp --stdio` 握手通过，仅加载用户级 `~/.tekon/agents.yaml` 受信声明，支持协商确认的实时流式 Mid-Turn Steer、只读 `-32001` 拒绝与异常 `stopReason` 拦截）；Worker 支持 `sandboxMode: 'container'` 强容器隔离（`docker`/`podman`/`container`，`--network=none`、`--read-only`、`--cap-drop=ALL`、敏感挂载/环境变量阻断、fail-closed 永不静默降级）；Hub 新增 5 角色团队 RBAC（`owner`/`admin`/`maintainer`/`operator`/`viewer`，多项目取最小角色、禁用原子吊销全部令牌，CLI `tekon user`）；新增跨任务项目记忆（`tekon memory`，自动凭据扫描与冻结注入）、Eval 贝叶斯模型推荐（`tekon eval recommend`）、脱敏只读 Run 证据包导出与 SHA-256 校验（`tekon export`）及 3 态可恢复生命周期留存清理（`tekon retention`，SQLite 原子锁、永久保留审计链）；Web 新增「设置 → 生态与治理」（`/settings/ecosystem`）8 号页签。
- **跨 OS 分布式执行节点（`tekon worker`）、增量回写闭环与 Run 级硬熔断（M2 + M4-G0）**：任何 macOS / Linux / Windows 机器均可零入站端口纯出站注册至 Hub（`tekon worker token-create` / `enroll` / `start` / `drain` / `resume` / `revoke` / `cancel` / `progress` / `pull-wip`），在 Web「设置 → 节点与治理」统一运维；支持 Ed25519 签名信封、本地策略硬上限、4 级能力路由（显式 `pin` 未命中阻断或超时转人工，不静默替换）、Hub→Worker 128 MiB 初始快照与 Worker→Hub 20 MiB 增量 Git Bundle 回写防污染落盘、跨块跨行流式脱敏进度、单任务取消与 Run 取消下传、心跳执行器登录态探测、失败现场 `0o700` 保留与 WIP 拉回接管，以及覆盖本地/容灾/返工/远端 Worker 的五维 Run 级硬熔断（`tekon run budget`）；`tekon tool list|add|remove|sync` 基于官方 `semver` 校验实现 L2 CLI 工具跨设备对齐。
- **随身控制面（移动 PWA、零信任配对、Web Push、Passkey 与飞书 IM）**：支持 `tekon pair create` / `tekon device list|revoke` 与 Web「设置 → 设备与 IM」生成单次防提权配对链接（`#pair=` 自动兑换，随时吊销即刻断连）；响应式 PWA 提供跨项目「待我处理」收件箱、RFC 8291 `aes128gcm` 脱敏 Web Push 与 WebAuthn Passkey 二次强认证（保护远程创建 PR 等高危动作）；内置基于 `lark-cli` 的纯出站飞书 WebSocket IM 网关（支持 `tekon im config|status|bind|unbind|send-test`、`tekon ui --lark [profile]` / `--no-lark` 以及在 Web「设置 → 设备与 IM」直接下拉选择本机 Profile、开启自动连接并热切换，配置后日常仅需 `tekon ui`），支持卡片轻量审批与边界约束注入，高危动作在 IM 硬拒绝。
- **单进程多项目 Hub 与作用域令牌**：通过 `~/.tekon/hub/hub.sqlite` 统一纳管多个 Git 仓库，Web 左下角一键切换或注册项目；支持签发/吊销带权限域（`read/operate/approve/admin`）与项目范围的作用域令牌，本地逃生舱严格限制为 `ownerSessionOnly`。
- **L1 统一工具链、角色 Persona 与自动容灾**：在 `设置 → 工具/角色` 或 `tekon skill|mcp` 统一管理 Skills 与 MCP（写入 `tools.lock.json` 并按准入冻结）；每个角色可绑定专属技能/MCP 及备选模型链，遇到 429/503/限额时自动触发熔断与备选切换（脏工作树先完成字节级严格 UTF-8 校验与 `0o600` 无损归档再重置，人工接管修改受保护）。
- **Code Diff 行级批注、逃生舱与并行 DAG**：Web 内置结构化 Code Diff 审阅器（行级批注草稿、原子批次打回、返工后行号自动迁移）与本机/SSH 远程 IDE/终端逃生舱；支持写域互斥校验的并行 `worktree` DAG 波次与隔离 detached Fan-in 合并。
- **桌面双栏交互与跨 Agent 交接**：Semi Design 浅色/深色双主题、3 档内容宽度、默认收起的顶部点线进度（可切换右侧竖向进度轨）、带品牌图标的本机 Agent 级联选择器、安全 Markdown 渲染、截断日志友好格式化以及跨 Agent 外部任务交接（`tekon handoff`）。
- **部署与常驻**：支持 `scripts/install.sh` 一键安装、`pnpm build` 源码生产部署、macOS `launchd` / Linux `systemd` 后台常驻与 SSH 端口转发，详见[部署指南（手册 §13）](docs/manual/tekon-user-manual.md#13-多-agent-工作台与部署指南)。

v0.41.0 已完成全仓自动化测试、Chromium Playwright 9 项全流程 E2E 及真实本机 `claude-code` `2.1.327` 自举验证（运行 ID `run_2195c05b-218`），完整证据与未覆盖边界见[v0.41.0 自举验证报告](docs/reviews/2026-11-20-tekon-v2-bootstrap.md)。

运行通过后仍需检查交付证据。**Run passed 不等于 ready**：PR 准备、PR 创建、远端 CI 等必需证据齐全后，readiness 才可能通过。能否交付由冻结计划中的模板 `delivery:` 声明裁决：五个产代码模板（`standard-delivery`、`standard-feature`、`bugfix`、`test-improvement`、`docs-update`）按各自声明评审证据并可走向 PR；默认的 `lightweight-delivery`、`plan-only` 与 goal 模式没有交付声明，结构性不可交付、不会自动产出 PR，Web Prepare 按钮同步禁用并说明原因。升级到 v0.40.0 前的旧运行需重新发起才能交付。

## 日常操作

| 操作 | CLI |
| --- | --- |
| 浏览 / 查看 / 校验工作流模板 | `tekon workflow list` / `show <name>` / `validate <name>` |
| 检查仓库命令 | `tekon workflow preflight` |
| 看运行 / 审阅代码与证据 | `tekon status` / `tekon review` |
| 批准等待中的人工 Gate | `tekon resume --approve-human` |
| 管理多项目 Hub / 作用域令牌 / L1 工具链 | `tekon project list\|add\|remove` · `tekon token list\|create\|revoke` · `tekon skill\|mcp` |
| 管理跨设备执行节点 / 进度与取消 / WIP 拉回 / L2 工具 | `tekon worker token-create\|enroll\|start\|list\|drain\|resume\|revoke\|jobs\|resume-job\|cancel\|progress\|pull-wip` · `tekon tool list\|add\|remove\|sync` |
| 查询与调整 Run 级预算熔断上限 | `tekon run --max-tokens/--max-cost/--max-attempts/--max-reassignments/--max-fanout` · `tekon run budget <runId>` |
| 零信任设备配对 / 吊销 / 飞书 IM 配置与白名单 | `tekon pair create` · `tekon device list\|revoke` · `tekon im config\|status\|bind\|unbind\|send-test` · `tekon ui --lark [profile]` |
| 查看/导出/回传跨 Agent 外部交接任务 | `tekon handoff show\|export\|submit\|reject <runId>` |
| 重试终态 failed 的运行（只重跑失败节点） | `tekon retry` |
| 生成本地 PR 材料 | `tekon delivery prepare` |
| 批准 push 并创建 PR | `tekon delivery create-pr --approve-human` |
| 等待 CI / 评估交付完整性 | `tekon delivery ci-watch` / `tekon eval readiness` |

多次运行时加 `--run-id <id>` 指定目标。断连后保留原 Request ID 重试；暂停、取消、旧进程退出确认和恢复见[手册 §7.1](docs/manual/tekon-user-manual.md#71-暂停取消与恢复)。完整命令用 `tekon help`。

## 当前边界

| 可用 | 限制 |
| --- | --- |
| 本地 CLI / Web、受控 workflow、结构化产物、检查与审计 | 支持运行完成后多轮追问；运行中 steer、持续协作与完整模型流式输出未开放 |
| mock、Claude Code、Codex、Antigravity (`agy`) | `dsh-headless` 为实验性 Provider，默认关闭、网络不受限、仅 Goal 可用 |
| 原请求重试、暂停与显式恢复 | 取消为不可恢复终态；Goal 不接交付流程，默认拒绝源码改动 |
| 多项目 Hub、L1/L2 工具链、自动容灾、Code Diff 行级打回、并行 DAG、移动 PWA、设备配对、Passkey、飞书 IM、开放 ACP、强容器沙箱、团队 RBAC、跨 OS `tekon worker` 增量回写、Run 级硬熔断、Worker 自动派发、受限主控命令和事件驱动重规划 | 常驻主控会话与三视图工作台（M4-G1）、强容器真实 Agent 凭据与出网白名单仍未开放 |

适合可回滚、可人工审阅的中小任务。完整权限、执行环境和交付限制见[产品范围](docs/product/tekon-current-product-scope.md)。

## 开发与文档

在 **Tekon 源码仓库**执行：

```bash
npm exec --yes -- pnpm@10.12.1 install --frozen-lockfile
pnpm build
pnpm typecheck
pnpm test --run
```

后续命令也可用 `npm exec --yes -- pnpm@10.12.1` 代替 `pnpm`。

| 入口 | 内容 |
| --- | --- |
| `packages/core` · `packages/cli` · `packages/web` | 工作流引擎 · 命令行 · Web |
| [用户手册](docs/manual/tekon-user-manual.md) | 操作步骤、命令和故障处理 |
| [运行时合同](docs/technical/tekon-runtime-contract.md) · [Web 设计](docs/design/tekon-run-control-design.md) | 状态、恢复、权限与交互约定 |
| [当前验收](docs/reviews/current.md) | 已验证能力、证据和剩余限制 |
