# Tekon 验收与发布证据索引

维护日期：2027-01-01 · 当前版本以根 `package.json` 为准

这是 `docs/reviews/` 的固定入口。当前产品、交互和运行时口径见[文档总索引](../README.md)；本页只登记正式验收、发布证据和仍需人工判断的边界。历史过程报告不再作为第二套规范。

## 当前结论

**[v0.53.0 M4-G1 常驻会话与三视图](2027-01-01-v0.53.0-m4-g1-acceptance.md)** 已按独立评审意见修订，待复审。五期代码均已落地，G3、G1 尚未正式退出。宿主或 CI 仍需完成全仓回归和浏览器验证，真实入口闭环与风险 Gate 待核验。

**[v0.52.0 M4-G3 候选实现](2027-01-01-v0.52.0-m4-g3-acceptance.md)尚未通过正式验收。** G3 当轮三包构建、类型检查、71 项 Core 和 25 项进程内 HTTP 定向测试通过。G1 独立评审已复核 G3 的四处修复及对应测试，源码层面未发现原反例。G3 全仓回归未通过，当时沙箱不允许回环 TCP 监听。宿主或 CI 需完成最终全量回归，另需在支持终端沙箱的环境实测 AGY 无头命令执行与只读保护。最近一次正式通过记录为 v0.51.0 M4-G2。

v0.51.0（**M4-G2 主控命令接口与 `orchestrator` 主体**：Hub Schema v7 / Project Schema v14 受限 `orchestrator` 令牌签发与立即吊销、默认拒绝 HTTP/Worker/SSE 隔离与双层哈希审计链、8 条带幂等键与版本 CAS 的 `orchestrator.*` 受控命令及 `tekon orchestrator` CLI 子命令、跨适配器流式完整 stderr 确定性优先失败分类、`askHuman`/`answerQuestion` 正交人工提问与未启动租约可恢复退租、以及 Web 设置页主控令牌管理与工作台主控蓝图来源徽章/提问卡片）已完成 **Neon × Opus 架构设计协作、Codex `gpt-6.3-astra` 独立方案审阅通过（`APPROVE / Must Fix: 0`）与代码审阅关键缺陷收敛**、全仓构建/类型检查与全量回归测试（315 个测试文件，3,164+ passed），以及**隔离本地 Hub + 编译 CLI + 内置浏览器全链路实机闭环验收**（`run_m4g2_live_01` / `prn_orch_7affbf3eb689` / `403 ORCHESTRATOR_RPC_FORBIDDEN` / `401 TOKEN_REVOKED` / 审计链 `valid: true` / 0 控制台报错，结论 `PASS`），完整证据与已知限制见[v0.51.0 M4-G2 验收归档](2027-01-01-v0.51.0-m4-g2-acceptance.md)。

v0.50.0（**M4-G4 Worker 一等执行位置**：统一本机/远端 `placement` 调度抽象、引擎节点按 `pin`/`prefer`/`any-remote` 自动派发至远端 Worker 且不再借道外部交接、工作台直达跨边界三元组审批与分维度预算恢复卡片、串行 `tekon-gen` 增量回写提升与并行混合 Fan-in 汇合 Run Diff、Project Schema v13 / Hub Schema v6 `execution_token_v1` 停止回执与跨库账务核销、快照锁句柄复用与 `project relocate-lock`、以及 v12 遗留预占自动恢复）已完成 **Codex `gpt-6.3-astra` 多轮独立对抗方案与代码审阅最终清零（`APPROVE / Must Fix: 0`）**、全仓自动化回归（310/310 文件，3,119 passed / 1 skipped）以及**内置浏览器操作本地 Hub + 远端 Linux `dbc`（`wkr_4c9ce58b-6d5`）跨设备串行闭环（`run_fb4483ab-5b5`）与并行隔离分支 Fan-in 汇合 Run Diff 实测（`run_6f2e18b1-1bf` / `83d363cd7a3e9a1ca968b38c6c9bd1351d0097b0`，浏览器 0 控制台报错与 0 HTTP >= 400 错误，结论 `PASS`）**，完整证据与已知限制见[v0.50.0 M4-G4 验收归档](2026-12-31-v0.50.0-m4-g4-acceptance.md)。

v0.49.0（**M4-G0 补齐 M2 Worker 增量代码回写闭环与 Run 级硬熔断**：Worker→Hub `sourceCommit..head` 增量 Git Bundle 回写与防污染原子落盘、128 MiB 初始快照与 20 MiB 上传限额分离、跨块跨行流式脱敏进度上报 `progress_v1`、单任务取消与 Run 取消下传、心跳执行器登录态探测与运行时锁定、显式 `pin` 阻断与排队时限、失败现场 `0o700` 保留与 `pull-wip` 分支拉回、ArtifactTransport 内容寻址描述符、Project Schema v12 / Hub Schema v5 五维 Run 级硬熔断与跨库 Outbox 核算、以及云开发机 root 挂载符号链接祖先与强容器单任务叶子目录兼容）已完成 **Codex `gpt-6.3-astra` 多轮独立对抗复审最终清零（`APPROVE / Must Fix: 0`）**、全仓自动化回归（304/304 文件，3,090+ passed / 1 skipped）以及 **macOS 本地 Hub + 内置浏览器审批 + 远端 Linux `dbc`（`dbc-traex` / `traex` ACP v1 + `DeepSeek-V4.1-Flash-1214`）真实跨设备增量 Git Bundle 回写落盘验收**（任务 `wjob_c6ead817-a28`，落地提交 `12ea764f16b14ab836e11803dc695f945dd8943e`，浏览器 0 控制台报错与 0 HTTP >= 400 错误，结论 `PASS`），完整证据见[v0.49.0 M4-G0 验收归档](2026-12-30-v0.49.0-m4-g0-acceptance.md)。

v0.47.2（**真实飞书机器人隔离联调与 IM 网关生命周期加固**：新增 `lark-cli --profile` / `--im-lark-profile` / `TEKON_LARK_PROFILE` 多机器人隔离、目标 `ou_`/`oc_` 自动分流、冷启动顺序拉起防 Event Bus 竞态、纯 ASCII 整行 ready 白名单、`exit`/`close` 双监听、启动期事件有界缓冲、并发 `stop()` 全量在途处理器等待、以及严格 `--verify` 失败不掩盖认证错误的降级边界）已完成 **Codex `gpt-6.3-astra` 7 轮独立对抗复审清零（`APPROVE / Must Fix: 0`）**、全仓自动化回归（301/301 文件 3,064 passed / 1 skipped）及**真实飞书机器人「糖糕」（`cli_aa43610b9cb81cc1`）纯出站双向控制 + Card 2.0 按钮回调实测**（`run_06d24e17-ac9`、`hevt_d3c14cf4-78b9-4004-abb6-59f8daa71d7a`，零干扰默认飞书助手，结论 `PASS`），完整证据见[v0.47.2 真实飞书机器人隔离联调验收归档](2026-12-30-v0.47.2-lark-live-acceptance.md)。

v0.47.1（**真实跨 OS 物理机、双容器强沙箱与双 ACP 实机验收补强**：本机 macOS 27.3 arm64 Apple `container` 1.8.0 非 root `RLIMIT_NPROC` 强沙箱 + 远端 Linux `dbc` x86_64 Docker 29.7.2 `direct` 用户命名空间强沙箱、本机 `agy acp --stdio` 1.6.5 与 `dbc` `traex acp serve` 0.225.0 双 ACP 服务端多轮 `session/resume` 实测、macOS HTTPS TLS Hub ↔ Linux `dbc` 纯出站 Worker 跨机 Git Bundle 同步实测、以及 CLI 软链主入口与 ACP/容器安全边界加固）已完成 **Codex `gpt-6.3-astra` 独立对抗复审清零（`APPROVE / Must Fix: 0`）**、全仓自动化回归（301/301 文件 3,060 passed / 1 skipped）、`dbc` Linux 真实 Docker 套件 11/11 通过及跨机 HTTPS TLS 实测（`wjob_f3e0f631-3dc`、`wjob_f287d223-2bc`，结论 `PASS`），完整证据见[v0.47.1 真实跨 OS 与双容器/双 ACP 实机验收归档](2026-12-30-v0.47.1-real-host-cross-os-acceptance.md)。

v0.47.0（**ADE M3 开放生态、强容器沙箱与团队治理 + Issue #50 依赖安全修补**：开放 ACP JSON-RPC 2.0 适配器与实测 `agy acp --stdio` 握手、协商确认的实时流式 Mid-Turn Steer 与跨节点/压缩隔离、Worker 强容器沙箱 `docker/podman/container` fail-closed 执行、Hub Schema v4 多用户 5 角色团队 RBAC、Project Schema v11 跨任务项目记忆与 Eval 全量贝叶斯模型推荐、单事务脱敏只读 Run 证据包导出与 SHA-256 校验、SQLite 锁 + 3 态可恢复生命周期留存清理、以及 Vite/React Router/semver 生产依赖 0 漏洞修补）已完成 **Codex `gpt-6.3-astra` 6 轮独立对抗复审（9 Must Fix 清零至 `APPROVE / Must Fix: 0`）**、全仓自动化回归（301/301 文件 3,058 passed、Playwright 10/10、`audit-production` 0 漏洞）及内置浏览器 + 本机真实 `agy acp --stdio` 全流程实测（结论 `PASS`），完整证据见[v0.47.0 M3 开放生态、强沙箱与团队治理验收归档](2026-12-30-v0.47.0-m3-acceptance.md)。

v0.46.0（**ADE M2 跨 OS 分布式执行节点网与 L2 工具同步**：Hub Schema v3、专用 `worker` Principal 与控制面硬隔离、Ed25519 全字段签名信封、`~/.tekon/worker.yaml` 本地策略硬上限、4 级能力路由与跨信任域互斥审批、受控临时引用历史提交 Git Bundle 传输、独占租约与跨库三态故障收敛、以及基于官方 `semver` 与 4 元组安装白名单的 L2 CLI 工具同步）已完成 **Codex `gpt-6.3-astra` 7 轮独立对抗复审（27 Must Fix 清零至 `APPROVE / Must Fix: 0`）**、全仓自动化回归（298/298 文件 3,045 passed、Playwright 10/10）及内置浏览器 + 真实出站 macOS/arm64 `tekon worker` 守护进程全流程实测（结论 `PASS`），完整证据见[v0.46.0 M2 跨设备执行网与 L2 工具同步验收归档](2026-12-29-v0.46.0-m2-acceptance.md)。

v0.45.0（**ADE M1b 随身控制面与飞书 IM 双向控制**：Hub Schema v2 零信任设备配对与即时吊销、响应式移动 PWA 与跨项目 Needs-You 收件箱、RFC 8291 `aes128gcm` Web Push + SSRF DNS 钉扎、W3C WebAuthn Level 3 Passkey 二次强认证、蓝图事务 CAS 与基于 `lark-cli` 的纯出站飞书 IM 网关）已完成 **Codex `gpt-6.3-astra` 9 轮独立对抗复审（17 Must Fix 清零至 `APPROVE / Must Fix: 0`）**、全仓自动化回归（295/295 文件 3,039 passed、Playwright 10/10）及内置浏览器桌面端 + 移动 PWA（`390×844`）配对/吊销全流程实测（结论 `PASS`），完整证据见[v0.45.0 M1b 随身控制与飞书 IM 验收归档](2026-12-29-v0.45.0-m1b-acceptance.md)。

v0.44.0（**ADE M1a 本地 ADE 核心闭环**：多项目 Hub 与作用域令牌、L1 统一工具链与角色 Persona、自动容灾与无损脏工作树重置、Code Diff 行级批注与逃生舱、写域互斥并行 DAG 与 Fan-in 合并、动态探测 5 级绑定）已完成 **Codex `gpt-6.3-astra` 10 轮独立对抗复审（20 Must Fix 清零至 `APPROVE / Must Fix: 0`）**、全仓自动化回归（291/291 文件 3,028 passed、Playwright 10/10）、真实本机多端自举运行（`run_4d5fd9d2-56a`）及内置浏览器全流程实测（结论 `PASS`），完整证据见[v0.44.0 M1a ADE 核心闭环验收归档](2026-12-29-v0.44.0-m1a-acceptance.md)。

v0.43.0 原生 Antigravity (`agy`) 适配器、Claude 只读输出契约、Web 安全 Markdown 渲染与外部交接身份统一已完成 **Codex `gpt-6.3-astra` 5 轮独立对抗联审（`Must Fix: 0`）**、全仓自动化回归（286/286 文件 3,016 passed、Playwright 10/10）及**本机真机三端原生协同全局验收**（`claude-code 2.1.352` + `codex 0.180.0-alpha.5.1` + 原生 `agy 1.6.5` + 内置浏览器，运行 ID `run_a77da32b-eb2`，结论 `PASS`），完整证据见[v0.43.0 三端原生协同全局验收归档](2026-12-29-v0.43.0-native-tri-agent-acceptance.md)。

v0.42.0 上下文效率治理、复盘审计与跨 Agent 外部任务交接已完成全仓自动化验证（283/283 文件、Playwright 10/10）及**本机真实三端协同全局黑盒验收**（`claude-code 2.1.352` + ChatGPT Desktop `codex-cli 0.180.0-alpha.5.1` / `gpt-6.3-astra` + Antigravity Desktop `agy 1.6.0` 经 P1-A 外部交接 + 内置浏览器驱动 Web 管理端，运行 ID `run_458a12b3-56f`，结论 `CONDITIONAL_PASS`），完整证据与未覆盖边界见[v0.42.0 三端协同全局黑盒验收归档](2026-12-29-v0.42.0-global-acceptance.md)。

v0.41.0 多 Agent 工作台重构已完成全仓自动化验证、Chromium Playwright E2E 及真实本机 `claude-code` `2.1.327` 自举验证（运行 ID `run_2195c05b-218`），完整证据与未覆盖边界见[v0.41.0 自举验证与回归归档](2026-11-20-tekon-v2-bootstrap.md)。历史 2026-09-08 发布审核与补修验收继续保留为基线参考。

v0.26.0 的 PR #35 已合并。遗留问题的发布影响及 v0.26.1 产物诊断修复统一见[发布影响评估与补修验收](2026-09-08-release-followup.md)；原审核的真实运行与源码证据不回填为补修后的真实 Provider 验收。

当前固定边界：

- `Run`、`Node`、`Job`、`Artifact`、`Gate`、`Audit` 和 `Delivery` 的持久记录是领域事实源；`Session` feed 是观察投影。
- push、创建 PR、合入、上线和权限扩大保留人工控制；`readiness=false` 可能只是缺少真实 PR/CI/QA/安全证据，不表示本地 workflow 一定失败。
- `roles/*/tools.yaml`、`permissionProfile` 和顶层 CommandGateway 不能扩大为 Provider 内部工具或 OS 沙箱。当前编译与顶层调用测试不足以证明阻断 Agent 内部自行执行 `git`、`gh` 或其他外部工具。

## 保留的正式验收与发布证据

| 记录 | 保留原因与证明范围 |
| --- | --- |
| [2027-01-01 v0.53.0 M4-G1 验证记录（MD）](2027-01-01-v0.53.0-m4-g1-acceptance.md) · [HTML](2027-01-01-v0.53.0-m4-g1-acceptance.html) | 薄会话、飞书、三视图、权限边界与 G3 复验。风险 Gate 待裁决。 |
| [2027-01-01 v0.52.0 M4-G3 实现与验收状态记录（MD）](2027-01-01-v0.52.0-m4-g3-acceptance.md) · [HTML](2027-01-01-v0.52.0-m4-g3-acceptance.html) | 实现候选记录：覆盖风险包络、事件唤醒、权限边界和 §9.7 退出口径；构建和类型检查通过，全量测试未通过，待 TCP 监听级复验和独立评审。 |
| [2027-01-01 v0.51.0 M4-G2 主控命令接口与 orchestrator 主体验收（MD）](2027-01-01-v0.51.0-m4-g2-acceptance.md) · [HTML](2027-01-01-v0.51.0-m4-g2-acceptance.html) | 当前 v0.51.0 正式验收归档：记录 M4-G2 受限 `orchestrator` 主体、8 条受控主控命令、权威失败分类与正交人工提问交付、全仓 315 个测试文件回归，以及隔离本地 Hub + 编译 CLI + 内置浏览器端到端实测（`run_m4g2_live_01` / `prn_orch_7affbf3eb689` / `403` 越权拦截 / `401 TOKEN_REVOKED`）与已知限制说明。 |
| [2026-12-31 v0.50.0 M4-G4 Worker 一等执行位置验收（MD）](2026-12-31-v0.50.0-m4-g4-acceptance.md) · [HTML](2026-12-31-v0.50.0-m4-g4-acceptance.html) | v0.50.0 正式验收归档：记录 M4-G4 全量交付、Codex `gpt-6.3-astra` 独立方案与代码审阅清零（`APPROVE / Must Fix: 0`）、全仓 310/310 回归测试，以及内置浏览器 + 远端 Linux `dbc` 跨设备串行闭环（`run_fb4483ab-5b5`）与并行 Fan-in 汇合 Run Diff 实测（`run_6f2e18b1-1bf` / `83d363cd7a3e9a1ca968b38c6c9bd1351d0097b0`）与已知限制说明。 |
| [2026-12-30 v0.49.0 M4-G0 Worker 增量回写与 Run 级硬熔断验收（MD）](2026-12-30-v0.49.0-m4-g0-acceptance.md) · [HTML](2026-12-30-v0.49.0-m4-g0-acceptance.html) | v0.49.0 正式验收归档：记录 M4-G0 全量交付、Codex `gpt-6.3-astra` 多轮独立对抗复审清零（`APPROVE / Must Fix: 0`）、全仓 304/304 回归测试，以及 macOS Hub + 内置浏览器审批 + 远端 Linux `dbc`（`dbc-traex` / `traex` ACP v1 + `DeepSeek-V4.1-Flash-1214`）真实跨设备增量 Git Bundle 回写落盘实测（`wjob_c6ead817-a28` / `12ea764f16b14ab836e11803dc695f945dd8943e`）与剩余边界说明。 |
| [2026-12-30 v0.47.2 真实飞书机器人隔离联调验收（MD）](2026-12-30-v0.47.2-lark-live-acceptance.md) · [HTML](2026-12-30-v0.47.2-lark-live-acceptance.html) | v0.47.2 正式验收归档：补齐真实飞书机器人「糖糕」（`cli_aa43610b9cb81cc1`）独立 `lark-cli --profile tekon` 隔离双向控制与 Card 2.0 按钮回调实测（`run_06d24e17-ac9`、`hevt_d3c14cf4-78b9-4004-abb6-59f8daa71d7a`）、冷启动顺序拉起与并发停机加固、Codex `gpt-6.3-astra` 7 轮复审清零（`APPROVE / Must Fix: 0`）及全仓回归通过。 |
| [2026-12-30 v0.47.1 真实跨 OS 与双容器/双 ACP 实机验收（MD）](2026-12-30-v0.47.1-real-host-cross-os-acceptance.md) · [HTML](2026-12-30-v0.47.1-real-host-cross-os-acceptance.html) | v0.47.1 正式验收归档：补齐真实 macOS Apple `container` 1.8.0 + Linux `dbc` Docker 29.7.2 双容器强沙箱、本机 `agy acp` 1.6.5 + `dbc` `traex acp` 0.225.0 多轮 `session/resume`、macOS ↔ Linux HTTPS TLS + Git Bundle 跨物理机 Worker 联调（`wjob_f3e0f631-3dc`、`wjob_f287d223-2bc`）、Codex `gpt-6.3-astra` 复审清零（`APPROVE / Must Fix: 0`）及全仓 301/301（3,060 passed）。 |
| [2026-12-30 v0.47.0 M3 开放生态、强沙箱与团队治理验收（MD）](2026-12-30-v0.47.0-m3-acceptance.md) · [HTML](2026-12-30-v0.47.0-m3-acceptance.html) | v0.47.0 M3 正式验收归档：记录 M3 全量交付、Issue #50 生产依赖 0 漏洞修补、Codex `gpt-6.3-astra` 6 轮对抗复审清零（9 → `0` `APPROVE`）、全仓 301/301（3,058 passed）+ Playwright 10/10、内置浏览器 + 本机真实 `agy acp --stdio` 握手实测及测试边界说明。 |
| [2026-12-29 v0.46.0 M2 跨设备执行网与 L2 工具同步验收（MD）](2026-12-29-v0.46.0-m2-acceptance.md) · [HTML](2026-12-29-v0.46.0-m2-acceptance.html) | v0.46.0 正式验收归档：记录 M2 交付、Codex `gpt-6.3-astra` 7 轮对抗复审清零（27 → `0` `APPROVE`）、全仓 298/298（3,045 passed）+ Playwright 10/10、内置浏览器与真实出站 macOS/arm64 `tekon worker` 全流程生命周期实测及安全边界说明。 |
| [2026-12-29 v0.45.0 M1b 随身控制与飞书 IM 验收（MD）](2026-12-29-v0.45.0-m1b-acceptance.md) · [HTML](2026-12-29-v0.45.0-m1b-acceptance.html) | v0.45.0 正式验收归档：记录 M1b 交付、Codex `gpt-6.3-astra` 9 轮对抗复审清零（17 → `0` `APPROVE`）、全仓 295/295（3,039 passed）+ Playwright 10/10、内置浏览器桌面端与移动 PWA（`390×844`）真实配对/吊销/飞书 `lark-cli` 就绪实测及安全边界说明。 |
| [2026-12-29 v0.44.0 M1a ADE 核心闭环验收（MD）](2026-12-29-v0.44.0-m1a-acceptance.md) · [HTML](2026-12-29-v0.44.0-m1a-acceptance.html) | v0.44.0 正式验收归档：记录 M1a D1–D6 交付、Codex `gpt-6.3-astra` 10 轮对抗复审清零（20 → `0` `APPROVE`）、全仓 291/291（3,028 passed）+ Playwright 10/10、真实自举运行 `run_4d5fd9d2-56a` 及内置浏览器全流程实测与边界说明。 |
| [2026-12-29 v0.43.0 三端原生协同验收（MD）](2026-12-29-v0.43.0-native-tri-agent-acceptance.md) · [HTML](2026-12-29-v0.43.0-native-tri-agent-acceptance.html) | v0.43.0 正式验收归档：记录原生 Claude CLI（`9.0s` 零权限报错）+ 原生 ChatGPT Codex（`gpt-6.3-astra`）+ 原生 AGY Desktop（`agy 1.6.5` `stream-json` stdin）实机协同（`run_a77da32b-eb2`）、Web 安全 Markdown 富文本渲染、Codex `gpt-6.3-astra` 5 轮联审清零（`Must Fix: 0`）及 286/286 全量通过。 |
| [2026-12-29 v0.42.0 三端协同全局黑盒验收（MD）](2026-12-29-v0.42.0-global-acceptance.md) · [HTML](2026-12-29-v0.42.0-global-acceptance.html) | 当前 v0.42.0 全局实机验收归档：记录真实本机 Claude CLI（`2.1.352`）+ ChatGPT Desktop Codex CLI（`gpt-6.3-astra`）+ AGY Desktop（`agy 1.6.0` 经 P1-A 外部交接）与内置浏览器驱动 Web 管理端全链路闭环（`run_458a12b3-56f`）、12 条完整哈希审计链、122KB `0o600` 二进制证据归档及原生 `agy` 驱动缺口等边界。 |
| [2026-11-20 v0.41.0 多 Agent 工作台自举验证（MD）](2026-11-20-tekon-v2-bootstrap.md) · [HTML](2026-11-20-tekon-v2-bootstrap.html) | 当前 v0.41.0 精简工作台正式自举验证与全量回归归档：记录真实本机 `claude-code` `2.1.327` 双节点执行（`run_2195c05b-218`）、权限沙箱与日志脱敏实测、Playwright 9 项 E2E、独立审查清零及未覆盖边界。 |
| [2026-09-08 v0.26.1 影响评估与补修（MD）](2026-09-08-release-followup.md) · [HTML](2026-09-08-release-followup.html) | 逐项说明发布影响、默认 Provider 验收缺口与历史租约处置；记录诊断补修、兼容回归、独立复核及新源码快照，证据见 [`evidence/2026-09-08-release-followup/`](evidence/2026-09-08-release-followup/)。 |
| [2026-09-08 发布前全面审核（MD）](2026-09-08-release-audit.md) · [HTML](2026-09-08-release-audit.html) | 当前发布审核；记录全量测试、CLI/Chromium e2e、构建/类型/lint/audit、72 张图像与专项交互证据、真实 Claude 生命周期和外部 Provider 验证缺口。摘要、运行记录、源码哈希、日志和截图见 [`evidence/2026-09-08-release/`](evidence/2026-09-08-release/)。 |
| [R27 排队恢复、Gate 关停与交付验收（MD）](2026-09-06-r27-delivery-acceptance.md) · [HTML](2026-09-06-r27-delivery-acceptance.html) | 历史最近专项验收；包含独立宿主恢复、真实 Claude 交付、四档视口、控制反馈和证据边界。原始 JSON、截图和验证摘要见 [`evidence/2026-09-06-r27/`](evidence/2026-09-06-r27/)。 |
| [R26 取消恢复与安全重启验收（MD）](2026-09-06-r26-recovery-acceptance.md) · [HTML](2026-09-06-r26-recovery-acceptance.html) | 正式记录取消补偿、退出证据、owner fence、显式恢复和跨宿主 Claude 生命周期；证据见 [`evidence/2026-09-06-r26/`](evidence/2026-09-06-r26/)。 |
| [最终自举交付归档（MD）](2026-06-12-tekon-final-self-bootstrap-delivery.md) · [HTML](2026-06-12-tekon-final-self-bootstrap-delivery.html) | 早期标准交付自举与真实 PR #5 的历史正式证据；保留原始运行、QA signoff、PR/CI 和人工控制边界，不代表当前版本。 |
| [Codex 自举闭环归档（MD）](2026-06-10-tekon-codex-self-bootstrap-report.md) · [HTML](2026-06-10-tekon-codex-self-bootstrap-report.html) | 早期真实 Codex provider → PR #2 闭环证据；保留 provider 认证、artifact、Gate、PR/CI 和 readiness 局限，不代表当前版本。 |

R23–R25 的视觉证据资产仍保留，报告正文已归并并删除：

- [`assets/r23-v0.22.0/`](assets/r23-v0.22.0/)：Provider/受理/目录未就绪/错误状态的 320/390/700/1440px 截图。
- [`assets/r24-v0.23.0/`](assets/r24-v0.23.0/)：简单/高级入口和 Session/Run 恢复身份绑定截图。
- [`assets/r25-v0.23.1/`](assets/r25-v0.23.1/)：受理回执与 recovery-required 状态截图及 [`evidence.json`](assets/r25-v0.23.1/evidence.json)。

## 证据使用规则

证据声明必须写清代码或文档快照、运行环境、实际命令/Provider、结果和未覆盖范围。单元测试、SQLite 竞争、真实进程 e2e、Chromium 截图和真实 Provider 任务各自只证明对应范围；mock 或只读 smoke 不能替代真实交付。截图需结合人工查看，不能仅用整页宽度或自动化计数推导无裁切、无重叠或可访问性通过。

正式证据中的真实 ID、日志、截图和上游资料保持原始时点，不回填为当前状态。新一轮发布审计应创建新的正式记录，并在本页登记；旧记录不因新版本自动获得更宽证明范围。

## 历史过程资料的归并

历史增量报告、方案批注、多轮复审正文以及 PR #37 过程性审查清单（`2026-11-05-project-audit`、`2026-11-14-claude-provider-acceptance`）的有效结论均已归并至[产品范围](../product/tekon-current-product-scope.md)、[ADE 产品蓝图](../product/tekon-ade-product-blueprint.md)、[运行控制设计](../design/tekon-run-control-design.md)、[运行时合同](../technical/tekon-runtime-contract.md)与[用户手册](../manual/tekon-user-manual.md)，重复过程正文已从工作树移除，历史原文可随时从 Git 历史检索；正式验收归档与证据资产保留在 `docs/reviews/`。

## 维护边界

本页不保存新的过程日志或临时运行态。正式验收、发布决策或用户要求归档时，才在 `docs/reviews/` 增加记录和证据资产；日常实现结论先更新固定产品/设计/技术/手册入口，再由这里登记相应正式证据。
