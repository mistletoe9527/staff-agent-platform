import { mkdirSync, existsSync, statSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import type { RunAssignment, StepInput } from '@staff-agent/shared';
import { PlatformError, type PlatformApi } from './api.js';
import { openTaskChannel, taskInstructions } from './task-channel.js';
import type { BridgeConfig, ConfigHandle } from './config.js';
import { log, errorText } from './log.js';
import { composePrompt, findWorkspace, parseAgentCommand, renderWorkspaceList } from './routing.js';
import { createAdapter } from './runtimes/index.js';
import type { StepEvent } from './runtimes/types.js';
import { prettyPath } from './workspaces.js';

/** 步骤批量上报的触发阈值。 */
const STEP_FLUSH_SIZE = 20;
/** 步骤批量上报的定时阈值（毫秒）。 */
const STEP_FLUSH_MS = 800;

/**
 * 任务执行器：每次运行独立维护超时、租约、子进程环境与工具通道。
 *
 * 职责：
 * - 调对应 runtime adapter
 * - 把事件流切成 trace 步骤，批量上报
 * - 把最终结果 / 用量 / 会话标识回传平台
 * - 超时中断，保证不挂死
 */
export class Runner {
  private readonly taskTurns = new Map<string, Promise<void>>();

  constructor(
    private readonly api: PlatformApi,
    private readonly config: ConfigHandle,
  ) {}

  /** 回答或外部结果可能早于上轮模型退出。同一会话串行，避免并发写入运行时会话文件。 */
  async execute(run: RunAssignment): Promise<void> {
    if (!run.task) return this.executeTurn(run);
    const id = run.task.id;
    const previous = this.taskTurns.get(id) ?? Promise.resolve();
    const turn = previous.catch(() => {}).then(() => this.executeTurn(run));
    this.taskTurns.set(id, turn);
    try {
      await turn;
    } finally {
      if (this.taskTurns.get(id) === turn) this.taskTurns.delete(id);
    }
  }

  private async executeTurn(run: RunAssignment): Promise<void> {
    const startedAt = Date.now();
    // 每个任务都取一次最新配置：`agents add/update/remove` 只改 config.json，
    // 用启动时的快照会把任务路由到旧工作区（新工作区得重启网关才生效）
    const config: BridgeConfig = this.config.get();
    const adapter = createAdapter(config.runtime);
    // 工作区路由完全在本机：平台把飞书原文原样下发，这里解析 #名字 / #列表
    // 群任务固定从主工作区判责。回复内容中的 #名字 或 #列表 不能成为切换工作区或查询目录的指令。
    const command = run.task ? { kind: 'task' as const } : parseAgentCommand(run.prompt);
    log('info', '开始执行任务', {
      runId: run.runId,
      runtime: config.runtime,
      command: command.kind,
      workspaces: config.workspaces.length,
    });

    // 先 ack：平台据此把状态推进到 running，并刷新租约
    try {
      await this.api.ack(run.runId, run.leaseId);
    } catch (error) {
      log('warn', '任务认领失败，跳过执行', { runId: run.runId, error: errorText(error) });
      return;
    }

    // `#列表` 本地就能答，不花模型 token，也不占执行时间
    if (command.kind === 'list') {
      const text = renderWorkspaceList(config.cwd, config.agentName, config.workspaces);
      await this.api.report(run.runId, {
        leaseId: run.leaseId,
        status: 'succeeded',
        result: text,
        durationMs: Date.now() - startedAt,
        cwd: config.cwd,
      });
      log('info', '已本地回复工作区列表', { runId: run.runId, workspaces: config.workspaces.length });
      return;
    }

    const selected = command.kind === 'workspace' ? findWorkspace(config.workspaces, command.name) : null;
    if (command.kind === 'workspace' && !command.prompt) {
      // 只发了 `#名字`：本机直接提示，不必叫醒模型
      const hint = selected
        ? `请在「${selected.name}」后面写上要做什么，例如：#${selected.name} 帮我跑一下测试。`
        : `没有找到叫「${command.name}」的工作区。发 #列表 看本机有哪些工作区。`;
      await this.api.report(run.runId, {
        leaseId: run.leaseId,
        status: 'succeeded',
        result: hint,
        durationMs: Date.now() - startedAt,
        cwd: config.cwd,
      });
      log('info', '已本地回复工作区提示', { runId: run.runId, name: command.name });
      return;
    }
    if (command.kind === 'workspace' && !selected) {
      // 名字打错时不要静默换目录，明确提示后交给主 Agent 自己判断
      log('warn', '指定的工作区不存在，按主工作区执行', { runId: run.runId, name: command.name });
    }
    const userPrompt = command.kind === 'workspace' ? command.prompt : run.prompt;
    const prompt = run.task ? taskInstructions(run.task, userPrompt) : composePrompt({
      prompt: userPrompt,
      mainName: config.agentName,
      mainCwd: config.cwd,
      workspaces: config.workspaces,
      selected,
    });

    let seq = 0;
    const buffer: StepInput[] = [];
    let flushTimer: NodeJS.Timeout | null = null;
    let flushing = false;

    const flush = async (): Promise<void> => {
      if (flushing || buffer.length === 0) return;
      flushing = true;
      const batch = buffer.splice(0, buffer.length);
      try {
        await this.api.steps(run.runId, run.leaseId, batch);
      } catch (error) {
        log('warn', 'trace 步骤上报失败', { runId: run.runId, error: errorText(error) });
      } finally {
        flushing = false;
      }
    };

    const scheduleFlush = (): void => {
      if (flushTimer) return;
      flushTimer = setTimeout(() => {
        flushTimer = null;
        void flush();
      }, STEP_FLUSH_MS);
      flushTimer.unref();
    };

    const onStep = (step: StepEvent): void => {
      // 群任务不上传工具 trace，工具名、命令、原始回调和思考内容留在设备上。
      if (run.task) return;
      buffer.push({
        seq: seq++,
        type: step.type,
        name: step.name,
        inputSummary: step.inputSummary,
        outputSummary: step.outputSummary,
        durationMs: step.durationMs,
        inputTokens: step.inputTokens,
        outputTokens: step.outputTokens,
        isError: step.isError,
      });
      if (buffer.length >= STEP_FLUSH_SIZE) {
        void flush();
      } else {
        scheduleFlush();
      }
    };

    const controller = new AbortController();
    let channel: Awaited<ReturnType<typeof openTaskChannel>> | undefined;
    let stopAfterAction: NodeJS.Timeout | undefined;
    let timedOut = false;
    let lostLease = false;
    const stopLease = keepLease(this.api, run, () => channel?.handled ?? false, () => {
      if (channel?.finished) return;
      lostLease = true;
      controller.abort();
      log('warn', '运行租约已失效，已中断运行时', { runId: run.runId });
    });
    const timeoutTimer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, run.timeoutSec * 1000);
    timeoutTimer.unref();

    try {
      // 群任务只使用本机指定的主工作区。路径错误不能回退到旧工作区。
      const cwd = run.task ? taskCwd(config.cwd, config.taskCwd) : ensureCwd(selected?.cwd ?? run.cwd ?? config.cwd);
      if (run.task) {
        channel = await openTaskChannel(this.api, run, run.task, controller.signal, () => {
          // 先让命令收到成功回执、运行时保存会话。如仍未主动结束，限时释放本地并发槽。
          stopAfterAction = setTimeout(() => controller.abort(), 3_000).unref();
        });
      }
      // 分类可能读到发起人的无关对话。单独运行，避免把闲聊带入之后的业务会话。
      const classifying = run.task?.trigger === 'followup';
      const outcome = await adapter.run({
        taskEnv: channel?.env,
        onSession: channel?.setSession,
        prompt,
        cwd,
        sessionRef: classifying ? null : run.sessionRef,
        timeoutMs: run.timeoutSec * 1000,
        signal: controller.signal,
        onStep,
      });
      if (flushTimer) clearTimeout(flushTimer);
      if (lostLease || channel?.handled) return;
      await flush();
      if (lostLease || channel?.handled) return;

      const status = timedOut ? 'timeout' : outcome.ok && !channel?.actionFailed ? 'succeeded' : 'failed';
      await this.api.report(run.runId, {
        leaseId: run.leaseId,
        status,
        result: classifying || (run.task && status !== 'succeeded') ? undefined : outcome.result.slice(0, 60_000),
        error: status === 'succeeded' ? undefined : run.task ? '本机运行失败，请检查本地运行时' : outcome.error?.slice(0, 4_000),
        durationMs: Date.now() - startedAt,
        inputTokens: outcome.inputTokens,
        outputTokens: outcome.outputTokens,
        sessionRef: classifying ? null : outcome.sessionRef || null,
        cwd: run.task ? undefined : cwd,
      });
      log('info', '任务结束', {
        runId: run.runId,
        status,
        workspace: selected?.name ?? 'main',
        cwd: prettyPath(cwd),
        durationMs: Date.now() - startedAt,
        steps: seq,
      });
    } catch (error) {
      if (flushTimer) clearTimeout(flushTimer);
      if (lostLease || channel?.handled) return;
      void flush();
      const message = run.task ? '本机任务运行或结果上报异常，请核对执行状态' : errorText(error);
      log('error', '任务执行异常', { runId: run.runId, error: message });
      try {
        await this.api.report(run.runId, {
          leaseId: run.leaseId,
          status: timedOut ? 'timeout' : 'failed',
          error: message.slice(0, 4_000),
          durationMs: Date.now() - startedAt,
        });
      } catch (reportError) {
        log('error', '任务失败状态上报失败', { runId: run.runId, error: errorText(reportError) });
      }
    } finally {
      stopLease();
      channel?.close();
      clearTimeout(timeoutTimer);
      clearTimeout(stopAfterAction);
    }
  }
}

/** 每轮独立续租，网络不通时最多运行到最近一次已确认的租约边界。 */
function keepLease(api: PlatformApi, run: RunAssignment, handled: () => boolean, revoke: () => void): () => void {
  if (!run.leaseMs) return () => {};
  const leaseMs = run.leaseMs;
  let stopped = false;
  let pending = false;
  let expiry: NodeJS.Timeout;
  const stop = () => {
    stopped = true;
    clearInterval(timer);
    clearTimeout(expiry);
  };
  const lose = () => {
    // 即使终结请求仍在网络中，也不能让未确认成功的运行越过最后一次租约。
    stop();
    revoke();
  };
  const timer = setInterval(async () => {
    if (stopped || pending || handled()) return;
    pending = true;
    const start = Date.now();
    try {
      await api.ack(run.runId, run.leaseId, Math.floor(leaseMs / 3));
      if (!stopped) {
        clearTimeout(expiry);
        expiry = setTimeout(lose, start + leaseMs - Date.now()).unref();
      }
    } catch (error) {
      // 若终结动作和续租同时发出，服务端可能已经结束该轮。先留出接收动作回执的时间。
      if (!stopped && !handled() && error instanceof PlatformError && [401, 403, 404, 409, 410].includes(error.status)) lose();
    } finally {
      pending = false;
    }
  }, Math.floor(leaseMs / 3)).unref();
  expiry = setTimeout(lose, leaseMs).unref();
  return stop;
}

function taskCwd(defaultCwd: string, configured?: string): string {
  const path = process.env.STAFF_AGENT_TASK_CWD || configured;
  if (!path) return ensureCwd(defaultCwd);
  if (!isAbsolute(path) || !statSync(path, { throwIfNoEntry: false })?.isDirectory()) {
    log('error', 'taskCwd 或 STAFF_AGENT_TASK_CWD 必须是已存在的绝对目录，拒绝执行群任务');
    throw new Error('群任务工作区配置无效');
  }
  return path;
}

/**
 * 确保任务工作目录存在。
 *
 * 配置里的 cwd 常是登录时随手填的路径，目录不存在时 spawn 会直接报 ENOENT（且曾以未捕获事件打挂网关）。
 * 缺失时按 mkdir -p 语义补齐，创建失败则交给 planSpawn 给出可读错误。
 */
function ensureCwd(dir: string): string {
  if (existsSync(dir)) return dir;
  try {
    mkdirSync(dir, { recursive: true });
    log('warn', '任务工作目录不存在，已自动创建', { cwd: dir });
  } catch (error) {
    log('warn', '任务工作目录创建失败', { cwd: dir, error: errorText(error) });
  }
  return dir;
}
