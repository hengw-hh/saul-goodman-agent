#!/usr/bin/env node
// Saul Web — zero-dependency Node 24 server.
// Serves the static strip-mall law office UI and proxies chat to the OpenClaw gateway.
// The gateway token stays server-side: it is never written into any response body or header.

import { createServer as createHttpServer } from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { dirname, extname, join, normalize, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, '..', '..');

export const DEFAULT_SESSION_KEY = 'agent:main:main';
const PLACEHOLDER_VALUES = new Set(['', 'replace-via-init-saul', 'changeme', 'replace-me']);
const SESSION_KEY_RE = /^[A-Za-z0-9:_.\-]{1,160}$/u;
const MAX_BODY_BYTES = 1024 * 1024;
const MAX_MESSAGES = 60;
const MAX_CONTENT_CHARS = 32_000;
const ALLOWED_ROLES = new Set(['system', 'user', 'assistant']);

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.png': 'image/png',
  '.webmanifest': 'application/manifest+json',
  '.txt': 'text/plain; charset=utf-8',
};

export const SECURITY_HEADERS = Object.freeze({
  'Content-Security-Policy': [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self'",
    "img-src 'self' data:",
    "font-src 'self'",
    "connect-src 'self'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
  ].join('; '),
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=()',
});

/** Parse a dotenv-style file into a plain object (no expansion, no exports). */
export function parseEnvFile(text) {
  const out = {};
  for (const raw of String(text).split(/\r?\n/u)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim().replace(/^export\s+/u, '');
    let value = line.slice(eq + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    out[key] = value;
  }
  return out;
}

function usable(value) {
  if (typeof value !== 'string') return undefined;
  const v = value.trim();
  return PLACEHOLDER_VALUES.has(v) ? undefined : v;
}

function readEnvFileSafe(path) {
  if (!path) return {};
  try {
    return parseEnvFile(readFileSync(path, 'utf8'));
  } catch {
    return {};
  }
}

/** Build the runtime config. Every option can be injected for tests. */
export function resolveConfig(options = {}) {
  const env = options.env ?? process.env;
  const envFile = options.envFile === undefined ? join(REPO_ROOT, 'infra', '.env') : options.envFile;
  const port = Number(options.port ?? env.SAUL_WEB_PORT ?? 18800);
  const openclawUrl = String(options.openclawUrl ?? env.OPENCLAW_URL ?? 'http://127.0.0.1:18799').replace(/\/+$/u, '');
  return {
    host: options.host ?? env.SAUL_WEB_HOST ?? '127.0.0.1',
    port: Number.isFinite(port) ? port : 18800,
    openclawUrl,
    controlUiUrl: options.controlUiUrl ?? env.OPENCLAW_CONTROL_UI_URL ?? `${openclawUrl}/`,
    publicDir: options.publicDir ?? join(HERE, 'public'),
    upstreamTimeoutMs: options.upstreamTimeoutMs ?? 120_000,
    healthTimeoutMs: options.healthTimeoutMs ?? 2_500,
    /** Re-read lazily so a freshly initialised infra/.env is picked up without restart. */
    getToken() {
      return usable(options.token) ?? usable(env.OPENCLAW_GATEWAY_TOKEN) ?? usable(readEnvFileSafe(envFile).OPENCLAW_GATEWAY_TOKEN);
    },
    isModelConfigured() {
      if (typeof options.modelConfigured === 'boolean') return options.modelConfigured;
      return Boolean(usable(env.SAUL_9ROUTER_API_KEY) ?? usable(readEnvFileSafe(envFile).SAUL_9ROUTER_API_KEY));
    },
  };
}

function send(res, status, body, headers = {}) {
  if (res.headersSent) {
    res.end();
    return;
  }
  const isJson = typeof body !== 'string' && !Buffer.isBuffer(body);
  const payload = isJson ? JSON.stringify(body) : body;
  res.writeHead(status, {
    ...SECURITY_HEADERS,
    'Content-Type': isJson ? 'application/json; charset=utf-8' : 'text/plain; charset=utf-8',
    'Cache-Control': 'no-store',
    ...headers,
  });
  res.end(payload);
}

function sendError(res, status, code, message, extra = {}) {
  send(res, status, { ok: false, error: { code, message, ...extra } });
}

/** Remove any secret occurrence from upstream text before it reaches the browser. */
export function redact(text, secrets) {
  let out = String(text ?? '');
  for (const s of secrets) {
    if (s && s.length >= 4) out = out.split(s).join('[REDACTED]');
  }
  // Generic bearer / sk- shapes, in case upstream echoes another credential.
  out = out.replace(/Bearer\s+[A-Za-z0-9._~+/=-]{8,}/gu, 'Bearer [REDACTED]');
  out = out.replace(/\bsk-[A-Za-z0-9_-]{8,}/gu, 'sk-[REDACTED]');
  return out.slice(0, 600);
}

async function readJsonBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) {
      const err = new Error('payload too large');
      err.status = 413;
      throw err;
    }
    chunks.push(chunk);
  }
  const text = Buffer.concat(chunks).toString('utf8');
  try {
    return JSON.parse(text || '{}');
  } catch {
    const err = new Error('invalid json');
    err.status = 400;
    throw err;
  }
}

function sanitizeMessages(input) {
  if (!Array.isArray(input) || input.length === 0) return null;
  const out = [];
  for (const m of input.slice(-MAX_MESSAGES)) {
    if (!m || typeof m !== 'object') return null;
    if (!ALLOWED_ROLES.has(m.role) || typeof m.content !== 'string') return null;
    out.push({ role: m.role, content: m.content.slice(0, MAX_CONTENT_CHARS) });
  }
  return out;
}

/** Same-origin guard: the server injects a bearer token, so refuse cross-site callers. */
function isSameOrigin(req) {
  const origin = req.headers.origin;
  if (!origin) return true; // non-browser callers (curl, tests) send no Origin
  try {
    return new URL(origin).host === req.headers.host;
  } catch {
    return false;
  }
}

function classifyUpstreamError(status, detail) {
  const d = detail.toLowerCase();
  if (status === 401 || status === 403) {
    return {
      code: 'gateway_unauthorized',
      message: '网关拒绝了这份委托书：OpenClaw Gateway Token 无效或缺失。请检查 infra/.env 或在设置里填写自定义 Token。',
    };
  }
  if (/9router|nine_router|api[ _-]?key|no (model|provider)|model.*not.*(configured|found)|provider.*not.*configured/u.test(d)) {
    return {
      code: 'model_not_configured',
      message: '律所电话线还没接上：9Router 模型 API Key 未配置或无效。请在 infra/.env 设置 SAUL_9ROUTER_API_KEY，或先开启演示模式。',
    };
  }
  if (status === 404) {
    return { code: 'gateway_endpoint_missing', message: 'OpenClaw 网关未开启 /v1/chat/completions 兼容接口。' };
  }
  if (status === 429) {
    return { code: 'rate_limited', message: '客户太多，前台忙不过来（429 限流）。稍后再试。' };
  }
  if (status >= 500) {
    return { code: 'gateway_error', message: `OpenClaw 网关内部错误（HTTP ${status}）。Saul 正在和法官周旋，请稍后再试。` };
  }
  return { code: 'gateway_rejected', message: `OpenClaw 网关拒绝了请求（HTTP ${status}）。` };
}

async function handleHealth(res, config) {
  let gatewayOk = false;
  let gatewayStatus = null;
  try {
    const r = await fetch(`${config.openclawUrl}/healthz`, { signal: AbortSignal.timeout(config.healthTimeoutMs) });
    gatewayStatus = r.status;
    gatewayOk = r.ok;
    await r.body?.cancel().catch(() => {});
  } catch {
    gatewayOk = false;
  }
  send(res, 200, {
    ok: true,
    gatewayOk,
    gatewayStatus,
    modelConfigured: config.isModelConfigured(),
    tokenConfigured: Boolean(config.getToken()),
    port: config.port,
    controlUiUrl: config.controlUiUrl,
    defaultSessionKey: DEFAULT_SESSION_KEY,
  });
}

async function handleChat(req, res, config) {
  if (!isSameOrigin(req)) {
    return sendError(res, 403, 'cross_origin_forbidden', '跨站请求被拒绝：这家律所只接待自己门店的客户。');
  }
  let body;
  try {
    body = await readJsonBody(req);
  } catch (err) {
    return err.status === 413
      ? sendError(res, 413, 'payload_too_large', '卷宗太厚了（请求体超过 1MB）。')
      : sendError(res, 400, 'invalid_json', '请求体不是合法 JSON。');
  }
  const messages = sanitizeMessages(body.messages);
  if (!messages) {
    return sendError(res, 400, 'invalid_messages', 'messages 必须是非空数组，元素为 { role: system|user|assistant, content: string }。');
  }
  const sessionKey = body.sessionKey ?? DEFAULT_SESSION_KEY;
  if (typeof sessionKey !== 'string' || !SESSION_KEY_RE.test(sessionKey)) {
    return sendError(res, 400, 'invalid_session_key', 'sessionKey 只能包含字母、数字以及 : _ . -（最长 160）。');
  }

  const headerToken = usable(String(req.headers['x-saul-gateway-token'] ?? ''));
  const token = headerToken ?? config.getToken();
  if (!token) {
    return sendError(res, 503, 'gateway_token_missing', '尚未配置 OpenClaw Gateway Token：请运行 node scripts/init-saul.mjs、设置 OPENCLAW_GATEWAY_TOKEN，或在设置里填写自定义 Token；也可以先开启演示模式。');
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('upstream timeout')), config.upstreamTimeoutMs);
  // Abort upstream when the browser disconnects (Stop button / tab closed).
  res.on('close', () => {
    if (!res.writableFinished) controller.abort(new Error('client closed'));
  });

  let upstream;
  try {
    upstream = await fetch(`${config.openclawUrl}/v1/chat/completions`, {
      method: 'POST',
      signal: controller.signal,
      headers: {
        'Content-Type': 'application/json',
        Accept: 'text/event-stream',
        Authorization: `Bearer ${token}`,
        'x-openclaw-session-key': sessionKey,
      },
      body: JSON.stringify({ model: 'openclaw', stream: true, messages }),
    });
  } catch (err) {
    clearTimeout(timer);
    if (res.destroyed) return;
    const timedOut = String(err?.cause?.message ?? err?.message ?? '').includes('timeout');
    return sendError(
      res,
      timedOut ? 504 : 502,
      timedOut ? 'gateway_timeout' : 'gateway_unreachable',
      timedOut ? 'OpenClaw 网关响应超时。' : `无法连接 OpenClaw 网关（${config.openclawUrl}）。请确认 docker compose 已启动，或开启演示模式。`,
    );
  }

  if (!upstream.ok) {
    clearTimeout(timer);
    const raw = await upstream.text().catch(() => '');
    let detail = raw;
    try {
      const parsed = JSON.parse(raw);
      detail = parsed?.error?.message ?? parsed?.message ?? parsed?.error ?? raw;
      if (typeof detail !== 'string') detail = JSON.stringify(detail);
    } catch {
      /* keep raw text */
    }
    detail = redact(detail, [token]);
    const { code, message } = classifyUpstreamError(upstream.status, detail);
    const status = upstream.status >= 500 ? 502 : upstream.status;
    return sendError(res, status, code, message, { upstreamStatus: upstream.status, detail });
  }

  const contentType = upstream.headers.get('content-type') ?? 'text/event-stream';
  res.writeHead(200, {
    ...SECURITY_HEADERS,
    'Content-Type': contentType.includes('event-stream') ? 'text/event-stream; charset=utf-8' : contentType,
    'Cache-Control': 'no-store, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.flushHeaders?.();
  try {
    for await (const chunk of upstream.body) {
      if (res.destroyed) break;
      res.write(chunk);
    }
  } catch (err) {
    if (!res.destroyed) {
      const message = String(err?.message ?? 'stream interrupted').includes('client closed') ? 'aborted' : 'stream interrupted';
      res.write(`event: error\ndata: ${JSON.stringify({ error: { code: 'stream_interrupted', message } })}\n\n`);
    }
  } finally {
    clearTimeout(timer);
    if (!res.destroyed) res.end();
  }
}

async function serveStatic(req, res, config, pathname) {
  let decoded;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return sendError(res, 400, 'bad_path', 'bad path');
  }
  if (decoded.includes('\0')) return sendError(res, 400, 'bad_path', 'bad path');
  const rel = decoded === '/' ? 'index.html' : decoded.replace(/^\/+/u, '');
  const root = resolve(config.publicDir);
  const file = resolve(root, normalize(rel));
  if (file !== root && !file.startsWith(root + sep)) {
    return sendError(res, 404, 'not_found', 'Not found');
  }
  try {
    const info = await stat(file);
    if (!info.isFile()) throw new Error('not a file');
    const data = await readFile(file);
    const type = MIME[extname(file).toLowerCase()] ?? 'application/octet-stream';
    res.writeHead(200, {
      ...SECURITY_HEADERS,
      'Content-Type': type,
      'Content-Length': data.length,
      'Cache-Control': 'no-cache',
    });
    res.end(req.method === 'HEAD' ? undefined : data);
  } catch {
    sendError(res, 404, 'not_found', 'Not found — 这份卷宗不在柜子里。');
  }
}

/** Create (but do not start) the HTTP server. */
export function createSaulWebServer(options = {}) {
  const config = resolveConfig(options);
  const server = createHttpServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://localhost');
      const { pathname } = url;
      if (pathname === '/api/health') {
        if (req.method !== 'GET' && req.method !== 'HEAD') return sendError(res, 405, 'method_not_allowed', 'GET only');
        return await handleHealth(res, config);
      }
      if (pathname === '/api/chat') {
        if (req.method !== 'POST') return sendError(res, 405, 'method_not_allowed', 'POST only', {});
        return await handleChat(req, res, config);
      }
      if (pathname.startsWith('/api/')) return sendError(res, 404, 'not_found', 'Unknown API route');
      if (req.method !== 'GET' && req.method !== 'HEAD') return sendError(res, 405, 'method_not_allowed', 'GET only');
      return await serveStatic(req, res, config, pathname);
    } catch (err) {
      console.error('[saul-web] unhandled error:', err?.message ?? err);
      if (!res.headersSent) sendError(res, 500, 'internal_error', '律所后台出了点状况，但客户永远是对的。请重试。');
      else res.end();
    }
  });
  server.saulConfig = config;
  return server;
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (isMain) {
  const server = createSaulWebServer();
  const { host, port, openclawUrl } = server.saulConfig;
  server.listen(port, host, () => {
    console.log(`⚖️  Saul Web open for business: http://${host}:${port}`);
    console.log(`   OpenClaw gateway: ${openclawUrl}  (token ${server.saulConfig.getToken() ? 'configured' : 'NOT configured — demo mode available'})`);
  });
  const shutdown = () => server.close(() => process.exit(0));
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
