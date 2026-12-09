// Repeating tasks: when the next one is due, and how to say the rule in words.
import type { ISODate, Recurrence } from './types';
import { WEEKDAY_NAMES, addDays, addMonths, diffDays, isISODate, startOfWeek, weekday } from './dates';

export function validateRecurrence(input: unknown): Recurrence | null {
  if (input === null || input === undefined) return null;
  const r = input as Partial<Recurrence>;
  if (!r || typeof r !== 'object') throw new Error('recurrence must be an object or null');
  if (!['daily', 'weekly', 'monthly', 'yearly'].includes(r.freq as string)) throw new Error('recurrence.freq must be daily, weekly, monthly or yearly');
  const interval = Math.trunc(Number(r.interval ?? 1));
  if (!(interval >= 1 && interval <= 365)) throw new Error('recurrence.interval must be between 1 and 365');
  const out: Recurrence = {
    freq: r.freq!,
    interval,
    mode: r.mode === 'reset' ? 'reset' : 'new_task',
    anchor: r.anchor === 'completion' ? 'completion' : 'schedule',
  };
  if (r.freq === 'weekly' && Array.isArray(r.weekdays)) {
    const days = [...new Set(r.weekdays.map((d) => Math.trunc(Number(d))).filter((d) => d >= 0 && d <= 6))].sort();
    if (days.length) out.weekdays = days;
  }
  if (r.freq === 'monthly' && r.month_day !== undefined && r.month_day !== null) {
    if (r.month_day === 'last') out.month_day = 'last';
    else {
      const d = Math.trunc(Number(r.month_day));
      if (!(d >= 1 && d <= 31)) throw new Error('recurrence.month_day must be 1 to 31, or "last"');
      out.month_day = d;
    }
  }
  if (r.ends_on) {
    if (!isISODate(r.ends_on)) throw new Error('recurrence.ends_on must be a date, YYYY-MM-DD');
    out.ends_on = r.ends_on;
  }
  return out;
}

/** One step forward from `from`, following the rule. `origin` fixes which weeks count when the interval is above one. */
function step(rec: Recurrence, from: ISODate, origin: ISODate): ISODate {
  switch (rec.freq) {
    case 'daily':
      return addDays(from, rec.interval);
    case 'weekly': {
      const days = rec.weekdays?.length ? rec.weekdays : null;
      if (!days) return addDays(from, 7 * rec.interval);
      const originWeek = startOfWeek(origin, 0);
      for (let i = 1; i <= 7 * rec.interval + 7; i++) {
        const c = addDays(from, i);
        const weekIndex = Math.floor(diffDays(startOfWeek(c, 0), originWeek) / 7);
        if (days.includes(weekday(c)) && ((weekIndex % rec.interval) + rec.interval) % rec.interval === 0) return c;
      }
      return addDays(from, 7 * rec.interval);
    }
    case 'monthly':
      return addMonths(from, rec.interval, rec.month_day ?? Number(origin.slice(8, 10)));
    case 'yearly':
      return addMonths(from, 12 * rec.interval, Number(origin.slice(8, 10)));
  }
}

/**
 * The next due date after a task is closed.
 * 'schedule' counts from the task's due date and never lands in the past: a weekly task closed three weeks late
 * comes back on the next slot from today, not three weeks ago.
 * 'completion' counts from the day it was closed.
 * Returns null when the series has ended.
 */
export function nextOccurrence(rec: Recurrence, due: ISODate | null, today: ISODate): ISODate | null {
  let next: ISODate;
  if (rec.anchor === 'completion' || !due) {
    // Counted wholly from today. Using the old due date as the origin here would pin a monthly or yearly
    // task to the old day of the month: closed on the 20th, it would come back on the 15th.
    next = step(rec, today, today);
  } else {
    next = step(rec, due, due);
    let guard = 0;
    while (next < today && guard++ < 5000) next = step(rec, next, due);
  }
  if (rec.ends_on && next > rec.ends_on) return null;
  return next;
}

const ordinal = (n: number) => {
  const s = ['th', 'st', 'nd', 'rd'];
  const v = n % 100;
  return `${n}${s[(v - 20) % 10] ?? s[v] ?? s[0]}`;
};

/** "Every week on Mon and Thu", "Every 2 months on the last day", "Every day, 3 days after it's done". */
export function describeRecurrence(rec: Recurrence): string {
  const unit = { daily: 'day', weekly: 'week', monthly: 'month', yearly: 'year' }[rec.freq];
  let text = rec.interval === 1 ? `Every ${unit}` : `Every ${rec.interval} ${unit}s`;
  if (rec.freq === 'weekly' && rec.weekdays?.length) {
    const names = rec.weekdays.map((d) => WEEKDAY_NAMES[d].slice(0, 3));
    text += ` on ${names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}` : names[0]}`;
  }
  if (rec.freq === 'monthly' && rec.month_day) {
    text += rec.month_day === 'last' ? ' on the last day' : ` on the ${ordinal(rec.month_day)}`;
  }
  if (rec.anchor === 'completion') text += ', counted from when it is done';
  if (rec.ends_on) text += `, until ${rec.ends_on}`;
  return text;
}

export const describeRecurrenceMode = (rec: Recurrence) =>
  rec.mode === 'reset' ? 'This task resets' : 'A new task is created';
