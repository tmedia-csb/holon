// A compact date picker: shortcuts on top, a month grid, an optional time.
import { useMemo, useState, type ReactNode } from 'react';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import type { ISODate } from '@shared/types';
import { addDays, addMonths, daysInMonth, formatDateShort, formatTime, isTime, startOfMonth, startOfWeek, weekday } from '@shared/dates';
import { cn } from './kit';

const MONTH_NAMES = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

export function DatePanel({
  value, time, today, weekStartsOn = 0, onChange, onTime, withTime, onClose, extra,
}: {
  value: ISODate | null;
  time?: string | null;
  today: ISODate;
  weekStartsOn?: 0 | 1;
  onChange: (d: ISODate | null) => void;
  onTime?: (t: string | null) => void;
  withTime?: boolean;
  onClose?: () => void;
  /** A line of its own under the calendar and time, above No date and Done (the due date's Repeat line). */
  extra?: ReactNode;
}) {
  const [month, setMonth] = useState<ISODate>(startOfMonth(value ?? today));
  const cells = useMemo(() => {
    const first = startOfWeek(month, weekStartsOn);
    return Array.from({ length: 42 }, (_, i) => addDays(first, i));
  }, [month, weekStartsOn]);
  const [y, m] = month.split('-').map(Number);
  const dayNames = Array.from({ length: 7 }, (_, i) => ['S', 'M', 'T', 'W', 'T', 'F', 'S'][(i + weekStartsOn) % 7]);
  const nextMonday = addDays(startOfWeek(today, 1), 7);
  const shortcuts: { label: string; date: ISODate | null }[] = [
    { label: 'Today', date: today },
    { label: 'Tomorrow', date: addDays(today, 1) },
    { label: 'Next week', date: nextMonday },
    { label: 'In a month', date: addMonths(today, 1) },
  ];
  const pick = (d: ISODate | null) => {
    onChange(d);
    if (!withTime) onClose?.();
  };

  return (
    <div className="w-[264px] p-2.5 select-none">
      <div className="mb-2 grid grid-cols-2 gap-1">
        {shortcuts.map((s) => (
          <button
            key={s.label}
            type="button"
            onClick={() => pick(s.date)}
            className={cn('flex h-7 items-center justify-between rounded-[2px] px-2 text-[12.5px] hover:bg-hover', value === s.date && 'bg-active')}
          >
            <span>{s.label}</span>
            <span className="text-[11.5px] text-ink-3">{s.date ? ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][weekday(s.date)] : ''}</span>
          </button>
        ))}
      </div>
      <div className="hairline mb-2" />
      <div className="mb-1 flex items-center justify-between px-1">
        <div className="text-[13px] font-semibold">{MONTH_NAMES[m - 1]} {y}</div>
        <div className="flex">
          <button type="button" className="icon-btn size-6" onClick={() => setMonth(addMonths(month, -1, 1))} aria-label="Previous month"><ChevronLeft className="size-4" /></button>
          <button type="button" className="icon-btn size-6" onClick={() => setMonth(addMonths(month, 1, 1))} aria-label="Next month"><ChevronRight className="size-4" /></button>
        </div>
      </div>
      <div className="grid grid-cols-7 text-center text-[11px] text-ink-3">
        {dayNames.map((d, i) => <div key={i} className="py-1">{d}</div>)}
      </div>
      <div className="grid grid-cols-7">
        {cells.map((d) => {
          const inMonth = d.slice(0, 7) === month.slice(0, 7);
          const selected = d === value;
          const isToday = d === today;
          return (
            <button
              key={d}
              type="button"
              onClick={() => pick(d)}
              className={cn(
                'tabular mx-auto flex size-8 items-center justify-center rounded-full text-[12.5px] transition-colors',
                selected ? 'bg-ink font-semibold text-paper' : 'hover:bg-hover',
                !selected && !inMonth && 'text-ink-3/60',
                !selected && isToday && 'font-semibold text-accent',
              )}
            >
              {Number(d.slice(8))}
            </button>
          );
        })}
      </div>
      {withTime && (
        <div className="mt-2 flex items-center gap-2 border-t border-line pt-2">
          <span className="text-[12.5px] text-ink-2">Time</span>
          <input
            type="time"
            value={time ?? ''}
            disabled={!value}
            onChange={(e) => onTime?.(isTime(e.target.value) ? e.target.value : null)}
            className="field h-7 w-[120px] disabled:opacity-40"
          />
          {time && <button type="button" className="text-[12px] text-ink-3 hover:text-ink" onClick={() => onTime?.(null)}>Clear</button>}
        </div>
      )}
      {extra && <div className="mt-2 border-t border-line pt-1.5">{extra}</div>}
      <div className="mt-2 flex items-center justify-between border-t border-line pt-2">
        <button type="button" className="btn btn-ghost btn-sm text-ink-2" onClick={() => { onChange(null); onClose?.(); }} disabled={!value}>
          No date
        </button>
        {withTime && <button type="button" className="btn btn-sm" onClick={onClose}>Done</button>}
      </div>
    </div>
  );
}

/** "Today", "Tomorrow", "Fri", "Dec 12", with the time when there is one. */
export function dueLabel(date: ISODate, time: string | null | undefined, today: ISODate): string {
  const d = formatDateShort(date, today);
  return time ? `${d}, ${formatTime(time)}` : d;
}

export const isOverdue = (date: ISODate | null, today: ISODate) => !!date && date < today;

// Re-exported so callers that only need date helpers import from one place.
export { daysInMonth };
