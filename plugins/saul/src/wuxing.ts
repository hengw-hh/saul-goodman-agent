export type WuXingElement = '木' | '火' | '土' | '金' | '水';

export interface WuXingPalette {
  element: WuXingElement;
  elementEn: string;
  zhColors: string[];
  enColors: string[];
}

export interface WuXingTier extends WuXingPalette {
  tier: 'best' | 'good' | 'wealth' | 'drain' | 'avoid';
  labelZh: string;
  labelEn: string;
  relationZh: string;
}

export interface DailyWuXingGuide {
  date: string; // YYYY-MM-DD
  weekdayZh: string;
  weekdayEn: string;
  gan: string;
  zhi: string;
  ganZhi: string;
  ganElement: WuXingElement;
  zhiElement: WuXingElement;
  dayElement: WuXingElement;
  dayElementEn: string;
  tiers: {
    best: WuXingTier;
    good: WuXingTier;
    wealth: WuXingTier;
    drain: WuXingTier;
    avoid: WuXingTier;
  };
}

const HEAVENLY_STEMS = ['甲', '乙', '丙', '丁', '戊', '己', '庚', '辛', '壬', '癸'] as const;
const EARTHLY_BRANCHES = ['子', '丑', '寅', '卯', '辰', '巳', '午', '未', '申', '酉', '戌', '亥'] as const;
const STEM_ELEMENTS: readonly WuXingElement[] = ['木', '木', '火', '火', '土', '土', '金', '金', '水', '水'];
const BRANCH_ELEMENTS: readonly WuXingElement[] = ['水', '土', '木', '木', '土', '火', '火', '土', '金', '金', '土', '水'];
const WEEKDAYS_ZH = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'] as const;
const WEEKDAYS_EN = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'] as const;

const PALETTES: Record<WuXingElement, WuXingPalette> = {
  木: {
    element: '木',
    elementEn: 'Wood',
    zhColors: ['青色', '绿色', '翠绿', '橄榄绿'],
    enColors: ['green', 'emerald', 'olive', 'teal'],
  },
  火: {
    element: '火',
    elementEn: 'Fire',
    zhColors: ['红色', '酒红', '橘色', '紫色'],
    enColors: ['red', 'burgundy', 'burnt orange', 'purple'],
  },
  土: {
    element: '土',
    elementEn: 'Earth',
    zhColors: ['卡其', '米黄', '焦糖', '棕咖'],
    enColors: ['khaki', 'camel', 'beige', 'brown'],
  },
  金: {
    element: '金',
    elementEn: 'Metal',
    zhColors: ['白色', '银灰', '米白', '杏色'],
    enColors: ['white', 'silver-gray', 'cream', 'ivory'],
  },
  水: {
    element: '水',
    elementEn: 'Water',
    zhColors: ['黑色', '深蓝', '藏青', '炭灰'],
    enColors: ['black', 'navy', 'deep blue', 'charcoal'],
  },
};

// Generating cycle (相生): 木 -> 火 -> 土 -> 金 -> 水 -> 木
const GENERATES: Record<WuXingElement, WuXingElement> = {
  木: '火',
  火: '土',
  土: '金',
  金: '水',
  水: '木',
};

const GENERATED_BY: Record<WuXingElement, WuXingElement> = {
  木: '水',
  火: '木',
  土: '火',
  金: '土',
  水: '金',
};

// Overcoming cycle (相克): 木 -> 土 -> 水 -> 火 -> 金 -> 木
const OVERCOMES: Record<WuXingElement, WuXingElement> = {
  木: '土',
  土: '水',
  水: '火',
  火: '金',
  金: '木',
};

const OVERCOME_BY: Record<WuXingElement, WuXingElement> = {
  木: '金',
  火: '水',
  土: '木',
  金: '火',
  水: '土',
};

/** Exact astronomical Julian Day Number for a Gregorian calendar date (year, month 1-12, day 1-31). */
export function gregorianToJdn(year: number, month: number, day: number): number {
  const a = Math.floor((14 - month) / 12);
  const y = year + 4800 - a;
  const m = month + 12 * a - 3;
  return (
    day +
    Math.floor((153 * m + 2) / 5) +
    365 * y +
    Math.floor(y / 4) -
    Math.floor(y / 100) +
    Math.floor(y / 400) -
    32045
  );
}

/** Format a Date in a fixed UTC offset (default UTC+8 Asia/Shanghai) as YYYY-MM-DD. */
export function formatLocalDateParts(
  now: Date = new Date(),
  timezoneOffsetHours = 8,
): { year: number; month: number; day: number; iso: string; weekdayIndex: number } {
  const shifted = new Date(now.getTime() + timezoneOffsetHours * 3_600_000);
  const year = shifted.getUTCFullYear();
  const month = shifted.getUTCMonth() + 1;
  const day = shifted.getUTCDate();
  const weekdayIndex = shifted.getUTCDay();
  const iso = `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
  return { year, month, day, iso, weekdayIndex };
}

export function parseIsoDate(raw: string): { year: number; month: number; day: number; iso: string; weekdayIndex: number } {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/u.exec(String(raw ?? '').trim());
  if (!m) throw new Error('invalid_iso_date');
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const dt = new Date(Date.UTC(year, month - 1, day));
  if (dt.getUTCFullYear() !== year || dt.getUTCMonth() + 1 !== month || dt.getUTCDate() !== day) {
    throw new Error('invalid_calendar_date');
  }
  return { year, month, day, iso: `${m[1]}-${m[2]}-${m[3]}`, weekdayIndex: dt.getUTCDay() };
}

/**
 * Deterministic Gregorian -> Sexagenary Day Pillar (干支日柱) and Wu-Xing outfit color guide.
 * Anchor verification: 1949-10-01 = 甲子 (0), 2000-01-01 = 戊午 (54), 2024-02-10 = 甲辰 (40).
 */
export function computeDailyWuXing(opts: { date?: string; now?: Date; timezoneOffsetHours?: number } = {}): DailyWuXingGuide {
  const parts = opts.date ? parseIsoDate(opts.date) : formatLocalDateParts(opts.now ?? new Date(), opts.timezoneOffsetHours ?? 8);
  const jdn = gregorianToJdn(parts.year, parts.month, parts.day);
  const cycleIndex = (((jdn + 49) % 60) + 60) % 60;
  const stemIdx = cycleIndex % 10;
  const branchIdx = cycleIndex % 12;

  const gan = HEAVENLY_STEMS[stemIdx]!;
  const zhi = EARTHLY_BRANCHES[branchIdx]!;
  const ganElement = STEM_ELEMENTS[stemIdx]!;
  const zhiElement = BRANCH_ELEMENTS[branchIdx]!;
  // Mainstream daily Wu-Xing outfit charts derive the day's governing environment element from the Day Earthly Branch (日支).
  const dayElement = zhiElement;

  const bestEl = GENERATES[dayElement]; // 大环境生穿衣色 -> 大吉贵人色
  const goodEl = dayElement; // 同当日五行 -> 次吉合作色
  const wealthEl = OVERCOME_BY[dayElement]; // 穿衣色克大环境 -> 进财色
  const drainEl = GENERATED_BY[dayElement]; // 穿衣色生大环境 -> 消耗色
  const avoidEl = OVERCOMES[dayElement]; // 大环境克穿衣色 -> 避忌色

  return {
    date: parts.iso,
    weekdayZh: WEEKDAYS_ZH[parts.weekdayIndex]!,
    weekdayEn: WEEKDAYS_EN[parts.weekdayIndex]!,
    gan,
    zhi,
    ganZhi: `${gan}${zhi}`,
    ganElement,
    zhiElement,
    dayElement,
    dayElementEn: PALETTES[dayElement].elementEn,
    tiers: {
      best: {
        ...PALETTES[bestEl],
        tier: 'best',
        labelZh: '大吉·贵人色',
        labelEn: 'Top Pick',
        relationZh: `当日${dayElement}生${bestEl}，顺风借势`,
      },
      good: {
        ...PALETTES[goodEl],
        tier: 'good',
        labelZh: '次吉·合作色',
        labelEn: 'Steady Pick',
        relationZh: `与当日同属${goodEl}，稳妥融洽`,
      },
      wealth: {
        ...PALETTES[wealthEl],
        tier: 'wealth',
        labelZh: '平吉·进财色',
        labelEn: 'Hustle Pick',
        relationZh: `${wealthEl}克当日${dayElement}，偏主动谈判`,
      },
      drain: {
        ...PALETTES[drainEl],
        tier: 'drain',
        labelZh: '慎选·消耗色',
        labelEn: 'Low-Energy',
        relationZh: `${drainEl}生当日${dayElement}，易耗神`,
      },
      avoid: {
        ...PALETTES[avoidEl],
        tier: 'avoid',
        labelZh: '避忌·易受阻',
        labelEn: 'Skip Today',
        relationZh: `当日${dayElement}克${avoidEl}，阻力偏大`,
      },
    },
  };
}
