#!/usr/bin/env node
import { readFile, writeFile, mkdir, stat, chmod, rename } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const DEFAULT_CONFIG = resolve(process.cwd(), '.local/openclaw.json');
export const DEFAULT_GROUP_MENTION_PATTERNS = Object.freeze([
  '@saul\\b',
  '@索尔',
  '律师',
  '风骚律师|绝命毒师|毒师|索尔|吉米|古德曼|麦吉尔|查克|霍华德|哈姆林|汉姆林|韦克斯勒',
  '老麦|厄门绍特|纳乔|拉罗|拉洛|萨拉曼卡|古斯|炸鸡叔|炸鸡兄弟|图科|屠库|赫克托|叮叮叔',
  '老白|沃尔特|海森堡|小粉|杰西|平克曼|汉克|斯凯勒|修尔|休尔|托德|弗朗西斯卡|吸尘器老板',
  '麦克(?!风)',
  '\\b(?:better\\s+call\\s+saul|breaking\\s+bad|saul|goodman|jimmy|mcgill|gene\\s+takavic|kim\\s+wexler|wexler|chuck|howard\\s+hamlin|hamlin|hhm)\\b',
  '\\b(?:mike\\s+ehrmantraut|ehrmantraut|nacho|lalo|salamanca|tuco|hector|gus\\s+fring|gustavo|pollos)\\b',
  '\\b(?:walter\\s+white|heisenberg|jesse\\s+pinkman|pinkman|hank\\s+schrader|schrader|skyler|huell|francesca)\\b',
]);
const DEFAULT_GROUP_HISTORY_LIMIT = 50;
const VALID_GROUP_POLICIES = new Set(['open', 'allowlist', 'disabled']);
const VALID_VOICE_POLICIES = new Set(['always', 'on_demand', 'voice_only', 'off']);

export function normalizeE164(raw) {
  if (typeof raw !== 'string' || !/^\+[1-9]\d{6,14}$/u.test(raw)) throw Error('invalid_e164_number');
  return raw;
}

export async function applyWhatsAppConfigToFile(configPath, opts = {}) {
  const path = resolve(configPath);
  let config;
  try {
    config = JSON.parse(await readFile(path, 'utf8'));
  } catch (e) {
    if (e.code === 'ENOENT') config = {};
    else throw Error('openclaw_config_invalid');
  }
  if (!config || typeof config !== 'object' || Array.isArray(config)) throw Error('openclaw_config_invalid');

  if (opts.groupPolicy !== undefined && !VALID_GROUP_POLICIES.has(opts.groupPolicy)) {
    throw Error('invalid_group_policy');
  }
  if (opts.voicePolicy !== undefined && !VALID_VOICE_POLICIES.has(opts.voicePolicy)) {
    throw Error('invalid_voice_policy');
  }

  config.channels ??= {};
  if (!config.channels || typeof config.channels !== 'object' || Array.isArray(config.channels)) {
    throw Error('openclaw_channels_invalid');
  }
  const previous = config.channels.whatsapp && typeof config.channels.whatsapp === 'object' ? config.channels.whatsapp : {};
  const previousGroups = previous.groups && typeof previous.groups === 'object' && !Array.isArray(previous.groups) ? previous.groups : {};
  const previousWildcard = previousGroups['*'] && typeof previousGroups['*'] === 'object' && !Array.isArray(previousGroups['*'])
    ? previousGroups['*']
    : {};

  const whatsapp = {
    ...previous,
    dmPolicy: 'allowlist',
    groupPolicy: opts.groupPolicy ?? 'open',
    historyLimit:
      typeof previous.historyLimit === 'number' && previous.historyLimit > 0
        ? previous.historyLimit
        : DEFAULT_GROUP_HISTORY_LIMIT,
    groups: {
      ...previousGroups,
      '*': {
        ...previousWildcard,
        requireMention: true,
      },
    },
    selfChatMode: false,
    mediaMaxMb: 12,
    sendReadReceipts: true,
  };
  if (opts.allowFrom !== undefined) {
    const values = (Array.isArray(opts.allowFrom) ? opts.allowFrom : String(opts.allowFrom).split(',')).map(normalizeE164);
    whatsapp.allowFrom = [...new Set(values)];
    whatsapp.enabled = true;
  }
  if (opts.disable === true) whatsapp.enabled = false;
  config.channels.whatsapp = whatsapp;

  config.messages ??= {};
  if (config.messages && typeof config.messages === 'object' && !Array.isArray(config.messages)) {
    config.messages.groupChat ??= {};
    if (config.messages.groupChat && typeof config.messages.groupChat === 'object' && !Array.isArray(config.messages.groupChat)) {
      const existingPatterns = Array.isArray(config.messages.groupChat.mentionPatterns)
        ? config.messages.groupChat.mentionPatterns.filter((p) => typeof p === 'string' && p.trim())
        : [];
      config.messages.groupChat.mentionPatterns = [...new Set([...existingPatterns, ...DEFAULT_GROUP_MENTION_PATTERNS])];
      if (
        typeof config.messages.groupChat.historyLimit !== 'number' ||
        config.messages.groupChat.historyLimit <= 0
      ) {
        config.messages.groupChat.historyLimit = DEFAULT_GROUP_HISTORY_LIMIT;
      }
    }
  }

  config.plugins ??= {};
  if (!config.plugins || typeof config.plugins !== 'object' || Array.isArray(config.plugins)) {
    throw Error('openclaw_plugins_invalid');
  }
  const allow = Array.isArray(config.plugins.allow) ? config.plugins.allow : [];
  config.plugins.allow = [...new Set([...allow, 'whatsapp'])];

  if (opts.voicePolicy !== undefined || config.plugins.entries?.saul?.config) {
    config.plugins.entries ??= {};
    config.plugins.entries.saul ??= { enabled: true, config: {} };
    config.plugins.entries.saul.config ??= {};
    if (opts.voicePolicy !== undefined) {
      config.plugins.entries.saul.config.whatsappVoicePolicy = opts.voicePolicy;
    } else if (!config.plugins.entries.saul.config.whatsappVoicePolicy) {
      config.plugins.entries.saul.config.whatsappVoicePolicy = 'always';
    }
  }

  let mode;
  try {
    mode = (await stat(path)).mode & 0o777;
  } catch {}
  await mkdir(dirname(path), { recursive: true });
  const temp = `${path}.saul-whatsapp-${process.pid}`;
  await writeFile(temp, `${JSON.stringify(config, null, 2)}\n`);
  if (mode !== undefined) await chmod(temp, mode);
  await rename(temp, path);
  return config;
}

function parseArgs(argv) {
  const o = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--allow-from') {
      if (o.allowFrom !== undefined) throw Error('allow_from_option_repeated');
      o.allowFrom = argv[++i];
      if (!o.allowFrom || o.allowFrom.startsWith('--')) throw Error('allow_from_value_required');
    } else if (arg === '--group-policy') {
      o.groupPolicy = argv[++i];
      if (!o.groupPolicy || !VALID_GROUP_POLICIES.has(o.groupPolicy)) throw Error('invalid_group_policy');
    } else if (arg === '--voice-policy') {
      o.voicePolicy = argv[++i];
      if (!o.voicePolicy || !VALID_VOICE_POLICIES.has(o.voicePolicy)) throw Error('invalid_voice_policy');
    } else if (arg === '--disable') {
      o.disable = true;
    } else if (arg === '--login') {
      o.login = true;
    } else if (arg === '--status') {
      o.status = true;
    } else if (arg === '--config') {
      o.config = argv[++i];
    } else {
      throw Error(`unknown_option:${arg}`);
    }
  }
  if (o.login && o.status) throw Error('login_status_conflict');
  if (o.allowFrom !== undefined) o.allowFrom = o.allowFrom.split(',').map(normalizeE164);
  return o;
}

function runDocker(args) {
  const result = spawnSync('docker', args, { stdio: 'inherit', shell: false });
  if (result.error) throw Error(`docker_command_failed:${result.error.code || 'error'}`);
  if (result.status !== 0) process.exitCode = result.status ?? 1;
}

export async function main(argv = process.argv.slice(2)) {
  const o = parseArgs(argv);
  const shouldWrite =
    o.allowFrom !== undefined || o.disable || o.groupPolicy !== undefined || o.voicePolicy !== undefined;
  if (shouldWrite) {
    await applyWhatsAppConfigToFile(o.config ?? DEFAULT_CONFIG, {
      allowFrom: o.allowFrom,
      disable: o.disable,
      groupPolicy: o.groupPolicy,
      voicePolicy: o.voicePolicy,
    });
  }
  if (o.login) runDocker(['exec', '-it', 'saul-goodman-openclaw-1', 'node', 'dist/index.js', 'channels', 'login', '--channel', 'whatsapp']);
  if (o.status) runDocker(['exec', 'saul-goodman-openclaw-1', 'node', 'dist/index.js', 'channels', 'status', '--probe']);
  if (!o.login && !o.status) {
    console.log(
      o.disable
        ? 'WhatsApp channel disabled.'
        : shouldWrite
          ? 'WhatsApp configuration updated (strict @mention group gating + default English PTT voice).'
          : 'No changes requested.',
    );
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((error) => {
    console.error(`setup-whatsapp failed: ${error.message}`);
    process.exitCode = 1;
  });
}
