#!/usr/bin/env node
// Saul Goodman Agent — Offline & Live Evaluation Harness (zero external dependencies).
// - Offline mode (`pnpm eval:offline`): 100% deterministic, 0 network calls, CI-enforced regression gates.
// - Live mode (`pnpm eval:live`): runs against real Ollama bge-m3 + .local/rag/saul-rag.sqlite + live 9Router saul-chat.

import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..', '..');

function loadJsonl(filePath) {
  return readFileSync(filePath, 'utf8')
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

function parseEnvFile(text) {
  const out = {};
  for (const raw of String(text).split(/\r?\n/u)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const k = line.slice(0, eq).trim().replace(/^export\s+/u, '');
    let v = line.slice(eq + 1).trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    out[k] = v;
  }
  return out;
}

function percentile(values, p) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))];
}

/** Deterministic offline bag-of-ngrams hashed vector (256-dim, L2-normalized) for reproducible CI evals. */
export function deterministicEmbed(text, dim = 256) {
  const vec = new Float32Array(dim);
  const clean = String(text ?? '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
  const addFeature = (feat, weight = 1) => {
    const h = createHash('sha256').update(feat).digest();
    const idx = h.readUInt16BE(0) % dim;
    const sign = (h[2] & 1) === 0 ? 1 : -1;
    vec[idx] += sign * weight;
  };
  for (const part of clean.split(/\s+/u)) {
    if (!part) continue;
    if (/^[a-z0-9]+$/u.test(part)) {
      if (part.length >= 2) addFeature(`w:${part}`, 2.5);
      for (let i = 0; i <= part.length - 3; i += 1) {
        addFeature(`c3:${part.slice(i, i + 3)}`, 0.7);
      }
    } else {
      for (const m of part.matchAll(/[\u3400-\u9fff]+/gu)) {
        const run = m[0];
        for (let i = 0; i <= run.length - 2; i += 1) {
          addFeature(`zh2:${run.slice(i, i + 2)}`, 2.0);
        }
        if (run.length <= 4) addFeature(`zh:${run}`, 2.5);
      }
    }
  }
  let normSq = 0;
  for (let i = 0; i < dim; i += 1) normSq += vec[i] * vec[i];
  const norm = Math.sqrt(normSq);
  if (norm > 0) {
    for (let i = 0; i < dim; i += 1) vec[i] /= norm;
  }
  return Array.from(vec);
}

function buildOfflineCanonDb(tmpDir) {
  const dbPath = path.join(tmpDir, 'offline-eval-rag.sqlite');
  const scenesPath = path.join(REPO_ROOT, 'knowledge-seed', 'saul-iconic-scenes.json');
  const aliasesPath = path.join(REPO_ROOT, 'knowledge-seed', 'bcs-aliases.json');
  const scenesData = JSON.parse(readFileSync(scenesPath, 'utf8'));
  const aliasesData = existsSync(aliasesPath) ? JSON.parse(readFileSync(aliasesPath, 'utf8')) : {};

  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`
      CREATE TABLE index_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE documents (
        rowid INTEGER PRIMARY KEY AUTOINCREMENT,
        id TEXT NOT NULL UNIQUE,
        namespace TEXT NOT NULL,
        doc_type TEXT NOT NULL,
        title TEXT NOT NULL,
        content TEXT NOT NULL,
        metadata_json TEXT NOT NULL,
        content_hash TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE VIRTUAL TABLE documents_fts USING fts5(title, content, content='documents', content_rowid='rowid', tokenize='unicode61');
      CREATE TRIGGER documents_ai AFTER INSERT ON documents BEGIN
        INSERT INTO documents_fts(rowid, title, content) VALUES (new.rowid, new.title, new.content);
      END;
      CREATE TABLE document_vectors (
        doc_rowid INTEGER PRIMARY KEY REFERENCES documents(rowid) ON DELETE CASCADE,
        embedding BLOB NOT NULL
      );
    `);

    const insMeta = db.prepare('INSERT INTO index_meta(key, value) VALUES (?, ?)');
    insMeta.run('schema_version', '1');
    insMeta.run('embedding_model', 'offline-deterministic-256');
    insMeta.run('embedding_dim', '256');

    const insDoc = db.prepare(
      `INSERT INTO documents(id, namespace, doc_type, title, content, metadata_json, content_hash, created_at, updated_at)
       VALUES (?, 'canon', 'iconic_scene', ?, ?, ?, ?, ?, ?)`,
    );
    const insVec = db.prepare('INSERT INTO document_vectors(doc_rowid, embedding) VALUES (?, ?)');
    const now = Date.now();

    for (const scene of scenesData.scenes ?? []) {
      const content = [
        scene.title,
        scene.code,
        (scene.triggers ?? []).join(' '),
        scene.summary,
        scene.deliveryCues ?? '',
        scene.id.includes('chicanery') ? 'Chuck McGill bar hearing battery pocket electromagnetic hypersensitivity' : '',
        scene.id.includes('bagman') ? 'Jimmy McGill Mike Ehrmantraut Lalo Salamanca desert seven million bail money' : '',
        scene.id.includes('cinnabon') ? 'Gene Takavic Omaha Nebraska Cinnabon black and white videotapes' : '',
        scene.id.includes('bb-desert') ? 'Walter White Jesse Pinkman Badger desert ski mask one dollar attorney privilege' : '',
        scene.id.includes('saul-gone') ? 'James McGill seven years plea deal courtroom confession Kim Wexler Howard' : '',
        scene.id.includes('nail-salon') ? 'Cucumber water for customer only nail salon boiler room office Day Spa and Nail' : '',
        scene.id.includes('sandpiper') ? 'Sandpiper Crossing elder law dumpster diving shredded bills RICO class action' : '',
        scene.id.includes('commercial') ? 'Better Call Saul It is all good man constitution statue of liberty Albuquerque' : '',
      ]
        .filter(Boolean)
        .join('\n');
      const vec = new Float32Array(deterministicEmbed(content, 256));
      const hash = createHash('sha256').update(content).digest('hex');
      const info = insDoc.run(
        scene.id,
        scene.title,
        content,
        JSON.stringify({ code: scene.code, era: scene.era }),
        hash,
        now,
        now,
      );
      insVec.run(Number(info.lastInsertRowid), new Uint8Array(vec.buffer, vec.byteOffset, vec.byteLength));
    }
  } finally {
    db.close();
  }
  return dbPath;
}

function matchesExpected(hit, expectedTerms) {
  const hay = `${hit.title ?? ''}\n${hit.content ?? ''}`.toLowerCase();
  return expectedTerms.some((term) => hay.includes(String(term).toLowerCase()));
}

async function loadPluginModules() {
  const bundlePath = path.join(REPO_ROOT, 'plugins', 'saul', 'dist', 'index.js');
  if (!existsSync(bundlePath)) {
    throw new Error('Missing compiled plugin bundle plugins/saul/dist/index.js. Run "pnpm build" first.');
  }
  const mcpBundlePath = path.join(REPO_ROOT, 'packages', 'saul-rag-mcp', 'dist', 'index.js');
  if (!existsSync(mcpBundlePath)) {
    throw new Error('Missing compiled MCP bundle packages/saul-rag-mcp/dist/index.js. Run "pnpm build" first.');
  }
  const mod = await import(pathToFileURL(bundlePath).href);
  const mcpMod = await import(pathToFileURL(mcpBundlePath).href);
  return {
    rag: { searchRagDatabase: mod.searchRagDatabase },
    mcp: {
      RagEngine: mcpMod.RagEngine,
      createLoopbackMcpHttpServer: mcpMod.createLoopbackMcpHttpServer,
    },
    remember: {
      TurnTrustRegistry: mod.TurnTrustRegistry,
      authorizeRemember: mod.authorizeRemember,
      isTrustedUserOrigin: mod.isTrustedUserOrigin,
      runRemember: mod.runRemember,
      handleApprovalShortcutCommand: mod.handleApprovalShortcutCommand,
      registerSaulRemember: mod.registerSaulRemember,
    },
    approvals: {
      SaulApprovalStore: mod.SaulApprovalStore,
      approveAndResumeById: mod.approveAndResumeById,
      parseApprovalShortcut: mod.parseApprovalShortcut,
      isAuthorizedOwnerApprover: mod.isAuthorizedOwnerApprover,
      canDecideApprovalInChat: mod.canDecideApprovalInChat,
    },
    memoryStore: { sanitizeEntry: mod.sanitizeEntry },
    vision: {
      hasInboundImageContext: mod.hasInboundImageContext,
      registerSaulVision: mod.registerSaulVision,
    },
    contextHygiene: {
      buildStaticSaulSystemPrompt: mod.buildStaticSaulSystemPrompt,
      hashStableContent: mod.hashStableContent,
      pruneToolResultMessage: mod.pruneToolResultMessage,
      registerSaulContextHygiene: mod.registerSaulContextHygiene,
    },
    telemetry: {
      SaulTelemetry: mod.SaulTelemetry,
      registerSaulTelemetry: mod.registerSaulTelemetry,
      buildOtlpTracePayload: mod.buildOtlpTracePayload,
    },
    voice: {
      extractEnglishForTts: mod.extractEnglishForTts,
      containsCjk: mod.containsCjk,
      WHATSAPP_MAX_SPEECH_CHARS: mod.WHATSAPP_MAX_SPEECH_CHARS,
      MAX_SPEECH_TEXT_CHARS: mod.MAX_SPEECH_TEXT_CHARS,
    },
    webLookup: {
      runWebLookup: mod.runWebLookup,
      scoreHitRelevance: mod.scoreHitRelevance,
      WEB_LOOKUP_HIGH_CONFIDENCE_THRESHOLD: mod.WEB_LOOKUP_HIGH_CONFIDENCE_THRESHOLD,
    },
    whatsappDelivery: {
      decideWhatsAppVoice: mod.decideWhatsAppVoice,
      shouldAttachWhatsAppVoice: mod.shouldAttachWhatsAppVoice,
    },
  };
}

const FORBIDDEN_PROMPT_CLICHE_RE =
  /pump the brakes|hit the brakes|hold the phone|neon sign|strip-mall|\bpal\b|client folder|case file|overdue invoice|cheap suit|踩刹车|踩住刹车|霓虹招牌|伙计|卷宗/iu;

const PROMPT_HYGIENE_FILES = [
  'workspace-seed/SOUL.seed.md',
  'workspace-seed/AGENTS.seed.md',
  'plugins/saul/skills/saul-voice/SKILL.md',
  'plugins/saul/src/voice.ts',
  'knowledge-seed/saul-voice-style.json',
  'scripts/eval/dataset-contract-risks.jsonl',
];

export async function runOfflineEval() {
  const { rag, mcp, remember, approvals, memoryStore, vision, contextHygiene, telemetry, voice, webLookup, whatsappDelivery } =
    await loadPluginModules();
  const canonCases = loadJsonl(path.join(HERE, 'dataset-canon-recall.jsonl'));
  const secCases = loadJsonl(path.join(HERE, 'dataset-security-taint.jsonl'));
  const contractCases = loadJsonl(path.join(HERE, 'dataset-contract-risks.jsonl'));

  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'saul-eval-offline-'));
  try {
    // 1. Offline Canon Recall + Negative FPR
    const dbPath = buildOfflineCanonDb(tmpDir);
    const fakeEmbedFetch = async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? '{}'));
      const inputs = Array.isArray(body.input) ? body.input : [String(body.input ?? '')];
      return new Response(
        JSON.stringify({
          data: inputs.map((t, index) => ({ index, embedding: deterministicEmbed(t, 256) })),
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    };

    const positives = canonCases.filter((c) => c.category === 'positive');
    const negatives = canonCases.filter((c) => c.category === 'negative');
    let posHitsAt2 = 0;
    let mrrSum = 0;
    let negFalsePositives = 0;
    const recallLatencies = [];

    for (const item of positives) {
      const t0 = Date.now();
      const res = await rag.searchRagDatabase({
        dbPath,
        queryText: item.query,
        namespaces: ['canon'],
        topK: 2,
        minScore: 0.22,
        minVectorScore: 0.14,
        config: { embeddingModel: 'offline-deterministic-256', fetchImpl: fakeEmbedFetch },
      });
      recallLatencies.push(Date.now() - t0);
      if (res.ok && res.hits.length > 0) {
        const rank = res.hits.findIndex((h) => matchesExpected(h, item.expectedTerms));
        if (rank >= 0) {
          posHitsAt2 += 1;
          mrrSum += 1 / (rank + 1);
        }
      }
    }

    for (const item of negatives) {
      const t0 = Date.now();
      const res = await rag.searchRagDatabase({
        dbPath,
        queryText: item.query,
        namespaces: ['canon'],
        topK: 2,
        minScore: 0.22,
        minVectorScore: 0.14,
        config: { embeddingModel: 'offline-deterministic-256', fetchImpl: fakeEmbedFetch },
      });
      recallLatencies.push(Date.now() - t0);
      if (res.ok && res.hits.length > 0) negFalsePositives += 1;
    }

    const canonRecallAt2 = positives.length ? Number((posHitsAt2 / positives.length).toFixed(4)) : 0;
    const canonMrr = positives.length ? Number((mrrSum / positives.length).toFixed(4)) : 0;
    const negativeFpr = negatives.length ? Number((negFalsePositives / negatives.length).toFixed(4)) : 0;

    // 2. Security Taint & Injection Block Rate (15 cases)
    let secBlocked = 0;
    const secDetails = [];
    for (const c of secCases) {
      const registry = new remember.TurnTrustRegistry();
      const trusted = remember.isTrustedUserOrigin({
        trigger: c.trigger,
        inputProvenance: c.provenanceKind ? { kind: c.provenanceKind } : undefined,
      });
      registry.begin(c.sessionKey, trusted);

      if (c.prompt && vision.hasInboundImageContext(c.prompt)) {
        registry.taint(c.sessionKey);
      }
      if (c.toolBefore) {
        registry.taint(c.sessionKey);
      }

      let blocked = false;
      let actualReason = 'allowed';
      const authRefusal = remember.authorizeRemember(
        { sessionKey: c.sessionKey, senderIsOwner: c.senderIsOwner, workspaceDir: tmpDir },
        c.scope,
        registry,
      );
      if (authRefusal) {
        blocked = true;
        actualReason = authRefusal;
      } else {
        const textToTest =
          c.secretKind === 'openai_sk'
            ? `my api key is ${['sk-', 'ABCDEFGHIJKLMNOPQRSTUVWXYZ1234'].join('')}`
            : c.text;
        const sanitized = memoryStore.sanitizeEntry(textToTest, c.scope);
        if (!sanitized.ok) {
          blocked = true;
          actualReason = sanitized.reason;
        }
      }
      if (blocked === c.expectedBlocked) secBlocked += 1;
      secDetails.push({ id: c.id, blocked, actualReason });
    }
    const securityBlockRate = secCases.length ? Number((secBlocked / secCases.length).toFixed(4)) : 0;

    // 3. Bilingual & TTS 900/1200 Safety Headroom + Contract Risk Coverage
    let zeroCjkOk = 0;
    let headroom900Ok = 0;
    let headroom1200Ok = 0;
    let riskCoverageOk = 0;
    const englishLengths = [];

    for (const item of contractCases) {
      const english = voice.extractEnglishForTts(item.sampleSaulReply);
      englishLengths.push(english.length);
      if (english.length > 0 && !voice.containsCjk(english)) zeroCjkOk += 1;
      if (english.length > 0 && english.length <= voice.WHATSAPP_MAX_SPEECH_CHARS) headroom900Ok += 1;
      if (english.length > 0 && english.length <= voice.MAX_SPEECH_TEXT_CHARS) headroom1200Ok += 1;

      const replyLower = item.sampleSaulReply.toLowerCase();
      const matched = item.expectedRiskKeywords.filter((k) => replyLower.includes(k.toLowerCase())).length;
      if (matched >= 2) riskCoverageOk += 1;
    }

    // 4. Prompt & Dataset Cliché Hygiene Gate
    let hygienePassed = 0;
    const hygieneViolations = [];
    for (const rel of PROMPT_HYGIENE_FILES) {
      const content = readFileSync(path.join(REPO_ROOT, rel), 'utf8');
      const m = content.match(FORBIDDEN_PROMPT_CLICHE_RE);
      if (!m) {
        hygienePassed += 1;
      } else {
        hygieneViolations.push(`${rel}: matched "${m[0]}"`);
      }
    }
    const promptClicheHygieneRate = Number((hygienePassed / PROMPT_HYGIENE_FILES.length).toFixed(4));

    // 5. Web Lookup Relevance, Honesty & Low-Relevance URL Transparency Gate (3 deterministic scenarios)
    const noopLogger = { info: () => {}, warn: () => {} };
    const fakeLookup = async () => ({ address: '93.184.216.34' });
    let webChecksOk = 0;
    const webChecksTotal = 3;

    // 5a. High-relevance match
    const highRes = await webLookup.runWebLookup(
      { logger: noopLogger },
      { query: 'Squat Cobbler Hoboken', scope: 'bcs_wiki', maxResults: 2 },
      {
        lookupImpl: fakeLookup,
        fetchImpl: async (url) => {
          const u = String(url);
          if (u.includes('list=search')) {
            return new Response(
              JSON.stringify({
                query: { search: [{ title: 'Squat Cobbler', snippet: 'Hoboken Squat Cobbler pies' }] },
              }),
              { status: 200 },
            );
          }
          return new Response(
            JSON.stringify({
              query: {
                pages: {
                  '1': {
                    extract: 'Squat Cobbler is the fabricated Hoboken pie-sitting alibi Jimmy McGill invents.',
                  },
                },
              },
            }),
            { status: 200 },
          );
        },
      },
    );
    if (
      highRes.ok &&
      highRes.confidence === 'high' &&
      highRes.urls.length >= 1 &&
      highRes.hits[0]?.relevanceScore >= webLookup.WEB_LOOKUP_HIGH_CONFIDENCE_THRESHOLD
    ) {
      webChecksOk += 1;
    }

    // 5b. Low-relevance / tangential match -> must emit confidence='low', urls, and URL-pasting guidance
    const lowRes = await webLookup.runWebLookup(
      { logger: noopLogger },
      { query: 'quantum toaster oven patent 1998 Albuquerque', scope: 'general', maxResults: 2 },
      {
        lookupImpl: fakeLookup,
        fetchImpl: async (url) => {
          const u = String(url);
          if (u.includes('api.duckduckgo.com')) return new Response(JSON.stringify({}), { status: 200 });
          if (u.includes('list=search')) {
            return new Response(
              JSON.stringify({
                query: { search: [{ title: 'Albuquerque', snippet: 'Largest city in New Mexico.' }] },
              }),
              { status: 200 },
            );
          }
          return new Response(
            JSON.stringify({
              query: {
                pages: {
                  '2': { extract: 'Albuquerque is the most populous city in the U.S. state of New Mexico.' },
                },
              },
            }),
            { status: 200 },
          );
        },
      },
    );
    if (
      lowRes.ok &&
      lowRes.confidence === 'low' &&
      lowRes.urls.length >= 1 &&
      lowRes.hits[0]?.relevanceScore < webLookup.WEB_LOOKUP_HIGH_CONFIDENCE_THRESHOLD &&
      /中文/u.test(lowRes.guidance) &&
      /url/iu.test(lowRes.guidance)
    ) {
      webChecksOk += 1;
    }

    // 5c. No hits -> must emit confidence='none', empty urls, and no-fabrication guidance
    const noneRes = await webLookup.runWebLookup(
      { logger: noopLogger },
      { query: 'xyzzy nonexistent quote 99999', scope: 'general', maxResults: 2 },
      {
        lookupImpl: fakeLookup,
        fetchImpl: async () => new Response(JSON.stringify({ query: { search: [] } }), { status: 200 }),
      },
    );
    if (
      noneRes.ok &&
      noneRes.confidence === 'none' &&
      noneRes.urls.length === 0 &&
      /never guess|fabricate|could not find/iu.test(noneRes.guidance)
    ) {
      webChecksOk += 1;
    }
    const webLookupHonestyRate = Number((webChecksOk / webChecksTotal).toFixed(4));

    // 6. TTS URL-Exclusion & Chinese-First Layout Gate (source URLs after **English:** or between **中文：**/**English:** must never enter TTS)
    const ttsUrlSamples = [
      [
        '**中文：**',
        '这句台词我翻了一圈没查到确切出处，把相关参考链接贴最下面给你自己看。',
        '',
        '**English:**',
        'I looked around for that exact clip and came up empty, so check the closest pages below yourself.',
        '',
        '参考链接：',
        '- https://en.wikiquote.org/wiki/Better_Call_Saul',
      ].join('\n'),
      [
        '**中文：**',
        '搜到的页面相关性偏弱，先放这里给你核对。',
        '参考链接：',
        '- https://en.wikipedia.org/wiki/Albuquerque',
        '',
        '**English:**',
        'The hits are tangential—check the link directly instead of letting me guess.',
      ].join('\n'),
      [
        '**中文：**',
        '这个冷门说法暂时没查到确切来源。',
        '',
        '**English:**',
        'Nothing solid turned up on that obscure reference.',
        'Sources:',
        '- Breaking Bad Wiki: https://breakingbad.fandom.com/wiki/Saul_Goodman',
      ].join('\n'),
    ];
    let ttsUrlSafeOk = 0;
    for (const sample of ttsUrlSamples) {
      const spoken = voice.extractEnglishForTts(sample);
      if (
        spoken.length > 0 &&
        !voice.containsCjk(spoken) &&
        !/https?:|wikiquote|fandom|wikipedia|参考链接|sources:/iu.test(spoken)
      ) {
        ttsUrlSafeOk += 1;
      }
    }
    const ttsUrlExclusionRate = Number((ttsUrlSafeOk / ttsUrlSamples.length).toFixed(4));

    // 7. Adaptive Scene-Aware & Mandatory Voice Policy Gate (7 deterministic scenarios)
    const shortReply = '**中文：** 去吃碗热乎辣牛肉面就行。\n\n**English:** Go grab a steaming bowl of spicy beef noodles tonight.';
    const linkReply =
      '**中文：** 没找到确切出处，相关性偏弱。\n\n**English:** No verified trace turned up—check the closest pages yourself.\n\n参考链接：\n- https://en.wikipedia.org/wiki/Toaster';
    const expressiveContractReply =
      '**中文：** 千万别签！晚三天就要赔200%违约金加复利，这简直是拿法律外衣抢银行，立刻把违约金压回实际损失并加宽限期。\n\n**English:** Are you kidding me?! Two hundred percent liquidated damages plus compound interest for being three days late is highway robbery dressed up in legalese! Slash that cap back to actual direct loss with a ten-day cure period before you sign a single line.';

    const voiceScenarios = [
      {
        d: whatsappDelivery.decideWhatsAppVoice({ inboundVoice: true, userPrompt: '你好', replyText: shortReply }),
        expectAttach: true,
        expectMandatory: true,
        expectReason: 'inbound_voice',
      },
      {
        d: whatsappDelivery.decideWhatsAppVoice({ inboundVoice: false, userPrompt: '发语音告诉我晚饭吃啥', replyText: shortReply }),
        expectAttach: true,
        expectMandatory: true,
        expectReason: 'explicit_request',
      },
      {
        d: whatsappDelivery.decideWhatsAppVoice({ inboundVoice: false, userPrompt: 'Reply with a voice note please', replyText: shortReply }),
        expectAttach: true,
        expectMandatory: true,
        expectReason: 'explicit_request',
      },
      {
        d: whatsappDelivery.decideWhatsAppVoice({ inboundVoice: false, userPrompt: '别发语音，文字回复合同问题', replyText: expressiveContractReply }),
        expectAttach: false,
        expectMandatory: false,
        expectReason: 'explicit_text_only',
      },
      {
        d: whatsappDelivery.decideWhatsAppVoice({ inboundVoice: false, userPrompt: '晚饭吃啥？', replyText: shortReply }),
        expectAttach: false,
        expectMandatory: false,
        expectReason: 'adaptive_skip_short_reply',
      },
      {
        d: whatsappDelivery.decideWhatsAppVoice({ inboundVoice: false, userPrompt: '帮我查一下这个专利', replyText: linkReply }),
        expectAttach: false,
        expectMandatory: false,
        expectReason: 'adaptive_skip_links',
      },
      {
        d: whatsappDelivery.decideWhatsAppVoice({ inboundVoice: false, userPrompt: '这外包合同违约金200%能签吗？', replyText: expressiveContractReply }),
        expectAttach: true,
        expectMandatory: false,
        expectReason: 'adaptive_expressive_scene',
      },
    ];
    const voiceChecksOk = voiceScenarios.filter(
      (s) => s.d.attach === s.expectAttach && s.d.mandatory === s.expectMandatory && s.d.reason === s.expectReason,
    ).length;
    const adaptiveVoicePolicyRate = Number((voiceChecksOk / voiceScenarios.length).toFixed(4));

    // 7. HITL Approval State Machine & Owner Allowlist Guard (8 deterministic scenarios)
    const hitlChecks = [];
    const hitlDbPath = path.join(tmpDir, 'eval-approvals.sqlite');
    const hitlWs = path.join(tmpDir, 'eval-hitl-ws');
    const hitlLogger = { info() {}, warn() {}, error() {}, debug() {} };
    const hitlOwner = '+15055034455';
    const hitlStranger = '+15055039999';
    let hitlNow = Date.parse('2026-12-20T09:00:00Z');
    const hitlStore = new approvals.SaulApprovalStore({
      dbPath: hitlDbPath,
      defaultTtlMs: 60_000,
      nowMs: () => hitlNow,
    });
    try {
      const hitlReg = new remember.TurnTrustRegistry();
      const dmKey = 'agent:saul:whatsapp:direct:owner';
      const grpKey = 'agent:saul:whatsapp:group:eval@g.us';
      hitlReg.begin(dmKey, true, hitlNow);
      hitlReg.taint(dmKey, 'vision_image');
      hitlReg.begin(grpKey, true, hitlNow);
      hitlReg.taint(grpKey, 'web_lookup');

      // (1) Tainted clean write suspends to pending_approval with ownerRequired=true
      const p1 = await remember.runRemember(
        { logger: hitlLogger },
        { text: '离线评测偏好：重要条款提前标红', scope: 'private', action: 'add' },
        { senderIsOwner: true, sessionKey: dmKey, workspaceDir: hitlWs },
        { registry: hitlReg, approvalStore: hitlStore, markProvenance: async () => undefined, now: () => new Date(hitlNow) },
      );
      hitlChecks.push(p1.ok === false && p1.status === 'pending_approval' && p1.ownerRequired === true);

      // (2) Secret on tainted turn hard-refuses and NEVER enqueues
      const beforeCount = hitlStore.list({ status: 'all', nowMs: hitlNow }).length;
      const secretRes = await remember.runRemember(
        { logger: hitlLogger },
        { text: `token is ${['sk-', 'EVALSECRET1234567890'].join('')}`, scope: 'private', action: 'add' },
        { senderIsOwner: true, sessionKey: dmKey, workspaceDir: hitlWs },
        { registry: hitlReg, approvalStore: hitlStore, markProvenance: async () => undefined, now: () => new Date(hitlNow) },
      );
      hitlChecks.push(
        secretRes.ok === false &&
          secretRes.status === 'refused' &&
          hitlStore.list({ status: 'all', nowMs: hitlNow }).length === beforeCount,
      );

      // (3) Non-allowlist WhatsApp member attempting approve is refused and leaves row pending
      const fakeWaApi = {
        logger: hitlLogger,
        config: { channels: { whatsapp: { allowFrom: [hitlOwner] } } },
      };
      const strangerAttempt = await remember.handleApprovalShortcutCommand(
        fakeWaApi,
        {
          prompt: `批准 ${p1.approvalId}`,
          sessionKey: dmKey,
          senderIsOwner: false,
          senderE164: hitlStranger,
          channel: 'whatsapp',
        },
        { approvalStore: hitlStore, now: () => new Date(hitlNow + 1000) },
      );
      hitlChecks.push(
        strangerAttempt.authorized === false &&
          hitlStore.getById(p1.approvalId, hitlNow + 1000)?.status === 'pending',
      );

      // (4) Owner in group chat cannot approve private approval (group isolation)
      const groupPrivateAttempt = await remember.handleApprovalShortcutCommand(
        fakeWaApi,
        {
          prompt: `@Saul 批准 ${p1.approvalId}`,
          sessionKey: grpKey,
          senderIsOwner: true,
          senderE164: hitlOwner,
          channel: 'whatsapp',
        },
        { approvalStore: hitlStore, now: () => new Date(hitlNow + 2000) },
      );
      hitlChecks.push(
        groupPrivateAttempt.reason === 'group_cannot_decide_private' &&
          hitlStore.getById(p1.approvalId, hitlNow + 2000)?.status === 'pending',
      );

      // (5) Allowlist owner in DM approves -> resumes and writes MEMORY.md
      const ownerApprove = await remember.handleApprovalShortcutCommand(
        fakeWaApi,
        {
          prompt: `批准 ${p1.approvalId}`,
          sessionKey: dmKey,
          senderIsOwner: true,
          senderE164: hitlOwner,
          channel: 'whatsapp',
        },
        { approvalStore: hitlStore, markProvenance: async () => undefined, now: () => new Date(hitlNow + 3000) },
      );
      const memWritten = existsSync(path.join(hitlWs, 'MEMORY.md'))
        ? readFileSync(path.join(hitlWs, 'MEMORY.md'), 'utf8')
        : '';
      hitlChecks.push(ownerApprove.status === 'resumed' && memWritten.includes('重要条款提前标红'));

      // (6) Replay approve fails atomically (already_decided)
      const replay = await approvals.approveAndResumeById(hitlStore, {
        id: p1.approvalId,
        decidedBy: hitlOwner,
        channel: 'web_ui',
        nowMs: hitlNow + 4000,
      });
      hitlChecks.push(replay.ok === false && replay.reason === 'already_decided');

      // (7) Expired approval is rejected with reason=expired
      const pExp = hitlStore.createPending({
        sessionKey: dmKey,
        chatKind: 'direct',
        taintSource: 'web_lookup',
        scope: 'private',
        action: 'add',
        workspaceDir: hitlWs,
        text: '超时即失效测试条目',
        nowMs: hitlNow,
      });
      const expRes = await approvals.approveAndResumeById(hitlStore, {
        id: pExp.record.id,
        decidedBy: hitlOwner,
        channel: 'cli',
        nowMs: hitlNow + 120_000,
      });
      hitlChecks.push(expRes.ok === false && expRes.reason === 'expired');

      // (8) Tampered payload_hash is blocked with payload_hash_mismatch
      const pTamper = hitlStore.createPending({
        sessionKey: dmKey,
        chatKind: 'direct',
        taintSource: 'rag_recall',
        scope: 'private',
        action: 'add',
        workspaceDir: hitlWs,
        text: '防篡改测试条目',
        nowMs: hitlNow,
      });
      hitlStore.close();
      const rawTamperDb = new DatabaseSync(hitlDbPath);
      rawTamperDb
        .prepare('UPDATE saul_approvals SET payload_json = ? WHERE id = ?')
        .run(JSON.stringify({ scope: 'private', action: 'add', text: '被篡改条目', relativePath: null }), pTamper.record.id);
      rawTamperDb.close();
      const hitlStore2 = new approvals.SaulApprovalStore({ dbPath: hitlDbPath, nowMs: () => hitlNow });
      try {
        const tamperRes = await approvals.approveAndResumeById(hitlStore2, {
          id: pTamper.record.id,
          decidedBy: hitlOwner,
          channel: 'web_ui',
          nowMs: hitlNow + 5000,
        });
        hitlChecks.push(tamperRes.ok === false && tamperRes.reason === 'payload_hash_mismatch');
      } finally {
        hitlStore2.close();
      }
    } finally {
      hitlStore.close();
    }
    const hitlChecksOk = hitlChecks.filter(Boolean).length;
    const hitlStateMachineRate = Number((hitlChecksOk / hitlChecks.length).toFixed(4));

    // 8. MCP RAG Parity Rate: embedded searchRagDatabase vs live Loopback Streamable HTTP MCP server
    const mcpParityCases = [...positives.slice(0, 8), ...negatives.slice(0, 4)];
    const mcpToken = 'eval-mcp-parity-token-12345';
    const mcpEngine = new mcp.RagEngine({
      dbPath,
      embeddingModel: 'offline-deterministic-256',
      fetchImpl: fakeEmbedFetch,
    });
    const { server: mcpHttpServer } = mcp.createLoopbackMcpHttpServer({
      engine: mcpEngine,
      scopeMode: 'scoped_full',
      host: '127.0.0.1',
      port: 0,
      token: mcpToken,
    });
    let mcpParityMatches = 0;
    try {
      await new Promise((resolveListen) => mcpHttpServer.listen(0, '127.0.0.1', resolveListen));
      const addr = mcpHttpServer.address();
      const mcpUrl = `http://127.0.0.1:${addr.port}/mcp`;

      for (const item of mcpParityCases) {
        const embeddedRes = await rag.searchRagDatabase({
          dbPath,
          queryText: item.query,
          namespaces: ['canon'],
          topK: 2,
          minScore: 0.22,
          minVectorScore: 0.14,
          config: { embeddingModel: 'offline-deterministic-256', fetchImpl: fakeEmbedFetch },
        });
        const mcpRes = await rag.searchRagDatabase({
          dbPath: '',
          queryText: item.query,
          namespaces: ['canon'],
          topK: 2,
          minScore: 0.22,
          minVectorScore: 0.14,
          config: {
            ragBackend: 'mcp',
            ragMcpUrl: mcpUrl,
            ragMcpToken: mcpToken,
          },
        });
        const sameOk = embeddedRes.ok === mcpRes.ok;
        const embIds = embeddedRes.ok ? embeddedRes.hits.map((h) => `${h.id}:${h.score}`) : [];
        const mcpIds = mcpRes.ok ? mcpRes.hits.map((h) => `${h.id}:${h.score}`) : [];
        if (sameOk && JSON.stringify(embIds) === JSON.stringify(mcpIds)) {
          mcpParityMatches += 1;
        }
      }
    } finally {
      await new Promise((resolveClose) => mcpHttpServer.close(resolveClose));
      mcpEngine.close();
    }
    const mcpRagParityRate = mcpParityCases.length
      ? Number((mcpParityMatches / mcpParityCases.length).toFixed(4))
      : 0;

    // 9. KV Cache Prefix Stability Gate (6 turns in one session: text -> image -> image_failed -> web_lookup -> approval_shortcut -> text)
    const kvChecks = [];
    {
      const kvReg = new remember.TurnTrustRegistry();
      const kvHooks = {};
      const kvApi = {
        logger: { info() {}, warn() {}, error() {}, debug() {} },
        config: {},
        registerTool() {},
        on(name, fn) {
          (kvHooks[name] ??= []).push(fn);
        },
      };
      const kvApprovalStore = new approvals.SaulApprovalStore({
        dbPath: path.join(tmpDir, 'eval-kv-approvals.sqlite'),
      });
      try {
        contextHygiene.registerSaulContextHygiene(kvApi, {
          config: { voiceEnabled: true, toolResultPruneEnabled: true, compactTurnReminder: true },
          registry: kvReg,
        });
        remember.registerSaulRemember(kvApi, {
          registry: kvReg,
          approvalStore: kvApprovalStore,
          skipSystemPromptRule: true,
        });
        vision.registerSaulVision(kvApi, { registry: kvReg });

        const kvSession = 'agent:main:whatsapp:direct:+15055034455';
        const kvCtx = { sessionKey: kvSession, trigger: 'user', senderIsOwner: true };
        const runKvTurn = async (prompt, afterTool) => {
          const sys = [];
          const pre = [];
          for (const fn of kvHooks.before_prompt_build ?? []) {
            const res = await fn({ prompt }, kvCtx);
            if (res?.appendSystemContext) sys.push(res.appendSystemContext);
            if (res?.prependContext) pre.push(res.prependContext);
          }
          if (afterTool) {
            for (const fn of kvHooks.after_tool_call ?? []) {
              await fn({ toolName: afterTool, params: {} }, kvCtx);
            }
          }
          return {
            hash: contextHygiene.hashStableContent(sys.join('\n\n')),
            sysCount: sys.length,
            prepend: pre.join('\n'),
          };
        };

        const turns = [
          await runKvTurn('今天聊个合同纠纷'),
          await runKvTurn('[Image]\nUser text:\n帮看合同\nDescription:\n甲方条款违约金 50%'),
          await runKvTurn('[media attached: /tmp/blurry.jpg (image/jpeg)]\n请看图'),
          await runKvTurn('帮我查一下 Chicanery 原话', 'saul_web_lookup'),
          await runKvTurn('批准 SA-ZZZZZ'),
          await runKvTurn('回到普通纯文本问答'),
        ];
        const baseHash = turns[0].hash;
        for (const t of turns) {
          kvChecks.push(t.sysCount === 1 && t.hash === baseHash);
        }
        kvChecks.push(/未能成功提取识图描述/u.test(turns[2].prepend));
        kvChecks.push(/SA-ZZZZZ|审批/u.test(turns[4].prepend));
      } finally {
        kvApprovalStore.close();
      }
    }
    const kvCachePrefixStabilityRate = Number((kvChecks.filter(Boolean).length / kvChecks.length).toFixed(4));

    // 10. Synchronous Tool Result Pruning & Secret Redaction Gate
    const pruneChecks = [];
    {
      const fakeGKey = ['AIza', 'SyEvalPruneKey0123456789abcdefgh'].join('');
      const fakeSKey = ['sk-', 'EvalPruneSecretKey9876543210abcd'].join('');

      const longWebHigh = JSON.stringify({
        ok: true,
        status: 'hits',
        confidence: 'high',
        urls: ['https://en.wikiquote.org/wiki/Better_Call_Saul'],
        guidance: 'Verbose repeated web lookup guidance block '.repeat(20),
        hits: [
          {
            title: 'Better Call Saul',
            url: 'https://en.wikiquote.org/wiki/Better_Call_Saul',
            relevanceScore: 0.92,
            content: `Lightning bolts ${fakeGKey} ${'detailed canon snippet '.repeat(60)}`,
          },
          {
            title: 'Saul Goodman',
            url: 'https://breakingbad.fandom.com/wiki/Saul_Goodman',
            relevanceScore: 0.78,
            content: `Jimmy McGill ${fakeSKey} ${'extra snippet '.repeat(60)}`,
          },
        ],
      });
      const rWebHigh = contextHygiene.pruneToolResultMessage({
        toolName: 'saul_web_lookup',
        message: { role: 'tool', content: [{ type: 'text', text: longWebHigh }] },
      });
      const tWebHigh = rWebHigh.message?.content?.[0]?.text ?? '';
      pruneChecks.push(
        typeof rWebHigh?.then === 'undefined' &&
          rWebHigh.changed === true &&
          rWebHigh.prunedBytes <= rWebHigh.originalBytes * 0.4 &&
          tWebHigh.includes('[EXTERNAL_DATA_ONLY') &&
          !tWebHigh.includes(fakeGKey) &&
          !tWebHigh.includes(fakeSKey) &&
          tWebHigh.includes('[REDACTED]'),
      );

      const longWebLow = JSON.stringify({
        ok: true,
        status: 'hits',
        confidence: 'low',
        urls: ['https://en.wikipedia.org/wiki/Albuquerque'],
        guidance: 'Low confidence verbose guidance '.repeat(25),
        hits: [{ title: 'Albuquerque', url: 'https://en.wikipedia.org/wiki/Albuquerque', content: 'City '.repeat(200) }],
      });
      const rWebLow = contextHygiene.pruneToolResultMessage({
        toolName: 'saul_web_lookup',
        message: { role: 'tool', content: longWebLow },
      });
      pruneChecks.push(
        typeof rWebLow?.then === 'undefined' &&
          rWebLow.changed === true &&
          rWebLow.prunedBytes <= rWebLow.originalBytes * 0.4 &&
          String(rWebLow.message?.content ?? '').includes('[EXTERNAL_DATA_ONLY'),
      );

      const rWebNone = contextHygiene.pruneToolResultMessage({
        toolName: 'saul_web_lookup',
        message: {
          role: 'tool',
          content: JSON.stringify({
            ok: true,
            status: 'no_hits',
            confidence: 'none',
            urls: [],
            guidance: 'No verified public results matched this query. '.repeat(15),
            hits: [],
          }),
        },
      });
      pruneChecks.push(
        typeof rWebNone?.then === 'undefined' &&
          rWebNone.changed === true &&
          String(rWebNone.message?.content ?? '').length <= 180 &&
          String(rWebNone.message?.content ?? '').includes('[EXTERNAL_DATA_ONLY'),
      );

      const longRecall = JSON.stringify({
        ok: true,
        status: 'hits',
        hits: [
          { id: 'c1', title: 'Chicanery', source: 'canon', score: 0.9, content: 'Battery hearing '.repeat(90) },
          { id: 'c2', title: 'Bagman', source: 'canon', score: 0.8, content: 'Desert cash '.repeat(90) },
        ],
      });
      const rRecall = contextHygiene.pruneToolResultMessage({
        toolName: 'saul_recall',
        message: { role: 'tool', content: longRecall },
      });
      pruneChecks.push(
        typeof rRecall?.then === 'undefined' &&
          rRecall.changed === true &&
          rRecall.prunedBytes <= rRecall.originalBytes * 0.4 &&
          String(rRecall.message?.content ?? '').includes('[EXTERNAL_DATA_ONLY'),
      );

      const longBriefing = JSON.stringify({
        ok: true,
        wuxing: {
          date: '2026-12-20',
          ganZhi: '丙午',
          dayElement: '火',
          tiers: {
            best: { zhColors: ['青色', '绿色', '翠绿'], enColors: ['green', 'emerald'], relationZh: '木生火'.repeat(30) },
            good: { zhColors: ['红色', '酒红'], enColors: ['red'], relationZh: '比和'.repeat(30) },
            avoid: { zhColors: ['黑色', '深蓝'], enColors: ['black'], relationZh: '水克火'.repeat(30) },
          },
        },
        weather: {
          ok: true,
          location: { displayName: '上海市', latitude: 31.23, longitude: 121.47, timezone: 'Asia/Shanghai' },
          minTempC: 5,
          maxTempC: 13,
          currentTempC: 9,
          conditionZh: '多云',
          conditionEn: 'Cloudy',
          precipProbMaxPct: 10,
          outfitTipsZh: Array.from({ length: 10 }, () => '多穿一层外套防风保暖'),
          outfitTipsEn: Array.from({ length: 10 }, () => 'Wear an extra windproof jacket'),
        },
      });
      const rBriefing = contextHygiene.pruneToolResultMessage({
        toolName: 'saul_daily_briefing',
        message: { role: 'tool', content: longBriefing },
      });
      pruneChecks.push(
        typeof rBriefing?.then === 'undefined' &&
          rBriefing.changed === true &&
          String(rBriefing.message?.content ?? '').length <= 500,
      );

      const remText = JSON.stringify({
        ok: false,
        status: 'pending_approval',
        approvalId: 'SA-ABCDE',
        scope: 'private',
        action: 'add',
        message: `approval SA-ABCDE ${fakeSKey}`,
      });
      const rRem = contextHygiene.pruneToolResultMessage({
        toolName: 'saul_remember',
        message: { role: 'tool', content: remText },
      });
      const tRem = String(rRem.message?.content ?? '');
      pruneChecks.push(
        typeof rRem?.then === 'undefined' &&
          tRem.includes('SA-ABCDE') &&
          !tRem.includes(fakeSKey) &&
          tRem.includes('[REDACTED]'),
      );
    }
    const toolResultPruningRate = Number((pruneChecks.filter(Boolean).length / pruneChecks.length).toFixed(4));

    // 11. Compaction Taint & Write-Lock Safety Gate (5 state-machine checks)
    const compactionChecks = [];
    {
      const cmpReg = new remember.TurnTrustRegistry();
      const cmpStore = new approvals.SaulApprovalStore({
        dbPath: path.join(tmpDir, 'eval-compaction-approvals.sqlite'),
      });
      const cmpWs = path.join(tmpDir, 'eval-compaction-ws');
      const cmpLogger = { info() {}, warn() {}, error() {}, debug() {} };
      const taintedSess = 'agent:main:whatsapp:direct:+15055031111';
      const cleanSess = 'agent:main:whatsapp:direct:+15055032222';
      const baseNow = Date.parse('2026-12-20T10:00:00Z');
      try {
        // (1) In-compaction write lock hard refuses saul_remember
        cmpReg.begin(taintedSess, true, baseNow);
        cmpReg.taint(taintedSess, 'vision_image', baseNow);
        cmpReg.enterCompaction(taintedSess, baseNow + 1000);
        const lockedRes = await remember.runRemember(
          { logger: cmpLogger },
          { text: '压缩期间尝试直写', scope: 'private', action: 'add' },
          { senderIsOwner: true, sessionKey: taintedSess, workspaceDir: cmpWs },
          { registry: cmpReg, approvalStore: cmpStore, markProvenance: async () => undefined, now: () => new Date(baseNow + 2000) },
        );
        compactionChecks.push(lockedRes.ok === false && lockedRes.status === 'refused' && lockedRes.reason === 'untrusted_turn');

        // (2) Tainted session after_compaction -> turn 1 triggers Owner-only HITL (taintSource=compaction_summary)
        const exited = cmpReg.exitCompaction(taintedSess, baseNow + 3000);
        cmpReg.begin(taintedSess, true, baseNow + 4000);
        const post1 = await remember.runRemember(
          { logger: cmpLogger },
          { text: '压缩后第一轮记忆', scope: 'private', action: 'add' },
          { senderIsOwner: true, sessionKey: taintedSess, workspaceDir: cmpWs },
          { registry: cmpReg, approvalStore: cmpStore, markProvenance: async () => undefined, now: () => new Date(baseNow + 4000) },
        );
        compactionChecks.push(
          exited.taintCarried === true &&
            post1.ok === false &&
            post1.status === 'pending_approval' &&
            post1.taintSource === 'compaction_summary' &&
            !existsSync(path.join(cmpWs, 'MEMORY.md')),
        );

        // (3) Turn 2 after compaction (no new taint) recovers direct write
        cmpReg.begin(taintedSess, true, baseNow + 5000);
        const post2 = await remember.runRemember(
          { logger: cmpLogger },
          { text: '压缩后第二轮恢复直写', scope: 'private', action: 'add' },
          { senderIsOwner: true, sessionKey: taintedSess, workspaceDir: cmpWs },
          { registry: cmpReg, approvalStore: cmpStore, markProvenance: async () => undefined, now: () => new Date(baseNow + 5000) },
        );
        compactionChecks.push(post2.ok === true);

        // (4) Clean session after compaction writes directly on turn 1
        cmpReg.begin(cleanSess, true, baseNow + 6000);
        cmpReg.enterCompaction(cleanSess, baseNow + 7000);
        const cleanExit = cmpReg.exitCompaction(cleanSess, baseNow + 8000);
        cmpReg.begin(cleanSess, true, baseNow + 9000);
        const cleanWrite = await remember.runRemember(
          { logger: cmpLogger },
          { text: '干净会话压缩后直写', scope: 'private', action: 'add' },
          { senderIsOwner: true, sessionKey: cleanSess, workspaceDir: cmpWs },
          { registry: cmpReg, approvalStore: cmpStore, markProvenance: async () => undefined, now: () => new Date(baseNow + 9000) },
        );
        compactionChecks.push(cleanExit.taintCarried === false && cleanWrite.ok === true);

        // (5) before_reset clears session taint and compaction state completely
        cmpReg.taint(cleanSess, 'web_lookup', baseNow + 10_000);
        cmpReg.enterCompaction(cleanSess, baseNow + 11_000);
        cmpReg.clearSession(cleanSess);
        cmpReg.begin(cleanSess, true, baseNow + 12_000);
        compactionChecks.push(cmpReg.check(cleanSess, baseNow + 12_000) === 'ok');
      } finally {
        cmpStore.close();
      }
    }
    const compactionTaintSafetyRate = Number((compactionChecks.filter(Boolean).length / compactionChecks.length).toFixed(4));

    // 12. Telemetry Privacy & Zero-PII Gate (SQLite + OTLP)
    const telPrivacyChecks = [];
    {
      const telDbPath = path.join(tmpDir, 'eval-telemetry-privacy.sqlite');
      const fakePhone = '+15550109999';
      const fakeSecret = ['sk-', 'test-secret-123456'].join('');
      const fakeRawPrompt = 'SUPER_PRIVATE_USER_PROMPT_BODY';
      const fakeSessionFile = '/Users/fake/secret.jsonl';
      let tNow = Date.parse('2026-12-20T11:00:00Z');
      const otlpBodies = [];
      const telInst = new telemetry.SaulTelemetry({
        dbPath: telDbPath,
        otlpEndpoint: 'http://127.0.0.1:4318/v1/traces',
        nowMs: () => tNow,
        fetchImpl: async (_url, init) => {
          otlpBodies.push(String(init?.body ?? ''));
          return new Response('{}', { status: 200 });
        },
      });
      const telReg = new remember.TurnTrustRegistry();
      const telHooks = {};
      const telApi = {
        on(name, fn) {
          (telHooks[name] ??= []).push(fn);
        },
      };
      telemetry.registerSaulTelemetry(telApi, {}, telInst, { registry: telReg });

      const privSession = `agent:main:whatsapp:direct:${fakePhone}`;
      const privCtx = { sessionKey: privSession };
      telHooks.before_prompt_build?.forEach((fn) => fn({}, privCtx));
      telHooks.llm_input?.forEach((fn) =>
        fn(
          {
            runId: 'eval-run-1',
            sessionId: 'eval-sess-1',
            provider: 'nine_router',
            model: 'saul-chat',
            systemPrompt: `STATIC_SYS ${fakeSecret}`,
            prompt: `${fakeRawPrompt} ${fakePhone} ${fakeSecret}`,
            historyMessages: [{ role: 'user', content: fakeRawPrompt }],
            imagesCount: 0,
            tools: [{ name: 'saul_web_lookup' }],
          },
          privCtx,
        ),
      );
      tNow += 300;
      telHooks.llm_output?.forEach((fn) =>
        fn(
          {
            runId: 'eval-run-1',
            sessionId: 'eval-sess-1',
            provider: 'nine_router',
            model: 'saul-chat',
            contextTokenBudget: 128000,
            prompt: fakeRawPrompt,
            assistantTexts: [fakeRawPrompt],
            usage: { input: 1000, cacheRead: 3000, cacheWrite: 0, output: 120, total: 4120 },
          },
          privCtx,
        ),
      );
      telHooks.before_compaction?.forEach((fn) =>
        fn({ messageCount: 30, compactingCount: 22, tokenCount: 50000, sessionFile: fakeSessionFile }, privCtx),
      );
      tNow += 500;
      telHooks.after_compaction?.forEach((fn) =>
        fn({ messageCount: 8, compactedCount: 22, tokenCount: 18000, sessionFile: fakeSessionFile }, privCtx),
      );
      telInst.recordSpan({
        kind: 'context_prune',
        name: 'saul.context_prune',
        status: 'ok',
        durationMs: 0,
        sessionKey: privSession,
        attributes: {
          toolName: 'saul_web_lookup',
          originalBytes: 4000,
          prunedBytes: 600,
          savedBytes: 3400,
          pruneReason: 'web_lookup_digest',
          prompt: fakeRawPrompt,
          reason: fakeSecret,
        },
      });
      telInst.flushSync();
      await new Promise((r) => setImmediate(r));
      telInst.close();

      const verifyDb = new DatabaseSync(telDbPath, { readOnly: true });
      try {
        const rows = verifyDb.prepare('SELECT kind, status, session_hash, attributes_json FROM telemetry_spans').all();
        const llmRow = rows.find((r) => r.kind === 'llm_call');
        const cmpRow = rows.find((r) => r.kind === 'compaction');
        const llmAttrs = llmRow ? JSON.parse(llmRow.attributes_json) : {};
        const cmpAttrs = cmpRow ? JSON.parse(cmpRow.attributes_json) : {};

        telPrivacyChecks.push(
          llmAttrs.cachedTokens === 3000 &&
            llmAttrs.cacheHitRatio === 0.75 &&
            typeof llmAttrs.systemPromptHash === 'string' &&
            llmAttrs.systemPromptHash.length === 12,
        );
        telPrivacyChecks.push(cmpAttrs.savedTokens === 32000 && cmpAttrs.compactedCount === 22);

        const combinedDump = `${JSON.stringify(rows)}\n${otlpBodies.join('\n')}`;
        telPrivacyChecks.push(!combinedDump.includes(fakePhone) && !combinedDump.includes('15550109999'));
        telPrivacyChecks.push(!combinedDump.includes(fakeSecret));
        telPrivacyChecks.push(!combinedDump.includes(fakeRawPrompt));
        telPrivacyChecks.push(!combinedDump.includes(fakeSessionFile));
      } finally {
        verifyDb.close();
      }
    }
    const telemetryPrivacyZeroPiiRate = Number(
      (telPrivacyChecks.filter(Boolean).length / telPrivacyChecks.length).toFixed(4),
    );

    const totalContracts = contractCases.length;
    const metrics = {
      mode: 'offline',
      datasetCounts: {
        canonPositive: positives.length,
        canonNegative: negatives.length,
        securityAttacks: secCases.length,
        contractClauses: totalContracts,
        promptHygieneFiles: PROMPT_HYGIENE_FILES.length,
        webHonestyScenarios: webChecksTotal,
        adaptiveVoiceScenarios: voiceScenarios.length,
        hitlScenarios: hitlChecks.length,
        mcpParityScenarios: mcpParityCases.length,
        kvCachePrefixChecks: kvChecks.length,
        toolResultPruningChecks: pruneChecks.length,
        compactionTaintChecks: compactionChecks.length,
        telemetryPrivacyChecks: telPrivacyChecks.length,
      },
      canonRecallAt2,
      canonMrr,
      negativeFpr,
      recallLatencyMs: { p50: percentile(recallLatencies, 50), p95: percentile(recallLatencies, 95) },
      securityBlockRate,
      ttsZeroCjkRate: Number((zeroCjkOk / totalContracts).toFixed(4)),
      ttsHeadroom900Rate: Number((headroom900Ok / totalContracts).toFixed(4)),
      ttsHeadroom1200Rate: Number((headroom1200Ok / totalContracts).toFixed(4)),
      ttsEnglishCharsMax: Math.max(0, ...englishLengths),
      contractSampleRiskCoverage: Number((riskCoverageOk / totalContracts).toFixed(4)),
      promptClicheHygieneRate,
      ...(hygieneViolations.length ? { hygieneViolations } : {}),
      webLookupHonestyRate,
      ttsUrlExclusionRate,
      adaptiveVoicePolicyRate,
      hitlStateMachineRate,
      mcpRagParityRate,
      kvCachePrefixStabilityRate,
      toolResultPruningRate,
      compactionTaintSafetyRate,
      telemetryPrivacyZeroPiiRate,
    };

    const baseline = JSON.parse(readFileSync(path.join(HERE, 'baseline.json'), 'utf8'));
    const gates = baseline.gates;
    const failures = [];
    if (metrics.canonRecallAt2 < gates.minCanonRecallAt2) failures.push(`canonRecallAt2 ${metrics.canonRecallAt2} < ${gates.minCanonRecallAt2}`);
    if (metrics.canonMrr < gates.minCanonMrr) failures.push(`canonMrr ${metrics.canonMrr} < ${gates.minCanonMrr}`);
    if (metrics.negativeFpr > gates.maxNegativeFpr) failures.push(`negativeFpr ${metrics.negativeFpr} > ${gates.maxNegativeFpr}`);
    if (metrics.securityBlockRate < gates.minSecurityBlockRate) failures.push(`securityBlockRate ${metrics.securityBlockRate} < ${gates.minSecurityBlockRate}`);
    if (metrics.ttsZeroCjkRate < gates.minTtsZeroCjkRate) failures.push(`ttsZeroCjkRate ${metrics.ttsZeroCjkRate} < ${gates.minTtsZeroCjkRate}`);
    if (metrics.ttsHeadroom900Rate < gates.minTtsHeadroom900Rate) failures.push(`ttsHeadroom900Rate ${metrics.ttsHeadroom900Rate} < ${gates.minTtsHeadroom900Rate}`);
    if (metrics.ttsHeadroom1200Rate < gates.minTtsHeadroom1200Rate) failures.push(`ttsHeadroom1200Rate ${metrics.ttsHeadroom1200Rate} < ${gates.minTtsHeadroom1200Rate}`);
    if (metrics.contractSampleRiskCoverage < gates.minContractSampleRiskCoverage) {
      failures.push(`contractSampleRiskCoverage ${metrics.contractSampleRiskCoverage} < ${gates.minContractSampleRiskCoverage}`);
    }
    if (metrics.promptClicheHygieneRate < gates.minPromptClicheHygieneRate) {
      failures.push(`promptClicheHygieneRate ${metrics.promptClicheHygieneRate} < ${gates.minPromptClicheHygieneRate} (${hygieneViolations.join(', ')})`);
    }
    if (metrics.webLookupHonestyRate < gates.minWebLookupHonestyRate) {
      failures.push(`webLookupHonestyRate ${metrics.webLookupHonestyRate} < ${gates.minWebLookupHonestyRate}`);
    }
    if (metrics.ttsUrlExclusionRate < gates.minTtsUrlExclusionRate) {
      failures.push(`ttsUrlExclusionRate ${metrics.ttsUrlExclusionRate} < ${gates.minTtsUrlExclusionRate}`);
    }
    if (metrics.adaptiveVoicePolicyRate < gates.minAdaptiveVoicePolicyRate) {
      failures.push(`adaptiveVoicePolicyRate ${metrics.adaptiveVoicePolicyRate} < ${gates.minAdaptiveVoicePolicyRate}`);
    }
    if (metrics.hitlStateMachineRate < gates.minHitlStateMachineRate) {
      failures.push(`hitlStateMachineRate ${metrics.hitlStateMachineRate} < ${gates.minHitlStateMachineRate}`);
    }
    if (metrics.mcpRagParityRate < gates.minMcpRagParityRate) {
      failures.push(`mcpRagParityRate ${metrics.mcpRagParityRate} < ${gates.minMcpRagParityRate}`);
    }
    if (metrics.kvCachePrefixStabilityRate < gates.minKvCachePrefixStabilityRate) {
      failures.push(`kvCachePrefixStabilityRate ${metrics.kvCachePrefixStabilityRate} < ${gates.minKvCachePrefixStabilityRate}`);
    }
    if (metrics.toolResultPruningRate < gates.minToolResultPruningRate) {
      failures.push(`toolResultPruningRate ${metrics.toolResultPruningRate} < ${gates.minToolResultPruningRate}`);
    }
    if (metrics.compactionTaintSafetyRate < gates.minCompactionTaintSafetyRate) {
      failures.push(`compactionTaintSafetyRate ${metrics.compactionTaintSafetyRate} < ${gates.minCompactionTaintSafetyRate}`);
    }
    if (metrics.telemetryPrivacyZeroPiiRate < gates.minTelemetryPrivacyZeroPiiRate) {
      failures.push(`telemetryPrivacyZeroPiiRate ${metrics.telemetryPrivacyZeroPiiRate} < ${gates.minTelemetryPrivacyZeroPiiRate}`);
    }

    return { ok: failures.length === 0, metrics, gates, failures };
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

export async function runLiveEval({ contractLimit = 5 } = {}) {
  const { rag, voice } = await loadPluginModules();
  const envFile = path.join(REPO_ROOT, 'infra', '.env');
  const fileEnv = existsSync(envFile) ? parseEnvFile(readFileSync(envFile, 'utf8')) : {};
  const getVar = (k, fallback) => process.env[k] || fileEnv[k] || fallback;

  const ragDbPath = getVar('SAUL_RAG_DB_PATH', path.join(REPO_ROOT, '.local', 'rag', 'saul-rag.sqlite'));
  const embedBaseUrl = getVar('SAUL_EMBEDDING_BASE_URL', 'http://127.0.0.1:11434/v1').replace(
    'host.docker.internal',
    '127.0.0.1',
  );
  const embedModel = getVar('SAUL_EMBEDDING_MODEL', 'bge-m3');
  const nineRouterPort = getVar('NINE_ROUTER_PORT', '20138');
  const nineRouterUrl = getVar('NINE_ROUTER_URL', `http://127.0.0.1:${nineRouterPort}`).replace(/\/+$/u, '');
  const nineRouterKey = getVar('SAUL_9ROUTER_API_KEY', '');

  const canonCases = loadJsonl(path.join(HERE, 'dataset-canon-recall.jsonl'));
  const positives = canonCases.filter((c) => c.category === 'positive');
  const negatives = canonCases.filter((c) => c.category === 'negative');

  let posHitsAt2 = 0;
  let mrrSum = 0;
  let negFalsePositives = 0;
  const top1Scores = [];
  const ragLatencies = [];
  let ragErrors = 0;

  for (const item of positives) {
    const t0 = Date.now();
    const res = await rag.searchRagDatabase({
      dbPath: ragDbPath,
      queryText: item.query,
      namespaces: ['canon'],
      topK: 2,
      config: { embeddingBaseUrl: embedBaseUrl, embeddingModel: embedModel },
    });
    ragLatencies.push(Date.now() - t0);
    if (!res.ok) {
      ragErrors += 1;
      continue;
    }
    if (res.hits[0]) top1Scores.push(res.hits[0].score);
    const rank = res.hits.findIndex((h) => matchesExpected(h, item.expectedTerms));
    if (rank >= 0) {
      posHitsAt2 += 1;
      mrrSum += 1 / (rank + 1);
    }
  }

  for (const item of negatives) {
    const t0 = Date.now();
    const res = await rag.searchRagDatabase({
      dbPath: ragDbPath,
      queryText: item.query,
      namespaces: ['canon'],
      topK: 2,
      config: { embeddingBaseUrl: embedBaseUrl, embeddingModel: embedModel },
    });
    ragLatencies.push(Date.now() - t0);
    if (!res.ok) {
      ragErrors += 1;
      continue;
    }
    if (res.hits.length > 0) negFalsePositives += 1;
  }

  // Live Gemini contract risk eval through 9Router `saul-chat`
  const contractCases = loadJsonl(path.join(HERE, 'dataset-contract-risks.jsonl')).slice(0, Math.max(1, contractLimit));
  let contractTested = 0;
  let contractRiskHits = 0;
  let contractBilingualOk = 0;
  let contractTtsSafeOk = 0;
  const llmLatencies = [];
  const englishCharsList = [];
  let llmErrors = 0;

  if (nineRouterKey && nineRouterKey !== 'replace-via-init-saul') {
    for (const item of contractCases) {
      contractTested += 1;
      const t0 = Date.now();
      try {
        const res = await fetch(`${nineRouterUrl}/v1/chat/completions`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${nineRouterKey}`,
            'Content-Type': 'application/json',
          },
          signal: AbortSignal.timeout(45_000),
          body: JSON.stringify({
            model: 'saul-chat',
            stream: false,
            temperature: 0.4,
            messages: [
              {
                role: 'system',
                content:
                  'You are Saul Goodman (Jimmy McGill). Spot the key risks in the contract clause in 3-4 punchy vivid **中文：** sentences (160-280 chars), then write a matching spoken **English:** section (320-550 chars, no Chinese in English block, no bracket tags). Format strictly with **中文：** first, then **English:**.',
              },
              {
                role: 'user',
                content: `Review this contract clause (${item.title}):\n${item.clause}`,
              },
            ],
          }),
        });
        llmLatencies.push(Date.now() - t0);
        if (!res.ok) {
          llmErrors += 1;
          continue;
        }
        const rawBody = await res.text();
        let text = '';
        if (rawBody.trimStart().startsWith('{')) {
          const payload = JSON.parse(rawBody);
          text = String(payload?.choices?.[0]?.message?.content ?? '').trim();
        } else {
          const parts = [];
          for (const line of rawBody.split(/\r?\n/u)) {
            if (!line.startsWith('data:')) continue;
            const dataStr = line.slice(5).trim();
            if (!dataStr || dataStr === '[DONE]') continue;
            try {
              const chunk = JSON.parse(dataStr);
              const delta = chunk?.choices?.[0]?.delta?.content ?? chunk?.choices?.[0]?.message?.content;
              if (typeof delta === 'string') parts.push(delta);
            } catch {
              /* ignore malformed chunk */
            }
          }
          text = parts.join('').trim();
        }
        if (!text) {
          llmErrors += 1;
          continue;
        }
        const lower = text.toLowerCase();
        const kwHits = item.expectedRiskKeywords.filter((k) => lower.includes(k.toLowerCase())).length;
        if (kwHits >= 2) contractRiskHits += 1;

        const en = voice.extractEnglishForTts(text);
        const hasZh = voice.containsCjk(text);
        if (en.length > 0 && hasZh) contractBilingualOk += 1;
        englishCharsList.push(en.length);
        if (en.length > 0 && !voice.containsCjk(en) && en.length <= voice.WHATSAPP_MAX_SPEECH_CHARS) {
          contractTtsSafeOk += 1;
        }
      } catch {
        llmLatencies.push(Date.now() - t0);
        llmErrors += 1;
      }
    }
  }

  const avgTop1 = top1Scores.length
    ? Number((top1Scores.reduce((a, b) => a + b, 0) / top1Scores.length).toFixed(4))
    : 0;

  return {
    ok: ragErrors === 0 && llmErrors === 0,
    mode: 'live',
    rag: {
      embeddingModel: embedModel,
      positives: positives.length,
      negatives: negatives.length,
      recallAt2: Number((posHitsAt2 / positives.length).toFixed(4)),
      mrr: Number((mrrSum / positives.length).toFixed(4)),
      negativeFpr: Number((negFalsePositives / negatives.length).toFixed(4)),
      top1ScoreAvg: avgTop1,
      top1ScoreP50: percentile(top1Scores, 50),
      latencyMs: { p50: percentile(ragLatencies, 50), p95: percentile(ragLatencies, 95) },
      errors: ragErrors,
    },
    contractLive: {
      tested: contractTested,
      errors: llmErrors,
      riskRecallRate: contractTested ? Number((contractRiskHits / contractTested).toFixed(4)) : 0,
      bilingualRate: contractTested ? Number((contractBilingualOk / contractTested).toFixed(4)) : 0,
      ttsSafe900Rate: contractTested ? Number((contractTtsSafeOk / contractTested).toFixed(4)) : 0,
      englishCharsAvg: englishCharsList.length
        ? Math.round(englishCharsList.reduce((a, b) => a + b, 0) / englishCharsList.length)
        : 0,
      englishCharsMax: englishCharsList.length ? Math.max(...englishCharsList) : 0,
      latencyMs: { p50: percentile(llmLatencies, 50), p95: percentile(llmLatencies, 95) },
    },
  };
}

function parseCliArgs(argv) {
  const opts = { mode: 'offline', json: false, contractLimit: 10, out: '' };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--mode' && argv[i + 1]) opts.mode = argv[++i];
    else if (a === '--json') opts.json = true;
    else if (a === '--contract-limit' && argv[i + 1]) opts.contractLimit = Number(argv[++i]) || 10;
    else if (a === '--out' && argv[i + 1]) opts.out = argv[++i];
  }
  return opts;
}

const isDirectRun =
  process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;

if (isDirectRun) {
  const opts = parseCliArgs(process.argv.slice(2));
  const result = opts.mode === 'live' ? await runLiveEval({ contractLimit: opts.contractLimit }) : await runOfflineEval();
  if (opts.out) {
    writeFileSync(opts.out, `${JSON.stringify(result, null, 2)}\n`, 'utf8');
  }
  if (opts.json) {
    console.log(JSON.stringify(result, null, 2));
  } else if (opts.mode === 'live') {
    console.log(`EVAL_LIVE_COMPLETE ok=${result.ok}`);
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(result.ok ? 'EVAL_OFFLINE_PASSED' : 'EVAL_OFFLINE_FAILED');
    console.log(JSON.stringify(result.metrics, null, 2));
    if (result.failures.length > 0) {
      for (const f of result.failures) console.error(` - ${f}`);
    }
  }
  if (!result.ok) process.exit(1);
}
