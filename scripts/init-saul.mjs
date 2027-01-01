#!/usr/bin/env node
// Safe-once bootstrap for Saul Goodman OpenClaw + 9Router Lab.
// Generates private local secrets, OpenClaw config, and seeds Saul's workspace without overwriting existing files.
import { randomBytes } from 'node:crypto';
import { mkdir, open, readFile, stat, unlink } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { DEFAULT_GROUP_MENTION_PATTERNS } from './setup-whatsapp.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const random = () => randomBytes(32).toString('hex');

const SEED_FILES = [
  ['SOUL.seed.md', 'SOUL.md'],
  ['IDENTITY.seed.md', 'IDENTITY.md'],
  ['AGENTS.seed.md', 'AGENTS.md'],
  ['MEMORY.seed.md', 'MEMORY.md'],
  ['USER.seed.md', 'USER.md'],
];

export function parseArgs(argv) {
  if (argv.length === 1 && (argv[0] === '--help' || argv[0] === '-h')) return { help: true };
  if (argv.length !== 2 || argv[0] !== '--model') {
    throw Error('usage: node scripts/init-saul.mjs --model YOUR_9ROUTER_MODEL');
  }
  const model = argv[1];
  if (!/^[A-Za-z0-9][A-Za-z0-9._/-]{0,100}$/u.test(model)) throw Error('invalid_9router_model_id');
  return { model };
}

export function makeOpenClawConfig(
  model,
  {
    openclawPort = 18799,
    whatsappEnabled = false,
    whatsappAllowFrom = [],
    whatsappGroupPolicy = 'open',
    whatsappVoicePolicy = 'adaptive',
  } = {},
) {
  const allowFrom = Array.isArray(whatsappAllowFrom)
    ? whatsappAllowFrom.map((v) => String(v).trim()).filter((v) => /^\+[1-9]\d{6,14}$/u.test(v))
    : [];
  const enableWhatsApp = Boolean(whatsappEnabled && allowFrom.length > 0);
  const groupPolicy = ['open', 'allowlist', 'disabled'].includes(whatsappGroupPolicy)
    ? whatsappGroupPolicy
    : 'open';
  const voicePolicy = ['adaptive', 'always', 'on_demand', 'voice_only', 'off'].includes(whatsappVoicePolicy)
    ? whatsappVoicePolicy
    : 'adaptive';
  return {
    gateway: {
      mode: 'local',
      bind: 'lan',
      port: 18789,
      auth: { mode: 'token' },
      controlUi: {
        enabled: true,
        allowedOrigins: [`http://127.0.0.1:${openclawPort}`, `http://localhost:${openclawPort}`],
      },
      http: {
        endpoints: {
          chatCompletions: {
            enabled: true,
          },
        },
      },
    },
    session: {
      dmScope: 'per-channel-peer',
    },
    agents: {
      defaults: {
        workspace: '/home/node/.openclaw/workspace',
        model: { primary: `nine_router/${model}` },
        userTimezone: 'Asia/Shanghai',
        heartbeat: {
          every: '0m',
        },
        compaction: {
          enabled: true,
          mode: 'safeguard',
          keepRecentTokens: 10000,
          recentTurnsPreserve: 4,
          identifierPolicy: 'strict',
          qualityGuard: {
            enabled: true,
            maxRetries: 1,
          },
          timeoutSeconds: 60,
          memoryFlush: {
            enabled: false,
          },
          notifyUser: false,
        },
      },
    },
    models: {
      mode: 'merge',
      providers: {
        nine_router: {
          baseUrl: 'http://nine-router:20128/v1',
          apiKey: { source: 'env', provider: 'default', id: 'SAUL_9ROUTER_API_KEY' },
          api: 'openai-completions',
          models: [
            {
              id: model,
              name: model,
              reasoning: false,
              input: ['text'],
              contextWindow: 32000,
              maxTokens: 8192,
            },
            {
              id: 'saul-vision',
              name: 'saul-vision',
              reasoning: false,
              input: ['text', 'image'],
              contextWindow: 131072,
              maxTokens: 2048,
            },
          ],
        },
        openai: {
          baseUrl: 'http://nine-router:20128/v1',
          apiKey: { source: 'env', provider: 'default', id: 'SAUL_9ROUTER_API_KEY' },
          request: { allowPrivateNetwork: true },
          models: [],
        },
      },
    },
    tools: {
      profile: 'minimal',
      alsoAllow: ['saul_remember', 'saul_recall', 'saul_web_lookup', 'saul_daily_briefing', 'saul_parse_document', 'saul_react'],
      deny: ['tts', 'message'],
      media: {
        models: [
          {
            provider: 'openai',
            model: 'saul-asr',
            baseUrl: 'http://nine-router:20128/v1',
            capabilities: ['audio'],
          },
          {
            provider: 'nine_router',
            model: 'saul-vision',
            capabilities: ['image'],
          },
        ],
        audio: {
          enabled: true,
          maxBytes: 6291456,
          timeoutSeconds: 90,
        },
        image: {
          enabled: true,
          maxBytes: 10485760,
          maxChars: 1200,
          timeoutSeconds: 60,
          attachments: {
            mode: 'all',
            maxAttachments: 2,
          },
          prompt:
            'Accurately transcribe all legible Chinese and English text from this image (especially contract terms, clauses, amounts, dates, parties, chat screenshots, and labels) and briefly describe the visual layout or scene. Preserve numbers and wording faithfully; note any blurry or cut-off parts honestly without guessing.',
        },
      },
    },
    plugins: {
      enabled: true,
      allow: enableWhatsApp ? ['saul', 'whatsapp'] : ['saul'],
      slots: {
        memory: 'none',
      },
      entries: {
        saul: {
          enabled: true,
          config: {
            timezoneOffsetHours: 8,
            ragDbPath: '/home/node/.openclaw/rag/saul-rag.sqlite',
            ragTopK: 2,
            ragMinScore: 0.46,
            ragMinVectorScore: 0.47,
            voiceEnabled: true,
            ttsBaseUrl: 'http://nine-router:20128/v1',
            ttsModel: 'saul-tts',
            ttsVoice: 'saul-v1',
            whatsappVoicePolicy: voicePolicy,
            whatsappThinkingReactionEnabled: true,
            whatsappThinkingReactionEmoji: '🤔',
            whatsappReactionsEnabled: true,
            whatsappPassiveGroupReactionEnabled: false,
            approvalDbPath: '/home/node/.openclaw/approvals/saul-approvals.sqlite',
            approvalTtlMs: 900000,
          },
        },
        ...(enableWhatsApp ? { whatsapp: { enabled: true } } : {}),
      },
    },
    ...(enableWhatsApp
      ? {
          messages: {
            ackReactionScope: 'off',
            groupChat: {
              mentionPatterns: [...DEFAULT_GROUP_MENTION_PATTERNS],
              historyLimit: 50,
            },
          },
          channels: {
            whatsapp: {
              enabled: true,
              selfChatMode: false,
              dmPolicy: 'allowlist',
              allowFrom,
              groupPolicy,
              historyLimit: 50,
              groups: {
                '*': {
                  requireMention: true,
                },
              },
              sendReadReceipts: true,
              mediaMaxMb: 12,
            },
          },
        }
      : {}),
    tts: {
      auto: 'off',
      mode: 'final',
      modelOverrides: { enabled: false },
      maxTextLength: 1200,
      timeoutMs: 120000,
      providers: {
        openai: {
          baseUrl: 'http://nine-router:20128/v1',
          apiKey: { source: 'env', provider: 'default', id: 'SAUL_9ROUTER_API_KEY' },
          model: 'saul-tts',
          voice: 'saul-v1',
          responseFormat: 'opus',
        },
      },
    },
  };
}

async function writeNew(path, text, mode = 0o600) {
  const handle = await open(path, 'wx', mode);
  try {
    await handle.writeFile(text, 'utf8');
  } finally {
    await handle.close();
  }
}

export async function init(model, { root = ROOT, randomFn = random } = {}) {
  const env = join(root, 'infra', '.env');
  const local = join(root, '.local');
  const workspace = join(local, 'workspace');
  const config = join(local, 'openclaw.json');
  const seedDir = join(root, 'workspace-seed');

  const workspaceTargets = SEED_FILES.map(([, dest]) => join(workspace, dest));
  for (const path of [env, config, ...workspaceTargets]) {
    try {
      await stat(path);
      throw Error(`existing_saul_file_refusing_overwrite: ${path}`);
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
    }
  }

  await mkdir(dirname(env), { recursive: true });
  await mkdir(workspace, { recursive: true, mode: 0o700 });
  await mkdir(join(local, 'rag'), { recursive: true, mode: 0o700 });
  await mkdir(join(local, 'telemetry'), { recursive: true, mode: 0o700 });
  await mkdir(join(local, 'approvals'), { recursive: true, mode: 0o700 });

  const created = [];
  try {
    const values = {
      NINE_ROUTER_PORT: '20138',
      NINE_ROUTER_INITIAL_PASSWORD: randomFn(),
      NINE_ROUTER_JWT_SECRET: randomFn(),
      NINE_ROUTER_API_KEY_SECRET: randomFn(),
      NINE_ROUTER_MACHINE_ID_SALT: randomFn(),
      OPENCLAW_PORT: '18799',
      OPENCLAW_GATEWAY_TOKEN: randomFn(),
      SAUL_9ROUTER_API_KEY: '',
      SAUL_GOOGLE_API_KEY: '',
      SAUL_CHAT_PROVIDER: 'gemini',
      SAUL_CHAT_MODEL: 'gemini-3.8-flash',
      SAUL_CHAT_FALLBACK_MODEL: 'gemini-3.6-flash,gemini-3.5-flash-lite',
      SAUL_DEEPSEEK_API_KEY: '',
      SAUL_DEEPSEEK_MODEL: 'deepseek-chat',
      TIMEZONE: 'Asia/Shanghai',
      SAUL_EMBEDDING_BASE_URL: 'http://host.docker.internal:11434/v1',
      SAUL_EMBEDDING_API_KEY: 'ollama',
      SAUL_EMBEDDING_MODEL: 'bge-m3',
      SAUL_DISTILL_BASE_URL: 'http://127.0.0.1:11434/v1',
      SAUL_DISTILL_API_KEY: 'ollama',
      SAUL_DISTILL_MODEL: 'qwen2.5:3b',
      SAUL_ASR_BRIDGE_ENABLED: '0',
      SAUL_TTS_BRIDGE_ENABLED: '0',
      SAUL_ASR_MODEL: 'qwen-audio-3.0-asr-flash',
      SAUL_DASHSCOPE_ASR_URL: 'https://dashscope.aliyuncs.com/api/v1/services/aigc/multimodal-generation/generation',
      SAUL_DASHSCOPE_API_KEY: '',
      SAUL_VISION_MODEL: 'qwen3-vl-plus',
      SAUL_VISION_BASE_URL: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
      SAUL_VISION_API_KEY: '',
      SAUL_ASR_BRIDGE_KEY: randomFn(),
      SAUL_TTS_BRIDGE_KEY: randomFn(),
      SAUL_RERANK_BRIDGE_ENABLED: '0',
      SAUL_RERANK_BRIDGE_PORT: '20131',
      SAUL_RERANK_BRIDGE_KEY: randomFn(),
      SAUL_DASHSCOPE_RERANK_URL: 'https://dashscope.aliyuncs.com/compatible-api/v1/reranks',
      SAUL_RERANK_ENABLED: '0',
      SAUL_RERANK_BASE_URL: 'http://nine-router:20131/v1/reranks',
      SAUL_RERANK_MODEL: 'qwen3-rerank',
      SAUL_RERANK_TIMEOUT_MS: '1800',
      SAUL_FISH_AUDIO_API_KEY: '',
      SAUL_TTS_FISH_VOICE_ID: '',
      SAUL_WHATSAPP_ENABLED: '0',
      SAUL_WHATSAPP_ALLOW_FROM: '',
      SAUL_WHATSAPP_VOICE_POLICY: 'adaptive',
      SAUL_WHATSAPP_THINKING_REACTION: '🤔',
      SAUL_WHATSAPP_REACTIONS_ENABLED: '1',
      SAUL_WHATSAPP_PASSIVE_GROUP_REACTION: '0',
      SAUL_WHATSAPP_BLOCKED_SENDERS: '',
      SAUL_APPROVAL_TTL_MS: '900000',
      SAUL_DB_BACKEND: 'postgres',
      SAUL_POSTGRES_PORT: '54329',
      SAUL_POSTGRES_USER: 'saul',
      SAUL_POSTGRES_DB: 'saul',
      SAUL_POSTGRES_PASSWORD: randomFn(),
    };
    await writeNew(
      env,
      `${Object.entries(values)
        .map(([k, v]) => `${k}=${v}`)
        .join('\n')}\n`,
    );
    created.push(env);

    await writeNew(config, `${JSON.stringify(makeOpenClawConfig(model), null, 2)}\n`);
    created.push(config);

    for (const [srcName, destName] of SEED_FILES) {
      const seedText = await readFile(join(seedDir, srcName), 'utf8');
      const destPath = join(workspace, destName);
      await writeNew(destPath, seedText, 0o644);
      created.push(destPath);
    }
  } catch (error) {
    for (const path of created.reverse()) await unlink(path).catch(() => {});
    throw error;
  }

  return { env, config, workspace, seeded: workspaceTargets };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const options = parseArgs(process.argv.slice(2));
    if (options.help) {
      console.log(
        'node scripts/init-saul.mjs --model YOUR_9ROUTER_MODEL\nCreates private infra/.env, .local/openclaw.json, and seeds .local/workspace/ (no overwrites).',
      );
    } else {
      const output = await init(options.model);
      console.log('SAUL_BOOTSTRAP=created');
      console.log(`PRIVATE_ENV=${output.env}`);
      console.log(`PRIVATE_OPENCLAW_CONFIG=${output.config}`);
      console.log(`SEEDED_WORKSPACE=${output.workspace}`);
      console.log('Secrets are not printed. Configure SAUL_9ROUTER_API_KEY in infra/.env after creating a key in 9Router.');
    }
  } catch (error) {
    console.error(`SAUL_BOOTSTRAP_FAILED=${error.message}`);
    process.exitCode = 1;
  }
}
