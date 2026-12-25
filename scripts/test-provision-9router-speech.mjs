import assert from 'node:assert/strict';
import test from 'node:test';
import { normalizeProviderModel, parseChatFallbackModels, parseEnv, provisionSpeech } from './provision-9router-speech.mjs';

test('parseEnv parses dotenv safely without expanding secrets', () => {
  const parsed = parseEnv('# comment\nA=123\nB="hello world"\nEMPTY=\n');
  assert.deepEqual(parsed, { A: '123', B: 'hello world', EMPTY: '' });
});

test('provisionSpeech registers Google AI Studio chat, ASR/TTS bridges, Fish Audio, Vision, and security settings idempotently without leaking secrets', async () => {
  const nodes = [];
  const providers = [];
  const combos = [{ id: 'combo-chat-1', name: 'saul-chat', models: ['deepseek/deepseek-chat'] }];
  const aliases = {};
  const settings = {};
  const logs = [];

  const mockFetch = async (url, init = {}) => {
    const path = new URL(url).pathname;
    if (path === '/api/auth/login') {
      return new Response('{"ok":true}', {
        status: 200,
        headers: { 'set-cookie': 'nine_session=abc; Path=/; HttpOnly' },
      });
    }
    assert.equal(init.headers?.Cookie, 'nine_session=abc');
    if (path === '/api/settings' && init.method === 'PATCH') {
      Object.assign(settings, JSON.parse(init.body));
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }
    if (path === '/api/combos' && (!init.method || init.method === 'GET')) {
      return new Response(JSON.stringify({ combos }), { status: 200 });
    }
    if (path === '/api/combos/combo-chat-1' && init.method === 'PUT') {
      const body = JSON.parse(init.body);
      combos[0] = { ...combos[0], ...body };
      return new Response(JSON.stringify(combos[0]), { status: 200 });
    }
    if (path === '/api/provider-nodes' && (!init.method || init.method === 'GET')) {
      return new Response(JSON.stringify({ nodes }), { status: 200 });
    }
    if (path === '/api/provider-nodes' && init.method === 'POST') {
      const body = JSON.parse(init.body);
      const node = { id: `openai-compatible-chat-node-${nodes.length + 1}`, ...body };
      nodes.push(node);
      return new Response(JSON.stringify({ node }), { status: 201 });
    }
    if (path === '/api/providers' && (!init.method || init.method === 'GET')) {
      return new Response(JSON.stringify({ connections: providers }), { status: 200 });
    }
    if (path === '/api/providers' && init.method === 'POST') {
      const body = JSON.parse(init.body);
      const rec = { id: `id-${providers.length + 1}`, ...body };
      providers.push(rec);
      return new Response(JSON.stringify(rec), { status: 201 });
    }
    if (path === '/api/models/alias' && init.method === 'PUT') {
      const body = JSON.parse(init.body);
      aliases[body.alias] = body.model;
      return new Response(JSON.stringify({ success: true }), { status: 200 });
    }
    return new Response('not found', { status: 404 });
  };

  const fakeGoogleKey = ['AQ', 'test-google-studio-key-0123456789'].join('.');
  const envOverrides = {
    NINE_ROUTER_INITIAL_PASSWORD: 'admin-password-secret',
    SAUL_GOOGLE_API_KEY: fakeGoogleKey,
    SAUL_ASR_BRIDGE_KEY: 'asr-bridge-secret-012345678901234567890123',
    SAUL_TTS_BRIDGE_KEY: 'tts-bridge-secret-012345678901234567890123',
    SAUL_FISH_AUDIO_API_KEY: 'fish-secret-key-xyz',
    SAUL_DASHSCOPE_API_KEY: 'dashscope-secret-key-xyz',
  };

  const first = await provisionSpeech({
    envPath: '/nonexistent/.env',
    envOverrides,
    fetchImpl: mockFetch,
    log: (m) => logs.push(m),
  });
  assert.equal(first.securityEnforced, true);
  assert.equal(settings.requireLogin, true);
  assert.equal(settings.requireApiKey, true);
  assert.equal(settings.enableRequestLogs, false);
  assert.equal(first.nodes.length, 1);
  assert.equal(first.nodes[0].action, 'created');
  assert.equal(first.providers.length, 5);
  assert.equal(first.providers.every((p) => p.action === 'created'), true);
  assert.equal(first.combos[0].action, 'updated');
  assert.deepEqual(combos[0].models, [
    'gemini/gemini-3.8-flash',
    'gemini/gemini-3.6-flash',
    'gemini/gemini-3.5-flash-lite',
  ]);
  assert.equal(aliases['saul-chat'], 'gemini/gemini-3.8-flash');
  assert.equal(aliases['saul-asr'], 'selfhosted-stt/qwen-audio-3.0-asr-flash');
  assert.equal(aliases['saul-tts'], 'selfhosted-tts/saul-tts/saul-v1');
  assert.equal(aliases['saul-vision'], 'openai-compatible-chat-node-1/qwen3-vl-plus');

  // Second run is idempotent: nodes, providers, and combos are kept, not duplicated.
  const second = await provisionSpeech({
    envPath: '/nonexistent/.env',
    envOverrides,
    fetchImpl: mockFetch,
    log: (m) => logs.push(m),
  });
  assert.equal(second.nodes.every((n) => n.action === 'kept'), true);
  assert.equal(second.providers.every((p) => p.action === 'kept'), true);
  assert.equal(second.combos.every((c) => c.action === 'kept'), true);
  assert.equal(nodes.length, 1);
  assert.equal(providers.length, 5);

  // Never logs secret values.
  for (const line of logs) {
    assert.equal(line.includes('admin-password-secret'), false);
    assert.equal(line.includes('AQ.test-google-studio-key'), false);
    assert.equal(line.includes('fish-secret-key-xyz'), false);
    assert.equal(line.includes('asr-bridge-secret'), false);
    assert.equal(line.includes('dashscope-secret-key-xyz'), false);
  }
});

test('provisionSpeech honors an explicit SAUL_CHAT_FALLBACK_MODEL env override cleanly', async () => {
  const combos = [{ id: 'combo-chat-1', name: 'saul-chat', models: ['gemini/gemini-3.8-flash'] }];
  const providers = [];
  const aliases = {};
  const mockFetch = async (url, init = {}) => {
    const path = new URL(url).pathname;
    if (path === '/api/auth/login') {
      return new Response('{"ok":true}', {
        status: 200,
        headers: { 'set-cookie': 'nine_session=abc; Path=/; HttpOnly' },
      });
    }
    if (path === '/api/settings' && init.method === 'PATCH') {
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }
    if (path === '/api/combos' && (!init.method || init.method === 'GET')) {
      return new Response(JSON.stringify({ combos }), { status: 200 });
    }
    if (path === '/api/combos/combo-chat-1' && init.method === 'PUT') {
      combos[0] = { ...combos[0], ...JSON.parse(init.body) };
      return new Response(JSON.stringify(combos[0]), { status: 200 });
    }
    if (path === '/api/providers' && (!init.method || init.method === 'GET')) {
      return new Response(JSON.stringify({ connections: providers }), { status: 200 });
    }
    if (path === '/api/providers' && init.method === 'POST') {
      const rec = { id: `id-${providers.length + 1}`, ...JSON.parse(init.body) };
      providers.push(rec);
      return new Response(JSON.stringify(rec), { status: 201 });
    }
    if (path === '/api/models/alias' && init.method === 'PUT') {
      const body = JSON.parse(init.body);
      aliases[body.alias] = body.model;
      return new Response(JSON.stringify({ success: true }), { status: 200 });
    }
    return new Response('not found', { status: 404 });
  };

  const fakeGoogleKey = ['AQ', 'test-google-studio-key-override-0123'].join('.');
  const res = await provisionSpeech({
    envPath: '/nonexistent/.env',
    envOverrides: {
      NINE_ROUTER_INITIAL_PASSWORD: 'admin-password-secret',
      SAUL_GOOGLE_API_KEY: fakeGoogleKey,
      SAUL_CHAT_FALLBACK_MODEL: 'gemini-2.5-flash',
    },
    fetchImpl: mockFetch,
    log: () => {},
  });
  assert.equal(res.combos[0].action, 'updated');
  assert.deepEqual(combos[0].models, ['gemini/gemini-3.8-flash', 'gemini/gemini-2.5-flash']);
  assert.equal(aliases['saul-chat'], 'gemini/gemini-3.8-flash');

  // Explicit "none" disables fallback cleanly for strict single-model pinning.
  const pinned = await provisionSpeech({
    envPath: '/nonexistent/.env',
    envOverrides: {
      NINE_ROUTER_INITIAL_PASSWORD: 'admin-password-secret',
      SAUL_GOOGLE_API_KEY: fakeGoogleKey,
      SAUL_CHAT_FALLBACK_MODEL: 'none',
    },
    fetchImpl: mockFetch,
    log: () => {},
  });
  assert.equal(pinned.combos[0].action, 'updated');
  assert.deepEqual(combos[0].models, ['gemini/gemini-3.8-flash']);
  assert.equal(aliases['saul-chat'], 'gemini/gemini-3.8-flash');
});

test('normalizeProviderModel and parseChatFallbackModels support bare Gemini names and cross-provider models', () => {
  assert.equal(normalizeProviderModel('gemini-3.6-flash'), 'gemini/gemini-3.6-flash');
  assert.equal(normalizeProviderModel('deepseek/deepseek-chat'), 'deepseek/deepseek-chat');
  assert.equal(normalizeProviderModel('DeepSeek/deepseek-chat'), 'deepseek/deepseek-chat');
  assert.equal(normalizeProviderModel('bad model id'), undefined);
  assert.deepEqual(parseChatFallbackModels('gemini-3.6-flash, deepseek/deepseek-chat'), [
    'gemini/gemini-3.6-flash',
    'deepseek/deepseek-chat',
  ]);
  assert.deepEqual(parseChatFallbackModels('none'), []);
});

test('provisionSpeech registers DeepSeek provider and appends 4th-tier cross-provider fallback idempotently without leaking secrets', async () => {
  const providers = [];
  const combos = [{ id: 'combo-chat-1', name: 'saul-chat', models: ['gemini/gemini-3.8-flash'] }];
  const aliases = {};
  const logs = [];

  const mockFetch = async (url, init = {}) => {
    const path = new URL(url).pathname;
    if (path === '/api/auth/login') {
      return new Response('{"ok":true}', {
        status: 200,
        headers: { 'set-cookie': 'nine_session=abc; Path=/; HttpOnly' },
      });
    }
    if (path === '/api/settings' && init.method === 'PATCH') {
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }
    if (path === '/api/combos' && (!init.method || init.method === 'GET')) {
      return new Response(JSON.stringify({ combos }), { status: 200 });
    }
    if (path === '/api/combos/combo-chat-1' && init.method === 'PUT') {
      combos[0] = { ...combos[0], ...JSON.parse(init.body) };
      return new Response(JSON.stringify(combos[0]), { status: 200 });
    }
    if (path === '/api/providers' && (!init.method || init.method === 'GET')) {
      return new Response(JSON.stringify({ connections: providers }), { status: 200 });
    }
    if (path === '/api/providers' && init.method === 'POST') {
      const rec = { id: `id-${providers.length + 1}`, ...JSON.parse(init.body) };
      providers.push(rec);
      return new Response(JSON.stringify(rec), { status: 201 });
    }
    if (path === '/api/models/alias' && init.method === 'PUT') {
      const body = JSON.parse(init.body);
      aliases[body.alias] = body.model;
      return new Response(JSON.stringify({ success: true }), { status: 200 });
    }
    return new Response('not found', { status: 404 });
  };

  const fakeGoogleKey = ['AQ', 'test-google-key-ds-0123456789'].join('.');
  const fakeDeepSeekKey = ['sk', 'test-deepseek-secret-0123456789'].join('-');
  const envOverrides = {
    NINE_ROUTER_INITIAL_PASSWORD: 'admin-password-secret',
    SAUL_GOOGLE_API_KEY: fakeGoogleKey,
    SAUL_DEEPSEEK_API_KEY: fakeDeepSeekKey,
  };

  const first = await provisionSpeech({
    envPath: '/nonexistent/.env',
    envOverrides,
    fetchImpl: mockFetch,
    log: (m) => logs.push(m),
  });
  assert.equal(first.combos[0].action, 'updated');
  assert.equal(combos[0].kind, 'fallback');
  assert.deepEqual(combos[0].models, [
    'gemini/gemini-3.8-flash',
    'gemini/gemini-3.6-flash',
    'gemini/gemini-3.5-flash-lite',
    'deepseek/deepseek-chat',
  ]);
  assert.equal(providers.some((p) => p.provider === 'deepseek' && p.name === 'Saul DeepSeek'), true);

  const second = await provisionSpeech({
    envPath: '/nonexistent/.env',
    envOverrides,
    fetchImpl: mockFetch,
    log: (m) => logs.push(m),
  });
  assert.equal(second.combos[0].action, 'kept');
  assert.equal(second.providers.every((p) => p.action === 'kept'), true);

  // Explicit 2-tier cross-provider override works without duplicating DeepSeek.
  await provisionSpeech({
    envPath: '/nonexistent/.env',
    envOverrides: {
      ...envOverrides,
      SAUL_CHAT_FALLBACK_MODEL: 'deepseek/deepseek-chat',
    },
    fetchImpl: mockFetch,
    log: (m) => logs.push(m),
  });
  assert.deepEqual(combos[0].models, ['gemini/gemini-3.8-flash', 'deepseek/deepseek-chat']);

  // Explicit "none" disables fallback including DeepSeek.
  await provisionSpeech({
    envPath: '/nonexistent/.env',
    envOverrides: {
      ...envOverrides,
      SAUL_CHAT_FALLBACK_MODEL: 'none',
    },
    fetchImpl: mockFetch,
    log: (m) => logs.push(m),
  });
  assert.deepEqual(combos[0].models, ['gemini/gemini-3.8-flash']);

  for (const line of logs) {
    assert.equal(line.includes(fakeDeepSeekKey), false);
    assert.equal(line.includes(fakeGoogleKey), false);
  }
});

test('provisionSpeech supports SAUL_CHAT_PROVIDER=deepseek primary with automatic Gemini 3-tier fallback', async () => {
  const providers = [];
  const combos = [{ id: 'combo-chat-1', name: 'saul-chat', models: ['gemini/gemini-3.8-flash'] }];
  const aliases = {};
  const logs = [];

  const mockFetch = async (url, init = {}) => {
    const path = new URL(url).pathname;
    if (path === '/api/auth/login') {
      return new Response('{"ok":true}', {
        status: 200,
        headers: { 'set-cookie': 'nine_session=abc; Path=/; HttpOnly' },
      });
    }
    if (path === '/api/settings' && init.method === 'PATCH') {
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }
    if (path === '/api/combos' && (!init.method || init.method === 'GET')) {
      return new Response(JSON.stringify({ combos }), { status: 200 });
    }
    if (path === '/api/combos/combo-chat-1' && init.method === 'PUT') {
      combos[0] = { ...combos[0], ...JSON.parse(init.body) };
      return new Response(JSON.stringify(combos[0]), { status: 200 });
    }
    if (path === '/api/providers' && (!init.method || init.method === 'GET')) {
      return new Response(JSON.stringify({ connections: providers }), { status: 200 });
    }
    if (path === '/api/providers' && init.method === 'POST') {
      const rec = { id: `id-${providers.length + 1}`, ...JSON.parse(init.body) };
      providers.push(rec);
      return new Response(JSON.stringify(rec), { status: 201 });
    }
    if (path === '/api/models/alias' && init.method === 'PUT') {
      const body = JSON.parse(init.body);
      aliases[body.alias] = body.model;
      return new Response(JSON.stringify({ success: true }), { status: 200 });
    }
    return new Response('not found', { status: 404 });
  };

  const fakeGoogleKey = ['AQ', 'test-google-key-fb-0123456789'].join('.');
  const fakeDeepSeekKey = ['sk', 'test-deepseek-primary-0123456789'].join('-');
  const res = await provisionSpeech({
    envPath: '/nonexistent/.env',
    envOverrides: {
      NINE_ROUTER_INITIAL_PASSWORD: 'admin-password-secret',
      SAUL_CHAT_PROVIDER: 'deepseek',
      SAUL_CHAT_MODEL: 'deepseek-chat',
      SAUL_DEEPSEEK_API_KEY: fakeDeepSeekKey,
      SAUL_GOOGLE_API_KEY: fakeGoogleKey,
    },
    fetchImpl: mockFetch,
    log: (m) => logs.push(m),
  });

  assert.equal(res.combos[0].action, 'updated');
  assert.equal(combos[0].kind, 'fallback');
  assert.deepEqual(combos[0].models, [
    'deepseek/deepseek-chat',
    'gemini/gemini-3.8-flash',
    'gemini/gemini-3.6-flash',
    'gemini/gemini-3.5-flash-lite',
  ]);
  assert.equal(aliases['saul-chat'], 'deepseek/deepseek-chat');
  assert.equal(providers.some((p) => p.provider === 'deepseek'), true);
  assert.equal(providers.some((p) => p.provider === 'gemini'), true);

  for (const line of logs) {
    assert.equal(line.includes(fakeDeepSeekKey), false);
    assert.equal(line.includes(fakeGoogleKey), false);
  }
});
