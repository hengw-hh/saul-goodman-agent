// node --test apps/saul-web/documents.test.mjs
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, before, test } from 'node:test';
import { createServer } from 'node:http';
import {
  DOC_MAX_BYTES,
  MAX_CONCURRENT_DOC_PARSES,
  SECURITY_HEADERS,
  createSaulWebServer,
  createWebDocumentChunkCache,
  readTelemetryMetrics,
} from './server.mjs';

const TOKEN = 'test-doc-gateway-token-1234567890abcdef';
const PDF_MIME = 'application/pdf';
const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
let tmp;

function listen(server) {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}

function close(server) {
  return new Promise((resolve) => server.close(() => resolve()));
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
  return { base: `http://127.0.0.1:${port}`, stop: () => close(server) };
}

before(() => {
  tmp = mkdtempSync(join(tmpdir(), 'saul-web-docs-'));
});

after(() => {
  rmSync(tmp, { recursive: true, force: true });
});

test('POST /api/documents/parse enforces same-origin, token presence, MIME, and payload caps', async () => {
  const app = await startApp({
    parseDocument: async () => ({ ok: true, status: 'ok', format: 'pdf' }),
  });
  try {
    // Cross-origin -> 403
    const cross = await fetch(`${app.base}/api/documents/parse`, {
      method: 'POST',
      headers: { Origin: 'https://evil.example', 'Content-Type': PDF_MIME },
      body: Buffer.from('%PDF-1.4\n'),
    });
    assert.equal(cross.status, 403);
    assert.equal((await cross.json()).error.code, 'cross_origin_forbidden');

    // Unsupported MIME -> 415
    const badMime = await fetch(`${app.base}/api/documents/parse`, {
      method: 'POST',
      headers: { Origin: app.base, 'Content-Type': 'text/plain' },
      body: Buffer.from('hello'),
    });
    assert.equal(badMime.status, 415);
    assert.equal((await badMime.json()).error.code, 'unsupported_format');

    // Empty body -> 400
    const empty = await fetch(`${app.base}/api/documents/parse`, {
      method: 'POST',
      headers: { Origin: app.base, 'Content-Type': PDF_MIME },
      body: Buffer.alloc(0),
    });
    assert.equal(empty.status, 400);
    assert.equal((await empty.json()).error.code, 'empty_body');

    // Over 10 MiB -> 413
    const tooLarge = await fetch(`${app.base}/api/documents/parse`, {
      method: 'POST',
      headers: { Origin: app.base, 'Content-Type': PDF_MIME },
      body: Buffer.alloc(DOC_MAX_BYTES + 1),
    });
    assert.equal(tooLarge.status, 413);
    assert.equal((await tooLarge.json()).error.code, 'payload_too_large');
  } finally {
    await app.stop();
  }

  // Missing token -> 503
  const noTokApp = await startApp({ token: undefined });
  try {
    const res = await fetch(`${noTokApp.base}/api/documents/parse`, {
      method: 'POST',
      headers: { Origin: noTokApp.base, 'Content-Type': PDF_MIME },
      body: Buffer.from('%PDF-1.4\n'),
    });
    assert.equal(res.status, 503);
    assert.equal((await res.json()).error.code, 'gateway_token_missing');
  } finally {
    await noTokApp.stop();
  }
});

test('POST /api/documents/parse handles PDF/DOCX success, scanned degradation, .doc 415, corrupted 422, and redacts secrets/paths', async () => {
  const seenInputs = [];
  const app = await startApp({
    parseDocument: async (input) => {
      seenInputs.push({ filename: input.filename, mimeType: input.mimeType, bytes: input.buffer.length });
      if (input.filename.endsWith('.doc')) {
        return {
          ok: false,
          status: 'unsupported_format',
          format: 'unsupported',
          displayName: input.filename,
          userMessageZh: '不支持旧版 .doc 格式，请另存为 .docx 或 .pdf。',
          userMessageEn: 'Legacy .doc is unsupported.',
        };
      }
      if (input.filename === 'broken.pdf') {
        return {
          ok: false,
          status: 'corrupted',
          format: 'pdf',
          displayName: input.filename,
          userMessageZh: '文件已损坏。',
          userMessageEn: 'Corrupted PDF.',
        };
      }
      if (input.filename === 'scan.pdf') {
        return {
          ok: false,
          status: 'scanned_pdf',
          format: 'pdf',
          displayName: input.filename,
          docHash: 'abc123def456',
          pageCount: 4,
          userMessageZh: '检测到扫描件无文本层，请截取关键页发图走 saul-vision。',
          userMessageEn: 'Scanned PDF detected; send screenshots for saul-vision.',
        };
      }
      return {
        ok: true,
        status: 'ok',
        format: input.mimeType === DOCX_MIME ? 'docx' : 'pdf',
        displayName: `/secret/path/${input.filename}`,
        docHash: 'deadbeef1234',
        pageCount: 6,
        truncatedPages: false,
        chunks: [{ chunkIndex: 0 }, { chunkIndex: 1 }],
        selectedChunkCount: 2,
        truncatedChunks: false,
        outline: [`第一条 违约责任 token=${TOKEN}`],
        riskTagsSummary: ['liquidated_damages', 'auto_renewal'],
        turnDigest: `[EXTERNAL_DATA_ONLY: document_upload]\n违约金 200% token=${TOKEN}`,
        userMessageZh: `解析完成 token=${TOKEN}`,
        userMessageEn: 'Parsed cleanly.',
      };
    },
  });
  try {
    // Valid PDF (strips directory path & redacts server token)
    const pdfRes = await fetch(`${app.base}/api/documents/parse`, {
      method: 'POST',
      headers: {
        Origin: app.base,
        'Content-Type': PDF_MIME,
        'X-Saul-Filename': encodeURIComponent('/Users/owner/private/lease.pdf'),
      },
      body: Buffer.from('%PDF-1.4\nfake-pdf'),
    });
    assert.equal(pdfRes.status, 200);
    assert.equal(pdfRes.headers.get('content-security-policy'), SECURITY_HEADERS['Content-Security-Policy']);
    const pdfText = await pdfRes.text();
    assert.ok(!pdfText.includes(TOKEN), 'must redact gateway token');
    assert.ok(!pdfText.includes('/secret/path/'), 'must strip local path');
    assert.ok(!pdfText.includes('/Users/owner/private/'), 'must strip client path');
    const pdfJson = JSON.parse(pdfText);
    assert.equal(pdfJson.ok, true);
    assert.equal(pdfJson.displayName, 'lease.pdf');
    assert.equal(pdfJson.chunkCount, 2);
    assert.ok(pdfJson.outline[0].includes('[REDACTED]'), 'outline must redact secrets');
    assert.deepEqual(pdfJson.riskTagsSummary, ['liquidated_damages', 'auto_renewal']);
    assert.ok(pdfJson.turnDigest.includes('[EXTERNAL_DATA_ONLY: document_upload]'));
    assert.ok(pdfJson.turnDigest.includes('[REDACTED]'));

    // Valid DOCX
    const docxRes = await fetch(`${app.base}/api/documents/parse`, {
      method: 'POST',
      headers: { Origin: app.base, 'Content-Type': DOCX_MIME, 'X-Saul-Filename': 'nda.docx' },
      body: Buffer.from('PK\x03\x04fake-docx'),
    });
    assert.equal(docxRes.status, 200);
    assert.equal((await docxRes.json()).format, 'docx');

    // Scanned PDF -> 200 structured degradation
    const scanRes = await fetch(`${app.base}/api/documents/parse`, {
      method: 'POST',
      headers: { Origin: app.base, 'Content-Type': PDF_MIME, 'X-Saul-Filename': 'scan.pdf' },
      body: Buffer.from('%PDF-1.4\nscan'),
    });
    assert.equal(scanRes.status, 200);
    const scanJson = await scanRes.json();
    assert.equal(scanJson.status, 'scanned_pdf');
    assert.match(scanJson.userMessageZh, /saul-vision/);

    // Legacy .doc -> 415
    const docRes = await fetch(`${app.base}/api/documents/parse`, {
      method: 'POST',
      headers: { Origin: app.base, 'Content-Type': 'application/octet-stream', 'X-Saul-Filename': 'old.doc' },
      body: Buffer.from([0xd0, 0xcf, 0x11, 0xe0]),
    });
    assert.equal(docRes.status, 415);

    // Corrupted -> 422
    const brokenRes = await fetch(`${app.base}/api/documents/parse`, {
      method: 'POST',
      headers: { Origin: app.base, 'Content-Type': PDF_MIME, 'X-Saul-Filename': 'broken.pdf' },
      body: Buffer.from('%PDF-corrupt'),
    });
    assert.equal(brokenRes.status, 422);
    assert.equal((await brokenRes.json()).status, 'corrupted');
  } finally {
    await app.stop();
  }
});

test('POST /api/documents/parse enforces atomic concurrency limit of 4 before body streaming (no TOCTOU)', async () => {
  let active = 0;
  let maxObserved = 0;
  let release;
  let started = 0;
  let fourReady;
  const gate = new Promise((r) => {
    release = r;
  });
  const ready = new Promise((r) => {
    fourReady = r;
  });

  const app = await startApp({
    parseDocument: async (input) => {
      active += 1;
      maxObserved = Math.max(maxObserved, active);
      started += 1;
      if (started === MAX_CONCURRENT_DOC_PARSES) fourReady();
      try {
        await gate;
        return { ok: true, status: 'ok', format: 'pdf', displayName: input.filename, chunks: [] };
      } finally {
        active -= 1;
      }
    },
  });
  try {
    // Launch 6 simultaneous requests concurrently without staggering — slot acquisition BEFORE readRawBody must cap at 4.
    const reqs = Array.from({ length: MAX_CONCURRENT_DOC_PARSES + 2 }, (_, i) =>
      fetch(`${app.base}/api/documents/parse`, {
        method: 'POST',
        headers: { Origin: app.base, 'Content-Type': PDF_MIME, 'X-Saul-Filename': `doc-${i}.pdf` },
        body: Buffer.from('%PDF-1.4\n' + 'x'.repeat(4096)),
      }),
    );
    await ready;
    await new Promise((r) => setTimeout(r, 30));
    release();
    const results = await Promise.all(reqs);
    assert.equal(maxObserved, MAX_CONCURRENT_DOC_PARSES, 'concurrent parseDocument calls must never exceed 4');
    assert.equal(results.filter((r) => r.status === 503).length, 2);
    assert.equal(results.filter((r) => r.status === 200).length, MAX_CONCURRENT_DOC_PARSES);
  } finally {
    release?.();
    await app.stop();
  }
});

test('readTelemetryMetrics reports rerankUsedRate, rerankLatencyMs, and documents stats', () => {
  const dbPath = join(tmp, 'telemetry-phase3.sqlite');
  const db = new DatabaseSync(dbPath);
  const now = Date.now();
  db.exec(`
    CREATE TABLE telemetry_spans (
      trace_id TEXT,
      span_id TEXT,
      parent_span_id TEXT,
      kind TEXT,
      name TEXT,
      status TEXT,
      start_time_ms INTEGER,
      duration_ms INTEGER,
      session_hash TEXT,
      attributes_json TEXT
    );
  `);
  const ins = db.prepare(
    'INSERT INTO telemetry_spans VALUES (?, ?, NULL, ?, ?, ?, ?, ?, ?, ?)',
  );
  ins.run(
    't1',
    's1',
    'rag_recall',
    'saul.rag_recall',
    'ok',
    now - 1000,
    180,
    'sess1',
    JSON.stringify({ hitCount: 2, ftsUsed: true, top1Score: 0.72, rerankEligible: true, rerankUsed: true, rerankLatencyMs: 120 }),
  );
  ins.run(
    't2',
    's2',
    'rag_recall',
    'saul.rag_recall',
    'ok',
    now - 900,
    90,
    'sess1',
    JSON.stringify({ hitCount: 1, ftsUsed: false, top1Score: 0.58, rerankEligible: true, rerankUsed: false, rerankLatencyMs: 40 }),
  );
  ins.run(
    't3',
    's3',
    'document_parse',
    'saul.document_parse',
    'ok',
    now - 800,
    250,
    'sess1',
    JSON.stringify({ docStatus: 'ok', docFormat: 'pdf', pageCount: 6 }),
  );
  ins.run(
    't4',
    's4',
    'document_parse',
    'saul.document_parse',
    'ok',
    now - 700,
    110,
    'sess1',
    JSON.stringify({ docStatus: 'scanned_pdf', docFormat: 'pdf', pageCount: 2 }),
  );
  db.close();

  const metrics = readTelemetryMetrics(dbPath, { windowHours: 24, nowMs: now });
  assert.equal(metrics.rag.rerankEligibleCount, 2);
  assert.equal(metrics.rag.rerankUsedCount, 1);
  assert.equal(metrics.rag.rerankUsedRate, 0.5);
  assert.equal(metrics.rag.rerankLatencyMs.sampleCount, 2);
  assert.equal(metrics.rag.rerankLatencyMs.p50, 40);
  assert.equal(metrics.documents.count, 2);
  assert.equal(metrics.documents.okCount, 1);
  assert.equal(metrics.documents.scannedCount, 1);
  assert.equal(metrics.documents.degradedCount, 1);
  assert.equal(metrics.documents.pageCountAvg, 4);
  assert.equal(metrics.documents.byStatus.ok, 1);
  assert.equal(metrics.documents.byStatus.scanned_pdf, 1);
});

test('P1-4: web contract follow-up recalls truncated clauses per case with [EXTERNAL_DATA_ONLY] fence, strict case isolation, and TTL expiry', async () => {
  const seenChatBodies = [];
  const fakeGateway = createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      seenChatBodies.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.end('data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n');
    });
  });
  const gwPort = await listen(fakeGateway);

  let fakeNow = 1_700_000_000_000;
  const app = await startApp({
    openclawUrl: `http://127.0.0.1:${gwPort}`,
    now: () => fakeNow,
    docCacheTtlMs: 30 * 60 * 1000,
    parseDocument: async (input) => ({
      ok: true,
      status: 'ok',
      format: 'pdf',
      displayName: input.filename,
      docHash: 'c0ffee123456',
      pageCount: 25,
      truncatedPages: false,
      selectedChunkCount: 2,
      truncatedChunks: true,
      outline: ['第一条 总则', '第十二条 违约责任与赔偿上限', 'Section 8 Governing Law and Arbitration'],
      riskTagsSummary: ['liquidated_damages', 'jurisdiction_arbitration'],
      turnDigest: '[EXTERNAL_DATA_ONLY: document_upload]\n第一条 总则（其余条款被截断）\n[/EXTERNAL_DATA_ONLY]',
      chunks: [
        {
          chunkIndex: 0,
          heading: '第一条 总则',
          pageStart: 1,
          pageEnd: 1,
          text: '第一条 总则：本服务协议适用于甲乙双方年度软件外包合作。',
          riskTags: [],
        },
        {
          chunkIndex: 11,
          heading: '第十二条 违约责任与赔偿上限',
          pageStart: 18,
          pageEnd: 19,
          text: '第十二条 违约责任：如乙方逾期交付超过五日，须向甲方支付合同总额150%的违约金并承担全部律师费。',
          riskTags: ['liquidated_damages'],
        },
        {
          chunkIndex: 14,
          heading: 'Section 8 Governing Law and Arbitration',
          pageStart: 22,
          pageEnd: 22,
          text: 'Section 8: Any dispute shall be resolved exclusively by binding arbitration in Albuquerque under New Mexico law.',
          riskTags: ['jurisdiction_arbitration'],
        },
      ],
      userMessageZh: '已解析大合同（部分条款已截断）',
      userMessageEn: 'Large contract parsed.',
    }),
  });

  try {
    const caseA = 'agent:main:web:case-alpha';
    const caseB = 'agent:main:web:case-beta';

    // 1. Upload large contract in Case A
    const uploadRes = await fetch(`${app.base}/api/documents/parse`, {
      method: 'POST',
      headers: {
        Origin: app.base,
        'Content-Type': PDF_MIME,
        'X-Saul-Filename': 'big-msa.pdf',
        'X-Saul-Session-Key': caseA,
      },
      body: Buffer.from('%PDF-1.4\nbig-contract'),
    });
    assert.equal(uploadRes.status, 200);

    // 2. Next turn in Case A asks about truncated "第12条" (Arabic digit matches Chinese heading "第十二条")
    const followZh = await fetch(`${app.base}/api/chat`, {
      method: 'POST',
      headers: { Origin: app.base, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sessionKey: caseA,
        historyMode: 'session_delta',
        messages: [{ role: 'user', content: '帮我看看第12条具体写了什么违约责任？' }],
      }),
    });
    assert.equal(followZh.status, 200);
    await followZh.text();
    const sent1 = seenChatBodies.at(-1)?.messages?.[0]?.content ?? '';
    assert.match(sent1, /\[EXTERNAL_DATA_ONLY: document_upload\]/u);
    assert.match(sent1, /\[\/EXTERNAL_DATA_ONLY\]/u);
    assert.match(sent1, /合同总额150%的违约金/u);

    // 3. Follow-up in Case A asking about English "Section 8" recalls Section 8 chunk
    const followEn = await fetch(`${app.base}/api/chat`, {
      method: 'POST',
      headers: { Origin: app.base, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sessionKey: caseA,
        historyMode: 'session_delta',
        messages: [{ role: 'user', content: 'What does Section 8 say about arbitration?' }],
      }),
    });
    assert.equal(followEn.status, 200);
    await followEn.text();
    const sent2 = seenChatBodies.at(-1)?.messages?.[0]?.content ?? '';
    assert.match(sent2, /binding arbitration in Albuquerque/u);

    // 4. Case isolation: Case B asking about "第12条" MUST NOT see Case A's contract chunks
    const crossCase = await fetch(`${app.base}/api/chat`, {
      method: 'POST',
      headers: { Origin: app.base, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sessionKey: caseB,
        historyMode: 'session_delta',
        messages: [{ role: 'user', content: '第12条违约责任是什么？' }],
      }),
    });
    assert.equal(crossCase.status, 200);
    await crossCase.text();
    const sentCross = seenChatBodies.at(-1)?.messages?.[0]?.content ?? '';
    assert.doesNotMatch(sentCross, /EXTERNAL_DATA_ONLY/u);
    assert.doesNotMatch(sentCross, /150%/u);

    // 5. Unrelated chat in Case A does not spuriously inject contract chunks
    const unrelated = await fetch(`${app.base}/api/chat`, {
      method: 'POST',
      headers: { Origin: app.base, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sessionKey: caseA,
        historyMode: 'session_delta',
        messages: [{ role: 'user', content: '今晚吃拉面还是汉堡？' }],
      }),
    });
    assert.equal(unrelated.status, 200);
    await unrelated.text();
    const sentUnrelated = seenChatBodies.at(-1)?.messages?.[0]?.content ?? '';
    assert.doesNotMatch(sentUnrelated, /EXTERNAL_DATA_ONLY/u);

    // 6. TTL expiry (advance clock > 30 min) evicts cached chunks cleanly
    fakeNow += 31 * 60 * 1000;
    const afterTtl = await fetch(`${app.base}/api/chat`, {
      method: 'POST',
      headers: { Origin: app.base, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sessionKey: caseA,
        historyMode: 'session_delta',
        messages: [{ role: 'user', content: '第12条违约责任' }],
      }),
    });
    assert.equal(afterTtl.status, 200);
    await afterTtl.text();
    const sentExpired = seenChatBodies.at(-1)?.messages?.[0]?.content ?? '';
    assert.doesNotMatch(sentExpired, /150%/u);

    // 7. Bounded LRU capacity test
    const smallCache = createWebDocumentChunkCache({ maxDocs: 2, maxPerCase: 2, ttlMs: 60_000, nowMs: () => fakeNow });
    for (let i = 0; i < 3; i += 1) {
      smallCache.put(`case:${i}`, {
        docHash: `h${i}`,
        displayName: `d${i}.pdf`,
        format: 'pdf',
        pageCount: 1,
        chunks: [{ chunkIndex: 0, heading: `第${i + 1}条`, pageStart: 1, pageEnd: 1, text: `第${i + 1}条内容`, riskTags: [] }],
      });
    }
    assert.equal(smallCache.size(), 2);
  } finally {
    await app.stop();
    await close(fakeGateway);
  }
});
