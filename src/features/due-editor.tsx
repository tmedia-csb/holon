// The due date and the repeat pattern of a task, edited in one place.
//
// RecurrenceForm is the repeat pattern's fields. The task panel's Repeats line uses it with every change
// saved as it is made; the due-date pop-up uses it as a draft with Save and Cancel.
// DueEditor is what the due-date pop-up shows: the calendar, with a Repeat line under it that swaps the
// calendar for the repeat form in the same pop-up. Save or Cancel there returns to the calendar.
import { useState } from 'react';
import { ChevronRight, Repeat } from 'lucide-react';
import type { ISODate, Recurrence, Task } from '@shared/types';
import { describeRecurrence } from '@shared/recurrence';
import { weekday } from '@shared/dates';
import { useData } from '@/lib/store';
import { updateTask } from '@/lib/actions';
import { Switch, cn } from '@/ui/kit';
import { DatePanel } from '@/ui/date';

const WEEK = ['S', 'M', 'T', 'W', 'T', 'F', 'S'];
const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

/** What a task that does not repeat yet starts from when the repeat form opens. */
export const DEFAULT_RECURRENCE: Recurrence = { freq: 'weekly', interval: 1, mode: 'new_task', anchor: 'schedule' };

/** The fields of a repeat pattern. It changes nothing itself: every edit goes to `onChange`. */
export function RecurrenceForm({ value, dueDate, onChange }: { value: Recurrence; dueDate: ISODate | null; onChange: (next: Recurrence) => void }) {
  const patch = (p: Partial<Recurrence>) => onChange({ ...value, ...p });
  const unit = { daily: 'day', weekly: 'week', monthly: 'month', yearly: 'year' }[value.freq];
  const radio = (on: boolean) => cn('flex w-full items-start gap-2 rounded-[3px] px-2 py-1.5 text-left text-[12.5px] hover:bg-hover', on && 'bg-hover');
  const bullet = (on: boolean) => <span className={cn('mt-[3px] flex size-3.5 shrink-0 items-center justify-center rounded-full border', on ? 'border-ink' : 'border-line-2')}>{on && <span className="size-1.5 rounded-full bg-ink" />}</span>;

  return (
    <>
      <div className="flex items-center gap-2 text-[13px]">
        <span className="text-ink-2">Every</span>
        <input
          type="number" min={1} max={365} value={value.interval} aria-label="Interval"
          onChange={(e) => patch({ interval: Math.max(1, Math.min(365, Math.trunc(Number(e.target.value) || 1))) })}
          className="field tabular h-7 w-[58px]"
        />
        <select value={value.freq} onChange={(e) => patch({ freq: e.target.value as Recurrence['freq'], weekdays: undefined, month_day: undefined })} className="field h-7 w-auto pr-6" aria-label="Unit">
          <option value="daily">{value.interval === 1 ? 'day' : 'days'}</option>
          <option value="weekly">{value.interval === 1 ? 'week' : 'weeks'}</option>
          <option value="monthly">{value.interval === 1 ? 'month' : 'months'}</option>
          <option value="yearly">{value.interval === 1 ? 'year' : 'years'}</option>
        </select>
      </div>

      {value.freq === 'weekly' && (
        <div className="mt-3 flex gap-1">
          {WEEK.map((label, i) => {
            const days = value.weekdays ?? (dueDate ? [weekday(dueDate)] : []);
            const on = days.includes(i);
            return (
              <button
                key={i}
                type="button"
                onClick={() => patch({ weekdays: (on ? days.filter((x) => x !== i) : [...days, i]).sort() })}
                className={cn('size-8 rounded-full text-[12px] font-medium transition-colors', on ? 'bg-ink text-paper' : 'bg-hover text-ink-2 hover:bg-active')}
                aria-pressed={on}
                aria-label={DAY_NAMES[i]}
              >
                {label}
              </button>
            );
          })}
        </div>
      )}

      {value.freq === 'monthly' && (
        <div className="mt-3 flex items-center justify-between text-[12.5px]">
          <span className="text-ink-2">On the last day of the month</span>
          <Switch checked={value.month_day === 'last'} onChange={(v) => patch({ month_day: v ? 'last' : undefined })} label="On the last day of the month" />
        </div>
      )}

      <div className="section-title mt-4 mb-1">When it is closed</div>
      <button type="button" className={radio(value.mode === 'new_task')} onClick={() => patch({ mode: 'new_task' })}>
        {bullet(value.mode === 'new_task')}
        <span><span className="font-medium">Create a new task</span><span className="block text-ink-3">This one stays closed as a record. A fresh copy appears for the next date.</span></span>
      </button>
      <button type="button" className={radio(value.mode === 'reset')} onClick={() => patch({ mode: 'reset' })}>
        {bullet(value.mode === 'reset')}
        <span><span className="font-medium">Reset this task</span><span className="block text-ink-3">The same task reopens with the next date.</span></span>
      </button>

      <div className="section-title mt-3 mb-1">Count the next {unit} from</div>
      <div className="flex gap-1">
        <button type="button" className={cn('btn btn-sm flex-1', value.anchor === 'schedule' && 'bg-active')} onClick={() => patch({ anchor: 'schedule' })}>The due date</button>
        <button type="button" className={cn('btn btn-sm flex-1', value.anchor === 'completion' && 'bg-active')} onClick={() => patch({ anchor: 'completion' })}>The day it is closed</button>
      </div>
    </>
  );
}

/** The due-date pop-up's contents: the calendar with a Repeat line, or the repeat form in its place. */
export function DueEditor({ task, onClose }: { task: Task; onClose: () => void }) {
  const data = useData();
  const [draft, setDraft] = useState<Recurrence | null>(null); // non-null while the repeat form is showing
  const rec = task.recurrence;

  if (draft) {
    const back = () => setDraft(null);
    return (
      <div className="w-[320px] p-3">
        <div className="mb-3 flex items-center gap-1.5 text-[13px] font-semibold"><Repeat className="size-[14px]" />Repeat</div>
        <RecurrenceForm value={draft} dueDate={task.due_date} onChange={setDraft} />
        <div className="mt-4 flex items-center gap-2 border-t border-line pt-3">
          {rec && <button type="button" className="btn btn-ghost btn-sm text-danger" onClick={() => { void updateTask(task.id, { recurrence: null }); back(); }}>Stop repeating</button>}
          <span className="flex-1" />
          <button type="button" className="btn btn-sm" onClick={back}>Cancel</button>
          <button type="button" className="btn btn-primary btn-sm" onClick={() => { void updateTask(task.id, { recurrence: draft }); back(); }}>Save</button>
        </div>
      </div>
    );
  }

  return (
    <DatePanel
      value={task.due_date}
      time={task.due_time}
      withTime
      today={data.today}
      weekStartsOn={data.workspace.week_starts_on}
      onChange={(d) => void updateTask(task.id, { due_date: d })}
      onTime={(t) => void updateTask(task.id, { due_time: t })}
      onClose={onClose}
      extra={
        <button
          type="button"
          onClick={() => setDraft(rec ?? DEFAULT_RECURRENCE)}
          className="flex w-full items-center gap-2 rounded-[2px] px-1 py-1.5 text-left text-[12.5px] hover:bg-hover"
        >
          <Repeat className="size-[14px] shrink-0 text-ink-2" />
          <span className={cn('min-w-0 flex-1', !rec && 'text-ink-2')}>{rec ? describeRecurrence(rec) : 'Repeat'}</span>
          <ChevronRight className="size-[14px] shrink-0 text-ink-3" />
        </button>
      }
    />
  );
}
