import { lookup as dnsLookup } from 'node:dns/promises';
import { isBlockedHostOrIp } from './web-lookup.js';

export const ALLOWED_WEATHER_HOSTS = new Set<string>([
  'geocoding-api.open-meteo.com',
  'api.open-meteo.com',
]);

export const DEFAULT_WEATHER_TIMEOUT_MS = 8_000;
const MAX_WEATHER_BYTES = 256 * 1024;
const USER_AGENT = 'SaulGoodmanAgent/1.0 (https://github.com/hengw-hh/saul-goodman-agent)';

export interface ResolvedLocation {
  query: string;
  displayName: string;
  latitude: number;
  longitude: number;
  timezone: string;
  admin1?: string;
  admin2?: string;
  countryCode?: string;
}

export interface DailyWeatherResult {
  ok: true;
  location: ResolvedLocation;
  date: string;
  currentTempC: number | null;
  apparentTempC: number | null;
  minTempC: number | null;
  maxTempC: number | null;
  weatherCode: number | null;
  conditionZh: string;
  conditionEn: string;
  precipProbMaxPct: number | null;
  precipSumMm: number | null;
  windMaxKmh: number | null;
  outfitTipsZh: string[];
  outfitTipsEn: string[];
}

export interface DailyWeatherFailure {
  ok: false;
  reason: 'invalid_location' | 'location_not_found' | 'network_failed' | 'ssrf_blocked';
  message: string;
}

export interface WeatherFetchDeps {
  fetchImpl?: typeof globalThis.fetch;
  dnsLookupImpl?: typeof dnsLookup;
  timeoutMs?: number;
}

interface GeoCandidate {
  name?: string;
  admin1?: string;
  admin2?: string;
  admin3?: string;
  country_code?: string;
  latitude?: number;
  longitude?: number;
  timezone?: string;
}

const WMO_MAP: Record<number, { zh: string; en: string; rain?: boolean; snow?: boolean }> = {
  0: { zh: '晴', en: 'clear sky' },
  1: { zh: '大部晴朗', en: 'mainly clear' },
  2: { zh: '多云', en: 'partly cloudy' },
  3: { zh: '阴天', en: 'overcast' },
  45: { zh: '有雾', en: 'fog' },
  48: { zh: '冻雾', en: 'depositing rime fog' },
  51: { zh: '小毛毛雨', en: 'light drizzle', rain: true },
  53: { zh: '毛毛雨', en: 'moderate drizzle', rain: true },
  55: { zh: '浓毛毛雨', en: 'dense drizzle', rain: true },
  56: { zh: '冻毛毛雨', en: 'freezing drizzle', rain: true },
  57: { zh: '强冻毛毛雨', en: 'dense freezing drizzle', rain: true },
  61: { zh: '小雨', en: 'light rain', rain: true },
  63: { zh: '中雨', en: 'moderate rain', rain: true },
  65: { zh: '大雨', en: 'heavy rain', rain: true },
  66: { zh: '冻雨', en: 'freezing rain', rain: true },
  67: { zh: '强冻雨', en: 'heavy freezing rain', rain: true },
  71: { zh: '小雪', en: 'light snow', snow: true },
  73: { zh: '中雪', en: 'moderate snow', snow: true },
  75: { zh: '大雪', en: 'heavy snow', snow: true },
  77: { zh: '雪粒', en: 'snow grains', snow: true },
  80: { zh: '小阵雨', en: 'light rain showers', rain: true },
  81: { zh: '阵雨', en: 'moderate rain showers', rain: true },
  82: { zh: '强阵雨', en: 'violent rain showers', rain: true },
  85: { zh: '小阵雪', en: 'light snow showers', snow: true },
  86: { zh: '大阵雪', en: 'heavy snow showers', snow: true },
  95: { zh: '雷阵雨', en: 'thunderstorm', rain: true },
  96: { zh: '雷雨伴冰雹', en: 'thunderstorm with hail', rain: true },
  99: { zh: '强雷雨伴冰雹', en: 'heavy thunderstorm with hail', rain: true },
};

export function describeWmoCode(code: number | null): { zh: string; en: string; rain: boolean; snow: boolean } {
  if (code === null || !Number.isFinite(code)) return { zh: '天气未知', en: 'unknown conditions', rain: false, snow: false };
  const hit = WMO_MAP[code];
  if (!hit) return { zh: `天气代码 ${code}`, en: `weather code ${code}`, rain: false, snow: false };
  return { zh: hit.zh, en: hit.en, rain: Boolean(hit.rain), snow: Boolean(hit.snow) };
}

async function safeJsonGet<T>(rawUrl: string, deps: WeatherFetchDeps): Promise<T> {
  const url = new URL(rawUrl);
  if (url.protocol !== 'https:' || url.username || url.password || !ALLOWED_WEATHER_HOSTS.has(url.hostname)) {
    throw new Error('ssrf_blocked');
  }
  if (!deps.fetchImpl || deps.dnsLookupImpl) {
    const resolver = deps.dnsLookupImpl ?? dnsLookup;
    const records = await resolver(url.hostname, { all: true });
    if (!Array.isArray(records) || records.length === 0 || records.some((r) => isBlockedHostOrIp(r.address))) {
      throw new Error('ssrf_blocked');
    }
  }
  const fetchImpl = deps.fetchImpl ?? globalThis.fetch;
  const timeoutMs = deps.timeoutMs ?? DEFAULT_WEATHER_TIMEOUT_MS;
  const res = await fetchImpl(url.toString(), {
    method: 'GET',
    redirect: 'error',
    headers: { 'User-Agent': USER_AGENT, Accept: 'application/json' },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`weather_http_${res.status}`);
  const text = await res.text();
  if (Buffer.byteLength(text, 'utf8') > MAX_WEATHER_BYTES) throw new Error('weather_response_too_large');
  return JSON.parse(text) as T;
}

function stripAdminSuffix(token: string): string {
  return token.replace(/(?:特别行政区|自治区|自治州|新区|市区|省|市|区|县|镇)$/u, '').trim();
}

/**
 * Parse single-city or multi-level queries (e.g., "北京海淀区", "浙江省杭州市西湖区", "Haidian, Beijing")
 * into ordered search candidates + optional parent city/province filter hints.
 */
export function buildLocationSearchPlan(rawQuery: string): Array<{ term: string; parentHints: string[] }> {
  const clean = String(rawQuery ?? '').trim();
  if (!clean) return [];

  const plans: Array<{ term: string; parentHints: string[] }> = [];
  const pushUnique = (term: string, parentHints: string[] = []) => {
    const t = term.trim();
    if (!t) return;
    const hints = [...new Set(parentHints.map((h) => stripAdminSuffix(h).toLowerCase()).filter((h) => h.length >= 2))];
    if (!plans.some((p) => p.term === t && p.parentHints.join('|') === hints.join('|'))) {
      plans.push({ term: t, parentHints: hints });
    }
  };

  // 1. Comma / slash / space separated (e.g., "Haidian, Beijing" or "北京 海淀区")
  const sepParts = clean
    .split(/[,，/\s]+/u)
    .map((p) => p.trim())
    .filter(Boolean);
  if (sepParts.length >= 2) {
    const hasCjk = /[\u3400-\u9FFF]/u.test(clean);
    if (hasCjk) {
      // Chinese order is typically Big -> Small (e.g. "北京 海淀区")
      const leaf = stripAdminSuffix(sepParts[sepParts.length - 1]!);
      const parents = sepParts.slice(0, -1);
      pushUnique(leaf, parents);
      pushUnique(stripAdminSuffix(parents[parents.length - 1]!), parents.slice(0, -1));
    } else {
      // English order is typically Small, Big (e.g. "Haidian, Beijing")
      const leaf = sepParts[0]!;
      const parents = sepParts.slice(1);
      pushUnique(leaf, parents);
      pushUnique(parents[0]!, parents.slice(1));
    }
  }

  // 2. Compact Chinese multi-level string (e.g., "浙江省杭州市西湖区" or "杭州西湖区")
  if (/^[\u3400-\u9FFF]{4,16}$/u.test(clean)) {
    const explicit = /^(?:(.{2,4}?)(?:省|自治区))?(?:(.{2,4}?)(?:市|州))?(.{2,5}?)(?:新区|区|县|镇)$/u.exec(clean);
    if (explicit) {
      const prov = explicit[1] ?? '';
      const city = explicit[2] ?? '';
      const tail = explicit[3] ?? '';
      if (city && tail) {
        pushUnique(tail, [city, prov].filter(Boolean));
        pushUnique(city, [prov].filter(Boolean));
      } else if (!city && tail.length >= 4) {
        // e.g. "杭州西湖区" -> split 2+2 or 2+3 into parent city + district
        for (const splitAt of [2, 3]) {
          if (tail.length - splitAt >= 2) {
            const p = tail.slice(0, splitAt);
            const d = tail.slice(splitAt);
            pushUnique(d, [p, prov].filter(Boolean));
          }
        }
      }
    }
  }

  // 3. Direct & suffix-stripped fallback
  pushUnique(clean, []);
  const stripped = stripAdminSuffix(clean);
  if (stripped && stripped !== clean) pushUnique(stripped, []);
  return plans;
}

function matchesParentHints(candidate: GeoCandidate, parentHints: string[]): boolean {
  if (parentHints.length === 0) return true;
  const haystack = [candidate.name, candidate.admin1, candidate.admin2, candidate.admin3]
    .filter(Boolean)
    .join(' ')
    .toLowerCase();
  return parentHints.some((hint) => haystack.includes(hint));
}

function formatDisplayName(c: GeoCandidate, fallback: string): string {
  const parts = [c.admin1, c.admin2, c.name].filter((p): p is string => Boolean(p && p.trim()));
  const deduped: string[] = [];
  for (const part of parts) {
    const norm = stripAdminSuffix(part);
    if (!deduped.some((existing) => stripAdminSuffix(existing) === norm)) deduped.push(part);
  }
  return deduped.length > 0 ? deduped.join('·') : fallback;
}

export async function resolveWeatherLocation(
  cityQuery: string,
  deps: WeatherFetchDeps = {},
): Promise<ResolvedLocation | null> {
  const clean = String(cityQuery ?? '').trim();
  if (!clean) return null;

  // Support explicit "lat,lon" coordinates (e.g. "31.2304,121.4737" or "31.2304,121.4737|上海")
  const coordMatch = /^(-?\d{1,2}(?:\.\d+)?)\s*,\s*(-?\d{1,3}(?:\.\d+)?)(?:\|(.+))?$/u.exec(clean);
  if (coordMatch) {
    const latitude = Number(coordMatch[1]);
    const longitude = Number(coordMatch[2]);
    if (latitude >= -90 && latitude <= 90 && longitude >= -180 && longitude <= 180) {
      return {
        query: clean,
        displayName: (coordMatch[3] || `${latitude.toFixed(3)},${longitude.toFixed(3)}`).trim(),
        latitude,
        longitude,
        timezone: 'Asia/Shanghai',
      };
    }
  }

  const plans = buildLocationSearchPlan(clean);
  for (const step of plans) {
    const url = `https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(step.term)}&count=20&language=zh&format=json`;
    const data = await safeJsonGet<{ results?: GeoCandidate[] }>(url, deps);
    const list = Array.isArray(data?.results) ? data.results : [];
    const hit = list.find(
      (c) =>
        typeof c.latitude === 'number' &&
        typeof c.longitude === 'number' &&
        matchesParentHints(c, step.parentHints),
    );
    if (hit && typeof hit.latitude === 'number' && typeof hit.longitude === 'number') {
      return {
        query: clean,
        displayName: formatDisplayName(hit, clean),
        latitude: hit.latitude,
        longitude: hit.longitude,
        timezone: hit.timezone || 'Asia/Shanghai',
        ...(hit.admin1 ? { admin1: hit.admin1 } : {}),
        ...(hit.admin2 ? { admin2: hit.admin2 } : {}),
        ...(hit.country_code ? { countryCode: hit.country_code } : {}),
      };
    }
  }
  return null;
}

function buildPracticalOutfitTips(params: {
  minTempC: number | null;
  maxTempC: number | null;
  precipProbMaxPct: number | null;
  windMaxKmh: number | null;
  rain: boolean;
  snow: boolean;
}): { zh: string[]; en: string[] } {
  const zh: string[] = [];
  const en: string[] = [];
  const { minTempC, maxTempC, precipProbMaxPct, windMaxKmh, rain, snow } = params;

  if (maxTempC !== null) {
    if (maxTempC <= 8) {
      zh.push('偏冷，建议羽绒服或厚大衣打底保暖');
      en.push('cold outside—go with a heavy coat or insulated jacket');
    } else if (maxTempC <= 16) {
      zh.push('凉爽偏冷，建议卫衣/毛衣配防风外套');
      en.push('chilly—layer a sweater under a windproof jacket');
    } else if (maxTempC <= 24) {
      zh.push('体感舒适，长袖衬衫或薄针织配轻外套即可');
      en.push('comfortable—long sleeves or a light overshirt will do');
    } else if (maxTempC <= 30) {
      zh.push('偏暖，透气的短袖或轻薄衬衫最省心');
      en.push('warm—keep it breathable with a light shirt');
    } else {
      zh.push('炎热，轻薄速干并注意防晒补水');
      en.push('hot—stick to light, breathable fabrics and stay hydrated');
    }
  }

  if (minTempC !== null && maxTempC !== null && maxTempC - minTempC >= 10) {
    zh.push(`昼夜温差约 ${Math.round(maxTempC - minTempC)}°C，早晚记得加件外搭`);
    en.push(`big ${Math.round(maxTempC - minTempC)}°C temperature swing, so bring an easy extra layer`);
  }

  if (snow) {
    zh.push('有降雪，注意防滑鞋与保暖');
    en.push('snow in the forecast—wear grippy, warm footwear');
  } else if (rain || (precipProbMaxPct !== null && precipProbMaxPct >= 40)) {
    zh.push(`有降水可能（最高 ${precipProbMaxPct ?? 50}%），出门随手带伞`);
    en.push(`rain chance up to ${precipProbMaxPct ?? 50}%—grab an umbrella`);
  }

  if (windMaxKmh !== null && windMaxKmh >= 25) {
    zh.push(`风力较大（阵风约 ${Math.round(windMaxKmh)} km/h），外层选挡风面料`);
    en.push(`breezy (${Math.round(windMaxKmh)} km/h)—pick a wind-blocking outer layer`);
  }

  return { zh, en };
}

export async function fetchDailyWeather(params: {
  city: string;
  timezone?: string;
  deps?: WeatherFetchDeps;
}): Promise<DailyWeatherResult | DailyWeatherFailure> {
  const city = String(params.city ?? '').trim();
  if (!city) {
    return { ok: false, reason: 'invalid_location', message: '未提供城市名称。' };
  }
  const deps = params.deps ?? {};
  let location: ResolvedLocation | null;
  try {
    location = await resolveWeatherLocation(city, deps);
  } catch (err) {
    const msg = err instanceof Error ? err.message : '';
    if (msg === 'ssrf_blocked') {
      return { ok: false, reason: 'ssrf_blocked', message: '天气接口地址校验未通过。' };
    }
    return { ok: false, reason: 'network_failed', message: '天气地理编码服务暂不可用。' };
  }
  if (!location) {
    return { ok: false, reason: 'location_not_found', message: `未能匹配城市位置：${city}` };
  }

  const tz = params.timezone || location.timezone || 'Asia/Shanghai';
  const forecastUrl =
    `https://api.open-meteo.com/v1/forecast?latitude=${location.latitude}&longitude=${location.longitude}` +
    `&current=temperature_2m,apparent_temperature,weather_code,wind_speed_10m` +
    `&daily=weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max,precipitation_sum,wind_speed_10m_max` +
    `&timezone=${encodeURIComponent(tz)}&forecast_days=1`;

  let forecast: {
    current?: { temperature_2m?: number; apparent_temperature?: number; weather_code?: number };
    daily?: {
      time?: string[];
      weather_code?: number[];
      temperature_2m_max?: number[];
      temperature_2m_min?: number[];
      precipitation_probability_max?: number[];
      precipitation_sum?: number[];
      wind_speed_10m_max?: number[];
    };
  };
  try {
    forecast = await safeJsonGet(forecastUrl, deps);
  } catch (err) {
    const msg = err instanceof Error ? err.message : '';
    if (msg === 'ssrf_blocked') {
      return { ok: false, reason: 'ssrf_blocked', message: '天气接口地址校验未通过。' };
    }
    return { ok: false, reason: 'network_failed', message: '实时天气预报接口暂不可用。' };
  }

  const daily = forecast.daily ?? {};
  const weatherCode =
    typeof daily.weather_code?.[0] === 'number'
      ? daily.weather_code[0]
      : typeof forecast.current?.weather_code === 'number'
        ? forecast.current.weather_code
        : null;
  const cond = describeWmoCode(weatherCode);
  const currentTempC = typeof forecast.current?.temperature_2m === 'number' ? forecast.current.temperature_2m : null;
  const apparentTempC =
    typeof forecast.current?.apparent_temperature === 'number' ? forecast.current.apparent_temperature : null;
  const minTempC = typeof daily.temperature_2m_min?.[0] === 'number' ? daily.temperature_2m_min[0] : null;
  const maxTempC = typeof daily.temperature_2m_max?.[0] === 'number' ? daily.temperature_2m_max[0] : null;
  const precipProbMaxPct =
    typeof daily.precipitation_probability_max?.[0] === 'number' ? daily.precipitation_probability_max[0] : null;
  const precipSumMm = typeof daily.precipitation_sum?.[0] === 'number' ? daily.precipitation_sum[0] : null;
  const windMaxKmh = typeof daily.wind_speed_10m_max?.[0] === 'number' ? daily.wind_speed_10m_max[0] : null;
  const tips = buildPracticalOutfitTips({
    minTempC,
    maxTempC,
    precipProbMaxPct,
    windMaxKmh,
    rain: cond.rain,
    snow: cond.snow,
  });

  return {
    ok: true,
    location,
    date: daily.time?.[0] || '',
    currentTempC,
    apparentTempC,
    minTempC,
    maxTempC,
    weatherCode,
    conditionZh: cond.zh,
    conditionEn: cond.en,
    precipProbMaxPct,
    precipSumMm,
    windMaxKmh,
    outfitTipsZh: tips.zh,
    outfitTipsEn: tips.en,
  };
}
