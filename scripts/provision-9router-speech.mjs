#!/usr/bin/env node
// Idempotent 9Router speech control-plane provisioner (zero external dependencies).
// Registers Saul's ASR bridge (`saul-asr`), Fish Audio TTS provider, and TTS bridge (`saul-tts`)
// inside 9Router using local `infra/.env` credentials without ever printing secrets.

import { readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const PLACEHOLDERS = new Set(['', 'replace-via-init-saul', 'changeme', 'replace-me']);

export function parseEnv(text) {
  const out = {};
  for (const raw of String(text ?? '').split(/\r?\n/u)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    const val = line.slice(eq + 1).trim().replace(/^(['"])(.*)\1$/u, '$2');
    out[key] = val;
  }
  return out;
}

function usable(value) {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return PLACEHOLDERS.has(trimmed) ? undefined : trimmed;
}

async function login9Router(baseUrl, password, fetchImpl) {
  const res = await fetchImpl(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password }),
  });
  if (!res.ok) throw new Error(`9router_login_failed:${res.status}`);
  const setCookies =
    typeof res.headers.getSetCookie === 'function'
      ? res.headers.getSetCookie()
      : [res.headers.get('set-cookie')].filter(Boolean);
  const cookie = setCookies.map((c) => c.split(';')[0]).join('; ');
  if (!cookie) throw new Error('9router_login_missing_cookie');
  return cookie;
}

async function ensureProviderNode(baseUrl, authHeaders, { name, prefix, apiType, baseUrl: upstreamBaseUrl, type }, fetchImpl) {
  const listRes = await fetchImpl(`${baseUrl}/api/provider-nodes`, { headers: authHeaders });
  if (!listRes.ok) throw new Error(`9router_list_provider_nodes_failed:${listRes.status}`);
  const data = await listRes.json();
  const list = data.nodes ?? (Array.isArray(data) ? data : []);
  const existing = list.find(
    (item) => item.prefix === prefix || (item.name === name && item.type === type),
  );
  if (existing) return { action: 'kept', id: existing.id, name: existing.name, prefix: existing.prefix };

  const createRes = await fetchImpl(`${baseUrl}/api/provider-nodes`, {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({ name, prefix, apiType, baseUrl: upstreamBaseUrl, type }),
  });
  if (!createRes.ok) throw new Error(`9router_create_provider_node_failed:${prefix}:${createRes.status}`);
  const created = await createRes.json();
  const node = created.node ?? created;
  if (!node?.id) throw new Error(`9router_create_provider_node_missing_id:${prefix}`);
  return { action: 'created', id: node.id, name: node.name ?? name, prefix: node.prefix ?? prefix };
}

async function ensureProvider(baseUrl, authHeaders, { provider, name, apiKey, providerSpecificData }, fetchImpl) {
  const listRes = await fetchImpl(`${baseUrl}/api/providers`, { headers: authHeaders });
  if (!listRes.ok) throw new Error(`9router_list_providers_failed:${listRes.status}`);
  const data = await listRes.json();
  const list = data.connections ?? data.providers ?? (Array.isArray(data) ? data : []);
  const existing = list.find((item) => item.provider === provider && item.name === name);
  if (existing) return { action: 'kept', id: existing.id, provider, name };

  const createRes = await fetchImpl(`${baseUrl}/api/providers`, {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({
      provider,
      name,
      apiKey,
      ...(providerSpecificData ? { providerSpecificData } : {}),
    }),
  });
  if (!createRes.ok) throw new Error(`9router_create_provider_failed:${provider}:${createRes.status}`);
  const created = await createRes.json();
  return { action: 'created', id: created.id ?? created.connection?.id ?? 'ok', provider, name };
}

async function ensureCombo(baseUrl, authHeaders, { name, models, kind = 'fallback' }, fetchImpl) {
  const listRes = await fetchImpl(`${baseUrl}/api/combos`, { headers: authHeaders });
  if (!listRes.ok) throw new Error(`9router_list_combos_failed:${listRes.status}`);
  const data = await listRes.json();
  const list = data.combos ?? (Array.isArray(data) ? data : []);
  const existing = list.find((item) => item.name === name);
  if (existing) {
    const same =
      (existing.kind === undefined || existing.kind === kind) &&
      Array.isArray(existing.models) &&
      existing.models.length === models.length &&
      existing.models.every((m, idx) => m === models[idx]);
    if (same) return { action: 'kept', id: existing.id, name, models };
    const putRes = await fetchImpl(`${baseUrl}/api/combos/${encodeURIComponent(existing.id)}`, {
      method: 'PUT',
      headers: authHeaders,
      body: JSON.stringify({ name, kind, models }),
    });
    if (!putRes.ok) throw new Error(`9router_update_combo_failed:${name}:${putRes.status}`);
    return { action: 'updated', id: existing.id, name, models };
  }
  const createRes = await fetchImpl(`${baseUrl}/api/combos`, {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({ name, kind, models }),
  });
  if (!createRes.ok) throw new Error(`9router_create_combo_failed:${name}:${createRes.status}`);
  const created = await createRes.json();
  return { action: 'created', id: created.id ?? created.combo?.id ?? 'ok', name, models };
}

async function ensureSecuritySettings(baseUrl, authHeaders, fetchImpl) {
  const res = await fetchImpl(`${baseUrl}/api/settings`, {
    method: 'PATCH',
    headers: authHeaders,
    body: JSON.stringify({
      requireLogin: true,
      requireApiKey: true,
      enableRequestLogs: false,
    }),
  });
  if (res.status === 404) return { enforced: false };
  if (!res.ok) throw new Error(`9router_security_settings_failed:${res.status}`);
  return { enforced: true };
}

async function ensureAlias(baseUrl, authHeaders, { alias, model }, fetchImpl) {
  const res = await fetchImpl(`${baseUrl}/api/models/alias`, {
    method: 'PUT',
    headers: authHeaders,
    body: JSON.stringify({ alias, model }),
  });
  if (!res.ok) throw new Error(`9router_alias_failed:${alias}:${res.status}`);
  return { alias, model };
}

const DEFAULT_CHAT_MODEL = 'gemini-3.8-flash';
const DEFAULT_CHAT_FALLBACK_MODELS = 'gemini-3.6-flash,gemini-3.5-flash-lite';
const DEFAULT_DEEPSEEK_MODEL = 'deepseek/deepseek-chat';
const DEFAULT_GEMINI_FALLBACK_FOR_DEEPSEEK = [
  'gemini/gemini-3.8-flash',
  'gemini/gemini-3.6-flash',
  'gemini/gemini-3.5-flash-lite',
];
const DISABLED_FALLBACK_RE = /^(?:none|off|false|disabled)$/iu;

export function normalizeProviderModel(rawModel, defaultProvider = 'gemini') {
  const clean = usable(rawModel);
  if (!clean || /\s/u.test(clean)) return undefined;
  const slash = clean.indexOf('/');
  if (slash > 0 && slash < clean.length - 1) {
    return `${clean.slice(0, slash).toLowerCase()}/${clean.slice(slash + 1)}`;
  }
  if (slash >= 0) return undefined;
  return `${defaultProvider}/${clean}`;
}

export function parseChatFallbackModels(rawFallback, defaultProvider = 'gemini') {
  const raw = usable(rawFallback);
  if (raw && DISABLED_FALLBACK_RE.test(raw)) return [];
  const source = raw || DEFAULT_CHAT_FALLBACK_MODELS;
  const models = [];
  for (const part of source.split(',')) {
    const normalized = normalizeProviderModel(part, defaultProvider);
    if (normalized && !models.includes(normalized)) models.push(normalized);
  }
  return models;
}

export async function provisionSpeech({
  envPath = join(ROOT, 'infra', '.env'),
  envOverrides = {},
  fetchImpl = globalThis.fetch,
  log = console.log,
} = {}) {
  const fileText = await readFile(envPath, 'utf8').catch(() => '');
  const env = { ...parseEnv(fileText), ...envOverrides };

  const port = env.NINE_ROUTER_PORT || '20138';
  const baseUrl = (env.NINE_ROUTER_ADMIN_URL || `http://127.0.0.1:${port}`).replace(/\/+$/u, '');
  const password = usable(env.NINE_ROUTER_INITIAL_PASSWORD);
  if (!password) throw new Error('missing_9router_initial_password');

  const cookie = await login9Router(baseUrl, password, fetchImpl);
  const authHeaders = { 'Content-Type': 'application/json', Cookie: cookie };

  const summary = { nodes: [], providers: [], combos: [], aliases: [], skipped: [], securityEnforced: false };
  const sec = await ensureSecuritySettings(baseUrl, authHeaders, fetchImpl);
  summary.securityEnforced = sec.enforced;

  // 0. Primary Chat provider (`saul-chat`): supports either `gemini` (Google AI Studio) or `deepseek`
  // as primary, with ordered cross-provider fallback (never prints secrets or uses ?key= URLs).
  const googleKey = usable(env.SAUL_GOOGLE_API_KEY);
  const deepseekKey = usable(env.SAUL_DEEPSEEK_API_KEY);
  const deepseekModel = normalizeProviderModel(env.SAUL_DEEPSEEK_MODEL || DEFAULT_DEEPSEEK_MODEL, 'deepseek');
  const chatProvider = (usable(env.SAUL_CHAT_PROVIDER) || 'gemini').toLowerCase();
  const rawChatFallback = usable(env.SAUL_CHAT_FALLBACK_MODEL);
  const fallbackDisabled = Boolean(rawChatFallback && DISABLED_FALLBACK_RE.test(rawChatFallback));

  if (deepseekKey) {
    summary.providers.push(
      await ensureProvider(
        baseUrl,
        authHeaders,
        {
          provider: 'deepseek',
          name: 'Saul DeepSeek',
          apiKey: deepseekKey,
        },
        fetchImpl,
      ),
    );
  }

  if (googleKey) {
    summary.providers.push(
      await ensureProvider(
        baseUrl,
        authHeaders,
        {
          provider: 'gemini',
          name: 'Saul Google AI Studio',
          apiKey: googleKey,
        },
        fetchImpl,
      ),
    );
  }

  if (chatProvider === 'deepseek') {
    if (deepseekKey) {
      const primaryModel =
        normalizeProviderModel(usable(env.SAUL_CHAT_MODEL) || deepseekModel || DEFAULT_DEEPSEEK_MODEL, 'deepseek') ||
        DEFAULT_DEEPSEEK_MODEL;
      const chatFallbacks = fallbackDisabled
        ? []
        : rawChatFallback
          ? parseChatFallbackModels(rawChatFallback, 'gemini')
          : googleKey
            ? [...DEFAULT_GEMINI_FALLBACK_FOR_DEEPSEEK]
            : [];
      const comboModels = [...new Set([primaryModel, ...chatFallbacks])];
      summary.combos.push(
        await ensureCombo(baseUrl, authHeaders, { name: 'saul-chat', kind: 'fallback', models: comboModels }, fetchImpl),
      );
      summary.aliases.push(
        await ensureAlias(baseUrl, authHeaders, { alias: 'saul-chat', model: primaryModel }, fetchImpl),
      );
    } else {
      summary.skipped.push('saul-chat (SAUL_DEEPSEEK_API_KEY missing)');
    }
  } else if (chatProvider === 'gemini') {
    if (googleKey) {
      const chatModel = usable(env.SAUL_CHAT_MODEL) || DEFAULT_CHAT_MODEL;
      const chatFallbacks = parseChatFallbackModels(rawChatFallback, 'gemini');
      if (deepseekKey && !fallbackDisabled && deepseekModel && !chatFallbacks.includes(deepseekModel)) {
        chatFallbacks.push(deepseekModel);
      }
      const primaryModel = normalizeProviderModel(chatModel, 'gemini') || `gemini/${DEFAULT_CHAT_MODEL}`;
      const comboModels = [...new Set([primaryModel, ...chatFallbacks])];
      summary.combos.push(
        await ensureCombo(baseUrl, authHeaders, { name: 'saul-chat', kind: 'fallback', models: comboModels }, fetchImpl),
      );
      summary.aliases.push(
        await ensureAlias(baseUrl, authHeaders, { alias: 'saul-chat', model: primaryModel }, fetchImpl),
      );
    } else {
      summary.skipped.push('saul-chat (SAUL_GOOGLE_API_KEY missing)');
    }
  }

  // 1. Self-hosted ASR bridge (`saul-asr` -> 127.0.0.1:20129 inside 9Router container).
  const asrBridgeKey = usable(env.SAUL_ASR_BRIDGE_KEY);
  const asrModel = usable(env.SAUL_ASR_MODEL) || 'qwen-audio-3.0-asr-flash';
  const asrBridgePort = env.SAUL_ASR_BRIDGE_PORT || '20129';
  if (asrBridgeKey) {
    summary.providers.push(
      await ensureProvider(
        baseUrl,
        authHeaders,
        {
          provider: 'selfhosted-stt',
          name: 'Saul ASR Bridge',
          apiKey: asrBridgeKey,
          providerSpecificData: { baseUrl: `http://127.0.0.1:${asrBridgePort}/v1/audio/transcriptions` },
        },
        fetchImpl,
      ),
    );
    summary.aliases.push(
      await ensureAlias(baseUrl, authHeaders, { alias: 'saul-asr', model: `selfhosted-stt/${asrModel}` }, fetchImpl),
    );
  } else {
    summary.skipped.push('saul-asr (SAUL_ASR_BRIDGE_KEY missing)');
  }

  // 2. Fish Audio cloud provider (optional until user supplies SAUL_FISH_AUDIO_API_KEY).
  const fishKey = usable(env.SAUL_FISH_AUDIO_API_KEY);
  if (fishKey) {
    summary.providers.push(
      await ensureProvider(
        baseUrl,
        authHeaders,
        {
          provider: 'fish-audio',
          name: 'Saul Fish Audio',
          apiKey: fishKey,
        },
        fetchImpl,
      ),
    );
  } else {
    summary.skipped.push('fish-audio (SAUL_FISH_AUDIO_API_KEY missing)');
  }

  // 3. Self-hosted TTS bridge (`saul-tts` -> 127.0.0.1:20130 inside 9Router container).
  const ttsBridgeKey = usable(env.SAUL_TTS_BRIDGE_KEY);
  const ttsBridgePort = env.SAUL_TTS_BRIDGE_PORT || '20130';
  if (ttsBridgeKey) {
    summary.providers.push(
      await ensureProvider(
        baseUrl,
        authHeaders,
        {
          provider: 'selfhosted-tts',
          name: 'Saul TTS Bridge',
          apiKey: ttsBridgeKey,
          providerSpecificData: { baseUrl: `http://127.0.0.1:${ttsBridgePort}/v1/audio/speech` },
        },
        fetchImpl,
      ),
    );
    summary.aliases.push(
      await ensureAlias(baseUrl, authHeaders, { alias: 'saul-tts', model: 'selfhosted-tts/saul-tts/saul-v1' }, fetchImpl),
    );
  } else {
    summary.skipped.push('saul-tts (SAUL_TTS_BRIDGE_KEY missing)');
  }

  // 4. OpenAI-compatible Vision route (`saul-vision` -> DashScope `qwen3-vl-plus` by default; reuses SAUL_DASHSCOPE_API_KEY).
  const visionApiKey = usable(env.SAUL_VISION_API_KEY) || usable(env.SAUL_DASHSCOPE_API_KEY);
  const visionBaseUrl = (
    usable(env.SAUL_VISION_BASE_URL) || 'https://dashscope.aliyuncs.com/compatible-mode/v1'
  ).replace(/\/+$/u, '');
  const visionModel = usable(env.SAUL_VISION_MODEL) || 'qwen3-vl-plus';
  if (visionApiKey) {
    const node = await ensureProviderNode(
      baseUrl,
      authHeaders,
      {
        name: 'Saul Vision',
        prefix: 'saul-vision',
        apiType: 'chat',
        baseUrl: visionBaseUrl,
        type: 'openai-compatible',
      },
      fetchImpl,
    );
    summary.nodes.push(node);
    summary.providers.push(
      await ensureProvider(
        baseUrl,
        authHeaders,
        {
          provider: node.id,
          name: 'Saul Vision Upstream',
          apiKey: visionApiKey,
        },
        fetchImpl,
      ),
    );
    summary.aliases.push(
      await ensureAlias(baseUrl, authHeaders, { alias: 'saul-vision', model: `${node.id}/${visionModel}` }, fetchImpl),
    );
  } else {
    summary.skipped.push('saul-vision (SAUL_VISION_API_KEY / SAUL_DASHSCOPE_API_KEY missing)');
  }

  log(
    `[speech-provision] security=${summary.securityEnforced} nodes=${summary.nodes.length} providers=${summary.providers.length} combos=${summary.combos.length} aliases=${summary.aliases.length} skipped=${summary.skipped.length}`,
  );
  return summary;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  await provisionSpeech();
}
