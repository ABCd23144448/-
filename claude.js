/**
 * LLM API 调用封装 — 支持 Anthropic(Claude) 和 OpenAI(DeepSeek/Qwen等) 格式
 * 支持运行时切换模型
 *
 * 环境变量:
 *   API_TYPE              "anthropic"(默认) 或 "openai"
 *   API_KEY / ANTHROPIC_API_KEY  必填
 *   API_BASE_URL / ANTHROPIC_BASE_URL  可选，API 地址
 *   LLM_MODEL / CLAUDE_MODEL      默认模型名
 *   MAX_TOKENS            默认 4096
 *   SYSTEM_PROMPT         系统提示词
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// ---- 固定配置 ----

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.join(__dirname, '.data');
fs.mkdirSync(DATA_DIR, { recursive: true });

const API_TYPE = (process.env.API_TYPE || 'anthropic').toLowerCase();
const API_KEY = process.env.API_KEY || process.env.ANTHROPIC_API_KEY;
const MAX_TOKENS = parseInt(process.env.MAX_TOKENS || '4096', 10);
const SYSTEM_PROMPT = process.env.SYSTEM_PROMPT || process.env.CLAUDE_SYSTEM_PROMPT || '';

const ANTHROPIC_BASE = process.env.API_BASE_URL || process.env.ANTHROPIC_BASE_URL || 'https://api.anthropic.com';
const ANTHROPIC_URL = `${ANTHROPIC_BASE.replace(/\/+$/, '')}/v1/messages`;

const OPENAI_BASE = process.env.API_BASE_URL || process.env.ANTHROPIC_BASE_URL || 'https://api.deepseek.com/v1';
const OPENAI_URL = `${OPENAI_BASE.replace(/\/+$/, '')}/chat/completions`;

// ---- 运行时模型（可通过指令切换） ----

const DEFAULT_MODEL = process.env.LLM_MODEL || process.env.CLAUDE_MODEL ||
  (API_TYPE === 'openai' ? 'deepseek-chat' : 'claude-sonnet-4-20250514');

const MODEL_FILE = path.join(DATA_DIR, 'current-model.json');
let currentModel = loadSavedModel();

function loadSavedModel() {
  try {
    const data = JSON.parse(fs.readFileSync(MODEL_FILE, 'utf-8'));
    if (data.model) return data.model;
  } catch {}
  return DEFAULT_MODEL;
}

function saveModel(model) {
  currentModel = model;
  fs.writeFileSync(MODEL_FILE, JSON.stringify({ model }), 'utf-8');
}

/** 获取当前模型名 */
export function getModel() {
  return currentModel;
}

/** 切换模型（持久化，重启后保留） */
export function setModel(model) {
  saveModel(model);
}

/** 获取支持的 API 类型 */
export function getApiType() {
  return API_TYPE;
}

// ---- 内容格式转换 (Anthropic → OpenAI) ----

function toOpenAIContent(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return String(content);
  return content.map(block => {
    if (block.type === 'text') return block;
    if (block.type === 'image' && block.source) {
      return {
        type: 'image_url',
        image_url: { url: `data:${block.source.media_type};base64,${block.source.data}` },
      };
    }
    return { type: 'text', text: JSON.stringify(block) };
  });
}

function toOpenAIMessages(messages) {
  return messages.map(msg => ({
    role: msg.role,
    content: toOpenAIContent(msg.content),
  }));
}

// ---- 主调用函数 ----

export async function chat(messages, opts = {}) {
  if (!API_KEY) {
    throw new Error('请设置 API_KEY 或 ANTHROPIC_API_KEY');
  }

  if (API_TYPE === 'openai') {
    return chatOpenAI(messages, opts);
  }
  return chatAnthropic(messages, opts);
}

// ---- Anthropic 格式 ----

async function chatAnthropic(messages, opts = {}) {
  const body = {
    model: opts.model || currentModel,
    max_tokens: opts.maxTokens || MAX_TOKENS,
    messages,
  };
  const sys = SYSTEM_PROMPT || opts.system || undefined;
  if (sys) body.system = sys;

  const resp = await fetch(ANTHROPIC_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': API_KEY,
      'anthropic-version': '2023-06-01',
    },
    body: JSON.stringify(body),
  });

  if (!resp.ok) {
    const text = await resp.text().catch(() => '');
    throw new Error(`LLM API ${resp.status}: ${text.slice(0, 500)}`);
  }

  const data = await resp.json();
  return data.content
    .filter(c => c.type === 'text')
    .map(c => c.text)
    .join('\n');
}

// ---- OpenAI 格式 ----

async function chatOpenAI(messages, opts = {}) {
  const openaiMessages = toOpenAIMessages(messages);
  const body = {
    model: opts.model || currentModel,
    max_tokens: opts.maxTokens || MAX_TOKENS,
    messages: openaiMessages,
  };
  const sys = SYSTEM_PROMPT || opts.system || undefined;
  if (sys) {
    body.messages.unshift({ role: 'system', content: sys });
  }

  const resp = await fetch(OPENAI_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${API_KEY}`,
    },
    body: JSON.stringify(body),
  });

  if (!resp.ok) {
    const text = await resp.text().catch(() => '');
    throw new Error(`LLM API ${resp.status}: ${text.slice(0, 500)}`);
  }

  const data = await resp.json();
  return data.choices?.[0]?.message?.content || '';
}
