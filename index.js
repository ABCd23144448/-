#!/usr/bin/env node

/**
 * Weixin Claude Bridge v2 — 完整版
 *
 * 微信 × Claude AI 桥接器，基于 iLink 协议直连。
 *
 * 功能:
 *   - 文本对话
 *   - 图片理解 (Claude Vision)
 *   - 语音消息 (微信 ASR 转文字)
 *   - 文件读取
 *   - Claude 发图片/文件 (MEDIA: 指令)
 *
 * 使用:
 *   set API_KEY=sk-xxxx
 *   set API_TYPE=openai
 *   set API_BASE_URL=https://api.deepseek.com/v1
 *   set LLM_MODEL=deepseek-chat
 *   node index.js
 *
 * 或用 Claude:
 *   set API_KEY=sk-ant-xxxx
 *   node index.js
 */

import * as weixin from './weixin.js';
import { chat as claudeChat, getModel, setModel, getApiType } from './claude.js';
import fs from 'node:fs';
import path from 'node:path';
import { exec } from 'node:child_process';

// ===== 配置 =====
const MAX_HISTORY = 20;           // 每人保留对话轮数
const POLL_TIMEOUT = 60_000;      // getUpdates 超时(ms)
const MAX_FILE_SIZE = 10 * 1024 * 1024; // 文件最大 10MB

// ===== 运行时状态 =====
const conversations = new Map();  // userId -> messages[]
const contextTokens = new Map();  // userId -> context_token
const typingTickets = new Map();  // userId -> typing_ticket
const typingTimers = new Map();   // userId -> interval handle

// ===== 对话历史管理 =====

function getHistory(userId) {
  if (!conversations.has(userId)) conversations.set(userId, []);
  return conversations.get(userId);
}

/** 追加消息到历史，超长时从头部裁剪 */
function appendHistory(userId, role, content) {
  const h = getHistory(userId);
  h.push({ role, content });
  if (h.length > MAX_HISTORY * 2 + 4) {
    h.splice(0, h.length - MAX_HISTORY * 2);
  }
}

// ===== 指令处理（手机控制） =====

const COMMANDS = {
  stop:   ['/stop', '/shutdown', '/exit', '关闭'],
  status: ['/status', '状态'],
  help:   ['/help', '/menu', '帮助', '菜单'],
  model:  ['/model', '切换模型', '模型'],
};

async function handleCommand(creds, userId, text) {
  const t = text.trim().toLowerCase();

  // ---- /stop ----
  if (COMMANDS.stop.some(c => t === c || t.startsWith(c))) {
    console.log(`  → ${userId} 发送了关闭指令`);
    await weixin.sendText(creds.token, {
      toUserId: userId,
      contextToken: contextTokens.get(userId),
      text: '机器人正在关闭...',
    });
    await sleep(1000);
    weixin.saveSyncBuf(/* latest buf is saved by main loop */);
    console.log('收到关闭指令，退出中...');
    process.exit(0);
  }

  // ---- /status ----
  if (COMMANDS.status.some(c => t === c || t.startsWith(c))) {
    const now = new Date();
    const msg = [
      '🤖 机器人状态',
      `━━━━━━━━━━━━━━`,
      `运行时间: 在线中`,
      `模型: ${getModel()} (${getApiType()})`,
      `当前时间: ${now.toLocaleString('zh-CN')}`,
      `━━━━━━━━━━━━━━`,
      `可用指令:`,
      `  /stop  关闭机器人`,
      `  /status  查看状态`,
      `  /model   切换模型`,
      `  /help    显示菜单`,
      `━━━━━━━━━━━━━━`,
      `提示: 关闭窗口也会停止机器人`,
    ].join('\n');
    await weixin.sendText(creds.token, {
      toUserId: userId,
      contextToken: contextTokens.get(userId),
      text: msg,
    });
    return true;
  }

  // ---- /help ----
  if (COMMANDS.help.some(c => t === c || t.startsWith(c))) {
    const msg = [
      '📋 可用指令列表',
      `━━━━━━━━━━━━━━`,
      `/stop     关闭机器人`,
      `/status   查看运行状态`,
      `/model    切换模型（如 /model gpt-4o）`,
      `/help     显示此菜单`,
      `━━━━━━━━━━━━━━`,
      `直接发消息就是正常聊天~`,
    ].join('\n');
    await weixin.sendText(creds.token, {
      toUserId: userId,
      contextToken: contextTokens.get(userId),
      text: msg,
    });
    return true;
  }

  // ---- /model ----
  if (COMMANDS.model.some(c => t.startsWith(c))) {
    const parts = text.trim().split(/\s+/);
    if (parts.length < 2) {
      const msg = [
        `当前模型: ${getModel()}`,
        `API 类型: ${getApiType()}`,
        '',
        '切换模型: /model <模型名>',
        '例如: /model deepseek-chat',
        '      /model claude-sonnet-4-20250514',
        '      /model gpt-4o',
      ].join('\n');
      await weixin.sendText(creds.token, {
        toUserId: userId,
        contextToken: contextTokens.get(userId),
        text: msg,
      });
    } else {
      const newModel = parts.slice(1).join(' ');
      setModel(newModel);
      const msg = `模型已切换到: ${newModel}`;
      await weixin.sendText(creds.token, {
        toUserId: userId,
        contextToken: contextTokens.get(userId),
        text: msg,
      });
    }
    return true;
  }

  return false; // 非指令，继续走 AI
}

// ===== 主流程 =====

async function main() {
  checkConfig();

  const creds = await login();
  if (!creds) return;

  console.log('正在连接消息服务...\n');

  let buf = weixin.loadSyncBuf();

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  while (true) {
    try {
      let data;
      try {
        // 给 getUpdates 加一个硬超时，避免连接卡死
        data = await withTimeout(weixin.getUpdates(creds.token, buf), POLL_TIMEOUT);
      } catch (err) {
        if (err.message === '__TIMEOUT__') continue; // 正常超时，继续轮询
        throw err;
      }

      // 处理协议错误
      if (data.errcode === -14) {
        console.error('会话已过期，需要重新登录');
        console.error('请删除 .data/credentials.json 后重启');
        process.exit(1);
      }
      if (data.ret !== undefined && data.ret !== 0 && data.errcode !== undefined) {
        console.warn(`[API warning] ret=${data.ret} errcode=${data.errcode}`);
      }

      // 保存同步游标
      if (data.get_updates_buf) {
        buf = data.get_updates_buf;
        weixin.saveSyncBuf(buf);
      }

      // 处理消息
      for (const msg of data.msgs || []) {
        await handleMessage(creds, msg);
      }
    } catch (err) {
      console.error(`[连接错误] ${err.message}，5 秒后重试...`);
      await sleep(5000);
    }
  }
}

// ===== 消息处理中枢 =====

async function handleMessage(creds, msg) {
  const userId = msg.from_user_id;
  if (!userId) return;

  // 保存 context_token
  if (msg.context_token) contextTokens.set(userId, msg.context_token);

  // 提取文本和媒体
  const text = weixin.extractText(msg);
  const media = weixin.extractMedia(msg);

  if (!text && !media) return;

  // 输出日志
  const displayText = text
    ? text.slice(0, 120)
    : media?.type === 'image' ? '[图片]' :
      media?.type === 'voice' ? '[语音]' :
      media?.type === 'file' ? `[文件: ${media.fileName}]` :
      '[媒体]';
  console.log(`\n[微信 ${userId.slice(0, 12)}…] ${displayText}`);

  // ===== 指令处理（手机控制） =====
  if (text && await handleCommand(creds, userId, text)) {
    return; // 指令已处理，不走 AI
  }

  // 发送"正在输入"
  startTyping(creds, userId);

  try {
    // 构建用户消息内容 (可能含图片)
    const userContent = await buildUserContent(text, media, creds, userId);

    const history = getHistory(userId);
    history.push({ role: 'user', content: userContent });
    trimHistory(history);

    // 媒体文件处理描述（用于后续对话上下文）
    let mediaContextNote = '';

    if (media) {
      switch (media.type) {
        case 'image':
          mediaContextNote = '（用户发送了一张图片，已作为视觉输入传给 Claude）';
          break;
        case 'voice':
          mediaContextNote = media.asrText
            ? `（用户发送了一条语音消息，内容已转文字: "${media.asrText}"）`
            : '（用户发送了一条语音消息）';
          break;
        case 'file':
          mediaContextNote = `（用户发送了一个文件: ${media.fileName}）`;
          break;
      }
    }

    // 调用 Claude
    const reply = await claudeChat(history);

    history.push({ role: 'assistant', content: reply });
    trimHistory(history);

    // 解析 MEDIA: 指令（Claude 要求发文件时）
    const { text: cleanReply, mediaPath } = weixin.parseMediaDirective(reply);

    if (mediaPath && fs.existsSync(mediaPath)) {
      // Claude 要求发送文件
      await sendMediaWithCaption(creds, userId, contextTokens.get(userId), cleanReply, mediaPath);
    } else if (mediaPath) {
      console.warn(`  [警告] MEDIA 文件不存在: ${mediaPath}`);
      await weixin.sendText(creds.token, {
        toUserId: userId,
        contextToken: contextTokens.get(userId),
        text: cleanReply || `抱歉，要发送的文件 ${mediaPath} 不存在。`,
      });
    } else {
      // 纯文本回复
      await weixin.sendText(creds.token, {
        toUserId: userId,
        contextToken: contextTokens.get(userId),
        text: reply,
      });
    }

    console.log(`  → ${reply.replace(/\n/g, ' ').slice(0, 120)}`);
  } catch (err) {
    console.error(`  [处理失败] ${err.message}`);
    try {
      await weixin.sendText(creds.token, {
        toUserId: userId,
        contextToken: contextTokens.get(userId),
        text: `抱歉，处理消息时出了点问题。\n\n${err.message}`,
      });
    } catch {}
  } finally {
    stopTyping(userId);
  }
}

// ===== 用户消息内容构建 =====

async function buildUserContent(text, media, creds, userId) {
  // 纯文本
  if (!media) return text || '';

  switch (media.type) {
    case 'image': {
      // 下载解密图片 → 转 base64 → Claude vision
      const tmpPath = weixin.tempPath('.img');
      try {
        const buf = await weixin.downloadImage(media.item);
        fs.writeFileSync(tmpPath, buf);
        const mime = weixin.detectMime(buf);
        const content = [];
        if (text) content.push({ type: 'text', text });
        content.push(weixin.imageToClaudeContent(buf, mime));
        return content;
      } catch (err) {
        console.error(`  [图片下载失败] ${err.message}`);
        return text || '[图片解析失败]';
      } finally {
        fs.rmSync(tmpPath, { force: true });
      }
    }

    case 'voice': {
      // 微信已提供 ASR 文字，直接使用
      if (media.asrText) {
        return text
          ? `[语音消息: ${media.asrText}]\n${text}`
          : `[语音消息: ${media.asrText}]`;
      }
      return text || '[语音消息]';
    }

    case 'file': {
      // 尝试下载并读取小文件
      const tmpPath = weixin.tempPath('.file');
      try {
        const buf = await weixin.downloadFile(media.item);
        fs.writeFileSync(tmpPath, buf);

        if (buf.length <= MAX_FILE_SIZE) {
          const ext = path.extname(media.fileName || '').toLowerCase();
          const textExts = ['.txt', '.md', '.json', '.js', '.ts', '.py', '.java',
                            '.c', '.cpp', '.h', '.html', '.css', '.xml', '.yaml',
                            '.yml', '.toml', '.ini', '.cfg', '.log', '.csv', '.sql',
                            '.sh', '.bat', '.ps1', '.rb', '.go', '.rs', '.swift',
                            '.kt', '.gradle', '.properties', '.env', '.gitignore'];

          if (textExts.includes(ext) || isTextFile(buf)) {
            const content = buf.toString('utf-8').slice(0, 50000); // 最多 50KB
            const fileInfo = `[用户发送了一个文件: ${media.fileName}]\n\`\`\`\n${content}\n\`\`\``;
            return text ? `${fileInfo}\n${text}` : fileInfo;
          }
        }

        return `[用户发送了一个文件: ${media.fileName} (${formatSize(buf.length)})]`;
      } catch (err) {
        console.error(`  [文件下载失败] ${err.message}`);
        return text || `[文件: ${media.fileName || '未知'}]`;
      } finally {
        fs.rmSync(tmpPath, { force: true });
      }
    }

    case 'video': {
      return text || `[用户发送了一条视频消息]`;
    }

    default:
      return text || '[未知类型消息]';
  }
}

// ===== Claude 发媒体文件 =====

async function sendMediaWithCaption(creds, userId, contextToken, caption, filePath) {
  const ext = path.extname(filePath).toLowerCase();
  const imageExts = ['.jpg', '.jpeg', '.png', '.gif', '.webp', '.bmp'];
  const isImage = imageExts.includes(ext);

  try {
    if (isImage) {
      const uploaded = await weixin.uploadMedia(creds.token, {
        filePath,
        mediaType: 1, // IMAGE
        toUserId: userId,
      });
      await weixin.sendImage(creds.token, {
        toUserId: userId,
        contextToken,
        text: caption,
        uploaded,
      });
      console.log(`  [发送图片: ${path.basename(filePath)}]`);
    } else {
      const uploaded = await weixin.uploadMedia(creds.token, {
        filePath,
        mediaType: 3, // FILE
        toUserId: userId,
        fileName: path.basename(filePath),
      });
      await weixin.sendFile(creds.token, {
        toUserId: userId,
        contextToken,
        text: caption,
        uploaded,
      });
      console.log(`  [发送文件: ${path.basename(filePath)}]`);
    }
  } catch (err) {
    console.error(`  [媒体发送失败] ${err.message}`);
    // 降级: 发文本告知用户
    await weixin.sendText(creds.token, {
      toUserId: userId,
      contextToken,
      text: caption || `要发送的文件发送失败: ${err.message}`,
    });
  }
}

// ===== 输入状态管理 =====

function startTyping(creds, userId) {
  if (typingTimers.has(userId)) return;

  (async () => {
    try {
      let ticket = typingTickets.get(userId);
      if (!ticket) {
        const config = await weixin.getConfig(creds.token, userId);
        ticket = config.typing_ticket;
        if (ticket) typingTickets.set(userId, ticket);
      }
      if (!ticket) return;

      await weixin.sendTyping(creds.token, userId, ticket);
      const timer = setInterval(() => {
        weixin.sendTyping(creds.token, userId, ticket);
      }, 5000);
      typingTimers.set(userId, timer);
    } catch {} // 静默处理
  })();
}

function stopTyping(userId) {
  const timer = typingTimers.get(userId);
  if (timer) {
    clearInterval(timer);
    typingTimers.delete(userId);
  }
}

// ===== 登录 =====

async function login() {
  let creds = weixin.loadCredentials();
  if (!creds?.token) {
    console.log('╔══════════════════════════════════════╗');
    console.log('║     微信 × Claude AI  v2             ║');
    console.log('║     图片 · 语音 · 文件 · 文本        ║');
    console.log('╚══════════════════════════════════════╝');
    console.log('');
    console.log('正在获取登录二维码...');

    creds = await weixin.qrLogin({
      onQR: async (url) => {
        // 终端显示二维码
        try {
          const { default: qrcode } = await import('qrcode-terminal');
          qrcode.generate(url, { small: true });
        } catch {}

        // 在默认浏览器打开 (Windows: start, macOS: open, Linux: xdg-open)
        const cmd = process.platform === 'win32' ? 'start' :
                    process.platform === 'darwin' ? 'open' : 'xdg-open';
        exec(`${cmd} "${url}"`, (err) => {
          if (err) {/* 浏览器打开失败也没关系 */}
        });

        console.log('\n──────────────────────────────────────');
        console.log('已自动在浏览器打开二维码页面。');
        console.log('如果用手机微信扫一扫，即可完成登录。');
        console.log('──────────────────────────────────────\n');
      },
    });

    if (creds.alreadyConnected) {
      console.log('已绑定过此设备，使用已有凭证继续');
      creds = weixin.loadCredentials();
    } else {
      weixin.saveCredentials(creds);
      console.log('登录成功！');
    }
  }
  return creds;
}

// ===== 工具函数 =====

function checkConfig() {
  if (!process.env.API_KEY && !process.env.ANTHROPIC_API_KEY) {
    console.error('错误: 请设置 API_KEY 或 ANTHROPIC_API_KEY');
    console.error('  Windows: set API_KEY=sk-xxxx');
    console.error('  PowerShell: $env:API_KEY="sk-xxxx"');
    process.exit(1);
  }
}

function withTimeout(promise, ms) {
  return Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error('__TIMEOUT__')), ms)),
  ]);
}

function sleep(ms) {
  return new Promise(r => setTimeout(r, ms));
}

function trimHistory(history) {
  if (history.length > MAX_HISTORY * 2 + 4) {
    history.splice(0, history.length - MAX_HISTORY * 2);
  }
}

function formatSize(bytes) {
  if (bytes < 1024) return `${bytes}B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)}MB`;
}

function isTextFile(buf) {
  // 检查前 8KB 是否为有效的 UTF-8
  const sample = buf.slice(0, 8192);
  try {
    const decoded = sample.toString('utf-8');
    // 检查是否有大量空字节（二进制文件特征）
    let nullCount = 0;
    for (let i = 0; i < decoded.length; i++) {
      if (decoded.charCodeAt(i) === 0) nullCount++;
    }
    return nullCount / decoded.length < 0.1; // 空字节少于 10%
  } catch {
    return false;
  }
}

function shutdown() {
  console.log('\n正在关闭...');
  // 清理所有 typing 定时器
  for (const timer of typingTimers.values()) clearInterval(timer);
  weixin.cleanTempFiles();
  process.exit(0);
}


main().catch(err => {
  console.error(`[致命错误] ${err.message}`);
  process.exit(1);
});
