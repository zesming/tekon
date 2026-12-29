# 主流 ADE（Agentic Development Environment）调研快照

> **资料状态**：2026-12-29 外部调研快照，配合 [ADE 产品蓝图](../product/tekon-ade-product-blueprint.md) 使用。本文保留外部来源和带日期的判断，不构成 Tekon 现行实现或验收结论；当前能力以[现行产品范围](../product/tekon-current-product-scope.md)为准。外部产品迭代很快，引用前请以来源页面的最新内容为准。

**标注约定**：**【事实】**为来源页面陈述的产品能力；**【推断】**为本文基于事实做的分析；**【建议】**为对 Tekon 的主张。来源优先使用官网和官方文档；仅有二手报道时单独注明。

## 1. 调研范围与方法

- 对象：10 个代表性 ADE 或跨设备 Agent 控制面，另加 2 个行业信号（GitHub Agent HQ、ACP 协议）。
- 维度：控制面、隔离与执行、异构 Agent 编排、上下文与记忆、审阅与逃生舱、远程协同，以及 Tekon 关注的横切面“可验证治理”（门禁、幂等、回溯、审计）。
- 方法：联网检索官方页面与文档；检索摘要中的跳转链接已解析为最终地址。未逐一实机试用，下文的强项与软肋属于【推断】。

## 2. 什么是 ADE

【推断】综合各家定位，ADE 与“带 AI 侧栏的 IDE”的区别在于：一等对象是**被委派的任务**而不是文件；人的角色从逐行编辑（inner loop）转为委派、监督、审阅和合并（outer loop）；多个 Agent 并发运行，靠 worktree、容器或远端主机隔离；变更以 diff/分支/PR 的形式进入人工审阅关口。

## 3. 逐个产品

### 3.1 Conductor

- 来源：[conductor.build](https://www.conductor.build/)
- 【事实】macOS 桌面应用；每个 workspace 自动创建独立 git worktree 和分支；可调度 Claude Code、Codex 等多家 Agent，使用用户自己的订阅或 API Key；展示 Agent 状态、diff、CI，可在应用内创建 PR，集成 GitHub/Linear；提供先规划后执行的 Plan Mode。
- 【事实·二手】有报道称它已扩展云端 microVM 执行和多人共享 workspace，未在官方文档中核实。
- 【推断】强项：“Tech Lead 看板”体验成熟，并行 worktree 开箱即用。软肋：单机 Mac；一个 workspace 对应一个 Agent，Agent 之间没有结构化交接；没有工作流和门禁语义。

### 3.2 Paradev（原 Superset）

- 来源：[paradev.com](https://paradev.com/)、[agentcommunity 条目](https://agentcommunity.org/m/superset)
- 【事实】开源的终端型 ADE；每个 Agent 会话一个 worktree；用仓库内 `.superset/setup.sh` 初始化新工作区；统一看板与完成/待处理通知；内置 diff 查看；提供 CLI、TypeScript SDK 和 MCP，让 Agent 自己管理 worktree。
- 【推断】强项：环境初始化脚本、规模化并行、可编程。软肋：粒度停在终端/会话，编排靠人，没有角色与产物合同。

### 3.3 Emdash

- 来源：[emdash.com](https://emdash.com/)
- 【事实】开源、Provider 无关，自动探测并接入多种 CLI Agent；每个任务一个 worktree，用后台预热池把起任务时间压到亚秒级；支持通过 SSH 在远端主机执行；元数据存本地 SQLite；可从 Linear/GitHub/Jira 导入任务；审阅工作台集成 diff、CI、内置浏览器和 PR。新版本面向团队云端共享环境、MCP、Skills 和密钥。
- 【推断】强项：唯一把“远端主机执行”作为一等能力的桌面 ADE，issue→任务链路完整。软肋：远端执行就是 SSH 到某一台机器，不是按能力路由；仍然是一个任务一个 Agent。

### 3.4 Vibe Kanban

- 来源：[vibekanban.com/docs](https://vibekanban.com/docs)、[ai.engineer 介绍页](https://ai.engineer/orgs/vibe-kanban)
- 【事实】BloopAI 开源；用看板卡片驱动 Claude Code、Codex、Gemini CLI 等 Agent；每个任务一个 worktree；Rust（Axum/Tokio）后端 + React 前端 + SQLite，可 `npx vibe-kanban` 本地运行；提供 diff、dev server、合并或推 PR。
- 【推断】强项：看板心智模型最直观，不依赖云。软肋：一张卡就是一次 Agent 运行，卡片之间没有依赖编排和门禁。

### 3.5 Claude Code Remote Control

- 来源：[Remote Control 文档](https://code.claude.com/docs/en/remote-control)
- 【事实】用 `claude remote-control` 或会话内 `/remote-control`（`/rc`）启动；代码执行、文件系统、项目配置和 MCP 都留在本机，手机 App 或浏览器只是“窗口”；终端、网页、App 三端实时同步，可远程回答权限提示；断网或休眠后自动重连，但主机必须保持开机；需要 claude.ai 订阅登录，不支持 API Key；Team/Enterprise 需管理员开启。
- 【推断】强项：“本地执行 + 远程窗口”的标准范式，权限提示可以在远端处理。软肋：只服务 Claude 单一 Agent 的单个会话，绑定厂商账号。

### 3.6 Claude Code Agent Teams

- 来源：[Agent Teams 文档](https://code.claude.com/docs/en/agent-teams)
- 【事实】实验特性，需设置 `CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS=1` 开启；一个 Lead 会话协调多个 Teammate，每个 Teammate 有独立上下文；共享任务列表支持依赖阻塞和认领锁；Teammate 之间可通过 mailbox 点对点通信；token 开销显著高于子代理；会话恢复能力有限。
- 【推断】强项：业界最接近“多角色动态编排”的实现。软肋：只有 Claude 一种 Agent；退出 Lead 就要重建团队；没有持久审计和门禁。

### 3.7 OpenAI Codex App / Cloud / Mobile

- 来源：[Introducing the Codex app](https://openai.com/index/introducing-the-codex-app/)、[Cloud 环境](https://learn.chatgpt.com/docs/environments/cloud-environments)、[Codex Mobile](https://learn.chatgpt.com/docs/mobile)、[Using Codex Cloud](https://help.openai.com/en/articles/20001545-using-codex-cloud)、[社区公告：ChatGPT 手机端 Codex 预览](https://community.openai.com/t/now-in-preview-codex-in-the-chatgpt-mobile-app/1380940)
- 【事实】桌面应用可并行管理多个 Agent 线程并使用 worktree 隔离；支持 Automations（定时后台任务）和 Skills；云环境按环境配置依赖、网络访问和密钥，本机休眠时任务仍可继续；ChatGPT 手机端的 Codex 标签可以选择云环境或经加密中继**已连接的电脑**，远程发起任务、查看进度、批准命令、审阅 diff。
- 【推断】强项：本地、云、手机三端闭环最完整之一；网络与密钥在环境层面治理。软肋：只调度 Codex；云执行需要把代码交给厂商；没有跨 Agent 的工作流。

### 3.8 Cursor Cloud Agents（原 Background Agents）

- 来源：[cursor.com/cloud](https://cursor.com/cloud)、[自托管 Cloud Agents](https://cursor.com/blog/self-hosted-cloud-agents)、[Changelog 1.1](https://cursor.com/changelog/1-1)
- 【事实】每个 Agent 在独立远端 VM 中克隆仓库、安装依赖、改代码、跑测试，产出附带日志/截图/视频的 PR；可从桌面、Web、移动端、Slack/Teams、Linear/Jira 发起；用 `.cursor/environment.json` 或快照描述环境；企业可以在自己的基础设施上运行自托管 Runner。
- 【推断】强项：“带证据的 PR”和 IM 入口做得好；自托管 Runner 是合规场景的答案。软肋：只有 Cursor 一家 Agent；编排粒度仍是单个 Agent 任务；用户本地设备的能力（模拟器、真机）进不了编排。

### 3.9 Google Antigravity（Remote Control / Remote Agents / Mobile）

- 来源：[Remote Control](https://antigravity.google/docs/remote-control/)、[Remote Agents](https://antigravity.google/docs/remote-agents/)、[Antigravity Mobile](https://antigravity.google/blog/antigravity-mobile/)
- 【事实】Remote Control：在桌面 App 设置中开启，扫码配对并登录同一 Google 账号后，可从手机、平板或浏览器操控本机会话。Remote Agents：任务在 Google 托管的隔离沙箱后台执行，本机可以关闭。Mobile：按 Pinned / Unread / Running / Needs You 过滤任务，查看 diff、预览应用、批准或拒绝终端命令，并通过推送提醒完成或受阻。
- 【推断】强项：“Needs You 收件箱 + 推送 + 远程批准”是移动控制面的样板；本地与云双模式。软肋：只调度自家 Agent，绑定账号，工作流不可移植。

### 3.10 OpenHands

- 来源：[Software Agent SDK](https://github.com/OpenHands/software-agent-sdk)、[Jira 集成文档](https://docs.openhands.dev/openhands/usage/cloud/project-management/jira-integration)
- 【事实】提供 Python/TypeScript Agent SDK（Agent、LLM、Conversation、Tool 等抽象）；可以在本地、Docker、Kubernetes 或远端 API 沙箱中执行；Slack、Jira 事件可以触发 Agent 在沙箱中实现需求并开 PR，再把状态回帖。
- 【推断】强项：开放 SDK、可插拔沙箱、事件触发。软肋：以自研 Agent 为主，不编排第三方 CLI Agent。

### 3.11 Happy 与 amux（跨 Agent 远控层）

- 来源：[Happy（GitHub）](https://github.com/slopus/happy)、[Happy 功能文档](https://happy.engineering/docs/features/)、[amux（GitHub）](https://github.com/mixpeek/amux)、[amux：运行 10+ Agent 指南](https://amux.io/guides/running-10-plus-agents/)
- 【事实】Happy：用 `happy claude` / `happy codex` 包装原生 CLI，扫码配对；中继服务器只转发**端到端加密**的数据，无法解密内容；手机端可回复权限请求、切换模型、语音输入。amux：用 tmux 托管多个 Agent，通过 PWA 加 Tailscale 等私有网络远程查看；解析终端输出识别 working/stuck/waiting 状态，提供 watchdog 和基于 SQLite 的共享任务板。
- 【推断】强项：证明“跨 Agent + 随身 + E2E”既可行也有需求。软肋：本质是终端镜像，没有工作流、角色、产物和门禁语义，审计能力弱。

### 3.12 行业信号

- **GitHub Agent HQ / Mission Control**（[GitHub Blog](https://blog.github.com/news-insights/company-news/pick-your-agent-use-claude-and-codex-on-agent-hq/)）：【事实】在 GitHub、VS Code、GitHub Mobile 和 CLI 上统一指派和观察 Copilot、Claude、Codex 等 Agent，强调企业治理、模型策略和审计日志。
- **ACP（Agent Client Protocol）**（[agentclientprotocol.com](https://agentclientprotocol.com/get-started/introduction)）：【事实】用 JSON-RPC 解耦客户端和 Agent（本地通常走 stdio），客户端负责 UI、工作区和权限，Agent 负责推理循环；Zed、JetBrains 等已采用。
- 【推断】多厂商 Agent 并列接入和标准化接入协议已成为行业共识，“能接更多 Agent”本身不再构成差异。

## 4. 横向对比

| 产品 | 控制面 | 隔离与执行 | 异构编排 | 上下文与记忆 | 审阅与逃生舱 | 远程协同 | 可验证治理 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Conductor | 桌面看板 | 本地 worktree | 多家 Agent 并列 | 仓库级 | diff/CI/PR、Plan Mode | 弱 | 弱 |
| Paradev | 终端看板 + 通知 | 本地 worktree + setup 脚本 | 多家并列 | 仓库级 | diff | 弱 | 弱 |
| Emdash | 桌面看板 | worktree 池 + SSH 远端 | 多家并列 | 仓库级 | diff/CI/浏览器/PR | SSH | 弱 |
| Vibe Kanban | 看板 | 本地 worktree | 多家并列 | 卡片级 | diff/dev server/PR | 弱 | 弱 |
| Claude RC | 会话窗口 | 本机 | 仅 Claude | 会话级 | 权限提示 | 手机/Web | 弱 |
| Claude Agent Teams | Lead 会话 | 本机 | 仅 Claude，多角色 | 任务列表 + mailbox | 人可插话 | 依托 RC | 弱 |
| Codex App/Cloud | 桌面 + 手机 | worktree + 云环境 | 仅 Codex | Skills/Automations | diff/批准 | 手机 + 中继 | 环境级网络/密钥 |
| Cursor Cloud | Web/移动/IM | 远端 VM/自托管 | 仅 Cursor | 环境快照 | 带证据 PR | Web/移动/Slack | 企业级 |
| Antigravity | App + Mobile | 本机 + 托管沙箱 | 仅自家 | 会话级 | diff/预览/批准 | 手机 + 推送 | 账号级 |
| OpenHands | Web + IM 触发 | 可插拔沙箱 | 自研 Agent | SDK | PR | Slack/Jira | 中 |
| Happy/amux | 手机/PWA | 本机/tmux | 多家（终端层） | 无 | 无 | E2E 中继/私网 | 弱 |

（表中“弱/中”为【推断】的相对评价，指来源未体现该能力，不代表一定不存在。）

## 5. 行业共性与普遍软肋【推断】

**标准 ADE 六大支柱**：① 以任务为中心的控制面（状态收件箱、通知）；② 隔离与执行层（worktree → 容器/microVM → 远端/云，环境初始化）；③ 多 Agent 异构编排（自带 Agent、按任务选择、Lead/Teammate、任务依赖）；④ 上下文与记忆（`AGENTS.md`、Skills、任务上下文、跨任务记忆）；⑤ 代码级审阅与逃生舱（Plan 审批、diff/CI/PR、证据、随时转到 IDE/终端接管）；⑥ 随时随地远程协同（手机/Web/IM、中继/E2E、推送、远程批准）。

**普遍软肋**：
1. **编排粒度停在“并行会话”**：桌面 ADE 普遍是一卡一 Agent 一 worktree，异构 Agent 只是并排运行，彼此不交接；Agent Teams 有多角色，但只支持单一厂商、团队是临时的、也没有审计。
2. **远控绑定单厂商单 Agent**：Claude、Codex、Antigravity 的远控各管自家 Agent；Happy/amux 能跨 Agent，但只镜像终端，不理解工作流。
3. **云执行意味着代码上厂商云**：自托管多为企业方案；用户本地设备的独特能力（iOS 模拟器、adb/hdc 真机、GPU 主机）无法进入编排。
4. **可复盘性弱**：多数只保留对话记录和 diff，缺少每次尝试的 Prompt/上下文清单、门禁证据和防篡改审计。

## 6. 对 Tekon 的启示【建议】

- 不重造编辑器、终端复用器或托管云；把差异放在**跨设备 × 跨 Agent 的多角色工作流控制面**：角色、工作流、产物合同和门禁把异构 Agent 串成可审计的链路，执行按能力路由到用户自己的设备。
- 借鉴：Antigravity/Codex 的 Needs-You 收件箱、推送和远程批准；Happy 的扫码配对与零知识中继；Emdash 的远端主机执行与 worktree 预热；Cursor 的证据化 PR 和自托管 Runner；Paradev 的环境初始化脚本；ACP 的标准化接入。
- 守住 Tekon 已有的治理优势（幂等受理、代次恢复、尝试级回溯、哈希链审计、高危动作人工控制），并延伸到远程动作：每个远程操作都带设备身份进入审计。
- 具体定位、对象模型、分期与安全红线见 [ADE 产品蓝图](../product/tekon-ade-product-blueprint.md)。
