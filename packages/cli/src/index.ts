#!/usr/bin/env node

import { realpathSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { isWorkflowTerminalError } from '@tekon/core';

import { commandApproval, commandCancel, commandPause, commandResume, commandRetry } from './commands/approval.js';
import { commandDelivery } from './commands/delivery.js';
import { commandDemand } from './commands/draft.js';
import { commandEval } from './commands/eval.js';
import { commandExport } from './commands/export.js';
import { commandHelp } from './commands/help.js';
import { commandDoctor } from './commands/doctor.js';
import { commandHandoff } from './commands/handoff.js';
import { commandIm } from './commands/im.js';
import { commandInit } from './commands/init.js';
import { commandMcp } from './commands/mcp.js';
import { commandMemory } from './commands/memory.js';
import { commandOrchestrator } from './commands/orchestrator.js';
import { commandDevice, commandPair } from './commands/pair.js';
import { commandProject } from './commands/project.js';
import { commandRetention } from './commands/retention.js';
import { commandReview } from './commands/review.js';
import { commandRole } from './commands/role.js';
import { commandRun } from './commands/run.js';
import { commandSkill } from './commands/skill.js';
import { commandClean } from './commands/clean.js';
import { commandLog, commandStatus } from './commands/status.js';
import { commandProvider } from './commands/provider.js';
import { commandToken } from './commands/token.js';
import { commandTool } from './commands/tool.js';
import { commandUi, commandUpdate } from './commands/ui.js';
import { commandUser } from './commands/user.js';
import { commandWorker } from './commands/worker.js';
import { commandConstraints, commandWorkflow } from './commands/workflow.js';
import { getVersion } from './lib/utils.js';

export type { CliIO } from './lib/context.js';
import type { CliIO } from './lib/context.js';

interface CommandMeta {
  name: string;
  aliases?: string[];
  description: string;
  group: string;
  subcommands?: Array<{ name: string; description: string }>;
  usage?: string;
}

const COMMANDS: CommandMeta[] = [
  // 项目管理
  { name: 'init', description: '初始化 Tekon 项目', group: '项目管理' },
  { name: 'project', description: '管理本地 Hub 注册的多项目仓库', group: '项目管理', subcommands: [
    { name: 'add', description: '注册本地 Git 仓库到 Hub' },
    { name: 'list', description: '列出 Hub 中已注册的项目及健康状态' },
    { name: 'rename', description: '重命名项目' },
    { name: 'rebind', description: '重新绑定项目目录并刷新仓库指纹' },
    { name: 'remove', description: '从 Hub 移除项目注册' },
  ] },
  { name: 'token', description: '管理分级可吊销访问令牌（read/operate/approve/admin）', group: '项目管理', subcommands: [
    { name: 'create', description: '签发限定范围和项目的访问令牌' },
    { name: 'list', description: '列出令牌主体与状态' },
    { name: 'revoke', description: '吊销指定令牌主体' },
  ] },
  { name: 'orchestrator', description: '管理受限主控主体（orchestrator）令牌、审计与 8 条主控命令', group: '项目管理', subcommands: [
    { name: 'token', description: '签发、列举或吊销受限 orchestrator 主体令牌（仅本机 Owner）' },
    { name: 'audit', description: '查询或核验 Hub 审计链与主控越权拒绝记录' },
    { name: 'answer', description: '以人类操作主体身份答复主控发起的开放提问' },
    { name: 'cmd', description: '以 orchestrator Bearer 令牌执行 8 条受限主控命令' },
  ] },
  { name: 'pair', description: '生成零信任一次性设备配对链接（手机 PWA / 远程浏览器）', group: '项目管理', subcommands: [
    { name: 'create', description: '生成一次性短时效设备配对码与链接' },
  ] },
  { name: 'device', description: '管理已配对远程设备并支持立即吊销', group: '项目管理', subcommands: [
    { name: 'list', description: '列出已配对设备与活跃状态' },
    { name: 'revoke', description: '吊销指定设备及其关联令牌' },
  ] },
  { name: 'im', description: '管理飞书 / Lark 双向控制白名单与出站网关', group: '项目管理', subcommands: [
    { name: 'status', description: '查看本机 lark-cli 状态、默认配置与已绑定账号' },
    { name: 'config', description: '查看或保存默认飞书 Profile 与随 tekon ui 自动启动开关' },
    { name: 'bind', description: '绑定飞书 Open ID 到最小权限 Token' },
    { name: 'unbind', description: '解绑指定飞书白名单账号' },
    { name: 'send-test', description: '向指定飞书会话发送连通性测试卡片' },
  ] },
  { name: 'worker', description: '管理跨设备执行节点（纯出站 Worker Mesh）', group: '项目管理', subcommands: [
    { name: 'list', description: '列出已注册的跨 OS Worker 节点与负载状态' },
    { name: 'token-create', description: '生成一次性 Worker 接入注册码' },
    { name: 'enroll', description: '将当前机器出站注册到指定 Tekon Hub' },
    { name: 'start', description: '启动纯出站 Worker 守护进程（零入站端口）' },
    { name: 'drain', description: '排空指定 Worker（不再接收新任务）' },
    { name: 'resume', description: '恢复指定 Worker 接单' },
    { name: 'revoke', description: '吊销 Worker 并将活跃任务标记为 interrupted' },
    { name: 'jobs', description: '查看分布式 Worker 任务队列' },
    { name: 'resume-job', description: '显式恢复 interrupted 状态的远端任务' },
  ] },
  { name: 'tool', description: '管理 L2 系统 CLI 工具声明与跨设备 tools.lock.json 同步', group: '项目管理', subcommands: [
    { name: 'list', description: '列出 tools.lock.json 声明的 L2 CLI 工具与本机探测结果' },
    { name: 'add', description: '向 tools.lock.json 注册 L2 CLI 工具与包管理器委托' },
    { name: 'remove', description: '移除指定 L2 CLI 工具声明' },
    { name: 'sync', description: '对照 Hub tools.lock.json 计算差异并按需委托包管理器安装' },
  ] },
  { name: 'user', description: '管理多用户团队 RBAC 成员与角色派生令牌', group: '项目管理', subcommands: [
    { name: 'list', description: '列出 Hub 团队成员及项目角色' },
    { name: 'create', description: '创建团队成员（支持 owner/admin/maintainer/operator/viewer）' },
    { name: 'grant', description: '为成员授予项目级 RBAC 角色' },
    { name: 'revoke', description: '撤销成员的项目级角色' },
    { name: 'disable', description: '禁用成员并原子吊销其全部令牌' },
    { name: 'token-create', description: '按成员有效最小角色签发范围令牌' },
  ] },
  { name: 'memory', description: '管理跨任务项目记忆（架构/规范/避坑/决策）', group: '项目管理', subcommands: [
    { name: 'list', description: '列出项目记忆条目' },
    { name: 'add', description: '添加项目记忆（自动拦截敏感凭据）' },
    { name: 'pin', description: '置顶或取消置顶记忆条目' },
    { name: 'remove', description: '移除项目记忆条目' },
  ] },
  { name: 'export', description: '导出或校验脱敏只读 Run 证据包（含 SHA-256 manifest）', group: '审阅与评估', subcommands: [
    { name: 'verify', description: '校验已导出 Run 证据包的 SHA-256 完整性' },
  ] },
  { name: 'retention', description: '评估或执行项目运行产物生命周期清理（永久保留审计链）', group: '审阅与评估', subcommands: [
    { name: 'status', description: '预览可清理与受保护任务（Dry-Run）' },
    { name: 'apply', description: '按策略清理超期终态产物目录（需显式 --apply）' },
  ] },
  { name: 'draft', description: '创建和管理需求草案', group: '项目管理', subcommands: [
    { name: 'new', description: '创建新的需求草案' },
    { name: 'shape', description: '快速生成需求草案' },
    { name: 'approve', description: '批准需求草案' },
    { name: 'plan', description: '为需求草案生成计划产物' },
    { name: 'plan-approve', description: '批准需求草案的计划' },
    { name: 'show', description: '查看需求草案详情' },
  ] },
  // 运行控制
  { name: 'run', description: '启动一次交付运行', group: '运行控制', usage: 'tekon run [需求文本] [options]' },
  { name: 'status', description: '查看运行状态', group: '运行控制' },
  { name: 'pause', description: '暂停运行', group: '运行控制' },
  { name: 'resume', description: '恢复暂停的运行', group: '运行控制' },
  { name: 'retry', description: '重试失败（failed）的运行', group: '运行控制' },
  { name: 'cancel', description: '取消运行', group: '运行控制' },
  { name: 'handoff', description: '管理跨 Agent 外部任务交接（show/export/submit/reject）', group: '运行控制', subcommands: [
    { name: 'show', description: '查看当前外部交接包与状态' },
    { name: 'export', description: '导出外部交接包到目录或标准输出' },
    { name: 'submit', description: '校验并回传外部执行结果与证据，自动续跑工作流' },
    { name: 'reject', description: '驳回外部交接任务' },
  ] },
  // 工作流与角色
  { name: 'workflow', description: '管理工作流模板', group: '工作流与角色', subcommands: [
    { name: 'list', description: '列出所有工作流模板并标记无效项' },
    { name: 'show', description: '查看模板的阶段、节点、角色与门禁结构' },
    { name: 'validate', description: '校验模板语法与结构' },
    { name: 'create', description: '从模板复制或用 --minimal 脚手架创建工作流' },
    { name: 'select', description: '为需求选择合适的工作流' },
    { name: 'preflight', description: '检查工作流门的命令可用性' },
  ] },
  { name: 'role', description: '管理角色定义（支持全局与项目级）', group: '工作流与角色', subcommands: [
    { name: 'list', description: '列出所有角色' },
    { name: 'show', description: '查看角色详情' },
    { name: 'path', description: '显示角色目录路径' },
    { name: 'create', description: '从内置角色复制或使用 --global 创建全局角色' },
  ] },
  { name: 'skill', description: '管理 L1 全局 Skill 库（~/.tekon/skills/）', group: '工作流与角色', subcommands: [
    { name: 'add', description: '从本地目录安全安装 Skill' },
    { name: 'list', description: '列出已安装的全局 Skill 与锁文件状态' },
    { name: 'remove', description: '卸载全局 Skill' },
  ] },
  { name: 'mcp', description: '管理 L1 受信任 MCP Server 注册表', group: '工作流与角色', subcommands: [
    { name: 'add', description: '注册受信任 stdio MCP Server' },
    { name: 'list', description: '列出已注册 MCP Server' },
    { name: 'remove', description: '移除 MCP Server' },
    { name: 'doctor', description: '体检 MCP 命令与环境变量可用性' },
  ] },
  { name: 'constraints', description: '查看 Tekon 约束配置', group: '工作流与角色', subcommands: [
    { name: 'show', description: '显示约束配置内容' },
  ] },
  // 交付
  { name: 'delivery', description: '准备和创建交付 PR', group: '交付', subcommands: [
    { name: 'prepare', description: '准备交付 PR' },
    { name: 'create-pr', description: '创建 PR' },
    { name: 'dry-run', description: '预览交付计划，不产生远端副作用' },
    { name: 'ci-status', description: '查询 PR 的 CI 状态' },
    { name: 'ci-watch', description: '持续观察 PR 的 CI 状态直到完成' },
  ] },
  { name: 'approval', description: '管理人工审批', group: '交付', subcommands: [
    { name: 'summary', description: '生成审批摘要' },
    { name: 'reject', description: '拒绝人工审批' },
  ] },
  // 审阅与评估
  { name: 'review', description: '生成运行审阅报告', group: '审阅与评估' },
  { name: 'eval', description: '评估运行质量与准备度', group: '审阅与评估', subcommands: [
    { name: 'readiness', description: '评估工作准备度' },
    { name: 'demand-shape', description: '评估需求草案质量' },
    { name: 'workflow-selection', description: '评估工作流选择合理性' },
    { name: 'approval-summary', description: '评估审批摘要质量' },
    { name: 'work-usability', description: '评估工作可用性' },
    { name: 'recommend', description: '基于历史 Eval 数据按角色推荐最优模型' },
  ] },
  { name: 'log', description: '查看运行审计日志', group: '审阅与评估' },
  // 工具
  { name: 'doctor', description: '检查配置、Provider 安装与登录、工作流命令', group: '工具' },
  { name: 'provider', description: '管理与检查 Agent Provider', group: '工具', subcommands: [
    { name: 'preflight', description: '检查指定 Provider 的环境兼容性与合同' },
  ] },
  { name: 'clean', description: '清理已结束运行留下的 worktree 和节点分支', group: '工具' },
  { name: 'ui', description: '启动 Web 管理界面', group: '工具' },
  { name: 'update', description: '更新 Tekon CLI', group: '工具' },
];

export async function runCli(
  argv: string[] = process.argv.slice(2),
  io: CliIO = process,
): Promise<number> {
  try {
    const [command, ...rest] = argv;

    // --help / -h 作为第一个参数显示命令概览
    if (command === '--help' || command === '-h') {
      return await commandHelp([], io, COMMANDS);
    }

    // --version / -v 显示版本号
    if (command === '--version' || command === '-v') {
      io.stdout.write(`v${getVersion()}\n`);
      return 0;
    }

    // 无参数时把 CLI 当作可发现的产品入口，而不是一次用法错误。
    if (!command) {
      return await commandHelp([], io, COMMANDS);
    }

    switch (command) {
      case 'init':
        await commandInit(rest, io);
        return 0;
      case 'project':
        return await commandProject(rest, io);
      case 'token':
        return await commandToken(rest, io);
      case 'orchestrator':
        return await commandOrchestrator(rest, io);
      case 'pair':
        return await commandPair(rest, io);
      case 'device':
        return await commandDevice(rest, io);
      case 'im':
        return await commandIm(rest, io);
      case 'worker':
        return await commandWorker(rest, io);
      case 'tool':
        return await commandTool(rest, io);
      case 'user':
        return await commandUser(rest, io);
      case 'memory':
        return await commandMemory(rest, io);
      case 'export':
        return await commandExport(rest, io);
      case 'retention':
        return await commandRetention(rest, io);
      case 'skill':
        return await commandSkill(rest, io);
      case 'mcp':
        return await commandMcp(rest, io);
      case 'run':
        return await commandRun(rest, io);
      case 'draft':
        await commandDemand(rest, io);
        return 0;
      case 'status':
        await commandStatus(rest, io);
        return 0;
      case 'pause':
        await commandPause(rest, io);
        return 0;
      case 'resume':
        return await commandResume(rest, io);
      case 'retry':
        return await commandRetry(rest, io);
      case 'cancel':
        await commandCancel(rest, io);
        return 0;
      case 'handoff':
        return await commandHandoff(rest, io);
      case 'role':
        await commandRole(rest, io);
        return 0;
      case 'workflow':
        await commandWorkflow(rest, io);
        return 0;
      case 'constraints':
        await commandConstraints(rest, io);
        return 0;
      case 'delivery':
        await commandDelivery(rest, io);
        return 0;
      case 'approval':
        await commandApproval(rest, io);
        return 0;
      case 'eval':
        await commandEval(rest, io);
        return 0;
      case 'review':
        await commandReview(rest, io);
        return 0;
      case 'log':
        await commandLog(rest, io);
        return 0;
      case 'clean':
        return await commandClean(rest, io);
      case 'ui':
        await commandUi(rest, io);
        return 0;
      case 'doctor':
        return await commandDoctor(rest, io);
      case 'provider':
        return await commandProvider(rest, io);
      case 'update':
        await commandUpdate(rest, io);
        return 0;
      case 'help':
        return await commandHelp(rest, io, COMMANDS);
      default:
        io.stderr.write(`未知命令: ${command}\n`);
        io.stderr.write('使用 tekon help 查看可用命令。\n');
        return 1;
    }
  } catch (error) {
    // M5/M8:终态 run 的 resume/approve/reject 抛 WorkflowTerminalError,
    // 翻译为中文提示(含"终态")并 exit 1,替换旧的"打印终态 exit 0"隐性 bug 行为。
    if (isWorkflowTerminalError(error)) {
      io.stderr.write(
        `运行已处于终态 ${error.status}，无法恢复或审批：runId=${error.runId}\n`,
      );
      return 1;
    }
    io.stderr.write(
      `${error instanceof Error ? error.message : String(error)}\n`,
    );
    return 1;
  }
}

function isDirectCliExecution(): boolean {
  const argv1 = process.argv[1];
  if (!argv1) return false;
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(argv1);
  } catch {
    return import.meta.url === pathToFileURL(argv1).href;
  }
}

if (isDirectCliExecution()) {
  const exitCode = await runCli();
  process.exitCode = exitCode;
}
