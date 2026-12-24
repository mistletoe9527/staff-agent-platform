import { setTimeout as delay } from 'node:timers/promises';
import * as Lark from '@larksuiteoapi/node-sdk';
import { fromHistory, listHistory, normalizeMessage, validImageKey } from './messages.js';
import { readImageStream } from './images.js';
import type { Config } from '../config.js';
import type { Logger } from '../util/logger.js';

/** 飞书文本消息单条最大字符数，超出拆条发送。 */
const MAX_TEXT_CHARS = 4_000;

/** 从飞书事件里抽取出的最小消息视图。 */
export interface IncomingMessage {
  messageId: string;
  chatId: string;
  chatType: string;
  threadId: string | null;
  parentId?: string | null;
  rootId?: string | null;
  createdAt?: number;
  updatedAt?: number;
  revoked?: boolean;
  edited?: boolean;
  messageType: string;
  /** 只在飞书收件及下载时使用。群缓存只记录数量和摘要。 */
  imageKeys?: string[];
  text: string;
  senderOpenId: string;
  /** 被 @ 的人的 open_id 列表（不含机器人自己） */
  mentionedOpenIds: string[];
  /** 是否 @ 了机器人 */
  mentionedBot: boolean;
}

/** 飞书通讯录里的身份信息。 */
export interface FeishuProfile {
  /** 姓名（可能为空串） */
  name: string | null;
  /** 头像 URL，优先 240px */
  avatarUrl: string | null;
  /** 企业邮箱或个人邮箱（飞书返回时可用） */
  email: string | null;
}

/** 飞书接口报错的归一化结果：带上原始 code/msg 与可执行的排查建议。 */
export interface FeishuApiError {
  /** 飞书业务错误码（拿不到时为 null） */
  code: number | null;
  /** 飞书原始错误信息 */
  msg: string;
  /** 面向管理员的中文排查建议（含申请权限链接） */
  hint: string;
}

/** 查身份的结果：失败时 profile 为 null，error 说明原因，后台可直接展示。 */
export interface ProfileLookup {
  profile: FeishuProfile | null;
  error: FeishuApiError | null;
}

/**
 * 通讯录接口用 tenant_access_token（应用身份）调用，需要的是 `contact:contact.base:readonly`。
 * 注意与 `contact:user.base:readonly` 区分：后者是「用户身份」权限，配了也拿不到应用身份调用。
 */
const CONTACT_APP_SCOPE = 'contact:contact.base:readonly';

/** 把飞书错误码翻译成管理员能直接照做的处理建议。 */
function describeFeishuError(
  code: number | null,
  msg: string,
  config: Pick<Config, 'FEISHU_APP_ID' | 'FEISHU_OPEN_BASE'>,
): FeishuApiError {
  const applyUrl = `${config.FEISHU_OPEN_BASE}/app/${config.FEISHU_APP_ID ?? ''}/auth?q=${CONTACT_APP_SCOPE}&op_from=openapi&token_type=tenant`;
  if (code === 99991672 || (code === null && /scope|权限/i.test(msg))) {
    return {
      code,
      msg,
      hint: `应用缺少通讯录权限：开放平台「权限管理」添加 ${CONTACT_APP_SCOPE}（应用身份；不是 contact:user.base:readonly），然后创建版本发布并由企业管理员审核通过。申请链接：${applyUrl}`,
    };
  }
  if (code === 41050 || code === 41054) {
    return {
      code,
      msg,
      hint: `权限已具备，但该员工不在应用的通讯录权限范围（数据权限）内：开放平台「权限管理 → 数据权限」把可见范围设为全员或包含该员工，再发布版本。`,
    };
  }
  if (code === 99991663 || code === 99991661) {
    return {
      code,
      msg,
      hint: 'tenant_access_token 无效：检查 FEISHU_APP_ID / FEISHU_APP_SECRET 与 FEISHU_OPEN_BASE（国内 open.feishu.cn / 国际 open.larksuite.com）是否匹配，改完重启服务。',
    };
  }
  return {
    code,
    msg,
    hint: `查询通讯录失败（飞书返回 ${code ?? '未知错误'}）：检查 ${CONTACT_APP_SCOPE} 是否已开通并发布版本、通讯录可见范围是否包含该员工。`,
  };
}

/** 飞书能力端口：平台其余部分只依赖这个接口，便于关闭飞书时降级。 */
export interface FeishuPort {
  onMessage(handler: (message: IncomingMessage) => void): void;
  onRecall?(handler: (chatId: string, messageId: string) => void): void;
  onConnectionChange?(handler: (connected: boolean) => void): void;
  history?(chatId: string, since: number, until: number, threads: string[]): AsyncIterable<IncomingMessage>;
  /** 只有明确撤回或删除时返回 null。网络和鉴权错误由调用方按暂不可核验处理。 */
  getHistoryMessage?(chatId: string, messageId: string): Promise<IncomingMessage | null>;
  getMessageImage?(messageId: string, key: string): Promise<Buffer>;
  start(): Promise<void>;
  stop(): void;
  connectionState(): string;
  getBotOpenId(): Promise<string | null>;
  sendText(chatId: string, text: string): Promise<void>;
  replyText(messageId: string, text: string): Promise<void>;
  replyTracked(messageId: string, text: string, uuid: string): Promise<string>;
  sendTracked?(chatId: string, text: string, uuid: string): Promise<string>;
  /** 查飞书用户的姓名与头像；缺权限时 profile 为 null 且带上 error，由调用方降级 */
  getProfile(openId: string): Promise<ProfileLookup>;
}

/** 只有确认原消息被撤回或删除时，才允许调用方改发脱敏群摘要。 */
export class ReplyUnavailableError extends Error {}

// SDK 错误日志可能含请求正文。仅记录业务层挑选的安全字段。
const sdkLogger: Lark.Logger = { error() {}, warn() {}, info() {}, debug() {}, trace() {} };
export class FeishuClient implements FeishuPort {
  private readonly client: Lark.Client;
  private ws: Lark.WSClient | null = null;
  private botOpenId: string | null = null;
  private recallHandler?: (chatId: string, messageId: string) => void;
  private connectionHandler?: (connected: boolean) => void;
  private messageHandler: ((message: IncomingMessage) => void) | null = null;

  constructor(
    private readonly config: Config,
    private readonly logger: Logger,
  ) {
    this.client = new Lark.Client({
      appId: config.FEISHU_APP_ID as string,
      appSecret: config.FEISHU_APP_SECRET as string,
      logger: sdkLogger,
    });
  }

  /** 注册消息处理函数（同步返回，实际处理由调用方自行异步化）。 */
  onMessage(handler: (message: IncomingMessage) => void): void {
    this.messageHandler = handler;
  }

  onRecall(handler: (chatId: string, messageId: string) => void): void {
    this.recallHandler = handler;
  }

  onConnectionChange(handler: (connected: boolean) => void): void {
    this.connectionHandler = handler;
  }

  async *history(chatId: string, since: number, until: number, threads: string[]): AsyncGenerator<IncomingMessage> {
    const bot = await this.getBotOpenId();
    if (!bot) throw new Error('暂时无法确定机器人身份');
    // 补拉共用应用额度，按页串行并留出请求余量。
    yield* listHistory(async query => {
      await delay(75);
      return this.client.im.v1.message.list(query);
    }, bot, chatId, since, until, threads);
  }

  async getHistoryMessage(chatId: string, messageId: string): Promise<IncomingMessage | null> {
    const bot = await this.getBotOpenId();
    if (!bot) throw new Error('暂时无法确定机器人身份');
    await delay(75);
    const response = await this.client.im.v1.message.get({
      params: { user_id_type: 'open_id' }, path: { message_id: messageId },
    }).catch((error: unknown) => {
      const code = (error as { response?: { data?: { code?: number } } })?.response?.data?.code;
      if (code === 230011 || code === 230110) return null;
      throw error;
    });
    if (response === null || response.code === 230011 || response.code === 230110) return null;
    const item = response.data?.items?.find(row => row.message_id === messageId);
    if (response.code || !item || item.chat_id !== chatId) throw new Error('无法核验指定群消息');
    if (item.deleted) return null;
    const message = fromHistory(item, bot);
    if (!message || (!message.edited && !message.text && !message.imageKeys?.length)) throw new Error('无法核验群消息内容');
    return message;
  }

  async getMessageImage(messageId: string, key: string): Promise<Buffer> {
    if (!validImageKey(key) || !/^[a-zA-Z0-9_-]{1,128}$/.test(messageId)) throw new Error('图片标识无效');
    const resource = await this.client.im.v1.messageResource.get({
      params: { type: 'image' }, path: { message_id: messageId, file_key: key },
    });
    return readImageStream(resource.getReadableStream(), resource.headers?.['content-length']);
  }

  /** 建立飞书长连接。不依赖公网回调地址，容器在内网即可。 */
  async start(): Promise<void> {
    const dispatcher = new Lark.EventDispatcher({
      verificationToken: process.env.FEISHU_VERIFICATION_TOKEN,
      encryptKey: process.env.FEISHU_ENCRYPT_KEY,
      logger: sdkLogger,
    }).register({
      'im.message.receive_v1': data => {
        const message = normalizeMessage(data, this.botOpenId);
        if (!message) return;
        this.logger.info({ messageId: message.messageId, chatType: message.chatType,
          messageType: message.messageType, mentionedBot: message.mentionedBot }, '收到飞书消息');
        this.messageHandler?.(message);
      },
      'im.message.recalled_v1': data => {
        if (data.chat_id && data.message_id) this.recallHandler?.(data.chat_id, data.message_id);
      },
    });
    this.ws = new Lark.WSClient({
      appId: this.config.FEISHU_APP_ID as string,
      appSecret: this.config.FEISHU_APP_SECRET as string,
      logger: sdkLogger,
      onReady: () => this.connectionHandler?.(true),
      onReconnecting: () => this.connectionHandler?.(false),
      onReconnected: () => this.connectionHandler?.(true),
      onError: () => this.connectionHandler?.(false),
    });
    await this.ws.start({ eventDispatcher: dispatcher });
    this.logger.info({}, '飞书长连接已建立');
  }

  /** 关闭长连接。 */
  stop(): void {
    this.ws?.close({ force: true });
    this.ws = null;
  }

  /** 当前长连接状态，供健康检查使用。 */
  connectionState(): string {
    return this.ws?.getConnectionStatus().state ?? 'stopped';
  }

  /** 获取机器人自身 open_id，用于判断消息是否 @ 了机器人。 */
  async getBotOpenId(): Promise<string | null> {
    if (this.botOpenId) return this.botOpenId;
    const response = (await this.client.request({
      method: 'GET',
      url: '/open-apis/bot/v3/info',
    })) as { bot?: { open_id?: string } };
    this.botOpenId = response.bot?.open_id ?? null;
    return this.botOpenId;
  }

  async sendText(chatId: string, text: string): Promise<void> {
    for (const chunk of splitText(text)) await this.sendMessage(chunk, { chatId });
  }

  async replyText(messageId: string, text: string): Promise<void> {
    for (const chunk of splitText(text)) await this.sendMessage(chunk, { messageId });
  }

  // 通用 outbox 一条记录对应一次外部写操作，重试复用稳定 uuid。
  replyTracked(messageId: string, text: string, uuid: string): Promise<string> {
    return this.sendMessage(text, { messageId }, uuid);
  }

  sendTracked(chatId: string, text: string, uuid: string): Promise<string> {
    return this.sendMessage(text, { chatId }, uuid);
  }

  private async sendMessage(text: string, target: { messageId: string } | { chatId: string }, uuid?: string): Promise<string> {
    const data = { msg_type: 'text', content: JSON.stringify({ text }), uuid };
    let code: number | undefined;
    try {
      const response = 'messageId' in target
        ? await this.client.im.v1.message.reply({ path: { message_id: target.messageId }, data })
        : await this.client.im.v1.message.create({
            params: { receive_id_type: 'chat_id' }, data: { receive_id: target.chatId, ...data },
          });
      if (!response.code && response.data?.message_id) return response.data.message_id;
      code = response.code;
    } catch (error) {
      code = (error as { response?: { data?: { code?: number } } }).response?.data?.code;
    }
    if ('messageId' in target && (code === 230011 || code === 230110)) throw new ReplyUnavailableError('原消息已撤回或删除');
    throw new Error('飞书未确认消息已发送，错误码 ' + (code ?? 'unknown'));
  }

  /**
   * 查询飞书用户姓名与头像。需要 contact:contact.base:readonly（应用身份）；
   * 失败时 profile 为 null，同时把飞书的 code/msg 与处理建议一并返回，
   * 由调用方降级为 open_id 后缀 + 首字母占位头像。
   */
  async getProfile(openId: string): Promise<ProfileLookup> {
    try {
      const response = (await this.client.contact.v3.user.get({
        path: { user_id: openId },
        params: { user_id_type: 'open_id' },
      })) as {
        data?: {
          user?: {
            name?: string;
            email?: string;
            enterprise_email?: string;
            avatar?: { avatar_240?: string; avatar_72?: string; avatar_origin?: string } | null;
          };
        };
      };
      const user = response.data?.user;
      const name = user?.name?.trim() || null;
      const avatarUrl = user?.avatar?.avatar_240 ?? user?.avatar?.avatar_72 ?? user?.avatar?.avatar_origin ?? null;
      const rawEmail = user?.enterprise_email?.trim() || user?.email?.trim() || null;
      const email = rawEmail && rawEmail.includes('@') ? rawEmail.toLowerCase() : null;
      if (!name && !avatarUrl && !email) return { profile: null, error: null };
      return { profile: { name, avatarUrl, email }, error: null };
    } catch (error) {
      // SDK 抛的是 axios 错误：业务码在 response.data.code/msg 里
      const data = (error as { response?: { data?: { code?: number; msg?: string } } })?.response?.data;
      const code = typeof data?.code === 'number' ? data.code : null;
      const msg = data?.msg ?? (error instanceof Error ? error.message : String(error));
      const apiError = describeFeishuError(code, msg, this.config);
      // 把真实原因打进日志：只留一句「降级」会让权限问题永远查不出来
      this.logger.warn(
        { openId, feishuCode: apiError.code, feishuMsg: msg.slice(0, 300), hint: apiError.hint },
        '查询飞书用户身份失败，降级为默认名/无头像',
      );
      return { profile: null, error: apiError };
    }
  }
}

/** 按最大长度切分文本，保留完整换行边界。 */
function splitText(text: string): string[] {
  if (text.length <= MAX_TEXT_CHARS) return [text];
  const chunks: string[] = [];
  let rest = text;
  while (rest.length > MAX_TEXT_CHARS) {
    const slice = rest.slice(0, MAX_TEXT_CHARS);
    const breakAt = Math.max(slice.lastIndexOf('\n'), slice.lastIndexOf('。'));
    const cut = breakAt > MAX_TEXT_CHARS * 0.6 ? breakAt + 1 : MAX_TEXT_CHARS;
    chunks.push(rest.slice(0, cut));
    rest = rest.slice(cut);
  }
  if (rest.length > 0) chunks.push(rest);
  return chunks;
}

/**
 * 关闭飞书时的空实现。
 * 平台仍可启动、管理后台仍可用，只是不接收飞书消息。
 */
export class NoopFeishuClient implements FeishuPort {
  constructor(private readonly logger: Logger) {}

  onMessage(): void {}

  async start(): Promise<void> {
    this.logger.warn({}, '飞书已关闭（FEISHU_ENABLED=false），不会接收消息');
  }

  stop(): void {}

  connectionState(): string {
    return 'disabled';
  }

  async getBotOpenId(): Promise<string | null> {
    return null;
  }

  async sendText(): Promise<void> {}

  async replyText(): Promise<void> {}

  async replyTracked(): Promise<string> {
    throw new Error('飞书未启用');
  }

  async getProfile(): Promise<ProfileLookup> {
    return { profile: null, error: null };
  }
}
