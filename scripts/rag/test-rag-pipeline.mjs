import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { parseEpisodeLinksFromSeasonWikitext } from './fetch-bcs.mjs';
import {
  classifyBcsEra,
  extractFranchiseCharacterSection,
  matchAliases,
  parseWikiSections,
  runClean,
  semanticChunkText,
  stripFourthWallSentences,
  wikitextToPlainText,
} from './clean-bcs.mjs';
import { formatZhCardContent, parseDistillJson, runDistill } from './distill-zh.mjs';
import { EmbeddingClient, normalizeVector } from './embed-client.mjs';
import { runIngest } from './ingest.mjs';
import { RagStore } from './rag-store.mjs';

/** Deterministic semantic-ish 8D mock embedder for offline unit tests. */
function mockEmbedText(text, dim = 8) {
  const lower = String(text).toLowerCase();
  const vec = new Array(dim).fill(0.01);
  if (/chuck|查克|chicanery|1216|battery|电池|听证会/u.test(lower)) vec[0] = 1.0;
  if (/kim|金|wexler|mesa verde|梅萨维德/u.test(lower)) vec[1] = 1.0;
  if (/walter|老白|heisenberg|jesse|小粉|breaking bad|绝命毒师/u.test(lower)) vec[2] = 1.0;
  if (/lalo|拉洛|desert|沙漠|bagman|7 million|保释金/u.test(lower)) vec[3] = 1.0;
  if (/group-alpha|阿尔法群|火锅/u.test(lower)) vec[4] = 1.0;
  if (/group-beta|贝塔群|烧烤/u.test(lower)) vec[5] = 1.0;
  if (/owner-secret|私聊秘密|银行卡/u.test(lower)) vec[6] = 1.0;
  if (/unrelated|天气|火星/u.test(lower)) vec[7] = 1.0;
  return normalizeVector(vec);
}

function makeMockEmbeddingClient({ model = 'bge-m3', dim = 8, counter = { calls: 0 } } = {}) {
  return new EmbeddingClient({
    baseUrl: 'http://mock-embed.local/v1',
    apiKey: 'mock',
    model,
    fetchImpl: async (_url, init) => {
      counter.calls += 1;
      const body = JSON.parse(init.body);
      const inputs = Array.isArray(body.input) ? body.input : [body.input];
      return new Response(
        JSON.stringify({
          data: inputs.map((txt, index) => ({ index, embedding: Array.from(mockEmbedText(txt, dim)) })),
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    },
  });
}

test('fetch-bcs parses season episode wikilinks cleanly', () => {
  const wt = `
| Title = [[Uno (Better Call Saul)|Uno]]
| Title = [[Alpine Shepherd Boy]]
| Title = [[Nacho (Better Call Saul episode)|Nacho]]
`;
  const links = parseEpisodeLinksFromSeasonWikitext(wt, 1);
  assert.equal(links.length, 3);
  assert.deepEqual(links[0], {
    season: 1,
    episode: 1,
    code: 'S01E01',
    wikiTitle: 'Uno (Better Call Saul)',
    displayTitle: 'Uno',
  });
  assert.equal(links[1].wikiTitle, 'Alpine Shepherd Boy');
  assert.equal(links[1].displayTitle, 'Alpine Shepherd Boy');
});

test('clean-bcs strips fourth-wall noise, classifies eras, and chunks semantically', () => {
  assert.equal(classifyBcsEra(1, 5), 'jimmy_early');
  assert.equal(classifyBcsEra(3, 5), 'transition');
  assert.equal(classifyBcsEra(6, 7), 'saul_peak');
  assert.equal(classifyBcsEra(6, 13), 'gene_omaha');

  const dirty =
    'Jimmy testifies at the hearing. Bob Odenkirk received an Emmy Award nomination for this episode. Chuck loses his composure after finding the battery.';
  const cleaned = stripFourthWallSentences(dirty);
  assert.match(cleaned, /Jimmy testifies/);
  assert.match(cleaned, /Chuck loses his composure/);
  assert.doesNotMatch(cleaned, /Emmy Award|Bob Odenkirk/);

  const sections = parseWikiSections(`
Intro line.
== Plot ==
Jimmy plants a battery in Chuck's pocket.
== Reception ==
The episode holds a 100% score on Rotten Tomatoes.
`);
  assert.equal(sections.length, 3);
  assert.equal(sections[1].title, 'Plot');
  assert.equal(sections[2].title, 'Reception');

  const franchise = `
== Supporting characters ==
=== Huell Babineaux ===
Huell is Saul Goodman's loyal bodyguard who helps plant a battery on Chuck.
=== Someone Else ===
Irrelevant details.
`;
  const huell = extractFranchiseCharacterSection(franchise, 'Huell Babineaux');
  assert.match(huell, /loyal bodyguard/);
  assert.doesNotMatch(huell, /Irrelevant details/);

  const longText = Array.from({ length: 12 }, (_, i) => `Paragraph ${i + 1}. ${'Jimmy negotiates a clever deal. '.repeat(12)}`).join('\n\n');
  const chunks = semanticChunkText(longText, { minChars: 300, targetChars: 900, maxChars: 1200 });
  assert.ok(chunks.length >= 3);

  const wt = `
{{Infobox television episode|title=Chicanery}}
== Plot ==
[[File:Example.jpg|thumb|Caption]]
'''Jimmy McGill''' and [[Huell Babineaux|Huell]] plant a battery in [[Chuck McGill]]'s pocket.<ref>{{cite web|title=Source}}</ref>
== Reception ==
Great ratings.
`;
  const plain = wikitextToPlainText(wt);
  assert.match(plain, /== Plot ==/);
  assert.match(plain, /Jimmy McGill and Huell plant a battery in Chuck McGill's pocket\./);
  assert.doesNotMatch(plain, /Infobox|File:|cite web|<ref>/);
});

test('clean-bcs end-to-end produces clean JSONL with BCS, BB, characters, and custom cards', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'saul-rag-clean-'));
  try {
    const rawDir = join(dir, 'raw');
    const cleanDir = join(dir, 'clean');
    const customDir = join(dir, 'custom');
    await mkdir(join(rawDir, 'enwiki-bcs-episodes'), { recursive: true });
    await mkdir(join(rawDir, 'enwiki-bb-episodes'), { recursive: true });
    await mkdir(join(rawDir, 'enwiki-characters'), { recursive: true });
    await mkdir(customDir, { recursive: true });

    await writeFile(
      join(rawDir, 'tvmaze-episodes.json'),
      JSON.stringify({ episodes: [{ code: 'S03E05', season: 3, episode: 5, name: 'Chicanery', airdate: '2017-05-08', summary: 'Hearing.' }] }),
    );
    await writeFile(
      join(rawDir, 'enwiki-season-links.json'),
      JSON.stringify({ episodes: [{ season: 3, episode: 5, code: 'S03E05', wikiTitle: 'Chicanery (Better Call Saul)', displayTitle: 'Chicanery' }] }),
    );
    await writeFile(
      join(rawDir, 'enwiki-bcs-episodes', 'S03E05-chicanery.json'),
      JSON.stringify({
        ok: true,
        extract: `== Plot ==\nJimmy McGill and Huell plant a cell phone battery in Chuck McGill's pocket during the bar hearing.[1]\n== Reception ==\nWon praise on Rotten Tomatoes.`,
      }),
    );
    await writeFile(
      join(rawDir, 'enwiki-bb-episodes', 'BB-S02E08-better-call-saul-breaking-bad.json'),
      JSON.stringify({
        ok: true,
        extract: `== Plot ==\nWalter White and Jesse Pinkman kidnap Saul Goodman into the desert to represent Badger.`,
      }),
    );
    await writeFile(
      join(rawDir, 'enwiki-characters', 'saul-goodman.json'),
      JSON.stringify({
        ok: true,
        extract: `== Development ==\nCreated by Vince Gilligan.\n== Biography ==\n=== Breaking Bad ===\nSaul Goodman becomes Walter White's criminal lawyer and introduces him to Gus Fring and Ed Galbraith.\n== Reception ==\nBob Odenkirk was nominated for an Emmy.`,
      }),
    );
    await writeFile(
      join(rawDir, 'enwiki-franchise-characters.json'),
      JSON.stringify({
        ok: true,
        extract: `== Supporting ==\n=== Huell Babineaux ===\nHuell Babineaux is Saul Goodman's bodyguard and pickpocket.`,
      }),
    );
    await writeFile(join(customDir, 'quotes.md'), `## 黄瓜水规矩\n美甲店里的黄瓜水只给付钱的客户喝。`);

    const { chunks, report } = await runClean({ rawDir, cleanDir, customDir, log: () => {} });
    assert.ok(chunks.length >= 5);
    assert.equal(report.fourthWallLeakCount, 0);
    assert.ok(chunks.some((c) => c.doc_type === 'episode_plot' && c.content.includes('查克·麦吉尔')));
    assert.ok(chunks.some((c) => c.doc_type === 'bb_episode_plot' && c.content.includes('沃尔特·怀特')));
    assert.ok(chunks.some((c) => c.doc_type === 'character_bio' && c.content.includes('Ed Galbraith')));
    assert.ok(chunks.some((c) => c.doc_type === 'custom_card' && c.content.includes('黄瓜水')));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('distill-zh parses JSON cards, rejects fourth-wall leaks, and checkpoints resumable runs', async () => {
  const valid = parseDistillJson(
    '```json\n{"title_zh":"电池听证会","summary_zh":"吉米在律协听证会上让休尔悄悄把手机电池塞进查克口袋，当众揭穿了查克所谓的电磁过敏只是心理问题。","saul_angle":"对付自以为无懈可击的大人物，就得逼他自己失态。","triggers":["查克","听证会","电池"]}\n```',
  );
  assert.equal(valid.title_zh, '电池听证会');
  assert.throws(
    () =>
      parseDistillJson(
        JSON.stringify({
          title_zh: '错误',
          summary_zh: '这一集在艾美奖大获全胜，收视率创下历史新高，演员演技封神，编剧功力获得烂番茄一致盛赞。',
          saul_angle: '作为AI我无法回答。',
          triggers: [],
        }),
      ),
    /distill_fourth_wall_leak/,
  );

  const dir = await mkdtemp(join(tmpdir(), 'saul-rag-distill-'));
  try {
    const inputPath = join(dir, 'canon-chunks.jsonl');
    const outputPath = join(dir, 'canon-zh-cards.jsonl');
    await writeFile(
      inputPath,
      `${JSON.stringify({ id: 'canon:bcs:s03e05:01', namespace: 'canon', doc_type: 'episode_plot', title: 'BCS S03E05', content: 'Jimmy tricks Chuck with a battery.', metadata: { code: 'S03E05' } })}\n`,
    );

    let chatCalls = 0;
    const mockFetch = async () => {
      chatCalls += 1;
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  title_zh: '骗术听证会',
                  summary_zh: '在律协听证会上，吉米通过休尔把电池放进查克西装口袋，证明查克的电磁过敏纯属心魔。',
                  saul_angle: '光讲道理赢不了，得在众人面前戳破对方的体面。',
                  triggers: ['查克', '电池', '听证会'],
                }),
              },
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    };

    const r1 = await runDistill({ inputPath, outputPath, fetchImpl: mockFetch, log: () => {} });
    assert.equal(r1.stats.distilled, 1);
    assert.equal(chatCalls, 1);

    // Second run with unchanged source_hash skips cleanly (0 LLM calls).
    const r2 = await runDistill({ inputPath, outputPath, fetchImpl: mockFetch, log: () => {} });
    assert.equal(r2.stats.distilled, 0);
    assert.equal(r2.stats.skipped, 1);
    assert.equal(chatCalls, 1);

    const saved = JSON.parse((await readFile(outputPath, 'utf8')).trim());
    assert.equal(saved.doc_type, 'canon_zh_card');
    assert.match(saved.content, /索尔记忆卡/);
    assert.ok(formatZhCardContent(saved, valid).includes('经历：'));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('ingest + RagStore: incremental skip, model mismatch guard, --reindex migration, namespace isolation, similarity threshold', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'saul-rag-store-'));
  try {
    const cleanDir = join(dir, 'clean');
    const dbPath = join(dir, 'saul-rag.sqlite');
    await mkdir(cleanDir, { recursive: true });

    const records = [
      {
        id: 'canon:bcs:s03e05:01',
        namespace: 'canon',
        doc_type: 'episode_plot',
        title: 'BCS S03E05 Chicanery',
        content: 'Chuck McGill (查克) breaks down at the bar hearing over 1216 Magna Carta and a cell phone battery.',
        metadata: { code: 'S03E05', era: 'transition' },
      },
      {
        id: 'canon:bb:s02e08:01',
        namespace: 'canon',
        doc_type: 'bb_episode_plot',
        title: 'BB-S02E08 Better Call Saul',
        content: 'Walter White (老白) and Jesse Pinkman (小粉) hire Saul Goodman in Breaking Bad.',
        metadata: { code: 'BB-S02E08', era: 'breaking_bad' },
      },
      {
        id: 'canon:bcs:s05e08:01',
        namespace: 'canon',
        doc_type: 'episode_plot',
        title: 'BCS S05E08 Bagman',
        content: 'Jimmy walks across the desert carrying $7 million bail money for Lalo Salamanca (拉洛).',
        metadata: { code: 'S05E08', era: 'saul_peak' },
      },
    ];
    await writeFile(join(cleanDir, 'canon-chunks.jsonl'), `${records.map((r) => JSON.stringify(r)).join('\n')}\n`);

    // 1. Initial ingest with local Ollama model `bge-m3`.
    const counter1 = { calls: 0 };
    const client1 = makeMockEmbeddingClient({ model: 'bge-m3', dim: 8, counter: counter1 });
    const res1 = await runIngest({ cleanDir, dbPath, client: client1, log: () => {} });
    assert.equal(res1.inserted, 3);
    assert.equal(counter1.calls, 1);

    // 2. Incremental rerun skips unchanged docs (0 embedding API calls).
    const res2 = await runIngest({ cleanDir, dbPath, client: client1, log: () => {} });
    assert.equal(res2.inserted, 0);
    assert.equal(res2.skipped, 3);
    assert.equal(counter1.calls, 1);

    // 3. Add isolated group & owner private cold memories into the same SQLite store.
    const store = new RagStore(dbPath);
    store.upsertDocument(
      {
        id: 'mem:group-alpha:01',
        namespace: 'group:alpha',
        doc_type: 'group_memory',
        title: '阿尔法群聚餐',
        content: 'group-alpha 阿尔法群大家约定周五去吃火锅。',
        metadata: {},
      },
      mockEmbedText('group-alpha 阿尔法群 火锅', 8),
    );
    store.upsertDocument(
      {
        id: 'mem:owner:01',
        namespace: 'private:owner',
        doc_type: 'private_memory',
        title: '私聊记录',
        content: 'owner-secret 这是 Owner 私聊秘密。',
        metadata: {},
      },
      mockEmbedText('owner-secret 私聊秘密', 8),
    );

    // 4. Verify strict similarity-threshold-first recall + strict namespace isolation.
    const hitsChuck = store.search({
      queryText: '查克 听证会 电池',
      queryVector: mockEmbedText('查克 听证会 电池', 8),
      namespaces: ['canon'],
      topK: 2,
      minScore: 0.45,
    });
    assert.equal(hitsChuck.length, 1);
    assert.equal(hitsChuck[0].id, 'canon:bcs:s03e05:01');

    // Unrelated query gets 0 hits (threshold blocks noisy injection).
    const hitsUnrelated = store.search({
      queryText: '今天火星天气如何',
      queryVector: mockEmbedText('unrelated 天气 火星', 8),
      namespaces: ['canon'],
      topK: 2,
      minScore: 0.45,
    });
    assert.equal(hitsUnrelated.length, 0);

    // Group B cannot see Group A or Owner private memory!
    const leakCheck = store.search({
      queryText: 'owner-secret group-alpha 火锅 私聊秘密',
      queryVector: mockEmbedText('owner-secret group-alpha 火锅 私聊秘密', 8),
      namespaces: ['canon', 'group:beta'],
      topK: 5,
      minScore: 0.2,
      minVectorScore: 0.2,
    });
    assert.ok(leakCheck.every((h) => h.namespace === 'canon' || h.namespace === 'group:beta'));
    store.close();

    // 5. Switching to cloud API model (different model & dim=12) without --reindex throws mismatch guard.
    const cloudClient = makeMockEmbeddingClient({ model: 'text-embedding-3-small', dim: 12 });
    // Modify one file to trigger write
    await writeFile(
      join(cleanDir, 'canon-chunks.jsonl'),
      `${[...records, { id: 'canon:extra:01', namespace: 'canon', doc_type: 'custom_card', title: 'Kim', content: 'Kim Wexler Mesa Verde', metadata: {} }].map((r) => JSON.stringify(r)).join('\n')}\n`,
    );
    await assert.rejects(
      () => runIngest({ cleanDir, dbPath, client: cloudClient, log: () => {} }),
      /EMBEDDING_MODEL_MISMATCH/,
    );

    // 6. Running --reindex seamlessly migrates ALL docs (canon + group:alpha + private:owner) to 12d!
    const migrated = await runIngest({ cleanDir, dbPath, client: cloudClient, reindex: true, log: () => {} });
    assert.equal(migrated.reindexed, 6); // 4 canon + 1 group:alpha + 1 private:owner
    assert.equal(migrated.dim, 12);

    const storeAfter = new RagStore(dbPath);
    const info = storeAfter.getIndexInfo();
    assert.equal(info.embeddingModel, 'text-embedding-3-small');
    assert.equal(info.embeddingDim, 12);
    assert.equal(info.documentCount, 6);
    assert.equal(info.vectorCount, 6);
    // Group alpha memory survived migration intact and searchable in 12d!
    const alphaHits = storeAfter.search({
      queryText: '火锅',
      queryVector: mockEmbedText('group-alpha 火锅', 12),
      namespaces: ['group:alpha'],
      topK: 2,
      minScore: 0.45,
    });
    assert.equal(alphaHits.length, 1);
    assert.equal(alphaHits[0].id, 'mem:group-alpha:01');
    storeAfter.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('runIngest online MCP mode streams JSONL via Streamable HTTP without touching local SQLite and rejects --reindex', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'saul-rag-mcp-ingest-'));
  try {
    const cleanDir = join(dir, 'clean');
    const dbPath = join(dir, 'should-not-exist.sqlite');
    await mkdir(cleanDir, { recursive: true });
    const records = [
      {
        id: 'canon:bcs:s03e05:01',
        namespace: 'canon',
        doc_type: 'episode_plot',
        title: 'BCS S03E05 Chicanery',
        content: 'Chuck loses control over the battery.',
        metadata: { code: 'S03E05' },
      },
      {
        id: 'canon:bcs:s05e08:01',
        namespace: 'canon',
        doc_type: 'episode_plot',
        title: 'BCS S05E08 Bagman',
        content: 'Jimmy walks across the desert with bail money.',
        metadata: { code: 'S05E08' },
      },
    ];
    await writeFile(join(cleanDir, 'canon-chunks.jsonl'), `${records.map((r) => JSON.stringify(r)).join('\n')}\n`);

    const secretToken = 'ingest-secret-token-42';
    const calls = [];
    const mockFetch = async (_url, init) => {
      const headers = init?.headers ?? {};
      const body = JSON.parse(String(init?.body ?? '{}'));
      calls.push({ method: body.method, auth: headers.Authorization, sessionId: headers['Mcp-Session-Id'], params: body.params });

      if (body.method === 'initialize') {
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-03-26' } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json', 'Mcp-Session-Id': 'ingest-sid-1' },
        });
      }
      if (body.method === 'notifications/initialized') {
        return new Response(null, { status: 202 });
      }
      if (body.method === 'tools/call' && body.params?.name === 'rag_upsert') {
        // Alternate JSON and SSE responses to cover both Streamable HTTP encodings.
        if (body.params.arguments.id === 'canon:bcs:s03e05:01') {
          return new Response(
            JSON.stringify({
              jsonrpc: '2.0',
              id: body.id,
              result: { structuredContent: { ok: true, id: body.params.arguments.id, vectorized: true } },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        const ssePayload = `event: message\ndata: ${JSON.stringify({
          jsonrpc: '2.0',
          id: body.id,
          result: { content: [{ type: 'text', text: JSON.stringify({ ok: true, id: body.params.arguments.id, vectorized: true }) }] },
        })}\n\n`;
        return new Response(ssePayload, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
      }
      return new Response('unexpected', { status: 400 });
    };

    const result = await runIngest({
      cleanDir,
      dbPath,
      mcpUrl: 'http://127.0.0.1:20145/mcp',
      mcpToken: secretToken,
      fetchImpl: mockFetch,
      log: () => {},
    });

    assert.deepEqual(result, {
      inserted: 2,
      updated: 0,
      skipped: 0,
      reindexed: 0,
      pruned: 0,
      vectorized: 2,
      mode: 'mcp',
    });
    assert.equal(existsSync(dbPath), false);
    assert.equal(calls.length, 4); // initialize + notifications/initialized + 2x rag_upsert
    assert.ok(calls.every((c) => c.auth === `Bearer ${secretToken}`));
    assert.equal(calls[2].sessionId, 'ingest-sid-1');
    assert.equal(calls[2].params.arguments.docType, 'episode_plot');
    assert.equal(calls[3].sessionId, 'ingest-sid-1');

    // --reindex must fail cleanly when mcpUrl is set.
    await assert.rejects(
      () =>
        runIngest({
          cleanDir,
          dbPath,
          mcpUrl: 'http://127.0.0.1:20145/mcp',
          mcpToken: secretToken,
          reindex: true,
          fetchImpl: mockFetch,
          log: () => {},
        }),
      /reindex_requires_offline_direct_mode/,
    );
    assert.equal(existsSync(dbPath), false);

    // HTTP errors must not leak bearer token.
    await assert.rejects(
      () =>
        runIngest({
          cleanDir,
          dbPath,
          mcpUrl: 'http://127.0.0.1:20145/mcp',
          mcpToken: secretToken,
          fetchImpl: async () => new Response(`denied ${secretToken}`, { status: 401 }),
          log: () => {},
        }),
      (err) => {
        assert.match(err.message, /mcp_http_401/);
        assert.equal(err.message.includes(secretToken), false);
        return true;
      },
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
