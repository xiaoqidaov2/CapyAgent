/**
 * 五段式 cron 解析与 IANA 时区下的下次触发计算（TRD §9.7、LY-13）。
 *
 * 支持 `*`、`,`、`-` 与 `/` 步长；不支持秒级、`@daily` 之类扩展，也不支持英文
 * 星期/月份名。解析失败抛 `CronParseError`，带字段名与原文，不猜、不跳过。
 *
 * 时间以 epoch 毫秒进出；时区必须显式给出（例如 `Asia/Hong_Kong`），不读系统时区。
 * 日/周同 POSIX cron：两者都受限时取“或”，只有一方受限时取“与”。
 */

const DAY_MS = 86_400_000;

/**
 * 搜索窗口 8 年：覆盖 2 月 29 日的最坏间隔（2100 不是闰年，2096→2104 约 2922 天）。
 * 超过仍未命中说明表达式永不触发（如 2 月 30 日），按解析失败处理。
 */
const MAX_SEARCH_DAYS = 366 * 8;

type FieldName = 'minute' | 'hour' | 'dayOfMonth' | 'month' | 'dayOfWeek';

type FieldRange = {
  readonly name: FieldName;
  readonly min: number;
  readonly max: number;
};

const MINUTE_FIELD: FieldRange = { name: 'minute', min: 0, max: 59 };
const HOUR_FIELD: FieldRange = { name: 'hour', min: 0, max: 23 };
const DAY_OF_MONTH_FIELD: FieldRange = { name: 'dayOfMonth', min: 1, max: 31 };
const MONTH_FIELD: FieldRange = { name: 'month', min: 1, max: 12 };
// POSIX 允许 0 与 7 都表示周日；解析后统一归一为 0。
const DAY_OF_WEEK_FIELD: FieldRange = { name: 'dayOfWeek', min: 0, max: 7 };

export type CronSpec = {
  readonly expression: string;
  readonly minutes: ReadonlySet<number>;
  readonly hours: ReadonlySet<number>;
  readonly daysOfMonth: ReadonlySet<number>;
  readonly months: ReadonlySet<number>;
  readonly daysOfWeek: ReadonlySet<number>;
  /** 字段原文不是单个星号（含步长写法），参与日/周的 POSIX 组合规则。 */
  readonly dayOfMonthRestricted: boolean;
  readonly dayOfWeekRestricted: boolean;
};

export class CronParseError extends Error {
  readonly field: string;
  readonly input: string;

  constructor(field: string, input: string, reason: string) {
    super(`invalid cron ${field} "${input}": ${reason}`);
    this.name = 'CronParseError';
    this.field = field;
    this.input = input;
  }
}

/** 解析五段式表达式；任何越界、缺段、多段或未知语法都抛 `CronParseError`。 */
export function parseCron(expression: string): CronSpec {
  const parts = expression.trim().split(/\s+/);
  if (parts.length !== 5) {
    throw new CronParseError(
      'expression',
      expression,
      `expected 5 fields (minute hour day month weekday), got ${parts.length}`,
    );
  }

  const minuteText = parts[0] ?? '';
  const hourText = parts[1] ?? '';
  const dayOfMonthText = parts[2] ?? '';
  const monthText = parts[3] ?? '';
  const dayOfWeekText = parts[4] ?? '';

  return {
    expression,
    minutes: parseField(minuteText, MINUTE_FIELD),
    hours: parseField(hourText, HOUR_FIELD),
    daysOfMonth: parseField(dayOfMonthText, DAY_OF_MONTH_FIELD),
    months: parseField(monthText, MONTH_FIELD),
    daysOfWeek: parseField(dayOfWeekText, DAY_OF_WEEK_FIELD),
    dayOfMonthRestricted: dayOfMonthText !== '*',
    dayOfWeekRestricted: dayOfWeekText !== '*',
  };
}

function parseField(text: string, field: FieldRange): ReadonlySet<number> {
  if (text.length === 0) {
    throw new CronParseError(field.name, text, 'field is empty');
  }
  const values = new Set<number>();
  for (const item of text.split(',')) {
    parseItem(item, field, values);
  }
  return values;
}

function parseItem(item: string, field: FieldRange, values: Set<number>): void {
  if (item.length === 0) {
    throw new CronParseError(field.name, item, 'empty list item');
  }

  const slashParts = item.split('/');
  if (slashParts.length > 2) {
    throw new CronParseError(field.name, item, 'at most one step is allowed');
  }
  const rangeText = slashParts[0] ?? '';
  const stepText = slashParts[1];
  const step = stepText === undefined ? 1 : parseInteger(stepText, field, 'step');
  if (step < 1) {
    throw new CronParseError(field.name, item, 'step must be at least 1');
  }

  const [start, end] = parseRange(rangeText, field, stepText !== undefined, item);
  for (let value = start; value <= end; value += step) {
    values.add(field.name === 'dayOfWeek' && value === 7 ? 0 : value);
  }
}

function parseRange(
  text: string,
  field: FieldRange,
  hasStep: boolean,
  item: string,
): readonly [number, number] {
  if (text === '*') {
    return [field.min, field.max];
  }

  if (text.includes('-')) {
    const bounds = text.split('-');
    if (bounds.length !== 2) {
      throw new CronParseError(field.name, item, 'range must be "start-end"');
    }
    const start = parseInteger(bounds[0] ?? '', field, 'range start');
    const end = parseInteger(bounds[1] ?? '', field, 'range end');
    if (start > end) {
      throw new CronParseError(field.name, item, 'range start is greater than its end');
    }
    return [start, end];
  }

  const value = parseInteger(text, field, 'value');
  // POSIX：`a/n` 表示从 a 到该字段最大值，每 n 取一个。
  return hasStep ? [value, field.max] : [value, value];
}

function parseInteger(text: string, field: FieldRange, role: string): number {
  if (!/^\d+$/.test(text)) {
    throw new CronParseError(field.name, text, `${role} must be a non-negative integer`);
  }
  const value = Number(text);
  if (value < field.min || value > field.max) {
    throw new CronParseError(field.name, text, `${role} is out of range ${field.min}-${field.max}`);
  }
  return value;
}

/**
 * `afterMs` 之后（严格大于）的下一次触发，epoch 毫秒。
 *
 * 先按目标时区的当地日历逐日前进，再枚举当天合法的时/分；DST 跳过的当地时刻不存在
 * 就不产生候选，回拨造成的重复时刻按时间顺序各返回一次。找不到时抛 `CronParseError`。
 */
export function nextCronOccurrence(spec: CronSpec, timeZone: string, afterMs: number): number {
  if (!Number.isFinite(afterMs)) {
    throw new CronParseError('clock', String(afterMs), 'expected a finite epoch millisecond');
  }
  const formatter = formatterFor(timeZone);
  const start = localParts(afterMs, formatter);
  const startDayUtc = Date.UTC(start.year, start.month - 1, start.day);

  for (let dayOffset = 0; dayOffset <= MAX_SEARCH_DAYS; dayOffset += 1) {
    const day = new Date(startDayUtc + dayOffset * DAY_MS);
    const year = day.getUTCFullYear();
    const month = day.getUTCMonth() + 1;
    const date = day.getUTCDate();
    const weekday = day.getUTCDay();

    if (!spec.months.has(month)) continue;
    if (!matchesDay(spec, date, weekday)) continue;

    // 一天内最多跨一次偏移切换；取前后各两天的偏移集合即可覆盖跳变与回拨。
    const offsets = wallOffsets(year, month, date, formatter);
    for (let hour = 0; hour < 24; hour += 1) {
      if (!spec.hours.has(hour)) continue;
      for (let minute = 0; minute < 60; minute += 1) {
        if (!spec.minutes.has(minute)) continue;
        for (const candidate of wallTimeCandidates(
          year,
          month,
          date,
          hour,
          minute,
          offsets,
          formatter,
        )) {
          if (candidate > afterMs) return candidate;
        }
      }
    }
  }

  throw new CronParseError(
    'expression',
    spec.expression,
    `never matches within the next ${MAX_SEARCH_DAYS} days`,
  );
}

function matchesDay(spec: CronSpec, date: number, weekday: number): boolean {
  const dayOfMonthMatch = spec.daysOfMonth.has(date);
  const dayOfWeekMatch = spec.daysOfWeek.has(weekday);

  if (spec.dayOfMonthRestricted && spec.dayOfWeekRestricted) {
    return dayOfMonthMatch || dayOfWeekMatch;
  }
  if (spec.dayOfMonthRestricted) return dayOfMonthMatch;
  if (spec.dayOfWeekRestricted) return dayOfWeekMatch;
  return true;
}

type LocalParts = {
  readonly year: number;
  readonly month: number;
  readonly day: number;
  readonly hour: number;
  readonly minute: number;
  readonly second: number;
};

function formatterFor(timeZone: string): Intl.DateTimeFormat {
  try {
    return new Intl.DateTimeFormat('en-US', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    });
  } catch {
    throw new CronParseError('timeZone', timeZone, 'unknown IANA time zone');
  }
}

function localParts(epochMs: number, formatter: Intl.DateTimeFormat): LocalParts {
  const parts = formatter.formatToParts(new Date(epochMs));
  return {
    year: partValue(parts, 'year'),
    month: partValue(parts, 'month'),
    day: partValue(parts, 'day'),
    hour: partValue(parts, 'hour'),
    minute: partValue(parts, 'minute'),
    second: partValue(parts, 'second'),
  };
}

function partValue(parts: readonly Intl.DateTimeFormatPart[], type: string): number {
  const part = parts.find((candidate) => candidate.type === type);
  if (part === undefined) {
    throw new Error(`time zone format did not produce a ${type} part`);
  }
  const value = Number(part.value);
  if (!Number.isInteger(value)) {
    throw new Error(`time zone format produced a non-numeric ${type}: ${part.value}`);
  }
  return value;
}

/** 该时刻在目标时区的偏移：当地钟面时间减 UTC（东八区为 +8h）。 */
function offsetAt(epochMs: number, formatter: Intl.DateTimeFormat): number {
  const local = localParts(epochMs, formatter);
  return (
    Date.UTC(local.year, local.month - 1, local.day, local.hour, local.minute, local.second) -
    epochMs
  );
}

function wallOffsets(
  year: number,
  month: number,
  date: number,
  formatter: Intl.DateTimeFormat,
): readonly number[] {
  const guess = Date.UTC(year, month - 1, date, 0, 0, 0);
  return [
    ...new Set([
      offsetAt(guess - 2 * DAY_MS, formatter),
      offsetAt(guess, formatter),
      offsetAt(guess + 2 * DAY_MS, formatter),
    ]),
  ];
}

/**
 * 当地钟面时间对应的所有 epoch 候选：正常 1 个，DST 回拨 2 个，跳变 0 个。
 * 候选会逐个回读校验，避免偏移猜测在切换点附近落到错误的一天。
 */
function wallTimeCandidates(
  year: number,
  month: number,
  date: number,
  hour: number,
  minute: number,
  offsets: readonly number[],
  formatter: Intl.DateTimeFormat,
): readonly number[] {
  const guess = Date.UTC(year, month - 1, date, hour, minute, 0);
  const candidates = new Set<number>();
  for (const offset of offsets) {
    const candidate = guess - offset;
    const local = localParts(candidate, formatter);
    if (
      local.year === year &&
      local.month === month &&
      local.day === date &&
      local.hour === hour &&
      local.minute === minute
    ) {
      candidates.add(candidate);
    }
  }
  return [...candidates].sort((left, right) => left - right);
}

/** 一分钟内是否命中（导出给直接驱动日历规则的单测使用）。 */
export function matchesCronMinute(
  spec: CronSpec,
  parts: {
    readonly minute: number;
    readonly hour: number;
    readonly date: number;
    readonly month: number;
    readonly weekday: number;
  },
): boolean {
  return (
    spec.minutes.has(parts.minute) &&
    spec.hours.has(parts.hour) &&
    spec.months.has(parts.month) &&
    matchesDay(spec, parts.date, parts.weekday)
  );
}
