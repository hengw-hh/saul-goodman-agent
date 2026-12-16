import assert from 'node:assert/strict';
import test from 'node:test';
import { parseEnv, provisionSpeech } from './provision-9router-speech.mjs';

test('parseEnv parses dotenv safely without expanding secrets', () => {
  const parsed = parseEnv('# comment\nA=123\nB="hello world"\nEMPTY=\n');
  assert.deepEqual(parsed, { A: '123', B: 'hello world', EMPTY: '' });
});

test('provisionSpeech registers ASR/TTS bridges and Fish Audio idempotently without leaking secrets', async () => {
  const providers = [];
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
    assert.equal(init.headers?.Cookie, 'nine_session=abc');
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

  const envOverrides = {
    NINE_ROUTER_INITIAL_PASSWORD: 'admin-password-secret',
    SAUL_ASR_BRIDGE_KEY: 'asr-bridge-secret-012345678901234567890123',
    SAUL_TTS_BRIDGE_KEY: 'tts-bridge-secret-012345678901234567890123',
    SAUL_FISH_AUDIO_API_KEY: 'fish-secret-key-xyz',
  };

  const first = await provisionSpeech({
    envPath: '/nonexistent/.env',
    envOverrides,
    fetchImpl: mockFetch,
    log: (m) => logs.push(m),
  });
  assert.equal(first.providers.length, 3);
  assert.equal(first.providers.every((p) => p.action === 'created'), true);
  assert.equal(aliases['saul-asr'], 'selfhosted-stt/qwen-audio-3.0-asr-flash');
  assert.equal(aliases['saul-tts'], 'selfhosted-tts/saul-tts/saul-v1');

  // Second run is idempotent: providers are kept, not duplicated.
  const second = await provisionSpeech({
    envPath: '/nonexistent/.env',
    envOverrides,
    fetchImpl: mockFetch,
    log: (m) => logs.push(m),
  });
  assert.equal(second.providers.every((p) => p.action === 'kept'), true);
  assert.equal(providers.length, 3);

  // Never logs secret values.
  for (const line of logs) {
    assert.equal(line.includes('admin-password-secret'), false);
    assert.equal(line.includes('fish-secret-key-xyz'), false);
    assert.equal(line.includes('asr-bridge-secret'), false);
  }
});
