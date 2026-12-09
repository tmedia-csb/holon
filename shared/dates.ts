// Calendar-date arithmetic on 'YYYY-MM-DD' strings. All maths is done in UTC so no time zone can shift a day.
import type { ISODate, DatePreset } from './types';

const DAY = 86_400_000;

// The round trip rejects dates that are not on the calendar: Date.UTC would roll 2026-02-31 over into March.
export const isISODate = (s: unknown): s is ISODate => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s) && fromMs(toMs(s)) === s;

export function toMs(d: ISODate): number {
  const [y, m, day] = d.split('-').map(Number);
  return Date.UTC(y, m - 1, day);
}

export function fromMs(ms: number): ISODate {
  const dt = new Date(ms);
  const y = dt.getUTCFullYear();
  const m = String(dt.getUTCMonth() + 1).padStart(2, '0');
  const d = String(dt.getUTCDate()).padStart(2, '0');
  return `${String(y).padStart(4, '0')}-${m}-${d}`;
}

export const addDays = (d: ISODate, n: number): ISODate => fromMs(toMs(d) + n * DAY);
export const diffDays = (a: ISODate, b: ISODate): number => Math.round((toMs(a) - toMs(b)) / DAY);
/** 0 = Sunday … 6 = Saturday. */
export const weekday = (d: ISODate): number => new Date(toMs(d)).getUTCDay();

export function daysInMonth(year: number, month1: number): number {
  return new Date(Date.UTC(year, month1, 0)).getUTCDate();
}

/** Adds months, keeping the day where the month has it and clamping to the last day where it does not. */
export function addMonths(d: ISODate, n: number, day?: number | 'last' | null): ISODate {
  const [y, m, dd] = d.split('-').map(Number);
  const total = y * 12 + (m - 1) + n;
  const ny = Math.floor(total / 12);
  const nm = (total % 12) + 1;
  const dim = daysInMonth(ny, nm);
  const want = day === 'last' ? dim : Math.min(day ?? dd, dim);
  return `${String(ny).padStart(4, '0')}-${String(nm).padStart(2, '0')}-${String(want).padStart(2, '0')}`;
}

export function startOfWeek(d: ISODate, weekStartsOn: 0 | 1 = 0): ISODate {
  const wd = weekday(d);
  const back = (wd - weekStartsOn + 7) % 7;
  return addDays(d, -back);
}

export const startOfMonth = (d: ISODate): ISODate => `${d.slice(0, 8)}01`;
export const endOfMonth = (d: ISODate): ISODate => {
  const [y, m] = d.split('-').map(Number);
  return `${d.slice(0, 8)}${String(daysInMonth(y, m)).padStart(2, '0')}`;
};

/** Today's calendar date in an IANA time zone. */
export function todayIn(timezone: string, now: Date = new Date()): ISODate {
  try {
    const parts = new Intl.DateTimeFormat('en-CA', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(now);
    const get = (t: string) => parts.find((p) => p.type === t)?.value ?? '';
    const out = `${get('year')}-${get('month')}-${get('day')}`;
    if (isISODate(out)) return out;
  } catch {
    // fall through to UTC
  }
  return fromMs(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
}

/** The calendar date of an instant, in a time zone. */
export function dateOfInstant(iso: string, timezone: string): ISODate {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso.slice(0, 10) : todayIn(timezone, d);
}

/** Resolves '@today', '@tomorrow', '@yesterday', { offset_days } or a plain date. */
export function resolveDateValue(value: unknown, today: ISODate): ISODate | null {
  if (value === '@today') return today;
  if (value === '@tomorrow') return addDays(today, 1);
  if (value === '@yesterday') return addDays(today, -1);
  if (value && typeof value === 'object' && typeof (value as any).offset_days === 'number') {
    return addDays(today, Math.trunc((value as any).offset_days));
  }
  if (isISODate(value)) return value;
  return null;
}

/** Inclusive [from, to] range for a preset. 'overdue' and 'before_today' have no lower bound, 'after_today' no upper. */
export function presetRange(preset: DatePreset, today: ISODate, weekStartsOn: 0 | 1 = 0): { from: ISODate | null; to: ISODate | null } {
  const sow = startOfWeek(today, weekStartsOn);
  switch (preset) {
    case 'overdue': return { from: null, to: addDays(today, -1) };
    case 'before_today': return { from: null, to: addDays(today, -1) };
    case 'today': return { from: today, to: today };
    case 'after_today': return { from: addDays(today, 1), to: null };
    case 'tomorrow': return { from: addDays(today, 1), to: addDays(today, 1) };
    case 'yesterday': return { from: addDays(today, -1), to: addDays(today, -1) };
    case 'this_week': return { from: sow, to: addDays(sow, 6) };
    case 'next_week': return { from: addDays(sow, 7), to: addDays(sow, 13) };
    case 'last_week': return { from: addDays(sow, -7), to: addDays(sow, -1) };
    case 'next_7_days': return { from: today, to: addDays(today, 7) };
    case 'next_14_days': return { from: today, to: addDays(today, 14) };
    case 'next_30_days': return { from: today, to: addDays(today, 30) };
    case 'past_7_days': return { from: addDays(today, -7), to: today };
    case 'past_30_days': return { from: addDays(today, -30), to: today };
    case 'this_month': return { from: startOfMonth(today), to: endOfMonth(today) };
    case 'next_month': {
      const first = addMonths(startOfMonth(today), 1, 1);
      return { from: first, to: endOfMonth(first) };
    }
  }
}

export const PRESET_LABEL: Record<DatePreset, string> = {
  overdue: 'Overdue',
  before_today: 'Before today',
  today: 'Today',
  after_today: 'After today',
  tomorrow: 'Tomorrow',
  yesterday: 'Yesterday',
  this_week: 'This week',
  next_week: 'Next week',
  last_week: 'Last week',
  next_7_days: 'Next 7 days',
  next_14_days: 'Next 14 days',
  next_30_days: 'Next 30 days',
  past_7_days: 'Past 7 days',
  past_30_days: 'Past 30 days',
  this_month: 'This month',
  next_month: 'Next month',
};

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
export const WEEKDAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

/** "Today", "Tomorrow", "Yesterday", "Fri", "Dec 12", "Dec 12, 2027". */
export function formatDateShort(d: ISODate, today: ISODate): string {
  const diff = diffDays(d, today);
  if (diff === 0) return 'Today';
  if (diff === 1) return 'Tomorrow';
  if (diff === -1) return 'Yesterday';
  if (diff > 1 && diff < 7) return WEEKDAYS[weekday(d)];
  const [y, m, day] = d.split('-').map(Number);
  const sameYear = y === Number(today.slice(0, 4));
  return sameYear ? `${MONTHS[m - 1]} ${day}` : `${MONTHS[m - 1]} ${day}, ${y}`;
}

export function formatDateLong(d: ISODate): string {
  const [y, m, day] = d.split('-').map(Number);
  return `${WEEKDAY_NAMES[weekday(d)]}, ${MONTHS[m - 1]} ${day}, ${y}`;
}

/** '14:30' -> '2:30 PM' */
export function formatTime(t: string): string {
  const [h, m] = t.split(':').map(Number);
  if (Number.isNaN(h) || Number.isNaN(m)) return t;
  const ampm = h >= 12 ? 'PM' : 'AM';
  const h12 = h % 12 === 0 ? 12 : h % 12;
  return `${h12}:${String(m).padStart(2, '0')} ${ampm}`;
}

export const isTime = (s: unknown): s is string => typeof s === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(s);
