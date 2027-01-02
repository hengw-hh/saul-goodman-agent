import { Type, type Static } from 'typebox';
import { jsonResult, type OpenClawPluginApi } from 'openclaw/plugin-sdk/core';
import { saulTelemetry, type SaulTelemetry } from './telemetry.js';
import { fetchDailyWeather, type DailyWeatherFailure, type DailyWeatherResult, type WeatherFetchDeps } from './weather.js';
import { computeDailyWuXing, type DailyWuXingGuide } from './wuxing.js';

export const DAILY_BRIEFING_TOOL_NAME = 'saul_daily_briefing';

const DailyBriefingParameters = Type.Object(
  {
    city: Type.String({
      minLength: 1,
      maxLength: 80,
      description: 'City/district or "lat,lon".',
    }),
    date: Type.Optional(
      Type.String({
        pattern: '^\\d{4}-\\d{2}-\\d{2}$',
      }),
    ),
    timezone: Type.Optional(
      Type.String({
        minLength: 1,
        maxLength: 40,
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
  opts: {
    timezoneOffsetHours?: number;
    now?: Date;
    weatherDeps?: WeatherFetchDeps;
    sessionKey?: string;
    telemetry?: SaulTelemetry;
  } = {},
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
  const telemetry = opts.telemetry ?? saulTelemetry;
  telemetry.recordSpan({
    kind: 'tool_call',
    name: DAILY_BRIEFING_TOOL_NAME,
    status: weather.ok ? 'ok' : 'fallback',
    startTimeMs: started,
    durationMs: Date.now() - started,
    ...(opts.sessionKey ? { sessionKey: opts.sessionKey } : {}),
    attributes: { toolName: DAILY_BRIEFING_TOOL_NAME, weatherOk: weather.ok },
  });
  return { ok: true, wuxing, weather };
}

export function registerSaulDailyBriefing(
  api: OpenClawPluginApi,
  opts: {
    timezoneOffsetHours?: number;
    weatherDeps?: WeatherFetchDeps;
    skipSystemPromptRule?: boolean;
    telemetry?: SaulTelemetry;
  } = {},
): void {
  if (!opts.skipSystemPromptRule) {
    api.on('before_prompt_build', () => ({
      appendSystemContext: DAILY_BRIEFING_RULE,
    }));
  }

  api.registerTool(
    (context) => ({
      name: DAILY_BRIEFING_TOOL_NAME,
      label: 'Saul Daily Briefing',
      description: 'Live weather and Ganzhi Five-Elements (五行) outfit guide.',
      parameters: DailyBriefingParameters,
      async execute(_toolCallId: string, rawParams: DailyBriefingParams) {
        const data = await runDailyBriefing(rawParams, {
          ...opts,
          sessionKey: context?.sessionKey,
        });
        return jsonResult(data);
      },
    }),
    { name: DAILY_BRIEFING_TOOL_NAME },
  );
}
