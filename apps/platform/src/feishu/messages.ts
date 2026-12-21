import type * as Lark from '@larksuiteoapi/node-sdk';
import type { IncomingMessage } from './client.js';

type Received = Parameters<NonNullable<Lark.EventHandles['im.message.receive_v1']>>[0];
type MessageList = Lark.Client['im']['v1']['message']['list'];
type HistoryItem = NonNullable<NonNullable<Awaited<ReturnType<MessageList>>['data']>['items']>[number];

/** 飞书事件和历史接口的 sender、mentions、body 结构不同，共用同一份归一化逻辑。 */
export function normalizeMessage(data: Received, bot: string | null): IncomingMessage | null {
  const { sender, message } = data;
  const senderOpenId = sender?.sender_id?.open_id;
  if (sender?.sender_type !== 'user' || !senderOpenId || !message?.message_id || !message.chat_id ||
      message.message_type === 'system') return null;

  const mentions = (message.mentions ?? []).map(m => m.id?.open_id).filter((id): id is string => !!id);
  const createdAt = Number(message.create_time);
  if (!Number.isSafeInteger(createdAt) || createdAt <= 0) return null;

  const { text, imageKeys } = extractContent(message.message_type, message.content);
  return {
    messageId: message.message_id,
    chatId: message.chat_id,
    chatType: message.chat_type,
    parentId: message.parent_id || null,
    rootId: message.root_id || null,
    threadId: message.thread_id || null,
    createdAt,
    updatedAt: Number(message.update_time) || createdAt,
    messageType: message.message_type,
    text,
    ...(imageKeys.length && { imageKeys }),
    senderOpenId,
    mentionedBot: !!bot && mentions.includes(bot),
    mentionedOpenIds: mentions.filter(id => id !== bot),
  };
}

// 只识别飞书消息内的图片引用，不接受任意 URL、文件或卡片中的链接。
export const validImageKey = (key: unknown): key is string =>
  typeof key === 'string' && /^img_[A-Za-z0-9_-]{1,240}$/.test(key);

function extractContent(type: string, content: string): { text: string; imageKeys: string[] } {
  const empty = { text: '', imageKeys: [] as string[] };
  if (type !== 'text' && type !== 'post' && type !== 'image') return empty;
  try {
    const body = JSON.parse(content);
    if (type === 'text') return { ...empty, text: typeof body?.text === 'string' ? body.text.trim() : '' };
    if (type === 'image') return validImageKey(body?.image_key) ? { text: '', imageKeys: [body.image_key] } : empty;
    const post = body?.content ? body : body?.zh_cn ?? body?.en_us;
    const rows = post?.content;
    if (!Array.isArray(rows)) return empty;
    const imageKeys: string[] = [];
    const text = rows.map(row => Array.isArray(row) ?
      row.map(el => {
        if (el?.tag === 'img' && validImageKey(el.image_key)) imageKeys.push(el.image_key);
        return typeof el?.text === 'string' ? el.text : '';
      }).join('') : '');
    if (typeof post.title === 'string' && post.title) text.unshift(post.title);
    return { text: text.join('\n').trim(), imageKeys };
  } catch {
    return empty;
  }
}

export function fromHistory(item: HistoryItem, bot: string): IncomingMessage | null {
  const sender = item.sender;
  if (item.msg_type === 'system') return null;
  if (!sender?.sender_type) throw new Error('群消息发送人类型缺失');
  if (sender.sender_type !== 'user') return null;
  if (sender.id_type !== 'open_id') throw new Error('历史消息缺少发送人 open_id');
  const message = normalizeMessage({
    sender: { sender_id: { open_id: sender.id }, sender_type: sender.sender_type },
    message: {
      chat_id: item.chat_id ?? '', chat_type: 'group', message_id: item.message_id ?? '',
      thread_id: item.thread_id, parent_id: item.parent_id, root_id: item.root_id,
      create_time: item.create_time ?? '', update_time: item.update_time,
      content: item.body?.content ?? '', message_type: item.msg_type ?? 'unknown',
      mentions: item.mentions?.filter(m => m.id_type === 'open_id')
        .map(m => ({ key: m.key, name: m.name, id: { open_id: m.id } })),
    },
  }, bot);
  if (!message) throw new Error('群历史消息字段缺失');
  message.revoked = !!item.deleted;
  message.edited = !!item.updated;
  return message;
}

/** 按页补拉。chat 只返回话题根消息，thread 不支持时间条件，需倒序读取并在本地截断。 */
export async function* listHistory(
  list: MessageList, bot: string, chatId: string, fromMs: number, untilMs: number, knownThreads: string[],
): AsyncGenerator<IncomingMessage> {
  const threads = new Set(knownThreads);
  async function* pages(threadId?: string) {
    let token: string | undefined;
    const seen = new Set<string>();
    do {
      const response = await list({ params: {
        container_id_type: threadId ? 'thread' : 'chat',
        container_id: threadId ?? chatId,
        sort_type: 'ByCreateTimeDesc',
        page_size: 50,
        page_token: token,
        ...(!threadId && { start_time: String(Math.floor(fromMs / 1000)), end_time: String(Math.floor(untilMs / 1000) + 1) }),
      } });
      if (response.code || !response.data) throw new Error('飞书历史消息不可用');
      for (const item of response.data.items ?? []) {
        if (item.chat_id !== chatId) throw new Error('历史消息群标识不符');
        const time = Number(item.create_time);
        if (!Number.isSafeInteger(time) || time <= 0) throw new Error('历史消息时间无效');
        if (time < fromMs) return;
        if (time > untilMs) continue;
        // 根消息可能来自机器人，仍需计入该话题内的用户回复。
        if (!threadId && item.thread_id) threads.add(item.thread_id);
        const message = fromHistory(item, bot);
        if (message) yield message;
      }
      if (!response.data.has_more) break;
      token = response.data.page_token;
      if (!token || seen.has(token)) throw new Error('飞书历史分页中断');
      seen.add(token);
    } while (token);
  }
  yield* pages();
  for (const id of threads) yield* pages(id);
}
