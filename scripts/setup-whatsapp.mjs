#!/usr/bin/env node
import { readFile, writeFile, mkdir, stat, chmod, rename } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const DEFAULT_CONFIG = resolve(process.cwd(), '.local/openclaw.json');
export const DEFAULT_GROUP_MENTION_PATTERNS = Object.freeze([
  '@saul\\b',
  '@索尔',
]);
const DEFAULT_GROUP_HISTORY_LIMIT = 50;
const VALID_GROUP_POLICIES = new Set(['open', 'allowlist', 'disabled']);
const VALID_VOICE_POLICIES = new Set(['adaptive', 'always', 'on_demand', 'voice_only', 'off']);
const VALID_PASSIVE_GROUP_MODES = new Set(['on', 'off']);
export const ALLOWED_THINKING_REACTION_EMOJIS = Object.freeze(
  new Set([
    '🤔', '👀', '⏳', '👍', '👎', '😂', '🤣', '😅', '🔥', '💯', '👏', '🙌', '🤝', '🫡',
    '⚖️', '💼', '📄', '⚠️', '🚨', '😱', '🤯', '🙄', '😏', '😬', '❤️', '🎉', '✅', '❌', '🙏',
  ]),
);

function isValidThinkingReaction(raw) {
  return typeof raw === 'string' && (raw === 'off' || ALLOWED_THINKING_REACTION_EMOJIS.has(raw));
}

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
  if (opts.thinkingReaction !== undefined && !isValidThinkingReaction(opts.thinkingReaction)) {
    throw Error('invalid_thinking_reaction');
  }
  if (opts.passiveGroupReaction !== undefined && !VALID_PASSIVE_GROUP_MODES.has(opts.passiveGroupReaction)) {
    throw Error('invalid_passive_group_reaction');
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
    config.messages.ackReactionScope = 'off';
    config.messages.groupChat ??= {};
    if (config.messages.groupChat && typeof config.messages.groupChat === 'object' && !Array.isArray(config.messages.groupChat)) {
      const desiredPatterns = Array.isArray(opts.mentionPatterns)
        ? opts.mentionPatterns.filter((p) => typeof p === 'string' && p.trim())
        : [...DEFAULT_GROUP_MENTION_PATTERNS];
      config.messages.groupChat.mentionPatterns = [...new Set(desiredPatterns)];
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

  if (
    opts.voicePolicy !== undefined ||
    opts.thinkingReaction !== undefined ||
    opts.passiveGroupReaction !== undefined ||
    config.plugins.entries?.saul?.config
  ) {
    config.plugins.entries ??= {};
    config.plugins.entries.saul ??= { enabled: true, config: {} };
    config.plugins.entries.saul.config ??= {};
    const saulConfig = config.plugins.entries.saul.config;
    if (opts.voicePolicy !== undefined) {
      saulConfig.whatsappVoicePolicy = opts.voicePolicy;
    } else if (!saulConfig.whatsappVoicePolicy) {
      saulConfig.whatsappVoicePolicy = 'adaptive';
    }
    if (opts.thinkingReaction === 'off') {
      saulConfig.whatsappThinkingReactionEnabled = false;
    } else if (opts.thinkingReaction !== undefined) {
      saulConfig.whatsappThinkingReactionEnabled = true;
      saulConfig.whatsappThinkingReactionEmoji = opts.thinkingReaction;
    } else {
      if (typeof saulConfig.whatsappThinkingReactionEnabled !== 'boolean') {
        saulConfig.whatsappThinkingReactionEnabled = true;
      }
      if (typeof saulConfig.whatsappThinkingReactionEmoji !== 'string' || !saulConfig.whatsappThinkingReactionEmoji.trim()) {
        saulConfig.whatsappThinkingReactionEmoji = '🤔';
      }
    }
    if (typeof saulConfig.whatsappReactionsEnabled !== 'boolean') {
      saulConfig.whatsappReactionsEnabled = true;
    }
    if (opts.passiveGroupReaction === 'on') {
      saulConfig.whatsappPassiveGroupReactionEnabled = true;
    } else if (opts.passiveGroupReaction === 'off') {
      saulConfig.whatsappPassiveGroupReactionEnabled = false;
    } else if (typeof saulConfig.whatsappPassiveGroupReactionEnabled !== 'boolean') {
      saulConfig.whatsappPassiveGroupReactionEnabled = false;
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
    } else if (arg === '--thinking-reaction') {
      o.thinkingReaction = argv[++i];
      if (!o.thinkingReaction || !isValidThinkingReaction(o.thinkingReaction)) {
        throw Error('invalid_thinking_reaction');
      }
    } else if (arg === '--passive-group-reaction') {
      o.passiveGroupReaction = argv[++i];
      if (!o.passiveGroupReaction || !VALID_PASSIVE_GROUP_MODES.has(o.passiveGroupReaction)) {
        throw Error('invalid_passive_group_reaction');
      }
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
    o.allowFrom !== undefined ||
    o.disable ||
    o.groupPolicy !== undefined ||
    o.voicePolicy !== undefined ||
    o.thinkingReaction !== undefined ||
    o.passiveGroupReaction !== undefined;
  if (shouldWrite) {
    await applyWhatsAppConfigToFile(o.config ?? DEFAULT_CONFIG, {
      allowFrom: o.allowFrom,
      disable: o.disable,
      groupPolicy: o.groupPolicy,
      voicePolicy: o.voicePolicy,
      thinkingReaction: o.thinkingReaction,
      passiveGroupReaction: o.passiveGroupReaction,
    });
  }
  if (o.login) runDocker(['exec', '-it', 'saul-goodman-openclaw-1', 'node', 'dist/index.js', 'channels', 'login', '--channel', 'whatsapp']);
  if (o.status) runDocker(['exec', 'saul-goodman-openclaw-1', 'node', 'dist/index.js', 'channels', 'status', '--probe']);
  if (!o.login && !o.status) {
    console.log(
      o.disable
        ? 'WhatsApp channel disabled.'
        : shouldWrite
          ? 'WhatsApp configuration updated (strict @mention group gating + default adaptive English PTT voice).'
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
