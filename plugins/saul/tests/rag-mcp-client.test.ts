import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { resolveRagMcpConfig, SaulRagMcpClient } from '../src/rag-mcp-client.js';
import { groupRagNamespace, searchRagDatabase } from '../src/rag-runtime.js';
import { runRecall } from '../src/recall.js';
import { runRemember, TurnTrustRegistry } from '../src/remember.js';

const noopLogger = {
  info() {},
  warn() {},
  error() {},
  debug() {},
};

const SECRET_TOKEN = 'test-secret-bearer-token-9988';

function headerValue(headers: HeadersInit | undefined, name: string): string | undefined {
  if (!headers) return undefined;
  if (headers instanceof Headers) return headers.get(name) ?? undefined;
  if (Array.isArray(headers)) {
    const found = headers.find(([k]) => k.toLowerCase() === name.toLowerCase());
    return found?.[1];
  }
  const key = Object.keys(headers).find((k) => k.toLowerCase() === name.toLowerCase());
  return key ? headers[key] : undefined;
}

test('resolveRagMcpConfig defaults strictly to embedded and honors config/env precedence', () => {
  assert.deepEqual(resolveRagMcpConfig({}, {}), { backend: 'embedded', timeoutMs: 15_000 });
  assert.deepEqual(
    resolveRagMcpConfig(
      {},
      {
        SAUL_RAG_BACKEND: 'mcp',
        SAUL_RAG_MCP_URL: 'http://127.0.0.1:20145/mcp',
        SAUL_RAG_MCP_TOKEN: 'env-tok',
      },
    ),
    {
      backend: 'mcp',
      url: 'http://127.0.0.1:20145/mcp',
      token: 'env-tok',
      timeoutMs: 15_000,
    },
  );
  assert.deepEqual(
    resolveRagMcpConfig(
      { ragBackend: 'embedded', ragMcpUrl: 'http://cfg/mcp', ragMcpToken: 'cfg-tok', timeoutMs: 5000 },
      { SAUL_RAG_BACKEND: 'mcp', SAUL_RAG_MCP_URL: 'http://env/mcp', SAUL_RAG_MCP_TOKEN: 'env-tok' },
    ),
    {
      backend: 'embedded',
      url: 'http://cfg/mcp',
      token: 'cfg-tok',
      timeoutMs: 5000,
    },
  );
});

test('SaulRagMcpClient handles JSON and SSE responses, Bearer auth, Mcp-Session-Id caching, and 404 re-init', async () => {
  const seen: Array<{ method: string; auth?: string; sessionId?: string; params?: Record<string, unknown> }> = [];
  let sessionCounter = 0;
  let expiredOnce = false;

  const fetchImpl = (async (_url: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as {
      id?: number;
      method: string;
      params?: Record<string, unknown>;
    };
    seen.push({
      method: body.method,
      auth: headerValue(init?.headers, 'Authorization'),
      sessionId: headerValue(init?.headers, 'Mcp-Session-Id'),
      params: body.params,
    });

    if (body.method === 'initialize') {
      sessionCounter += 1;
      return new Response(
        JSON.stringify({
          jsonrpc: '2.0',
          id: body.id,
          result: { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'mock', version: '1.0' } },
        }),
        {
          status: 200,
          headers: {
            'Content-Type': 'application/json',
            'Mcp-Session-Id': `sid-${sessionCounter}`,
          },
        },
      );
    }

    if (body.method === 'notifications/initialized') {
      return new Response(null, { status: 202 });
    }

    if (body.method === 'tools/call') {
      const toolName = String(body.params?.name ?? '');
      if (toolName === 'rag_stats' && !expiredOnce) {
        expiredOnce = true;
        return new Response('session expired', { status: 404 });
      }
      if (toolName === 'rag_search') {
        const sse = [
          'event: message',
          'data: {"jsonrpc":"2.0","method":"notifications/progress","params":{"progress":50}}',
          '',
          'event: message',
          `data: ${JSON.stringify({
            jsonrpc: '2.0',
            id: body.id,
            result: {
              content: [
                {
                  type: 'text',
                  text: JSON.stringify({
                    ok: true,
                    hits: [
                      {
                        id: 'canon:bcs:s03e05:01',
                        namespace: 'canon',
                        docType: 'episode_plot',
                        title: 'Chicanery',
                        content: 'Chuck battery hearing.',
                        score: 0.91,
                        vectorScore: 0.9,
                        textScore: 0.95,
                        metadata: {},
                      },
                    ],
                    namespacesSearched: ['canon'],
                    note: 'ok',
                  }),
                },
              ],
            },
          })}`,
          '',
        ].join('\n');
        return new Response(sse, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
      }
      if (toolName === 'rag_upsert') {
        return new Response(
          JSON.stringify({
            jsonrpc: '2.0',
            id: body.id,
            result: {
              structuredContent: { ok: true, id: 'cold:doc:1', vectorized: true, created: true },
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (toolName === 'rag_forget') {
        return new Response(
          JSON.stringify({
            jsonrpc: '2.0',
            id: body.id,
            result: { structuredContent: { ok: true, removed: 2 } },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (toolName === 'rag_stats') {
        return new Response(
          JSON.stringify({
            jsonrpc: '2.0',
            id: body.id,
            result: {
              structuredContent: { ok: true, totalDocuments: 5, totalVectors: 5, countsByNamespace: { canon: 5 } },
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
    }

    return new Response('unexpected', { status: 400 });
  }) as typeof globalThis.fetch;

  const client = new SaulRagMcpClient({
    url: 'http://127.0.0.1:20145/mcp',
    token: SECRET_TOKEN,
    fetchImpl,
  });

  // 1. SSE response path + initial handshake + cached Mcp-Session-Id.
  const searchRes = await client.search({ query: '查克 电池', namespaces: ['canon'], topK: 2 });
  assert.equal(searchRes.ok, true);
  if (searchRes.ok) {
    assert.equal(searchRes.hits.length, 1);
    assert.equal(searchRes.hits[0]?.id, 'canon:bcs:s03e05:01');
  }

  // 2. JSON structuredContent response path reuses sid-1 without re-initializing.
  const upsertRes = await client.upsert({
    id: 'cold:doc:1',
    namespace: 'private:owner',
    docType: 'private_memory',
    title: 'Pref',
    content: 'Prefers cucumber water',
    metadata: { source: 'test' },
  });
  assert.equal(upsertRes.ok, true);
  assert.equal(upsertRes.vectorized, true);

  const forgetRes = await client.forget({ namespace: 'private:owner', query: 'cucumber' });
  assert.deepEqual(forgetRes, { ok: true, removed: 2 });

  // 3. 404 session expired triggers fresh initialize (sid-2) and retries once.
  const statsRes = await client.stats('canon');
  assert.equal(statsRes.totalDocuments, 5);

  assert.equal(seen.filter((s) => s.method === 'initialize').length, 2);
  assert.ok(seen.every((s) => s.auth === `Bearer ${SECRET_TOKEN}`));
  assert.equal(seen[1]?.sessionId, 'sid-1');
  assert.equal(seen[2]?.sessionId, 'sid-1');
  assert.equal(seen[3]?.sessionId, 'sid-1');
  assert.equal(seen[4]?.sessionId, 'sid-1');
  assert.equal(seen[5]?.sessionId, 'sid-1'); // failed 404
  assert.equal(seen[6]?.method, 'initialize');
  assert.equal(seen[6]?.sessionId, undefined);
  assert.equal(seen[8]?.sessionId, 'sid-2');
});

test('SaulRagMcpClient never leaks Bearer token on 401, network errors, timeouts, or isError tool results', async () => {
  // 401 unauthorized echoing token back
  const client401 = new SaulRagMcpClient({
    url: 'http://127.0.0.1:20145/mcp',
    token: SECRET_TOKEN,
    fetchImpl: (async () => new Response(`bad token ${SECRET_TOKEN}`, { status: 401 })) as typeof globalThis.fetch,
  });
  await assert.rejects(
    () => client401.stats(),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.match(err.message, /mcp_http_401/);
      assert.equal(err.message.includes(SECRET_TOKEN), false);
      return true;
    },
  );

  // Network/timeout error containing token
  const clientNet = new SaulRagMcpClient({
    url: 'http://127.0.0.1:20145/mcp',
    token: SECRET_TOKEN,
    fetchImpl: (async () => {
      throw new Error(`timeout sending ${SECRET_TOKEN}`);
    }) as typeof globalThis.fetch,
  });
  await assert.rejects(
    () => clientNet.search({ query: 'hi', namespaces: ['canon'] }),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.match(err.message, /mcp_transport_error/);
      assert.equal(err.message.includes(SECRET_TOKEN), false);
      return true;
    },
  );

  // Tool result with isError: true
  const clientErr = new SaulRagMcpClient({
    url: 'http://127.0.0.1:20145/mcp',
    token: SECRET_TOKEN,
    fetchImpl: (async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { id?: number; method: string };
      if (body.method === 'initialize') {
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: {} }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (body.method === 'notifications/initialized') return new Response(null, { status: 204 });
      return new Response(
        JSON.stringify({
          jsonrpc: '2.0',
          id: body.id,
          result: { isError: true, content: [{ type: 'text', text: `failed with ${SECRET_TOKEN}` }] },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }) as typeof globalThis.fetch,
  });
  await assert.rejects(
    () => clientErr.forget({ namespace: 'canon', query: 'abc' }),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.match(err.message, /mcp_tool_error/);
      assert.equal(err.message.includes(SECRET_TOKEN), false);
      return true;
    },
  );
});

test('runRecall in mcp mode works without dbPath and enforces strict host-computed namespaces', async () => {
  const capturedSearches: Array<Record<string, unknown>> = [];
  const groupKey = 'agent:saul:whatsapp:group:alpha-crew';

  const fetchImpl = (async (_url: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as {
      id?: number;
      method: string;
      params?: { name?: string; arguments?: Record<string, unknown> };
    };
    if (body.method === 'initialize') {
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: {} }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (body.method === 'notifications/initialized') return new Response(null, { status: 202 });
    capturedSearches.push(body.params?.arguments ?? {});
    return new Response(
      JSON.stringify({
        jsonrpc: '2.0',
        id: body.id,
        result: {
          structuredContent: {
            ok: true,
            hits: [],
            namespacesSearched: body.params?.arguments?.namespaces ?? [],
            note: 'empty',
          },
        },
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );
  }) as typeof globalThis.fetch;

  const ragConfig = {
    ragBackend: 'mcp' as const,
    ragMcpUrl: 'http://127.0.0.1:20145/mcp',
    ragMcpToken: SECRET_TOKEN,
    fetchImpl,
  };

  // Owner DM gets canon + private:owner
  const ownerRes = await runRecall(
    { logger: noopLogger },
    { query: '律师往事', source: 'all' },
    { senderIsOwner: true, sessionKey: 'agent:main:main' },
    { ragConfig, env: {} },
  );
  assert.equal(ownerRes.ok, true);
  assert.deepEqual(capturedSearches[0]?.namespaces, ['canon', 'private:owner']);

  // Group chat (even senderIsOwner: true) gets canon + group:<hash>, NEVER private:owner
  const groupRes = await runRecall(
    { logger: noopLogger },
    { query: '私聊秘密', source: 'all' },
    { senderIsOwner: true, sessionKey: groupKey },
    { ragConfig, env: {} },
  );
  assert.equal(groupRes.ok, true);
  const groupNs = groupRagNamespace(groupKey);
  assert.deepEqual(capturedSearches[1]?.namespaces, ['canon', groupNs]);
  assert.equal((capturedSearches[1]?.namespaces as string[]).includes('private:owner'), false);

  // Non-owner DM requesting memory gets empty namespaces and short-circuits before MCP call
  const deniedRes = await runRecall(
    { logger: noopLogger },
    { query: '秘密', source: 'memory' },
    { senderIsOwner: false, sessionKey: 'agent:saul:wa:direct:stranger' },
    { ragConfig, env: {} },
  );
  assert.equal(deniedRes.ok, true);
  assert.equal(capturedSearches.length, 2);

  // Missing URL in mcp mode returns unavailable cleanly
  const noUrlRes = await runRecall(
    { logger: noopLogger },
    { query: '查克', source: 'canon' },
    { senderIsOwner: true, sessionKey: 'agent:main:main' },
    { ragConfig: { ragBackend: 'mcp' }, env: {} },
  );
  assert.equal(noUrlRes.ok, false);
  if (!noUrlRes.ok) assert.equal(noUrlRes.status, 'unavailable');

  // Transport failure in searchRagDatabase returns unavailable without leaking token
  const downRes = await searchRagDatabase({
    dbPath: '',
    queryText: '查克',
    namespaces: ['canon'],
    config: {
      ragBackend: 'mcp',
      ragMcpUrl: 'http://127.0.0.1:20145/mcp',
      ragMcpToken: SECRET_TOKEN,
      fetchImpl: (async () => {
        throw new Error(`network fail ${SECRET_TOKEN}`);
      }) as typeof globalThis.fetch,
    },
    env: {},
  });
  assert.equal(downRes.ok, false);
  if (!downRes.ok) {
    assert.equal(downRes.status, 'unavailable');
    assert.equal(downRes.message.includes(SECRET_TOKEN), false);
  }

  // Default embedded mode still requires dbPath
  const embeddedNoDb = await runRecall(
    { logger: noopLogger },
    { query: '查克', source: 'canon' },
    { senderIsOwner: true, sessionKey: 'agent:main:main' },
    { ragConfig: {}, env: {} },
  );
  assert.equal(embeddedNoDb.ok, false);
  if (!embeddedNoDb.ok) assert.equal(embeddedNoDb.message, '未配置 RAG 检索库路径。');
});

test('runRemember in mcp mode bridges evicted cold bullets to rag_upsert and forget to rag_forget without local dbPath', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'saul-mcp-remember-'));
  try {
    const upserts: Array<Record<string, unknown>> = [];
    const forgets: Array<Record<string, unknown>> = [];
    const groupKey = 'agent:saul:whatsapp:group:mcp-squad';
    const expectedNs = groupRagNamespace(groupKey);
    const registry = new TurnTrustRegistry();
    registry.begin(groupKey, true);

    const fetchImpl = (async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as {
        id?: number;
        method: string;
        params?: { name?: string; arguments?: Record<string, unknown> };
      };
      if (body.method === 'initialize') {
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: {} }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (body.method === 'notifications/initialized') return new Response(null, { status: 202 });
      const toolName = body.params?.name;
      if (toolName === 'rag_upsert') {
        upserts.push(body.params?.arguments ?? {});
        return new Response(
          JSON.stringify({
            jsonrpc: '2.0',
            id: body.id,
            result: { structuredContent: { ok: true, id: body.params?.arguments?.id, vectorized: true } },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (toolName === 'rag_forget') {
        forgets.push(body.params?.arguments ?? {});
        return new Response(
          JSON.stringify({
            jsonrpc: '2.0',
            id: body.id,
            result: { structuredContent: { ok: true, removed: 1 } },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response('unexpected', { status: 400 });
    }) as typeof globalThis.fetch;

    const ragConfig = {
      ragBackend: 'mcp' as const,
      ragMcpUrl: 'http://127.0.0.1:20145/mcp',
      ragMcpToken: SECRET_TOKEN,
      fetchImpl,
    };

    const topics = [
      '租房押金退还争议要优先检查入住房况照片与合同违约条款',
      '职场绩效考核申诉先保留邮件往来与季度目标对齐书面记录',
      '创业合伙股权分配必须提前写明成熟期与退出回购触发机制',
      '外包项目尾款催收先梳理交付验收单据再发正式函件施压',
      '二手车过户维权重点核查出险记录与里程表调表第三方检测',
      '线上课程退费协商盯住格式条款霸王内容与消协投诉通道',
      '商业合作保密协议注意界定商业秘密范围和竞业补偿标准',
      '供应商延期交货索赔先固定违约通知时间点与实际损失明细',
      '房产中介跳单纠纷关键看带看确认书签署时间与独家代理权',
      '知识产权商标抢注应对策略包含在先使用证据链与异议申请',
      '物业费减免谈判收集公共设施维修缺失影像及业委会决议',
      '跨境电商平台封店申诉准备采购发票授权链路与整改行动计划',
      '装修工程增项扯皮必须对照初始报价单与签字变更签证单',
      '劳动仲裁经济补偿金计算核实加班考勤记录与社保缴纳基数',
      '小微企业税务稽查自查先核对进销项发票一致性与公私账隔离',
      '投资对赌协议风险评估重点关注回购连带责任与触发豁免条件',
      '软件著作权侵权取证优先采用可信时间戳与区块链存证固定页面',
      '危机公关声明撰写坚持事实核查先行避免情绪化回应扩大舆情',
      '加盟品牌虚假宣传维权收集招商手册承诺录音与直营店经营数据',
      '涉外贸易信用证审单严查单证不符点与装运期宽限条款细节',
      '个人借款催收固定转账凭证聊天确认记录与逾期利息合法上限',
      '医疗美容纠纷处理第一时间封存病历原件并核验机构执业资质',
      '旅游团强制购物维权保存行程单发票录像向文旅执法部门举报',
      '快递贵重物品损毁理赔对比保价规则与霸王限赔免责声明漏洞',
      '邻居漏水损害赔偿先做居委见证拍照再委托专业评估维修费用',
      '自媒体稿件抄袭维权整理首发后台记录与全网阅读传播数据',
      '宠物医院过度诊疗争议要求出具完整化验单与用药明细清单',
      '汽车金融贷款提前还款违约金核对银保监规定与合同告知义务',
      '长租公寓爆雷退租及时联系原房东核实委托代理期限与租金流向',
      '企业应收账款管理建立账龄分级预警和法务函件阶梯式催收',
      '婚礼摄影延期交付违约依据民法典主张精神抚慰与定金返还',
      '社区团购生鲜变质退款固定开箱视频时间水印并集体向平台申诉',
      '健身房闭店跑路维权核查预付卡资金存管银行与股东出资瑕疵',
      '二手房买卖税费承担分歧回归网签补充协议与中介沟通录音',
      '餐饮加盟食材供应链强制采购审查反垄断与特许经营备案情况',
      '游戏账号无故封禁申诉调取登录异常日志与消费充值流水凭证',
      '独立开发者开源协议合规检查依赖库传染性许可证与版权声明',
    ];
    const entries = ['旧条目MCP1：阿尔法群最早约定周五吃火锅复盘合同谈判策略', ...topics];

    for (const text of entries) {
      const r = await runRemember(
        { logger: noopLogger },
        { text, scope: 'public', action: 'add' },
        { senderIsOwner: false, sessionKey: groupKey, workspaceDir: dir },
        { registry, markProvenance: async () => undefined, ragConfig, env: {} },
      );
      assert.equal(r.ok, true);
    }

    assert.ok(upserts.length >= 1);
    assert.equal(upserts[0]?.namespace, expectedNs);
    assert.equal(upserts[0]?.docType, 'group_memory');
    assert.match(String(upserts[0]?.content ?? ''), /旧条目MCP1/);

    const forgot = await runRemember(
      { logger: noopLogger },
      { text: '旧条目MCP1', scope: 'public', action: 'forget' },
      { senderIsOwner: false, sessionKey: groupKey, workspaceDir: dir },
      { registry, markProvenance: async () => undefined, ragConfig, env: {} },
    );
    assert.equal(forgot.ok, true);
    if (forgot.ok) {
      assert.equal(forgot.status, 'forgotten');
      assert.equal(forgot.removed, 1);
    }
    assert.equal(forgets.length, 1);
    assert.deepEqual(forgets[0], { namespace: expectedNs, query: '旧条目MCP1' });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
