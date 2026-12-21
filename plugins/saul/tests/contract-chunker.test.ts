import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildContractTurnDigest,
  chunkContractPages,
  detectContractRiskTags,
  DOCUMENT_FENCE_CLOSE,
  DOCUMENT_FENCE_OPEN,
} from '../src/contract-chunker.js';

test('chunkContractPages preserves Chinese and English legal clause boundaries with heading breadcrumbs', () => {
  const pages = [
    {
      pageNumber: 1,
      meaningfulChars: 350,
      text: [
        '技术服务合作协议',
        '甲方：阿尔伯克基示例科技有限公司',
        '乙方：客户方',
        '第一章 服务期限与续约',
        '第一条 自动续费条款',
        '本协议有效期12个月，到期前60天如未以书面挂号信通知取消，将自动续约12个月，续费后概不退费。',
        '第二条 价格调整',
        '甲方有权提前7天邮件通知单方涨价，锁定期内继续使用即视为接受。',
      ].join('\n'),
    },
    {
      pageNumber: 2,
      meaningfulChars: 320,
      text: [
        '第二章 违约与争议解决',
        '第三条 违约责任与赔偿',
        '如乙方逾期超过3个工作日，须支付合同总额200%违约金及每日1%复利；乙方须承担无限连带赔偿责任且无金额上限。',
        'Article 4 Dispute Resolution',
        'Any dispute shall be resolved by binding arbitration in an offshore venue; Buyer bears Seller legal fees regardless of which party prevails.',
      ].join('\n'),
    },
  ];

  const chunks = chunkContractPages(pages);
  assert.ok(chunks.length >= 4, `expected >= 4 clause chunks, got ${chunks.length}`);

  const autoRenew = chunks.find((c) => c.clauseLabel.includes('第一条'));
  assert.ok(autoRenew, 'missing 第一条 clause chunk');
  assert.match(autoRenew!.content, /\[条款位置: 第一章 服务期限与续约 > 第一条 自动续费条款 \| 页码: P1\]/);
  assert.match(autoRenew!.content, /自动续约12个月/);
  assert.ok(autoRenew!.riskTags.includes('auto_renewal'));
  assert.ok(autoRenew!.riskTags.includes('deposit_refund'));

  const penalty = chunks.find((c) => c.clauseLabel.includes('第三条'));
  assert.ok(penalty, 'missing 第三条 clause chunk');
  assert.match(penalty!.content, /页码: P2/);
  assert.match(penalty!.content, /200%违约金/);
  assert.ok(penalty!.riskTags.includes('liquidated_damages'));
  assert.ok(penalty!.riskTags.includes('indemnification_liability'));

  const arb = chunks.find((c) => c.clauseLabel.includes('Article 4'));
  assert.ok(arb, 'missing Article 4 English clause chunk');
  assert.ok(arb!.riskTags.includes('dispute_arbitration'));
});

test('detectContractRiskTags covers all 9 bilingual contract risk categories', () => {
  const samples: Array<[string, string]> = [
    ['auto_renewal', 'This plan automatically renews for successive 12-month periods unless cancelled 60 days prior.'],
    ['liquidated_damages', '乙方违约须支付200%违约金外加每日1%复利。'],
    ['unilateral_termination', 'Vendor may terminate this agreement at any time without cause and retain all prepaid fees.'],
    ['indemnification_liability', 'Contractor shall indemnify and hold Company harmless without any monetary cap.'],
    ['non_compete_ip', '离职后竞业限制5年，且业余时间开发的个人作品知识产权归甲方所有。'],
    ['price_escalation', 'Service Provider may adjust service fees upward at its sole discretion during the lock-in.'],
    ['dispute_arbitration', '所有争议提交境外仲裁，无论胜败律师费均由买方承担。'],
    ['deposit_refund', 'Tenant security deposit is strictly non-refundable under all circumstances.'],
    ['data_privacy_license', 'User grants a perpetual, irrevocable license to resell and train third-party models.'],
  ];

  for (const [expectedTag, clause] of samples) {
    const res = detectContractRiskTags(clause);
    assert.ok(
      res.tags.includes(expectedTag as never),
      `expected risk tag "${expectedTag}" for clause: ${clause}; got ${res.tags.join(',')}`,
    );
    assert.ok(res.riskScore > 0);
  }
});

test('buildContractTurnDigest bounds a 40-page contract to <= 6000 chars, prioritizes risky clauses, and adds isolation fence', () => {
  const pages = Array.from({ length: 40 }, (_, i) => {
    const pageNum = i + 1;
    if (pageNum === 1) {
      return {
        pageNumber: 1,
        meaningfulChars: 200,
        text: '第一条 签约主体与标的\n甲方：示例平台公司\n乙方：自然人客户\n双方就年度企业软件订阅达成协议。',
      };
    }
    if (pageNum === 27) {
      return {
        pageNumber: 27,
        meaningfulChars: 240,
        text: '第二十七条 高额违约与单方解除\n甲方可无故单方解除合同且预付款不予退还；乙方晚付1天即承担200%违约金及无限连带责任。',
      };
    }
    return {
      pageNumber: pageNum,
      meaningfulChars: 400,
      text: `第${pageNum}条 常规履约细则\n${'双方应按照常规沟通流程开展项目例会并及时确认会议纪要与交付文档格式。'.repeat(10)}`,
    };
  });

  const chunks = chunkContractPages(pages);
  assert.ok(chunks.length >= 40);

  const digest = buildContractTurnDigest(chunks, {
    format: 'pdf',
    displayName: 'long-enterprise-msa.pdf',
    pageCount: 40,
    digestMaxChars: 6_000,
  });

  assert.ok(digest.turnDigest.length <= 6_000, `digest too long: ${digest.turnDigest.length}`);
  assert.ok(digest.turnDigest.startsWith(DOCUMENT_FENCE_OPEN));
  assert.ok(digest.turnDigest.endsWith(DOCUMENT_FENCE_CLOSE));
  assert.equal(digest.truncatedChunks, true);
  assert.ok(digest.turnDigest.includes('第二十七条'), 'high-risk clause on page 27 must be prioritized into bounded digest');
  assert.ok(digest.riskTagsSummary.includes('liquidated_damages'));
  assert.ok(digest.riskTagsSummary.includes('unilateral_termination'));
  assert.ok(digest.riskTagsSummary.includes('indemnification_liability'));
});
