/**
 * weixin.js — 微信 iLink (ClawBot) 协议完整实现
 *
 * 涵盖: 扫码登录, 长轮询收消息, 发消息(文本/图片/文件),
 *       CDN 媒体下载(AES-128-ECB 解密), CDN 媒体上传(加密)
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// --------------------------------------------------------------------------
// 常量
// --------------------------------------------------------------------------

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.join(__dirname, '.data');
const TMP_DIR = path.join(DATA_DIR, 'tmp');
fs.mkdirSync(TMP_DIR, { recursive: true });

const ILINK_APP_ID = 'bot';
const CLIENT_VERSION = 0x010000; // 1.0.0
export const DEFAULT_BASE_URL = 'https://ilinkai.weixin.qq.com';

// 消息类型常量
export const MESSAGE_TYPE = {
  TEXT: 1, IMAGE: 2, VOICE: 3, FILE: 4, VIDEO: 5,
};

// --------------------------------------------------------------------------
// 工具函数
// --------------------------------------------------------------------------

function randomUin() {
  const n = crypto.randomBytes(4).readUInt32BE(0);
  return Buffer.from(String(n), 'utf-8').toString('base64');
}

function buildHeaders(token) {
  const h = {
    'Content-Type': 'application/json',
    'AuthorizationType': 'ilink_bot_token',
    'X-WECHAT-UIN': randomUin(),
    'iLink-App-Id': ILINK_APP_ID,
    'iLink-App-ClientVersion': String(CLIENT_VERSION),
  };
  if (token) h['Authorization'] = `Bearer ${token}`;
  return h;
}

function buildBaseInfo() {
  return { channel_version: '1.0.0', bot_agent: 'WeixinClaudeBridge/1.0.0' };
}

async function apiPost(url, body, token) {
  const resp = await fetch(url, {
    method: 'POST',
    headers: buildHeaders(token),
    body: JSON.stringify(body),
  });
  if (!resp.ok) {
    const text = await resp.text().catch(() => '');
    throw new Error(`${url}: ${resp.status} ${text.slice(0, 300)}`);
  }
  return resp.json();
}

export function tempPath(ext) {
  return path.join(TMP_DIR, `${crypto.randomUUID()}${ext}`);
}

// --------------------------------------------------------------------------
// 持久化
// --------------------------------------------------------------------------

function readJSON(name) {
  try {
    return JSON.parse(fs.readFileSync(path.join(DATA_DIR, name), 'utf-8'));
  } catch { return null; }
}
function writeJSON(name, data) {
  fs.writeFileSync(path.join(DATA_DIR, name), JSON.stringify(data, null, 2), 'utf-8');
}

// --------------------------------------------------------------------------
// AES-128-ECB 加解密
// --------------------------------------------------------------------------

// key 可以是 Buffer(16) 或 hex/base64 字符串
function resolveKey(key) {
  if (Buffer.isBuffer(key)) return key;
  if (key.length === 32) return Buffer.from(key, 'hex');    // 32 hex chars = 16 bytes
  if (key.length === 24) return Buffer.from(key, 'base64'); // 24 base64 chars = 16 bytes
  return Buffer.from(key, 'utf-8').slice(0, 16);
}

export function aesEncrypt(plaintext, key) {
  const k = resolveKey(key);
  const cipher = crypto.createCipheriv('aes-128-ecb', k, null);
  return Buffer.concat([cipher.update(plaintext), cipher.final()]);
}

export function aesDecrypt(ciphertext, key) {
  const k = resolveKey(key);
  const decipher = crypto.createDecipheriv('aes-128-ecb', k, null);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
}

function md5(buf) {
  return crypto.createHash('md5').update(buf).digest('hex');
}

// --------------------------------------------------------------------------
// CDN 媒体下载
// --------------------------------------------------------------------------

/** 从 CDN 下载并 AES 解密，返回明文 Buffer */
export async function downloadAndDecryptMedia(media, key) {
  if (!media?.full_url) throw new Error('CDN media missing full_url');

  const resp = await fetch(media.full_url);
  if (!resp.ok) throw new Error(`CDN download failed: ${resp.status}`);

  const encrypted = Buffer.from(await resp.arrayBuffer());
  return aesDecrypt(encrypted, key);
}

/** 从 ImageItem 提取 key 并下载解密图片 */
export async function downloadImage(imageItem) {
  if (!imageItem?.media) throw new Error('image item missing media');

  // aeskey 优先 (hex), 其次 media.aes_key (base64)
  const key = imageItem.aeskey || imageItem.media.aes_key;
  if (!key) throw new Error('image item missing aes key');

  return downloadAndDecryptMedia(imageItem.media, key);
}

/** 从 VoiceItem 提取 key 并下载解密语音 */
export async function downloadVoice(voiceItem) {
  if (!voiceItem?.media) throw new Error('voice item missing media');
  if (!voiceItem.media.aes_key) throw new Error('voice item missing aes key');
  return downloadAndDecryptMedia(voiceItem.media, voiceItem.media.aes_key);
}

/** 从 FileItem 提取 key 并下载解密文件 */
export async function downloadFile(fileItem) {
  if (!fileItem?.media) throw new Error('file item missing media');
  if (!fileItem.media.aes_key) throw new Error('file item missing aes key');
  return downloadAndDecryptMedia(fileItem.media, fileItem.media.aes_key);
}

// --------------------------------------------------------------------------
// CDN 媒体上传（供 Claude 发图片/文件到微信）
// --------------------------------------------------------------------------

/** 生成随机 AES-128 密钥 (Buffer) */
export function generateAesKey() {
  return crypto.randomBytes(16);
}

/**
 * 完整上传流程:
 *   1. 读取文件 -> 计算明文大小/MD5
 *   2. AES-128-ECB 加密 -> 计算密文大小
 *   3. getUploadUrl -> 获取上传 URL + upload_param
 *   4. PUT 密文到 CDN
 *   5. 返回用于构造 MessageItem 的 CDN 引用信息
 */
export async function uploadMedia(token, {
  filePath,        // 本地文件路径
  mediaType,       // 1=IMAGE, 2=VIDEO, 3=FILE
  toUserId,        // 目标用户
  fileName,        // 文件名（FILE 时需要）
}) {
  const plaintext = fs.readFileSync(filePath);
  const rawsize = plaintext.length;
  const rawfilemd5 = md5(plaintext);
  const aeskey = generateAesKey();
  const encrypted = aesEncrypt(plaintext, aeskey);
  const filesize = encrypted.length;
  const aeskeyB64 = aeskey.toString('base64');
  const aeskeyHex = aeskey.toString('hex');

  // 缩略图（仅图片/视频需要，暂时不做）
  const noNeedThumb = mediaType !== 1;

  // 获取上传 URL
  const uploadResp = await apiPost(
    `${DEFAULT_BASE_URL}/ilink/bot/getuploadurl`,
    {
      media_type: mediaType,
      to_user_id: toUserId,
      rawsize,
      rawfilemd5,
      filesize,
      aeskey: aeskeyB64,
      no_need_thumb: noNeedThumb,
      base_info: buildBaseInfo(),
    },
    token,
  );

  if (!uploadResp.upload_full_url || !uploadResp.upload_param) {
    throw new Error(`getUploadUrl response missing fields: ${JSON.stringify(uploadResp)}`);
  }

  // PUT 密文到 CDN
  const uploadUrl = new URL(uploadResp.upload_full_url);
  uploadUrl.searchParams.set('upload_param', uploadResp.upload_param);

  const putResp = await fetch(uploadUrl.toString(), {
    method: 'PUT',
    headers: { 'Content-Type': 'application/octet-stream' },
    body: encrypted,
  });
  if (!putResp.ok) {
    throw new Error(`CDN upload failed: ${putResp.status}`);
  }

  return {
    aeskey: aeskeyHex,
    aeskeyB64,
    encryptQueryParam: uploadResp.upload_param,
    fileSize: rawsize,
    fileSizeCiphertext: filesize,
    fileName,
  };
}

// --------------------------------------------------------------------------
// 扫码登录
// --------------------------------------------------------------------------

export async function qrLogin({ botType = '3', onQR } = {}) {
  // 请求二维码
  const qrData = await apiPost(
    `${DEFAULT_BASE_URL}/ilink/bot/get_bot_qrcode?bot_type=${botType}`,
    { local_token_list: [] },
  );

  const qrcodeUrl = qrData.qrcode_img_content;
  if (onQR) onQR(qrcodeUrl);

  // 长轮询扫码状态（最长 8 分钟）
  const deadline = Date.now() + 480_000;
  let currentBase = DEFAULT_BASE_URL;

  while (Date.now() < deadline) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 40_000);
    try {
      const resp = await fetch(
        `${currentBase}/ilink/bot/get_qrcode_status?qrcode=${encodeURIComponent(qrData.qrcode)}`,
        { signal: ctrl.signal },
      );
      clearTimeout(timer);
      const status = await resp.json();

      switch (status.status) {
        case 'confirmed':
          return {
            token: status.bot_token,
            accountId: status.ilink_bot_id,
            baseUrl: status.baseurl || DEFAULT_BASE_URL,
            userId: status.ilink_user_id,
          };
        case 'expired':
          throw new Error('二维码已过期，请重新运行');
        case 'binded_redirect':
          return { alreadyConnected: true };
        case 'scaned_but_redirect':
          if (status.redirect_host) currentBase = `https://${status.redirect_host}`;
          break;
        case 'scaned':
          break; // 等待确认
        // 'wait': 继续轮询
      }
    } catch (err) {
      clearTimeout(timer);
      if (err.name === 'AbortError') continue; // 超时正常
      // 网络错误也继续
    }
  }
  throw new Error('登录超时（8 分钟），请重试');
}

// --------------------------------------------------------------------------
// 消息 API
// --------------------------------------------------------------------------

/** 长轮询收消息 */
export async function getUpdates(token, getUpdatesBuf, { signal } = {}) {
  return apiPost(
    `${DEFAULT_BASE_URL}/ilink/bot/getupdates`,
    { get_updates_buf: getUpdatesBuf || '', base_info: buildBaseInfo() },
    token,
  );
}

/** 发送文本消息 */
export async function sendText(token, { toUserId, contextToken, text }) {
  return apiPost(
    `${DEFAULT_BASE_URL}/ilink/bot/sendmessage`,
    {
      msg: {
        from_user_id: '',
        to_user_id: toUserId,
        client_id: crypto.randomUUID(),
        context_token: contextToken,
        message_type: 2,
        message_state: 2,
        item_list: text ? [{ type: 1, text_item: { text } }] : [],
      },
      base_info: buildBaseInfo(),
    },
    token,
  );
}

/** 发送图片消息（需先 uploadMedia） */
export async function sendImage(token, { toUserId, contextToken, text, uploaded }) {
  const item = {
    type: 2,
    image_item: {
      media: {
        encrypt_query_param: uploaded.encryptQueryParam,
        aes_key: uploaded.aeskeyB64,
        encrypt_type: 1,
      },
      mid_size: uploaded.fileSizeCiphertext,
    },
  };

  const items = [];
  if (text) items.push({ type: 1, text_item: { text } });
  items.push(item);

  return apiPost(
    `${DEFAULT_BASE_URL}/ilink/bot/sendmessage`,
    {
      msg: {
        from_user_id: '',
        to_user_id: toUserId,
        client_id: crypto.randomUUID(),
        context_token: contextToken,
        message_type: 2,
        message_state: 2,
        item_list: items,
      },
      base_info: buildBaseInfo(),
    },
    token,
  );
}

/** 发送文件消息（需先 uploadMedia） */
export async function sendFile(token, { toUserId, contextToken, text, uploaded }) {
  const item = {
    type: 4,
    file_item: {
      media: {
        encrypt_query_param: uploaded.encryptQueryParam,
        aes_key: uploaded.aeskeyB64,
        encrypt_type: 1,
      },
      file_name: uploaded.fileName || 'file',
      len: String(uploaded.fileSize),
    },
  };

  const items = [];
  if (text) items.push({ type: 1, text_item: { text } });
  items.push(item);

  return apiPost(
    `${DEFAULT_BASE_URL}/ilink/bot/sendmessage`,
    {
      msg: {
        from_user_id: '',
        to_user_id: toUserId,
        client_id: crypto.randomUUID(),
        context_token: contextToken,
        message_type: 2,
        message_state: 2,
        item_list: items,
      },
      base_info: buildBaseInfo(),
    },
    token,
  );
}

/** 获取配置（含 typing_ticket） */
export async function getConfig(token, userId) {
  return apiPost(
    `${DEFAULT_BASE_URL}/ilink/bot/getconfig`,
    { ilink_user_id: userId, base_info: buildBaseInfo() },
    token,
  );
}

/** 发送输入状态 */
export async function sendTyping(token, userId, ticket) {
  return apiPost(
    `${DEFAULT_BASE_URL}/ilink/bot/sendtyping`,
    { ilink_user_id: userId, typing_ticket: ticket, status: 1, base_info: buildBaseInfo() },
    token,
  ).catch(() => {});
}

// --------------------------------------------------------------------------
// 消息解析
// --------------------------------------------------------------------------

export function detectMime(buf) {
  if (!buf || buf.length < 4) return 'application/octet-stream';
  const hex = buf.toString('hex', 0, 4);
  if (hex.startsWith('ffd8')) return 'image/jpeg';
  if (hex.startsWith('89504e47')) return 'image/png';
  if (hex.startsWith('474946')) return 'image/gif';
  if (hex.startsWith('52494646')) return 'image/webp';
  return 'application/octet-stream';
}

/**
 * 从 WeixinMessage 中提取文本内容
 * - TEXT item → 纯文本
 * - VOICE item → 语音转文字 (voice_item.text)
 * - 引用消息 → 带 "[引用: ...]" 前缀
 */
export function extractText(msg) {
  if (!msg.item_list) return '';
  for (const item of msg.item_list) {
    if (item.type === 1 && item.text_item?.text) {
      const text = item.text_item.text;
      const ref = item.ref_msg;
      if (!ref) return text;
      const refText = ref.title || extractText(ref.message_item || {});
      return refText ? `[引用: ${refText}]\n${text}` : text;
    }
    if (item.type === 3 && item.voice_item?.text) {
      return item.voice_item.text;
    }
  }
  return '';
}

/**
 * 从 WeixinMessage 中提取媒体信息
 * 返回 { type, item, media } 或 null
 */
export function extractMedia(msg) {
  if (!msg.item_list) return null;
  for (const item of msg.item_list) {
    if (item.type === 2 && item.image_item) {
      return { type: 'image', item: item.image_item };
    }
    if (item.type === 3 && item.voice_item) {
      return { type: 'voice', item: item.voice_item, asrText: item.voice_item.text };
    }
    if (item.type === 4 && item.file_item) {
      return { type: 'file', item: item.file_item, fileName: item.file_item.file_name };
    }
    if (item.type === 5 && item.video_item) {
      return { type: 'video', item: item.video_item };
    }
  }
  return null;
}

/**
 * 把图片 Buffer 转为 Claude API 用的 base64 content block
 */
export function imageToClaudeContent(buf, mime) {
  return {
    type: 'image',
    source: {
      type: 'base64',
      media_type: mime || detectMime(buf),
      data: buf.toString('base64'),
    },
  };
}

/**
 * 解析 Claude 回复中的 MEDIA: 指令
 * 返回 { text, mediaPath }，text 是去掉指令后的纯文本
 */
export function parseMediaDirective(response) {
  const lines = response.split('\n');
  let mediaPath = null;
  const cleanLines = [];

  for (const line of lines) {
    const match = line.trim().match(/^MEDIA:(.+)$/);
    if (match) {
      mediaPath = match[1].trim();
    } else {
      cleanLines.push(line);
    }
  }

  return {
    text: cleanLines.join('\n').trim(),
    mediaPath,
  };
}

// --------------------------------------------------------------------------
// 凭证 & 游标持久化
// --------------------------------------------------------------------------

export function loadCredentials() {
  return readJSON('credentials.json');
}
export function saveCredentials(c) {
  writeJSON('credentials.json', c);
}
export function loadSyncBuf() {
  return readJSON('sync-buf.json')?.buf || '';
}
export function saveSyncBuf(buf) {
  writeJSON('sync-buf.json', { buf });
}

/** 清理临时文件 */
export function cleanTempFiles() {
  try {
    for (const f of fs.readdirSync(TMP_DIR)) {
      fs.rmSync(path.join(TMP_DIR, f), { force: true });
    }
  } catch {}
}
