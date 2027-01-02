import assert from 'node:assert/strict';
import test from 'node:test';
import { computeDailyWuXing, gregorianToJdn } from '../src/wuxing.js';
import {
  buildLocationSearchPlan,
  describeWmoCode,
  fetchDailyWeather,
  resolveWeatherLocation,
} from '../src/weather.js';
import {
  DAILY_BRIEFING_RULE,
  DAILY_BRIEFING_TOOL_NAME,
  registerSaulDailyBriefing,
  runDailyBriefing,
} from '../src/daily-briefing.js';

function makeJsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

test('computeDailyWuXing matches verified historical Gregorian-to-Ganzhi anchors', () => {
  // Known verified Sexagenary Day Pillars (万年历真值):
  // 1949-10-01 -> 甲子日 (Saturday)
  const d1949 = computeDailyWuXing({ date: '1949-10-01' });
  assert.equal(d1949.ganZhi, '甲子');
  assert.equal(d1949.weekdayZh, '周六');
  assert.equal(d1949.weekdayEn, 'Saturday');
  assert.equal(d1949.ganElement, '木');
  assert.equal(d1949.zhiElement, '水');
  assert.equal(d1949.dayElement, '水');

  // 2000-01-01 -> 戊午日 (Saturday)
  const d2000 = computeDailyWuXing({ date: '2000-01-01' });
  assert.equal(d2000.ganZhi, '戊午');
  assert.equal(d2000.weekdayZh, '周六');
  assert.equal(d2000.dayElement, '火');

  // 2024-02-10 (甲辰年正月初一) -> 甲辰日 (Saturday)
  const d2024 = computeDailyWuXing({ date: '2024-02-10' });
  assert.equal(d2024.ganZhi, '甲辰');
  assert.equal(d2024.dayElement, '土');

  // 2026-04-16 -> verify JDN advances by 1 per day and cycles cleanly modulo 60
  const jdn1 = gregorianToJdn(2026, 4, 16);
  const jdn2 = gregorianToJdn(2026, 4, 17);
  assert.equal(jdn2 - jdn1, 1);

  const a = computeDailyWuXing({ date: '2026-04-16' });
  const b = computeDailyWuXing({ date: '2026-04-17' });
  assert.notEqual(a.ganZhi, b.ganZhi);
  // 60 days later must have identical GanZhi
  const plus60 = computeDailyWuXing({ date: '2026-06-15' });
  assert.equal(plus60.ganZhi, a.ganZhi);
});

test('computeDailyWuXing enforces complete 5-tier generating/overcoming invariants', () => {
  const guide = computeDailyWuXing({ date: '2026-12-16' });
  // All 5 Wu-Xing elements must appear exactly once across the 5 outfit tiers
  const elements = [
    guide.tiers.best.element,
    guide.tiers.good.element,
    guide.tiers.wealth.element,
    guide.tiers.drain.element,
    guide.tiers.avoid.element,
  ];
  assert.equal(new Set(elements).size, 5);
  // Good tier is always the same element as the day branch element (比肩/比和)
  assert.equal(guide.tiers.good.element, guide.dayElement);
  assert.ok(guide.tiers.best.zhColors.length >= 3);
  assert.ok(guide.tiers.best.enColors.length >= 3);

  // Verify Asia/Shanghai timezone rollover from UTC Date (2026-12-15T16:30:00Z => 2026-12-16 in UTC+8)
  const tzGuide = computeDailyWuXing({
    now: new Date('2026-12-15T16:30:00.000Z'),
    timezoneOffsetHours: 8,
  });
  assert.equal(tzGuide.date, '2026-12-16');
  assert.equal(tzGuide.ganZhi, guide.ganZhi);
});

test('buildLocationSearchPlan handles compound Chinese districts and English city pairs', () => {
  const cn = buildLocationSearchPlan('杭州西湖区');
  assert.ok(cn.some((p) => p.term === '西湖' && p.parentHints.includes('杭州')));

  const cnFull = buildLocationSearchPlan('浙江省杭州市西湖区');
  assert.ok(cnFull.some((p) => p.term === '西湖' && p.parentHints.includes('杭州')));

  const en = buildLocationSearchPlan('Haidian, Beijing');
  assert.ok(en.some((p) => p.term === 'Haidian' && p.parentHints.includes('beijing')));

  const single = buildLocationSearchPlan('上海');
  assert.equal(single[0]?.term, '上海');
});

test('resolveWeatherLocation filters homonym districts by parent city hint', async () => {
  const calls: string[] = [];
  const fetchImpl = (async (input: string | URL | Request) => {
    const url = String(input);
    calls.push(url);
    const parsed = new URL(url);
    const name = parsed.searchParams.get('name');
    if (name === '杭州西湖区') {
      return makeJsonResponse({});
    }
    if (name === '西湖') {
      // Simulate Open-Meteo returning multiple homonymous districts across provinces
      return makeJsonResponse({
        results: [
          {
            name: '西湖',
            admin1: '江西',
            admin2: '南昌',
            country_code: 'CN',
            latitude: 28.66,
            longitude: 115.88,
            timezone: 'Asia/Shanghai',
          },
          {
            name: '西湖',
            admin1: '浙江',
            admin2: '杭州',
            country_code: 'CN',
            latitude: 30.26,
            longitude: 120.13,
            timezone: 'Asia/Shanghai',
          },
        ],
      });
    }
    return makeJsonResponse({ results: [] });
  }) as typeof globalThis.fetch;

  const loc = await resolveWeatherLocation('杭州西湖区', { fetchImpl });
  assert.ok(loc);
  assert.equal(loc.admin1, '浙江');
  assert.equal(loc.admin2, '杭州');
  assert.equal(loc.displayName, '浙江·杭州·西湖');
  assert.equal(loc.latitude, 30.26);
  assert.ok(calls.length >= 1);
});

test('fetchDailyWeather supports explicit lat,lon and computes rain/temp outfit tips', async () => {
  const fetchImpl = (async () =>
    makeJsonResponse({
      current: {
        temperature_2m: 7.4,
        apparent_temperature: 5.1,
        weather_code: 61,
        wind_speed_10m: 18.2,
      },
      daily: {
        time: ['2026-12-16'],
        weather_code: [61],
        temperature_2m_max: [12.3],
        temperature_2m_min: [3.2],
        precipitation_probability_max: [85],
        precipitation_sum: [6.4],
        wind_speed_10m_max: [29.0],
      },
    })) as typeof globalThis.fetch;

  const weather = await fetchDailyWeather({
    city: '31.23, 121.47',
    timezone: 'Asia/Shanghai',
    deps: { fetchImpl },
  });
  assert.equal(weather.ok, true);
  if (weather.ok) {
    assert.equal(weather.conditionZh, '小雨');
    assert.equal(weather.conditionEn, 'light rain');
    assert.equal(weather.precipProbMaxPct, 85);
    assert.ok(weather.outfitTipsZh.some((t) => t.includes('带伞')));
    assert.ok(weather.outfitTipsZh.some((t) => t.includes('外套')));
    assert.ok(weather.outfitTipsEn.some((t) => t.includes('umbrella')));
  }
  assert.equal(describeWmoCode(0).zh, '晴');
});

test('fetchDailyWeather blocks SSRF private DNS resolution and degrades gracefully on network failure', async () => {
  const ssrf = await fetchDailyWeather({
    city: '31.23,121.47',
    deps: {
      fetchImpl: (async () => makeJsonResponse({})) as typeof globalThis.fetch,
      dnsLookupImpl: (async () => [{ address: '127.0.0.1', family: 4 }]) as never,
    },
  });
  assert.equal(ssrf.ok, false);
  if (!ssrf.ok) assert.equal(ssrf.reason, 'ssrf_blocked');

  const netErr = await fetchDailyWeather({
    city: '31.23,121.47',
    deps: {
      fetchImpl: (async () => {
        throw new Error('ECONNRESET');
      }) as typeof globalThis.fetch,
    },
  });
  assert.equal(netErr.ok, false);
  if (!netErr.ok) assert.equal(netErr.reason, 'network_failed');
});

test('runDailyBriefing still returns valid Wu-Xing guide when weather network fails', async () => {
  const result = await runDailyBriefing(
    { city: '上海', date: '2026-12-16' },
    {
      weatherDeps: {
        fetchImpl: (async () => {
          throw new Error('offline');
        }) as typeof globalThis.fetch,
      },
    },
  );
  assert.equal(result.ok, true);
  assert.equal(result.wuxing.date, '2026-12-16');
  assert.equal(result.weather.ok, false);
});

test('registerSaulDailyBriefing registers tool factory, prompt rule, and links W3C trace sessionKey/parentSpanId', async () => {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { DatabaseSync } = await import('node:sqlite');
  const { SaulTelemetry, hashSessionKey } = await import('../src/telemetry.js');

  const dir = mkdtempSync(join(tmpdir(), 'saul-briefing-trace-'));
  const dbPath = join(dir, 'tel.sqlite');
  const tel = new SaulTelemetry({ dbPath });
  const hooks: Record<string, () => { appendSystemContext: string }> = {};
  type ToolDef = { name: string; execute: (id: string, params: { city: string; date?: string }) => Promise<unknown> };
  const toolFactories: Array<(ctx: { sessionKey?: string }) => ToolDef> = [];
  const fakeApi = {
    on(event: string, fn: () => { appendSystemContext: string }) {
      hooks[event] = fn;
    },
    registerTool(factory: ((ctx: { sessionKey?: string }) => ToolDef) | ToolDef) {
      toolFactories.push(typeof factory === 'function' ? factory : () => factory);
    },
  };

  try {
    registerSaulDailyBriefing(fakeApi as never, {
      telemetry: tel,
      weatherDeps: {
        fetchImpl: (async () =>
          makeJsonResponse({
            current: { temperature_2m: 15, apparent_temperature: 14, weather_code: 0, wind_speed_10m: 8 },
            daily: {
              time: ['2026-12-16'],
              weather_code: [0],
              temperature_2m_max: [18],
              temperature_2m_min: [7],
              precipitation_probability_max: [10],
              precipitation_sum: [0],
              wind_speed_10m_max: [14],
            },
          })) as typeof globalThis.fetch,
      },
    });

    assert.equal(toolFactories.length, 1);
    const sessionKey = 'agent:main:whatsapp:direct:+15055034455';
    const turn = tel.beginTurn(sessionKey, { chatKind: 'direct' });
    const tool = toolFactories[0]!({ sessionKey });
    assert.equal(tool.name, DAILY_BRIEFING_TOOL_NAME);
    assert.equal(hooks.before_prompt_build?.().appendSystemContext, DAILY_BRIEFING_RULE);

    const res = (await tool.execute('call-1', { city: '31.23,121.47', date: '2026-12-16' })) as {
      details?: { ok: boolean; wuxing: { date: string }; weather: { ok: boolean; maxTempC: number } };
    };
    assert.equal(res.details?.ok, true);
    assert.equal(res.details?.wuxing.date, '2026-12-16');
    assert.equal(res.details?.weather.ok, true);
    assert.equal(res.details?.weather.maxTempC, 18);

    tel.endTurn(sessionKey, 'ok');
    tel.flushSync();
    tel.close();

    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const row = db
        .prepare("SELECT trace_id, parent_span_id, session_hash FROM telemetry_spans WHERE name = 'saul_daily_briefing'")
        .get() as { trace_id: string; parent_span_id: string | null; session_hash: string | null } | undefined;
      assert.ok(row, 'expected saul_daily_briefing telemetry span');
      assert.equal(row.trace_id, turn.traceId);
      assert.equal(row.parent_span_id, turn.spanId);
      assert.equal(row.session_hash, hashSessionKey(sessionKey));
    } finally {
      db.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
