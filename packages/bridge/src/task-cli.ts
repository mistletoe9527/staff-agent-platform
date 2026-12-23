import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import type { Command } from 'commander';
import { TaskActionSchema, TaskAssignmentSchema } from '@staff-agent/shared';
import { z } from 'zod';
import { PlatformApi } from './api.js';
import { readConfig } from './config.js';
import { sendTaskAction, taskError } from './task-channel.js';
import { WakeOutbox } from './task-wakes.js';

interface Options {
  messageId?: string;
  index?: number;
  text?: string;
  textFile?: string;
  requestId?: string;
  waitId?: string;
  confirmation?: boolean;
  keyword?: string;
  senderId?: string;
  before?: number;
  after?: number;
  limit?: number;
}

async function execute(action: string, explicitTask: string | undefined, options: Options) {
  const taskId = explicitTask ?? process.env.SA_TASK_ID;
  const invalid = (error: string) => ({ ok: false, code: 'INVALID_INPUT', error });
  if (!taskId || (process.env.SA_TASK_ID && taskId !== process.env.SA_TASK_ID)) {
    return invalid('任务 ID 缺失或与本轮不匹配');
  }

  if (action === 'wake' || action === 'waiting') {
    if (process.env.SA_TASK_TRIGGER === 'followup') return invalid('消息分类期间不能操作外部等待');
    TaskAssignmentSchema.shape.id.parse(taskId);
    const config = readConfig();
    if (!config) return invalid('请先运行 sa login');
    const api = new PlatformApi(config.platformUrl, config.deviceToken);
    if (action === 'waiting') return api.taskAction(taskId, TaskActionSchema.parse({ action, waitId: options.waitId }));
    return new WakeOutbox(api, config).submit(taskId, options.waitId!, options.requestId!);
  }
  const path = process.env.SA_TASK_SOCKET;
  if (!path) return invalid('仅支持在当前任务的运行环境中调用');
  const { textFile, ...fields } = options;
  if (textFile !== undefined) {
    if (fields.text !== undefined) return invalid('--text 和 --text-file 不能同时使用');
    fields.text = readFileSync(textFile === '-' ? 0 : textFile, 'utf8');
  }
  if (!['context', 'messages', 'search', 'image'].includes(action)) fields.requestId ??= randomUUID();
  return sendTaskAction(path, { taskId, action, ...fields });
}

export function registerTaskCommands(program: Command): void {
  const task = program.command('task').description('访问当前群任务，同一运行环境可省略任务 ID');
  task.configureOutput({
    writeErr(message) {
      process.stdout.write(JSON.stringify({ ok: false, code: 'INVALID_INPUT', error: message.trim() }) + '\n');
    },
  });
  const descriptions = {
    image: '取当前任务关联图片到本轮私有目录，图片序号从 1 开始',
    context: '读取任务、问题和答复', messages: '按群内序号分页检索', search: '按关键词搜索上下文',
    ignore: '静默忽略无关消息，继续原等待', busy: '提醒先完成当前任务',
    cancel: '发起人要求取消当前任务', accept: '把一条后续消息作为普通问题的答复',
    ask: '在原会话提问并暂停', progress: '向原会话反馈进度', suspend: '等待外部执行并释放当前运行',
    waiting: '检查指定外部等待轮次是否仍有效', expire: '报告澄清窗口已过且已核验实际影响',
    wake: '由本地适配器唤醒指定等待轮次', complete: '报告任务成功', reject: '拒绝不属于职责的请求',
    fail: '报告失败及实际影响', cancelled: '确认业务操作已取消',
  };

  for (const [action, description] of Object.entries(descriptions)) {
    const external = action === 'wake' || action === 'waiting';
    const command = task.command(action + (external ? ' <taskId>' : ' [taskId]')).description(description);
    if (action === 'image') {
      command.requiredOption('--message-id <id>', '任务原文、关联图片或有效答复的消息 ID')
        .option('--index <n>', '消息内的图片序号，默认 1', Number);
    } else if (action === 'messages' || action === 'search') {
      command.option('--before <seq>', '早于指定序号', Number)
        .option('--after <seq>', '晚于指定序号', Number)
        .option('--limit <n>', '返回条数，1 到 100', Number)
        .option('--sender-id <id>', '发言人 open_id');
      if (action === 'search') command.requiredOption('--keyword <text>', '关键词');
    } else if (action !== 'context') {
      if (action === 'wake') command.requiredOption('--request-id <id>', '同一事件重试必须复用该 ID');
      else if (!external) command.option('--request-id <id>', '幂等请求 ID，默认自动生成');
      if (action === 'suspend' || external) command.requiredOption('--wait-id <id>', '本轮唯一等待标识');
      else if (action === 'accept') command.requiredOption('--message-id <id>', '当前候选消息的 ID');
      else if (!['ignore', 'busy', 'cancel'].includes(action)) {
        command.option('--text <text>', '用户可见文本').option('--text-file <path>', 'UTF-8 文件，用 - 从 stdin 读取');
      }
      if (action === 'ask') command.option('--confirmation', '要求明确确认');
    }
    command.action(async (taskId: string | undefined, options: Options) => {
      const result = await execute(action, taskId, options).catch(error =>
        error instanceof z.ZodError ? { ok: false, code: 'INVALID_INPUT', error: '任务或事件标识格式错误' } : taskError(error));
      process.stdout.write(JSON.stringify(result) + '\n');
      if (!result.ok) process.exitCode = 1;
    });
  }
}
