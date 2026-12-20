import { Type, type Static } from 'typebox';
import { jsonResult, type OpenClawPluginApi } from 'openclaw/plugin-sdk/core';
import { saulTelemetry } from './telemetry.js';
import { fetchDailyWeather, type DailyWeatherFailure, type DailyWeatherResult, type WeatherFetchDeps } from './weather.js';
import { computeDailyWuXing, type DailyWuXingGuide } from './wuxing.js';

export const DAILY_BRIEFING_TOOL_NAME = 'saul_daily_briefing';

const DailyBriefingParameters = Type.Object(
  {
    city: Type.String({
      minLength: 1,
      maxLength: 80,
      description: 'Target city or district name (Chinese or English, e.g., "上海", "北京海淀区", "Haidian, Beijing") or "lat,lon".',
    }),
    date: Type.Optional(
      Type.String({
        pattern: '^\\d{4}-\\d{2}-\\d{2}$',
        description: 'Optional YYYY-MM-DD date override (defaults to today in Asia/Shanghai).',
      }),
    ),
    timezone: Type.Optional(
      Type.String({
        minLength: 1,
        maxLength: 40,
        description: 'Optional IANA timezone (defaults to Asia/Shanghai).',
      }),
    ),
  },
  { additionalProperties: false },
);

export type DailyBriefingParams = Static<typeof DailyBriefingParameters>;

export const DAILY_BRIEFING_RULE = [
  '【Daily Weather & Wu-Xing Outfit Briefing Rule (`saul_daily_briefing`)】',
  '1. Whenever asked for today\'s weather forecast or daily Five-Elements (五行) outfit color guide, ALWAYS call `saul_daily_briefing` first instead of guessing the date, Ganzhi pillar, or temperature.',
  '2. Present the verified numbers and Wu-Xing color tiers accurately in Saul Goodman\'s punchy Chinese-first bilingual format (**中文：** first, then **English:**). If weather is unavailable, say so honestly while still delivering the verified Wu-Xing guide.',
].join('\n');

export interface DailyBriefingData {
  ok: true;
  wuxing: DailyWuXingGuide;
  weather: DailyWeatherResult | DailyWeatherFailure;
}

export async function runDailyBriefing(
  params: DailyBriefingParams,
  opts: { timezoneOffsetHours?: number; now?: Date; weatherDeps?: WeatherFetchDeps } = {},
): Promise<DailyBriefingData> {
  const started = Date.now();
  const wuxing = computeDailyWuXing({
    date: params.date,
    now: opts.now,
    timezoneOffsetHours: opts.timezoneOffsetHours ?? 8,
  });
  const weather = await fetchDailyWeather({
    city: params.city,
    timezone: params.timezone ?? 'Asia/Shanghai',
    deps: opts.weatherDeps,
  });
  saulTelemetry.recordSpan({
    kind: 'tool_call',
    name: DAILY_BRIEFING_TOOL_NAME,
    status: weather.ok ? 'ok' : 'fallback',
    startTimeMs: started,
    durationMs: Date.now() - started,
    attributes: { toolName: DAILY_BRIEFING_TOOL_NAME, weatherOk: weather.ok },
  });
  return { ok: true, wuxing, weather };
}

export function registerSaulDailyBriefing(
  api: OpenClawPluginApi,
  opts: { timezoneOffsetHours?: number; weatherDeps?: WeatherFetchDeps; skipSystemPromptRule?: boolean } = {},
): void {
  if (!opts.skipSystemPromptRule) {
    api.on('before_prompt_build', () => ({
      appendSystemContext: DAILY_BRIEFING_RULE,
    }));
  }

  api.registerTool({
    name: DAILY_BRIEFING_TOOL_NAME,
    label: 'Saul Daily Briefing',
    description:
      'Fetch live daily weather via Open-Meteo and compute the exact Gregorian-to-Ganzhi Five-Elements (五行) outfit color guide for a city/district.',
    parameters: DailyBriefingParameters,
    async execute(_toolCallId: string, rawParams: DailyBriefingParams) {
      const data = await runDailyBriefing(rawParams, opts);
      return jsonResult(data);
    },
  });
}
