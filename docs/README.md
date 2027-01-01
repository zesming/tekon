# Tekon 文档入口

维护日期：2027-01-01 · 当前版本以根 `package.json` 为准

这里是 Tekon 文档的固定入口。当前行为、产品边界、交互规则和运行时不变式只在下表的现行文档中维护；正式验收与发布证据进入 `docs/reviews/`。过程计划、复审批注和旧方案不再作为第二套规范，历史需要时从 Git 检索。

## 先看哪一份

| 文档 | 适合回答的问题 | 权威范围 |
| --- | --- | --- |
| [现行产品范围](product/tekon-current-product-scope.md) · [HTML](product/tekon-current-product-scope.html) | Tekon 当前（`v0.53.0`）已开放哪些能力？哪些动作仍由人控制？ | 当前已落地用户价值、开放场景、未开放能力、发布口径 |
| [ADE 产品蓝图](product/tekon-ade-product-blueprint.md) · [HTML](product/tekon-ade-product-blueprint.html) | Tekon 面向「跨设备 × 跨 Agent ADE」的完整产品方案、M1a–M3 路线与 M4 双层主控协同是什么？ | 目标定位、四维正交绑定模型、跨设备旅程、安全红线、分期路线与双层主控协同架构（规划，不构成当前承诺） |
| [运行控制设计](design/tekon-run-control-design.md) · [HTML](design/tekon-run-control-design.html) · [主控工作台设计稿](design/tekon-orchestrator-workbench-design.html) | Web 页面如何发起、观察、暂停、取消、恢复和进入证据？M4 主控界面长什么样？ | 页面责任、反馈、错误、可访问性、视口与证据导航；设计稿为规划，不代表已上线 |
| [运行时与 Harness 合同](technical/tekon-runtime-contract.md) · [HTML](technical/tekon-runtime-contract.html) | Run、Session、Job、Gate、Artifact、恢复和 Provider 的事实源与边界是什么？ | 持久状态、事务、owner fence、退出证据、代次恢复、Harness 接入 |
| [用户使用手册](manual/tekon-user-manual.md) · [HTML](manual/tekon-user-manual.html) | 用户怎样安装、发起、审阅、恢复和判断结果？ | CLI/Web 操作、参数、故障处理和限制 |
| [验收与发布证据](reviews/current.md) · [HTML](reviews/current.html) | 哪些行为有正式证据？证据覆盖到哪里？ | 当前验收索引、保留的正式记录和证据资产 |
| [ADE 生态调研（2026-12-29）](research/2026-12-29-ade-landscape.md) | 行业主流 ADE 与跨设备远控方案有哪些强项与软肋？ | 外部调研快照与来源链接，区分事实与推断 |

## 当前边界

Tekon 当前已验收基线为 `v0.51.0`，包含 ADE 蓝图 M1a–M3 与 **M4-G0 + M4-G4 + M4-G2（Worker 增量回写闭环、Run 级硬熔断、Worker 一等执行位置与主控命令）**；`v0.52.0` 候选实现补充 [M4-G3 事件驱动重规划](reviews/2027-01-01-v0.52.0-m4-g3-acceptance.md)。现有能力包括单进程多项目 Hub 与 5 角色团队 RBAC + 作用域令牌 + 受限 `orchestrator` 主控令牌（默认拒绝隔离、8 条带幂等与版本 CAS 的 `orchestrator.*` 命令、`tekon orchestrator` CLI、流式确定性优先失败分类、`askHuman`/`answerQuestion` 正交人工提问与双层审计链）、零信任设备配对与响应式移动 PWA、RFC 8291 加密 Web Push、W3C WebAuthn Passkey 二次强认证、基于 `lark-cli` 的纯出站飞书 IM 双向控制、纯出站跨 OS Worker 执行节点网（Ed25519 签名信封、本地策略硬上限、强容器沙箱 `docker/podman/container`、4 级能力路由、工作流/角色 `placement` 声明与调度器引擎自动派发、工作台与 CLI 三元组跨边界审批、Hub→Worker 128 MiB 初始快照与 Worker→Hub 20 MiB 增量 Git Bundle 回写提升与并行混合 Fan-in 汇合、流式脱敏进度上报、心跳登录态探测、显式绑定排队超时、单任务取消与 Run 取消下传、`execution_token_v1` 停止回执与人工退出确认快照、失败现场 `0o700` 保留与 WIP 分支拉回、ArtifactTransport 内容寻址描述符与跨库三态故障收敛）、Run 级硬熔断（token/费用/尝试/改派/并发扇出上限，触顶自动暂停、分维度未知消耗显式确认与调额恢复）、L1/L2 统一工具链与跨设备同步、开放 ACP JSON-RPC 2.0 协议适配（实测 `agy acp --stdio` 与 Linux `dbc` `traex acp serve`）与协商确认的实时流式 Mid-Turn Steer、跨任务项目记忆、Eval 贝叶斯模型推荐、脱敏只读 Run 证据包导出与 SHA-256 校验、3 态可恢复生命周期留存清理（永久保留审计链）、模型可用性自动容灾与无损脏工作树重置、Code Diff 行级批注打回与 IDE/终端逃生舱、写域互斥并行 DAG 与 Fan-in 合并、动态探测 5 级绑定，原生接入 `claude-code`、`codex`、`agy`、`acp` 及 P1-A 跨 Agent 外部任务交接。push、创建 PR、合入、上线及权限扩大始终保留人工控制（远程端须经 Passkey step-up，IM 端硬拒绝）。`Session` feed 仍为观察投影；容器强沙箱在宿主机未安装 Docker/Podman/Apple container 时按 fail-closed 拒绝降级执行。v0.53.0 加入 [M4-G1 常驻主控会话与三视图](reviews/2027-01-01-v0.53.0-m4-g1-acceptance.md)（[HTML](reviews/2027-01-01-v0.53.0-m4-g1-acceptance.html)）。G3、G1 正式验收仍待复验，详见[当前验收索引](reviews/current.md)。容器模式下真实 Agent 凭据/出网白名单与宿主进程 `gh` 隔离限制见[现行产品范围](product/tekon-current-product-scope.md#尚未开放与独立工作项)。详见[ADE 产品蓝图](product/tekon-ade-product-blueprint.md)。

角色 `tools.yaml`、`permissionProfile` 和 workflow helper 主要提供提示和顶层策略；它们不是 Provider 内部工具或 OS 沙箱。CommandGateway、工作树和 human gate 只覆盖 Tekon 管理且能观测到的动作，不能据编译或顶层调用测试宣称阻断 Agent 在 Provider 内部自行调用 `git`、`gh` 或其他外部工具。

## 维护规则

- 用户可见的路径、限制和判断口径先更新[现行产品范围](product/tekon-current-product-scope.md)或[用户手册](manual/tekon-user-manual.md)；演进路线与目标架构维护在[ADE 产品蓝图](product/tekon-ade-product-blueprint.md)。
- 状态、事务、恢复、Provider 和安全边界先更新[运行时合同](technical/tekon-runtime-contract.md)；页面行为先更新[运行控制设计](design/tekon-run-control-design.md)。
- 正式发布或验收的命令结果、截图、真实 Provider 记录保留在 `docs/reviews/`，并从[验收索引](reviews/current.md)进入。测试通过不自动扩大产品声明。
- Markdown 主稿修改后同步 HTML 人审版；仅修改文档时检查差异、链接、章节、占位内容和 Markdown/HTML 一致性，不把文档检查写成运行验收。

## 历史资料与外部调研

过程性方案、旧视觉原型（`tekon-cockpit-mockup.html`）、历史审查清单（如 PR #37 `2026-11-05-project-audit`）及多轮复审正文的有效结论已全部归并至上述固定文档并移出工作树，需要溯源时可直接从 Git 历史检索。`docs/research/` 下保留带日期、具独立引用价值的外部调研快照（[2026-12-29 ADE 生态调研](research/2026-12-29-ade-landscape.md)、[2026-06-10 外部生态调研](research/2026-06-10-external-research-report.md)），不构成现行实现或验收结论。
