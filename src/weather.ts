/**
 * Weather report for the `/acp-weather` bridge command.
 *
 * Weather comes from wttr.in and air quality from Open-Meteo — both public
 * and key-less — while the lunar date is read from the ICU Chinese calendar
 * built into Node. Pure HTTP calls, no LLM involved, so the command answers
 * without spending an agent turn.
 */

const WTTR_TIMEOUT_MS = 20_000;
const AIR_QUALITY_TIMEOUT_MS = 8_000;

/** Subset of wttr.in's `?format=j1` payload. Every value is a string. */
interface WttrCurrent {
  temp_C: string;
  FeelsLikeC: string;
  humidity: string;
  visibility: string;
  weatherCode: string;
  weatherDesc: Array<{ value: string }>;
  winddir16Point: string;
  windspeedKmph: string;
}

interface WttrDay {
  maxtempC: string;
  mintempC: string;
  avgtempC: string;
  hourly: Array<{
    chanceofrain: string;
    chanceofsnow: string;
    precipMM: string;
    uvIndex: string;
    WindGustKmph: string;
  }>;
  astronomy: Array<{ sunrise: string; sunset: string }>;
}

interface WttrResponse {
  current_condition: WttrCurrent[];
  weather: WttrDay[];
  nearest_area: Array<{ latitude: string; longitude: string }>;
}

interface AirQualityResponse {
  current?: { pm2_5?: number | null; pm10?: number | null };
}

interface DayStats {
  maxTemp: number;
  minTemp: number;
  avgTemp: number;
  rain: number;
  snow: number;
  precip: number;
  uv: number;
  gust: number;
}

interface AirQuality {
  aqi: number;
  pm25?: number;
}

/** World Weather Online codes used by wttr.in → Chinese. */
const WEATHER_LABELS: Readonly<Record<string, string>> = {
  113: "晴",
  116: "多云",
  119: "阴",
  122: "阴",
  143: "薄雾",
  248: "雾",
  260: "冻雾",
  149: "霾",
  176: "零星小雨",
  263: "毛毛雨",
  266: "小雨",
  293: "小雨",
  296: "小雨",
  299: "中雨",
  302: "中雨",
  353: "阵雨",
  356: "阵雨",
  305: "大雨",
  308: "大雨",
  359: "暴雨",
  200: "雷阵雨",
  386: "雷阵雨",
  389: "强雷阵雨",
  179: "零星小雪",
  226: "小雪",
  323: "小雪",
  326: "小雪",
  368: "阵雪",
  229: "大雪",
  230: "大雪",
  329: "大雪",
  332: "大雪",
  335: "大雪",
  338: "暴雪",
  371: "阵雪",
  392: "雷阵雪",
  395: "雷阵雪",
  182: "雨夹雪",
  185: "雨夹雪",
  317: "雨夹雪",
  320: "雨夹雪",
  362: "雨夹雪",
  365: "雨夹雪",
  281: "冻雨",
  284: "冻雨",
  311: "冻雨",
  314: "冻雨",
  350: "冰粒",
  374: "冰粒",
  377: "冰粒",
};

const ZODIAC: Readonly<Record<string, string>> = {
  子: "鼠",
  丑: "牛",
  寅: "虎",
  卯: "兔",
  辰: "龙",
  巳: "蛇",
  午: "马",
  未: "羊",
  申: "猴",
  酉: "鸡",
  戌: "狗",
  亥: "猪",
};

const WIND_DIRS: Readonly<Record<string, string>> = {
  N: "北",
  E: "东",
  S: "南",
  W: "西",
  NE: "东北",
  SE: "东南",
  SW: "西南",
  NW: "西北",
};

/** Upper bound in km/h for Beaufort levels 0–11; anything above is level 12. */
const BEAUFORT_MAX_KMH = [1, 6, 12, 20, 29, 39, 50, 62, 75, 89, 103, 118];

const UV_LABELS: ReadonlyArray<readonly [number, string]> = [
  [2, "低"],
  [5, "中等"],
  [7, "高"],
  [10, "很高"],
  [Infinity, "极高"],
];

const AQI_LABELS: ReadonlyArray<readonly [number, string]> = [
  [50, "优"],
  [100, "良"],
  [150, "轻度污染"],
  [200, "中度污染"],
  [300, "重度污染"],
  [Infinity, "严重污染"],
];

/** China AQI (HJ 633-2012) index levels and PM2.5 / PM10 breakpoints in μg/m³. */
const IAQI_LEVELS = [0, 50, 100, 150, 200, 300, 400, 500];
const IAQI_BREAKPOINTS: Readonly<Record<"pm2_5" | "pm10", number[]>> = {
  pm2_5: [0, 35, 75, 115, 150, 250, 350, 500],
  pm10: [0, 50, 150, 250, 350, 420, 500, 600],
};

const MONTH_DAY = new Intl.DateTimeFormat("zh-CN", { month: "long", day: "numeric" });
const WEEKDAY = new Intl.DateTimeFormat("zh-CN", { weekday: "long" });
const LUNAR = new Intl.DateTimeFormat("zh-CN-u-ca-chinese", { dateStyle: "full" });
const CLOCK = new Intl.DateTimeFormat("zh-CN", {
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});

function labelOf(
  labels: ReadonlyArray<readonly [number, string]>,
  value: number,
): string {
  return labels.find(([max]) => value <= max)?.[1] ?? labels[labels.length - 1]![1];
}

function beaufort(kmh: number): number {
  const level = BEAUFORT_MAX_KMH.findIndex((max) => kmh < max);
  return level === -1 ? 12 : level;
}

/** 16-point compass (`WNW`, `NNE`) → 8-direction Chinese: the last two letters are the 8-point name. */
function windDirection(points: string): string {
  return WIND_DIRS[points.slice(-2)] ?? points;
}

/** wttr.in clocks are `h:mm AM/PM` in the location's time → `HH:mm`. */
function clock24(value: string): string {
  const match = /^(\d{1,2}):(\d{2}) (AM|PM)$/.exec(value);
  if (!match) return value;
  const hour = (Number(match[1]) % 12) + (match[3] === "PM" ? 12 : 0);
  return `${String(hour).padStart(2, "0")}:${match[2]}`;
}

/** Today's lunar date, e.g. `农历丙午年【马】十月廿四`. */
function lunarDate(now: Date): string {
  const parts = LUNAR.formatToParts(now);
  const part = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
  const ganZhi = part("yearName");
  const zodiac = ZODIAC[ganZhi[1]] ?? "";
  return `农历${ganZhi}年${zodiac ? `【${zodiac}】` : ""}${part("month")}${part("day")}`;
}

/** China AQI estimated from instantaneous PM2.5 / PM10 (HJ 633-2012). */
function chinaAqi(current: NonNullable<AirQualityResponse["current"]>): number | undefined {
  const subIndices = (["pm2_5", "pm10"] as const).flatMap((key): number[] => {
    const c = current[key];
    if (typeof c !== "number" || !Number.isFinite(c) || c < 0) return [];
    const bp = IAQI_BREAKPOINTS[key];
    for (let i = 1; i < bp.length; i += 1) {
      if (c <= bp[i]!) {
        const ratio =
          (IAQI_LEVELS[i]! - IAQI_LEVELS[i - 1]!) / (bp[i]! - bp[i - 1]!);
        return [Math.ceil(ratio * (c - bp[i - 1]!) + IAQI_LEVELS[i - 1]!)];
      }
    }
    return [500];
  });
  return subIndices.length > 0 ? Math.max(...subIndices) : undefined;
}

function dayStats(day: WttrDay): DayStats {
  const max = (field: keyof WttrDay["hourly"][number]) =>
    Math.max(...day.hourly.map((h) => Number(h[field])));
  return {
    maxTemp: Number(day.maxtempC),
    minTemp: Number(day.mintempC),
    avgTemp: Number(day.avgtempC),
    rain: max("chanceofrain"),
    snow: max("chanceofsnow"),
    precip: day.hourly.reduce((sum, h) => sum + Number(h.precipMM), 0),
    uv: max("uvIndex"),
    gust: max("WindGustKmph"),
  };
}

function buildTips(stats: DayStats, aqi: number | undefined): string[] {
  const tips: string[] = [];
  const diff = Math.round(stats.maxTemp - stats.minTemp);
  if (stats.snow >= 40) {
    tips.push(`降雪概率 ${stats.snow}%，出门带伞，注意路滑`);
  } else if (stats.rain >= 70) {
    tips.push(`降水概率 ${stats.rain}%，大概率有雨，务必带伞`);
  } else if (stats.rain >= 40) {
    tips.push(`降水概率 ${stats.rain}%，包里塞把伞更稳妥`);
  }
  if (aqi !== undefined && aqi > 200) {
    tips.push(`空气重度污染（AQI ${aqi}），关窗、外出戴口罩，别安排户外运动`);
  } else if (aqi !== undefined && aqi > 100) {
    tips.push(`空气欠佳（AQI ${aqi}），敏感人群减少户外活动`);
  }
  if (stats.maxTemp >= 33) {
    tips.push("高温天，注意防暑补水，避开正午出门");
  } else if (stats.minTemp <= 0) {
    tips.push("气温在冰点上下，保暖穿好，留意路面结冰");
  } else if (stats.avgTemp < 8) {
    tips.push("天气寒冷，羽绒服或厚大衣穿好");
  } else if (stats.avgTemp < 12) {
    tips.push("偏冷，厚外套或薄羽绒备好");
  } else if (stats.avgTemp < 17) {
    tips.push("微凉，夹克、风衣或针织衫合适");
  } else if (stats.avgTemp < 21) {
    tips.push("温度舒适，长袖或薄外套刚好");
  } else if (stats.avgTemp < 24) {
    tips.push("天气温暖，长袖或短袖均可");
  } else if (stats.avgTemp < 28) {
    tips.push("天气偏暖，短袖、薄衬衫即可");
  } else {
    tips.push("天气炎热，短袖短裤，注意防暑");
  }
  if (diff >= 8) tips.push(`昼夜温差 ${diff}°C，早晚记得添衣`);
  if (stats.uv >= 8) {
    tips.push(`紫外线很强（最高 ${stats.uv}），防晒霜、帽子、墨镜备好`);
  } else if (stats.uv >= 6) {
    tips.push(`紫外线较强（最高 ${stats.uv}），出门注意防晒`);
  }
  const gustLevel = beaufort(stats.gust);
  if (gustLevel >= 6) {
    tips.push(`阵风可达 ${gustLevel} 级，骑行当心，远离广告牌和临时搭建物`);
  }
  if (
    stats.rain < 30 &&
    stats.snow < 30 &&
    (aqi ?? 0) <= 100 &&
    stats.uv < 6 &&
    stats.maxTemp < 30 &&
    stats.minTemp >= 10
  ) {
    tips.push("今天天气不错，适合出门活动、晒晒被子");
  }
  return tips.slice(0, 4);
}

function formatReport(
  city: string,
  wttr: WttrResponse,
  air: AirQuality | undefined,
  now: Date,
): string {
  // Callers validate these before formatting.
  const current = wttr.current_condition[0]!;
  const day = wttr.weather[0]!;
  const astro = day.astronomy[0]!;
  const stats = dayStats(day);
  const diff = Math.round(stats.maxTemp - stats.minTemp);
  const visibility = Number(current.visibility);
  const airText = air
    ? `AQI ${air.aqi} ${labelOf(AQI_LABELS, air.aqi)}` +
      (air.pm25 === undefined ? "" : ` · PM2.5 ${Math.round(air.pm25)}`)
    : "暂无数据";

  return [
    `🌤 ${city} · 今日天气`,
    "━━━━━━━━━━━━",
    `📅 ${MONTH_DAY.format(now)} ${WEEKDAY.format(now).replace("星期", "周")}`,
    `🧧 ${lunarDate(now)}`,
    "",
    `🌡 当前 ${current.temp_C}°C（体感 ${current.FeelsLikeC}°C）· ` +
      (WEATHER_LABELS[current.weatherCode] ??
        current.weatherDesc[0]?.value ??
        current.weatherCode),
    `💧 湿度 ${current.humidity}% ｜ 🌬 ${windDirection(current.winddir16Point)}风 ` +
      `${beaufort(Number(current.windspeedKmph))}级` +
      (visibility < 10 ? ` ｜ 🌫 能见度 ${current.visibility}km` : ""),
    "",
    "📊 今日概况",
    `🌡 气温 ${day.mintempC} ~ ${day.maxtempC}°C（温差 ${diff}°C）`,
    `🌧 降水概率 ${stats.rain}% · 降水量 ${stats.precip.toFixed(1)}mm`,
    `🔆 紫外线最高 ${stats.uv}（${labelOf(UV_LABELS, stats.uv)}）`,
    `💨 阵风 ${beaufort(stats.gust)}级`,
    `🌅 日出 ${clock24(astro.sunrise)} ｜ 🌇 日落 ${clock24(astro.sunset)}`,
    `🍃 空气质量 ${airText}（估算）`,
    "",
    "💡 贴士",
    ...buildTips(stats, air?.aqi).map((tip, index) => `${index + 1}. ${tip}`),
    "",
    "━━━━━━━━━━━━",
    `⏱ ${CLOCK.format(now)} 生成 · 数据 wttr.in / Open-Meteo`,
  ].join("\n");
}

async function getJson<T>(url: string, timeoutMs: number): Promise<T> {
  const host = new URL(url).host;
  let res: Response;
  try {
    res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
  } catch (err) {
    const reason =
      err instanceof Error && err.name === "TimeoutError"
        ? "请求超时"
        : err instanceof Error
          ? err.message
          : String(err);
    throw new Error(`${host} 请求失败（${reason}）`);
  }
  const body = await res.text();
  if (!res.ok) {
    // wttr.in answers 500 "location not found" for a city it cannot resolve.
    const hint = /location not found/i.test(body) ? "，城市名无法识别" : "";
    throw new Error(`${host} 返回 HTTP ${res.status}${hint}`);
  }
  try {
    return JSON.parse(body) as T;
  } catch {
    throw new Error(`${host} 返回了非 JSON 内容`);
  }
}

/** Air quality is a bonus: any failure just drops it from the report. */
async function fetchAirQuality(
  latitude: string,
  longitude: string,
): Promise<AirQuality | undefined> {
  try {
    const { current } = await getJson<AirQualityResponse>(
      "https://air-quality-api.open-meteo.com/v1/air-quality" +
        `?latitude=${latitude}&longitude=${longitude}&current=pm2_5,pm10`,
      AIR_QUALITY_TIMEOUT_MS,
    );
    const aqi = current && chinaAqi(current);
    return aqi === undefined ? undefined : { aqi, pm25: current?.pm2_5 ?? undefined };
  } catch {
    return undefined;
  }
}

/**
 * Build the full weather report for `city`. Rejects only when wttr.in
 * itself fails; missing air quality degrades the report instead.
 */
export async function fetchWeatherReport(city: string): Promise<string> {
  const now = new Date();
  const wttr = await getJson<WttrResponse>(
    `https://wttr.in/${encodeURIComponent(city)}?format=j1`,
    WTTR_TIMEOUT_MS,
  );
  const day = wttr.weather?.[0];
  if (!wttr.current_condition?.[0] || !day?.hourly?.length || !day.astronomy?.[0]) {
    throw new Error("wttr.in 返回了无法识别的数据");
  }
  const area = wttr.nearest_area?.[0];
  const air = area
    ? await fetchAirQuality(area.latitude, area.longitude)
    : undefined;
  return formatReport(city, wttr, air, now);
}

export function formatWeatherError(message: string): string {
  return [
    "⚠️ 天气查询失败",
    "",
    message,
    "",
    "请稍后重试；若一直失败，检查 config.json 里的 agent.city。",
  ].join("\n");
}
