#!/usr/bin/env node
// Stage B offline Chinese memory-card distiller (portable OpenAI-compatible /v1/chat/completions).
// Works with local Ollama (http://127.0.0.1:11434/v1) OR 9Router / cloud LLM APIs.
// Converts English Stage A chunks into concise, natural Simplified Chinese Saul-grounded memory cards
// with resumable checkpointing via source_hash.

import { createHash } from 'node:crypto';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const DEFAULT_INPUT = join(ROOT, '.local', 'rag', 'clean', 'canon-chunks.jsonl');
const DEFAULT_OUTPUT = join(ROOT, '.local', 'rag', 'clean', 'canon-zh-cards.jsonl');

const DEFAULT_BASE_URL = 'http://127.0.0.1:11434/v1';
const DEFAULT_API_KEY = 'ollama';
const DEFAULT_MODEL = 'qwen2.5:7b';

const FORBIDDEN_OUTPUT_PATTERN = /(作为\s*AI|语言模型|收视率|艾美奖|烂番茄|编剧|演员|由.+饰演)/u;

export const DISTILL_SYSTEM_PROMPT = [
  '你是一名《风骚律师》（Better Call Saul）与《绝命毒师》（Breaking Bad）的剧情资料整理员，正在为 Saul Goodman (Jimmy McGill) 的长期记忆库制作精炼的简体中文“回忆卡片”。',
  '严格要求：',
  '1. 只输出 JSON 对象，包含字段：title_zh（短标题）、summary_zh（120-260字客观紧凑的剧情/人物事实摘要，保留关键英文专有名词与常见中文译名）、saul_angle（40-90字：Saul 回忆起这件事时的内心触动、街头教训或可化用的谈判比喻，不打破第四面墙）、triggers（3-6个中文触发关键词数组）。',
  '2. 严禁虚构原文里没有的剧情；严禁出现“演员、编剧、拍摄、收视率、艾美奖、作为AI”等戏外词汇。',
  '3. 只返回合法 JSON，不要包裹多余解释文字。',
].join('\n');

export function resolveDistillConfig(env = process.env, overrides = {}) {
  return {
    baseUrl: (overrides.baseUrl ?? env.SAUL_DISTILL_BASE_URL ?? DEFAULT_BASE_URL).replace(/\/+$/u, ''),
    apiKey: overrides.apiKey ?? env.SAUL_DISTILL_API_KEY ?? DEFAULT_API_KEY,
    model: overrides.model ?? env.SAUL_DISTILL_MODEL ?? DEFAULT_MODEL,
    timeoutMs: overrides.timeoutMs ?? Number(env.SAUL_DISTILL_TIMEOUT_MS ?? 120_000),
  };
}

function sourceHashOf(chunk) {
  return createHash('sha256').update(`${chunk.id}\n${chunk.content}`).digest('hex');
}

/** Extract JSON object even if the model wraps it in ```json ... ``` fences. */
export function parseDistillJson(rawText) {
  const cleaned = String(rawText ?? '')
    .trim()
    .replace(/^```(?:json)?\s*/iu, '')
    .replace(/\s*```$/u, '')
    .trim();
  const start = cleaned.indexOf('{');
  const end = cleaned.lastIndexOf('}');
  if (start === -1 || end === -1 || end <= start) {
    throw new Error('distill_output_missing_json');
  }
  const parsed = JSON.parse(cleaned.slice(start, end + 1));
  const titleZh = String(parsed.title_zh ?? '').trim();
  const summaryZh = String(parsed.summary_zh ?? '').trim();
  const saulAngle = String(parsed.saul_angle ?? '').trim();
  const triggers = Array.isArray(parsed.triggers)
    ? parsed.triggers.map((t) => String(t).trim()).filter(Boolean).slice(0, 8)
    : [];
  const combined = `${titleZh}\n${summaryZh}\n${saulAngle}`;
  if (FORBIDDEN_OUTPUT_PATTERN.test(combined)) {
    throw new Error('distill_fourth_wall_leak');
  }
  if (!summaryZh || summaryZh.length < 30) throw new Error('distill_summary_too_short');
  return { title_zh: titleZh, summary_zh: summaryZh, saul_angle: saulAngle, triggers };
}

export function formatZhCardContent(chunk, card) {
  const code = chunk.metadata?.code ? `${chunk.metadata.code} ` : '';
  const header = `[索尔记忆卡 | ${code}${card.title_zh || chunk.title} | 触发词: ${card.triggers.join('、')}]`;
  const lines = [header, `经历：${card.summary_zh}`];
  if (card.saul_angle) lines.push(`索尔视角与启示：${card.saul_angle}`);
  return lines.join('\n');
}

async function callChatCompletion(config, chunk, fetchImpl = globalThis.fetch) {
  const url = `${config.baseUrl}/chat/completions`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), config.timeoutMs);
  try {
    const headers = { 'Content-Type': 'application/json' };
    if (config.apiKey) headers.Authorization = `Bearer ${config.apiKey}`;
    const res = await fetchImpl(url, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model: config.model,
        temperature: 0.2,
        messages: [
          { role: 'system', content: DISTILL_SYSTEM_PROMPT },
          { role: 'user', content: `请将以下资料提炼为 JSON 记忆卡：\n\n${chunk.content}` },
        ],
      }),
      signal: controller.signal,
    });
    clearTimeout(timer);
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      throw new Error(`distill_http_${res.status}: ${body.slice(0, 300)}`);
    }
    const payload = await res.json();
    const content = payload?.choices?.[0]?.message?.content;
    if (!content) throw new Error('distill_empty_choice');
    return parseDistillJson(content);
  } finally {
    clearTimeout(timer);
  }
}

async function loadExistingCards(outputPath) {
  try {
    await stat(outputPath);
  } catch {
    return new Map();
  }
  const raw = await readFile(outputPath, 'utf8');
  const map = new Map();
  for (const line of raw.split(/\r?\n/u)) {
    if (!line.trim()) continue;
    const item = JSON.parse(line);
    if (item?.metadata?.sourceId) map.set(item.metadata.sourceId, item);
  }
  return map;
}

export async function runDistill({
  inputPath = DEFAULT_INPUT,
  outputPath = DEFAULT_OUTPUT,
  limit = Infinity,
  force = false,
  env = process.env,
  configOverrides = {},
  fetchImpl = globalThis.fetch,
  log = console.log,
} = {}) {
  const config = resolveDistillConfig(env, configOverrides);
  const rawLines = (await readFile(inputPath, 'utf8')).split(/\r?\n/u).filter((l) => l.trim());
  const sourceChunks = rawLines.map((l) => JSON.parse(l));
  const existing = force ? new Map() : await loadExistingCards(outputPath);

  const outputById = new Map(existing);
  const stats = { total: sourceChunks.length, distilled: 0, skipped: 0, failed: 0 };

  await mkdir(dirname(outputPath), { recursive: true });

  let processedNow = 0;
  for (const chunk of sourceChunks) {
    // Skip custom Chinese cards that are already distilled by the user.
    if (chunk.doc_type === 'custom_card') {
      stats.skipped += 1;
      continue;
    }
    const hash = sourceHashOf(chunk);
    const prev = existing.get(chunk.id);
    if (!force && prev && prev.metadata?.sourceHash === hash) {
      stats.skipped += 1;
      continue;
    }
    if (processedNow >= limit) break;
    processedNow += 1;

    try {
      const card = await callChatCompletion(config, chunk, fetchImpl);
      const record = {
        id: `${chunk.id}:zh`,
        namespace: chunk.namespace ?? 'canon',
        doc_type: 'canon_zh_card',
        title: card.title_zh || chunk.title,
        content: formatZhCardContent(chunk, card),
        metadata: {
          ...(chunk.metadata ?? {}),
          sourceId: chunk.id,
          sourceHash: hash,
          distillModel: config.model,
          triggers: card.triggers,
        },
      };
      outputById.set(chunk.id, record);
      stats.distilled += 1;
      // Checkpoint flush every 5 cards so interrupted runs never lose progress.
      if (stats.distilled % 5 === 0) {
        const lines = [...outputById.values()].map((r) => JSON.stringify(r)).join('\n');
        await writeFile(outputPath, `${lines}\n`, 'utf8');
      }
      log(`[distill] (${stats.distilled}) ${chunk.id} -> ${record.title}`);
    } catch (error) {
      stats.failed += 1;
      log(`[distill] FAILED ${chunk.id}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  const ordered = [];
  for (const chunk of sourceChunks) {
    const rec = outputById.get(chunk.id);
    if (rec) ordered.push(rec);
  }
  await writeFile(outputPath, ordered.length ? `${ordered.map((r) => JSON.stringify(r)).join('\n')}\n` : '', 'utf8');
  log(
    `[distill] Done: distilled=${stats.distilled}, skipped=${stats.skipped}, failed=${stats.failed}, totalSaved=${ordered.length}`,
  );
  return { stats, outputPath };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const args = process.argv.slice(2);
  const force = args.includes('--force');
  const limitIdx = args.indexOf('--limit');
  const limit = limitIdx !== -1 && args[limitIdx + 1] ? Number(args[limitIdx + 1]) : Infinity;
  await runDistill({ force, limit });
}
