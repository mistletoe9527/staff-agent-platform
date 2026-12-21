import { CompactEncrypt, compactDecrypt, importPKCS8, importSPKI } from 'jose';
import { TASK_IMAGE_MAX_BYTES, taskImageFormat, type TaskImageRequest } from './tasks.js';

const algorithm = 'RSA-OAEP-256';
const encryption = 'A256GCM';

// JWE 保护图片本身。公钥由管理员按设备预置，不能通过请求参数替换收件人。
function binding(taskId: string, req: TaskImageRequest) {
  return JSON.stringify([taskId, req.runId, req.version, req.messageId, req.index, req.nonce]);
}

export async function sealTaskImage(taskId: string, req: TaskImageRequest, bytes: Uint8Array, publicKey: string) {
  if (!taskImageFormat(bytes)) throw new Error('无效的图片内容');
  return new CompactEncrypt(bytes)
    .setProtectedHeader({ alg: algorithm, enc: encryption, kid: binding(taskId, req) })
    .encrypt(await importSPKI(publicKey, algorithm));
}

export async function openTaskImage(taskId: string, req: TaskImageRequest, envelope: string, privateKey: string) {
  if (envelope.length > Math.ceil(TASK_IMAGE_MAX_BYTES * 4 / 3) + 4096) throw new Error('图片响应过大');
  const { plaintext, protectedHeader } = await compactDecrypt(envelope, await importPKCS8(privateKey, algorithm), {
    keyManagementAlgorithms: [algorithm], contentEncryptionAlgorithms: [encryption],
  });
  if (protectedHeader.kid !== binding(taskId, req) || !taskImageFormat(plaintext)) throw new Error('图片核验不通过');
  return plaintext;
}
