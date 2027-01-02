import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  archiveColdMemories,
  groupRagNamespace,
  normalizeVector,
  resolveAllowedNamespaces,
} from '../src/rag-runtime.js';
import { RECALL_RULE, runRecall } from '../src/recall.js';
import { runRemember, TurnTrustRegistry } from '../src/remember.js';

const noopLogger = {
  info() {},
  warn() {},
  error() {},
  debug() {},
};

function mockEmbedText(text: string, dim = 8): number[] {
  const lower = text.toLowerCase();
  const vec = new Array<number>(dim).fill(0.01);
  if (/chuck|查克|chicanery|1216|battery|电池|听证会/u.test(lower)) vec[0] = 1.0;
  if (/walter|老白|heisenberg|jesse|小粉|breaking bad|绝命毒师/u.test(lower)) vec[1] = 1.0;
  if (/alpha|阿尔法群|火锅|旧条目1/u.test(lower)) vec[2] = 1.0;
  if (/beta|贝塔群|烧烤/u.test(lower)) vec[3] = 1.0;
  if (/owner-secret|私聊机密/u.test(lower)) vec[4] = 1.0;
  if (/火星|无关|天气/u.test(lower)) vec[7] = 1.0;
  return Array.from(normalizeVector(vec));
}

function makeMockFetch(dim = 8): typeof globalThis.fetch {
  return (async (_url: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as { input: string | string[] };
    const inputs = Array.isArray(body.input) ? body.input : [body.input];
    return new Response(
      JSON.stringify({
        data: inputs.map((t, index) => ({ index, embedding: mockEmbedText(t, dim) })),
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );
  }) as typeof globalThis.fetch;
}

test('resolveAllowedNamespaces enforces ironclad owner/group/public boundaries', () => {
  const groupA = 'agent:saul:whatsapp:group:alpha';
  const groupB = 'agent:saul:whatsapp:group:beta';
  assert.notEqual(groupRagNamespace(groupA), groupRagNamespace(groupB));

  assert.deepEqual(
    resolveAllowedNamespaces({ kind: 'direct', senderIsOwner: true, sessionKey: 'agent:main:main', source: 'all' }),
    ['canon', 'private:owner'],
  );
  assert.deepEqual(
    resolveAllowedNamespaces({ kind: 'direct', senderIsOwner: false, sessionKey: 'agent:saul:wa:direct:1', source: 'all' }),
    ['canon'],
  );
  assert.deepEqual(
    resolveAllowedNamespaces({ kind: 'direct', senderIsOwner: false, sessionKey: 'agent:saul:wa:direct:1', source: 'memory' }),
    [],
  );
  assert.deepEqual(
    resolveAllowedNamespaces({ kind: 'group', senderIsOwner: true, sessionKey: groupA, source: 'all' }),
    ['canon', groupRagNamespace(groupA)],
  );
  assert.deepEqual(
    resolveAllowedNamespaces({ kind: 'other', senderIsOwner: true, sessionKey: 'agent:saul:cron:1', source: 'memory' }),
    [],
  );
});

test('runRecall enforces similarity threshold, strict isolation, and graceful model mismatch handling', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'saul-recall-'));
  try {
    const dbPath = join(dir, 'saul-rag.sqlite');
    const groupA = 'agent:saul:whatsapp:group:alpha';
    const groupB = 'agent:saul:whatsapp:group:beta';
    const ragConfig = {
      dbPath,
      embeddingBaseUrl: 'http://mock.local/v1',
      embeddingApiKey: 'mock',
      embeddingModel: 'bge-m3',
      topK: 2,
      minScore: 0.45,
      minVectorScore: 0.4,
      fetchImpl: makeMockFetch(8),
    };

    // Seed canon + Group A + Owner private memories into the same SQLite store.
    await archiveColdMemories({
      dbPath,
      namespace: 'canon',
      docType: 'group_memory',
      bullets: ['Chuck McGill (查克) loses control at the bar hearing over 1216 and a battery.'],
      config: ragConfig,
    });
    await archiveColdMemories({
      dbPath,
      namespace: groupRagNamespace(groupA),
      docType: 'group_memory',
      bullets: ['阿尔法群约定周五去吃火锅'],
      config: ragConfig,
    });
    await archiveColdMemories({
      dbPath,
      namespace: 'private:owner',
      docType: 'private_memory',
      bullets: ['owner-secret 私聊机密备忘'],
      config: ragConfig,
    });

    // 1. High-similarity canon hit succeeds.
    const hitCanon = await runRecall(
      { logger: noopLogger },
      { query: '查克 听证会 电池', source: 'canon' },
      { senderIsOwner: false, sessionKey: groupB },
      { ragConfig },
    );
    assert.equal(hitCanon.ok, true);
    if (hitCanon.ok) {
      assert.equal(hitCanon.hits.length, 1);
      assert.equal(hitCanon.hits[0]?.namespace, 'canon');
    }

    // 2. Unrelated query below threshold returns 0 hits (never forces noise).
    const miss = await runRecall(
      { logger: noopLogger },
      { query: '今天火星天气怎么样', source: 'all' },
      { senderIsOwner: true, sessionKey: 'agent:main:main' },
      { ragConfig },
    );
    assert.equal(miss.ok, true);
    if (miss.ok) assert.equal(miss.hits.length, 0);

    // 3. Group B cannot access Group A or Owner private memories even with exact query.
    const crossGroup = await runRecall(
      { logger: noopLogger },
      { query: '阿尔法群 火锅 owner-secret 私聊机密', source: 'memory' },
      { senderIsOwner: true, sessionKey: groupB },
      { ragConfig },
    );
    assert.equal(crossGroup.ok, true);
    if (crossGroup.ok) assert.equal(crossGroup.hits.length, 0);

    // 4. Model mismatch returns structured refusal without throwing.
    const mismatch = await runRecall(
      { logger: noopLogger },
      { query: '查克 听证会', source: 'canon' },
      { senderIsOwner: true, sessionKey: 'agent:main:main' },
      { ragConfig: { ...ragConfig, embeddingModel: 'text-embedding-3-small' } },
    );
    assert.equal(mismatch.ok, false);
    if (!mismatch.ok) assert.equal(mismatch.status, 'model_mismatch');

    // 5. P1-2: Embedding offline in SQLite path degrades gracefully to FTS5/lexical fallback with isolation preserved.
    const offlineConfig = {
      ...ragConfig,
      fetchImpl: (async () => {
        throw new Error('ECONNREFUSED');
      }) as typeof globalThis.fetch,
    };
    const offlineCanon = await runRecall(
      { logger: noopLogger },
      { query: 'Chuck McGill 1216 battery', source: 'canon' },
      { senderIsOwner: false, sessionKey: groupB },
      { ragConfig: offlineConfig },
    );
    assert.equal(offlineCanon.ok, true);
    if (offlineCanon.ok) {
      assert.equal(offlineCanon.fallbackReason, 'embedding_offline_lexical');
      assert.equal(offlineCanon.hits.length, 1);
      assert.equal(offlineCanon.hits[0]?.namespace, 'canon');
    }

    const offlineGroupA = await runRecall(
      { logger: noopLogger },
      { query: '阿尔法群 火锅', source: 'memory' },
      { senderIsOwner: false, sessionKey: groupA },
      { ragConfig: offlineConfig },
    );
    assert.equal(offlineGroupA.ok, true);
    if (offlineGroupA.ok) {
      assert.equal(offlineGroupA.fallbackReason, 'embedding_offline_lexical');
      assert.equal(offlineGroupA.hits.length, 1);
      assert.equal(offlineGroupA.hits[0]?.namespace, groupRagNamespace(groupA));
    }

    // Group B still cannot see Group A or Owner private memories even in lexical fallback mode
    const offlineCrossGroup = await runRecall(
      { logger: noopLogger },
      { query: '阿尔法群 火锅 owner-secret', source: 'memory' },
      { senderIsOwner: true, sessionKey: groupB },
      { ragConfig: offlineConfig },
    );
    assert.equal(offlineCrossGroup.ok, true);
    if (offlineCrossGroup.ok) {
      assert.equal(offlineCrossGroup.fallbackReason, 'embedding_offline_lexical');
      assert.equal(offlineCrossGroup.hits.length, 0);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('runRemember automatically archives evicted group bullets to SQLite cold memory and forgets across both tiers', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'saul-cold-bridge-'));
  try {
    const dbPath = join(dir, 'saul-rag.sqlite');
    const groupKey = 'agent:saul:whatsapp:group:albuquerque-squad';
    const registry = new TurnTrustRegistry();
    registry.begin(groupKey, true);

    const ragConfig = {
      dbPath,
      embeddingBaseUrl: 'http://mock.local/v1',
      embeddingApiKey: 'mock',
      embeddingModel: 'bge-m3',
      topK: 2,
      minScore: 0.45,
      minVectorScore: 0.4,
      fetchImpl: makeMockFetch(8),
    };

    // Write enough distinct group entries (>1200 chars public budget) to force eviction of the oldest entry.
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
    const entries = [
      '旧条目1：阿尔法群最早约定周五聚餐吃火锅并复盘谈判策略，大家都很期待这次线下聚会',
      ...topics,
    ];

    let sawCompacted = false;
    for (const text of entries) {
      const r = await runRemember(
        { logger: noopLogger },
        { text, scope: 'public', action: 'add' },
        { senderIsOwner: false, sessionKey: groupKey, workspaceDir: dir },
        { registry, markProvenance: async () => undefined, ragConfig },
      );
      assert.equal(r.ok, true);
      if (r.ok && r.compacted) sawCompacted = true;
    }
    assert.equal(sawCompacted, true);

    // Evicted oldest bullet is now recallable from cold SQLite memory in the same group!
    const recalled = await runRecall(
      { logger: noopLogger },
      { query: '旧条目1 阿尔法群 火锅', source: 'memory' },
      { senderIsOwner: false, sessionKey: groupKey },
      { ragConfig },
    );
    assert.equal(recalled.ok, true);
    if (recalled.ok) {
      assert.equal(recalled.hits.length, 1);
      assert.match(recalled.hits[0]?.content ?? '', /旧条目1/);
    }

    // Forgetting deletes it from BOTH hot Markdown and cold SQLite archive!
    const forgot = await runRemember(
      { logger: noopLogger },
      { text: '旧条目1', scope: 'public', action: 'forget' },
      { senderIsOwner: false, sessionKey: groupKey, workspaceDir: dir },
      { registry, markProvenance: async () => undefined, ragConfig },
    );
    assert.equal(forgot.ok, true);

    const recalledAfter = await runRecall(
      { logger: noopLogger },
      { query: '旧条目1 阿尔法群 火锅', source: 'memory' },
      { senderIsOwner: false, sessionKey: groupKey },
      { ragConfig },
    );
    assert.equal(recalledAfter.ok, true);
    if (recalledAfter.ok) assert.equal(recalledAfter.hits.length, 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('RECALL_RULE enforces relevance restraint, honesty on empty hits, and isolation', () => {
  assert.match(RECALL_RULE, /相关性克制/);
  assert.match(RECALL_RULE, /绝不要把无关的剧集故事硬塞进普通问题/);
  assert.match(RECALL_RULE, /坦白说没查到/);
  assert.match(RECALL_RULE, /严禁在回复中提及/);
  assert.match(RECALL_RULE, /绝不可引用或试探 Owner 私聊记忆/);
});
