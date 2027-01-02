// node --test apps/saul-web/approvals.test.mjs
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createSaulWebServer, SECURITY_HEADERS } from './server.mjs';

const TOKEN = 'test-approval-gateway-token-abcdef123456';
let tmp;

function listen(server) {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}

function close(server) {
  return new Promise((resolve) => server.close(() => resolve()));
}

function sha256(str) {
  return createHash('sha256').update(str, 'utf8').digest('hex');
}

function createSchema(db) {
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = FULL;
    PRAGMA busy_timeout = 2000;
    CREATE TABLE IF NOT EXISTS saul_approvals (
      id TEXT PRIMARY KEY,
      status TEXT NOT NULL,
      session_key_hash TEXT NOT NULL,
      chat_kind TEXT NOT NULL,
      owner_required INTEGER NOT NULL DEFAULT 1,
      taint_source TEXT NOT NULL,
      scope TEXT NOT NULL,
      action TEXT NOT NULL,
      workspace_dir TEXT NOT NULL,
      relative_path TEXT,
      payload_json TEXT NOT NULL,
      payload_hash TEXT NOT NULL,
      preview TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      decided_at INTEGER,
      decided_by_hash TEXT,
      decision_channel TEXT,
      resumed_at INTEGER,
      result_summary TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_approvals_status_exp ON saul_approvals(status, expires_at);
    CREATE INDEX IF NOT EXISTS idx_approvals_session_hash ON saul_approvals(session_key_hash, payload_hash, status);
  `);
}

function insertApproval(db, overrides = {}) {
  const now = Date.now();
  const payload = overrides.payload ?? {
    scope: overrides.scope ?? 'private',
    action: overrides.action ?? 'add',
    text: overrides.text ?? '房东违约金条款不得超过一个月租金',
    relativePath: overrides.relativePath ?? null,
  };
  const payloadJson = overrides.payload_json ?? JSON.stringify(payload);
  const payloadHash = overrides.payload_hash ?? sha256(payloadJson);
  const row = {
    id: overrides.id ?? 'SA-7F3K2',
    status: overrides.status ?? 'pending',
    session_key_hash: overrides.session_key_hash ?? 'sesshash12345678',
    chat_kind: overrides.chat_kind ?? 'direct',
    owner_required: overrides.owner_required ?? 1,
    taint_source: overrides.taint_source ?? 'vision_image',
    scope: overrides.scope ?? 'private',
    action: overrides.action ?? 'add',
    workspace_dir: overrides.workspace_dir ?? '/secret/runtime/workspace',
    relative_path: overrides.relative_path ?? null,
    payload_json: payloadJson,
    payload_hash: payloadHash,
    preview: overrides.preview ?? '房东违约金条款不得超过一个月租金',
    created_at: overrides.created_at ?? now - 5_000,
    expires_at: overrides.expires_at ?? now + 10 * 60_000,
    decided_at: overrides.decided_at ?? null,
    decided_by_hash: overrides.decided_by_hash ?? null,
    decision_channel: overrides.decision_channel ?? null,
    resumed_at: overrides.resumed_at ?? null,
    result_summary: overrides.result_summary ?? null,
  };
  db.prepare(`
    INSERT INTO saul_approvals (
      id, status, session_key_hash, chat_kind, owner_required, taint_source,
      scope, action, workspace_dir, relative_path, payload_json, payload_hash,
      preview, created_at, expires_at, decided_at, decided_by_hash,
      decision_channel, resumed_at, result_summary
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    row.id,
    row.status,
    row.session_key_hash,
    row.chat_kind,
    row.owner_required,
    row.taint_source,
    row.scope,
    row.action,
    row.workspace_dir,
    row.relative_path,
    row.payload_json,
    row.payload_hash,
    row.preview,
    row.created_at,
    row.expires_at,
    row.decided_at,
    row.decided_by_hash,
    row.decision_channel,
    row.resumed_at,
    row.result_summary,
  );
  return row;
}

async function startApp(opts = {}) {
  const server = createSaulWebServer({
    env: {},
    envFile: null,
    openclawUrl: 'http://127.0.0.1:1',
    port: 18800,
    token: TOKEN,
    ...opts,
  });
  const port = await listen(server);
  return { base: `http://127.0.0.1:${port}`, csrfToken: server.csrfToken, stop: () => close(server) };
}

async function fetchCsrfFromIndex(base) {
  const res = await fetch(`${base}/`);
  assert.equal(res.status, 200);
  const html = await res.text();
  const m = /<meta\s+name="saul-csrf-token"\s+content="([0-9a-f]{32,})"\s*\/>/iu.exec(html);
  assert.ok(m, 'GET / must inject saul-csrf-token meta tag');
  assert.ok(!html.includes(TOKEN), 'GET / must never leak gateway token');
  return m[1];
}

before(() => {
  tmp = mkdtempSync(join(tmpdir(), 'saul-web-approvals-'));
});

after(() => {
  rmSync(tmp, { recursive: true, force: true });
});

test('auth guards: missing auth 401, wrong token 401, cross-origin 403, missing server token 401', async () => {
  const dbPath = join(tmp, 'auth.sqlite');
  let app = await startApp({ approvalDbPath: dbPath });
  try {
    // Raw request without token and without Origin/Referer -> 401
    let res = await fetch(`${app.base}/api/approvals`);
    assert.equal(res.status, 401);
    assert.equal((await res.json()).error.code, 'auth_required');

    // Wrong custom header token -> 401
    res = await fetch(`${app.base}/api/approvals`, {
      headers: { 'x-saul-gateway-token': 'wrong-token-value' },
    });
    assert.equal(res.status, 401);
    assert.equal((await res.json()).error.code, 'invalid_token');

    // Wrong bearer token -> 401
    res = await fetch(`${app.base}/api/approvals/SA-7F3K2/approve`, {
      method: 'POST',
      headers: { Authorization: 'Bearer wrong-bearer-token' },
    });
    assert.equal(res.status, 401);
    assert.equal((await res.json()).error.code, 'invalid_token');

    // Cross-origin even with valid token -> 403
    res = await fetch(`${app.base}/api/approvals`, {
      headers: { Origin: 'https://evil.example', 'x-saul-gateway-token': TOKEN },
    });
    assert.equal(res.status, 403);
    assert.equal((await res.json()).error.code, 'cross_origin_forbidden');

    // Same-origin browser UI request WITHOUT CSRF token -> 401 auth_required (P0-3)
    res = await fetch(`${app.base}/api/approvals`, {
      headers: { Origin: app.base },
    });
    assert.equal(res.status, 401);
    assert.equal((await res.json()).error.code, 'auth_required');

    // Same-origin browser UI request with WRONG CSRF token -> 401 invalid_csrf_token
    res = await fetch(`${app.base}/api/approvals`, {
      headers: { Origin: app.base, 'x-saul-csrf-token': 'forged-csrf-token' },
    });
    assert.equal(res.status, 401);
    assert.equal((await res.json()).error.code, 'invalid_csrf_token');

    // Same-origin browser UI request WITH valid CSRF token injected via GET / -> 200
    const csrf = await fetchCsrfFromIndex(app.base);
    res = await fetch(`${app.base}/api/approvals`, {
      headers: { Origin: app.base, 'x-saul-csrf-token': csrf },
    });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-security-policy'), SECURITY_HEADERS['Content-Security-Policy']);
    const data = await res.json();
    assert.deepEqual(data, { ok: true, available: false, items: [], pendingCount: 0 });
  } finally {
    await app.stop();
  }

  // Server without configured token -> 401 locked
  app = await startApp({ approvalDbPath: dbPath, token: undefined });
  try {
    const res = await fetch(`${app.base}/api/approvals`, {
      headers: { Origin: app.base, 'x-saul-csrf-token': app.csrfToken },
    });
    assert.equal(res.status, 401);
    assert.equal((await res.json()).error.code, 'token_missing');
  } finally {
    await app.stop();
  }

  // requireExplicitApprovalToken=true rejects Origin+CSRF browser requests
  app = await startApp({ approvalDbPath: dbPath, requireExplicitApprovalToken: true });
  try {
    const res = await fetch(`${app.base}/api/approvals`, {
      headers: { Origin: app.base, 'x-saul-csrf-token': app.csrfToken },
    });
    assert.equal(res.status, 401);
    assert.equal((await res.json()).error.code, 'auth_required');
  } finally {
    await app.stop();
  }
});

test('GET /api/approvals lists sanitized pending items and auto-expires stale rows', async () => {
  const dbPath = join(tmp, 'list.sqlite');
  const db = new DatabaseSync(dbPath);
  createSchema(db);
  const now = Date.now();
  insertApproval(db, {
    id: 'SA-ACTV2',
    status: 'pending',
    expires_at: now + 60_000,
    workspace_dir: '/top-secret/workspace',
    preview: '记住客户偏好：每周二发简报',
    session_key_hash: 'secret-session-hash',
  });
  insertApproval(db, {
    id: 'SA-OLD02',
    status: 'pending',
    expires_at: now - 1_000,
    preview: '已过期条目的预览',
  });
  db.close();

  const app = await startApp({ approvalDbPath: dbPath });
  try {
    const res = await fetch(`${app.base}/api/approvals?status=pending`, {
      headers: { Authorization: `Bearer ${TOKEN}` },
    });
    assert.equal(res.status, 200);
    const text = await res.text();
    assert.ok(!text.includes('/top-secret/workspace'), 'must not leak workspace_dir');
    assert.ok(!text.includes('payload_json'), 'must not leak payload_json');
    assert.ok(!text.includes('secret-session-hash'), 'must not leak session_key_hash');
    assert.ok(!text.includes(TOKEN), 'must not leak gateway token');
    const json = JSON.parse(text);
    assert.equal(json.ok, true);
    assert.equal(json.available, true);
    assert.equal(json.pendingCount, 1);
    assert.equal(json.items.length, 1);
    assert.equal(json.items[0].id, 'SA-ACTV2');
    assert.equal(json.items[0].ownerRequired, true);
    assert.equal('workspace_dir' in json.items[0], false);
    assert.equal('payload_json' in json.items[0], false);

    // Check status=all shows auto-expired row
    const allRes = await fetch(`${app.base}/api/approvals?status=all`, {
      headers: { 'x-saul-gateway-token': TOKEN },
    });
    const allJson = await allRes.json();
    const expired = allJson.items.find((x) => x.id === 'SA-OLD02');
    assert.equal(expired?.status, 'expired');
  } finally {
    await app.stop();
  }
});

test('POST /approve happy path, double-approve replay 409, expired 409, and tampered hash 409', async () => {
  const dbPath = join(tmp, 'approve.sqlite');
  const db = new DatabaseSync(dbPath);
  createSchema(db);
  const now = Date.now();
  insertApproval(db, {
    id: 'SA-GOOD2',
    status: 'pending',
    scope: 'private',
    action: 'add',
    text: '签约前先核查自动续费条款',
    expires_at: now + 60_000,
  });
  insertApproval(db, {
    id: 'SA-EXPD2',
    status: 'pending',
    expires_at: now - 5_000,
  });
  insertApproval(db, {
    id: 'SA-TAMP2',
    status: 'pending',
    payload_json: JSON.stringify({ scope: 'private', action: 'add', text: '被篡改的内容', relativePath: null }),
    payload_hash: sha256(JSON.stringify({ scope: 'private', action: 'add', text: '原始内容', relativePath: null })),
    expires_at: now + 60_000,
  });
  db.close();

  const resumedCalls = [];
  const app = await startApp({
    approvalDbPath: dbPath,
    resumeApproval: async (row) => {
      resumedCalls.push({ id: row.id, payloadJson: row.payload_json, scope: row.scope, action: row.action });
      return { ok: true, summary: 'written_to_MEMORY.md' };
    },
  });

  try {
    // Lowercase ID normalized to uppercase
    const okRes = await fetch(`${app.base}/api/approvals/sa-good2/approve`, {
      method: 'POST',
      headers: { 'x-saul-gateway-token': TOKEN },
    });
    assert.equal(okRes.status, 200);
    const okText = await okRes.text();
    assert.ok(!okText.includes('/secret/runtime/workspace'));
    assert.ok(!okText.includes('payload_json'));
    const okJson = JSON.parse(okText);
    assert.equal(okJson.ok, true);
    assert.equal(okJson.approval.status, 'resumed');
    assert.equal(okJson.approval.decisionChannel, 'web_ui');
    assert.equal(okJson.approval.resultSummary, 'written_to_MEMORY.md');
    assert.equal(resumedCalls.length, 1);
    assert.equal(resumedCalls[0].id, 'SA-GOOD2');

    // Replay must return 409 and NOT invoke resumeApproval again
    const replayRes = await fetch(`${app.base}/api/approvals/SA-GOOD2/approve`, {
      method: 'POST',
      headers: { 'x-saul-gateway-token': TOKEN },
    });
    assert.equal(replayRes.status, 409);
    assert.equal((await replayRes.json()).error.code, 'already_decided_or_expired');
    assert.equal(resumedCalls.length, 1);

    // Expired must return 409
    const expRes = await fetch(`${app.base}/api/approvals/SA-EXPD2/approve`, {
      method: 'POST',
      headers: { 'x-saul-gateway-token': TOKEN },
    });
    assert.equal(expRes.status, 409);
    assert.equal((await expRes.json()).error.code, 'already_decided_or_expired');

    // Tampered payload hash must return 409 and mark resume_failed
    const tampRes = await fetch(`${app.base}/api/approvals/SA-TAMP2/approve`, {
      method: 'POST',
      headers: { 'x-saul-gateway-token': TOKEN },
    });
    assert.equal(tampRes.status, 409);
    const tampJson = await tampRes.json();
    assert.equal(tampJson.error.code, 'payload_hash_mismatch');
    assert.equal(tampJson.approval.status, 'resume_failed');
    assert.equal(resumedCalls.length, 1);

    // Invalid ID format -> 400
    const badRes = await fetch(`${app.base}/api/approvals/not-valid/approve`, {
      method: 'POST',
      headers: { 'x-saul-gateway-token': TOKEN },
    });
    assert.equal(badRes.status, 400);
    assert.equal((await badRes.json()).error.code, 'invalid_approval_id');
  } finally {
    await app.stop();
  }
});

test('POST /approve marks resume_failed (422) when runtime returns failure', async () => {
  const dbPath = join(tmp, 'resume-fail.sqlite');
  const db = new DatabaseSync(dbPath);
  createSchema(db);
  insertApproval(db, { id: 'SA-FAIL2', status: 'pending', expires_at: Date.now() + 60_000 });
  db.close();

  const app = await startApp({
    approvalDbPath: dbPath,
    resumeApproval: async () => ({ ok: false, error: 'disk_full' }),
  });
  try {
    const res = await fetch(`${app.base}/api/approvals/SA-FAIL2/approve`, {
      method: 'POST',
      headers: { 'x-saul-gateway-token': TOKEN },
    });
    assert.equal(res.status, 422);
    const json = await res.json();
    assert.equal(json.ok, false);
    assert.equal(json.error.code, 'resume_failed');
    assert.equal(json.approval.status, 'resume_failed');
    assert.equal(json.approval.resultSummary, 'disk_full');
  } finally {
    await app.stop();
  }
});

test('POST /reject marks rejected and blocks replay with 409', async () => {
  const dbPath = join(tmp, 'reject.sqlite');
  const db = new DatabaseSync(dbPath);
  createSchema(db);
  insertApproval(db, { id: 'SA-REJ02', status: 'pending', expires_at: Date.now() + 60_000 });
  db.close();

  const app = await startApp({ approvalDbPath: dbPath });
  try {
    // Reject without CSRF token -> 401
    const noCsrf = await fetch(`${app.base}/api/approvals/SA-REJ02/reject`, {
      method: 'POST',
      headers: { Origin: app.base },
    });
    assert.equal(noCsrf.status, 401);

    const csrf = await fetchCsrfFromIndex(app.base);
    const res = await fetch(`${app.base}/api/approvals/SA-REJ02/reject`, {
      method: 'POST',
      headers: { Origin: app.base, 'x-saul-csrf-token': csrf },
    });
    assert.equal(res.status, 200);
    const json = await res.json();
    assert.equal(json.ok, true);
    assert.equal(json.approval.status, 'rejected');
    assert.equal(json.approval.decisionChannel, 'web_ui');
    assert.equal(json.approval.resultSummary, 'rejected_by_owner');

    const replay = await fetch(`${app.base}/api/approvals/SA-REJ02/reject`, {
      method: 'POST',
      headers: { Origin: app.base, 'x-saul-csrf-token': csrf },
    });
    assert.equal(replay.status, 409);
    assert.equal((await replay.json()).error.code, 'already_decided_or_expired');
  } finally {
    await app.stop();
  }
});

test('P0-2: defaultResumeApproval remaps Docker container workspaceDir and forwards infra/.env for host Web approvals', async () => {
  const dbPath = join(tmp, 'container-remap.sqlite');
  const hostWs = join(tmp, 'remapped-host-ws');
  const envFile = join(tmp, 'web-runtime.env');
  const ragDbPath = join(tmp, 'web-rag.sqlite');
  const groupNs = 'group:1234567890abcdef';
  writeFileSync(envFile, `SAUL_RAG_DB_PATH=${ragDbPath}\nSAUL_DB_BACKEND=sqlite\n`);

  const db = new DatabaseSync(dbPath);
  createSchema(db);
  db.exec('ALTER TABLE saul_approvals ADD COLUMN cold_namespace TEXT;');
  const payload = {
    scope: 'public',
    action: 'add',
    text: '跨容器审批落盘宿主机测试偏好',
    relativePath: 'memory/sessions/group-test-12345678.md',
    coldNamespace: groupNs,
  };
  const payloadJson = JSON.stringify(payload);
  const now = Date.now();
  db.prepare(`
    INSERT INTO saul_approvals (
      id, status, session_key_hash, chat_kind, owner_required, taint_source,
      scope, action, workspace_dir, relative_path, cold_namespace, payload_json, payload_hash,
      preview, created_at, expires_at
    ) VALUES (?, 'pending', ?, 'group', 1, 'web_lookup', 'public', 'add', ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    'SA-HOST2',
    'sesshashgroup123',
    '/home/node/.openclaw/workspace',
    payload.relativePath,
    groupNs,
    payloadJson,
    sha256(payloadJson),
    payload.text,
    now - 1000,
    now + 60_000,
  );
  db.close();

  const app = await startApp({
    approvalDbPath: dbPath,
    workspaceDir: hostWs,
    envFile,
  });
  try {
    const csrf = await fetchCsrfFromIndex(app.base);
    const res = await fetch(`${app.base}/api/approvals/SA-HOST2/approve`, {
      method: 'POST',
      headers: { Origin: app.base, 'x-saul-csrf-token': csrf },
    });
    assert.equal(res.status, 200);
    const json = await res.json();
    assert.equal(json.ok, true);
    assert.equal(json.approval.status, 'resumed');
    const written = readFileSync(join(hostWs, payload.relativePath), 'utf8');
    assert.match(written, /跨容器审批落盘宿主机测试偏好/u);
  } finally {
    await app.stop();
  }
});
