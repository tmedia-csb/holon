// "Send to Google Calendar": a link that opens Google Calendar with the event filled in, ready to save.
// It needs no access to anyone's calendar.
import type { ISODate, StoredTask } from './types';
import { addDays } from './dates';
import { DEFAULT_APP_NAME } from './brand';

const compact = (d: ISODate) => d.replace(/-/g, '');

function addMinutes(date: ISODate, time: string, minutes: number): { date: ISODate; time: string } {
  const [h, m] = time.split(':').map(Number);
  const total = h * 60 + m + minutes;
  const days = Math.floor(total / 1440);
  const rest = ((total % 1440) + 1440) % 1440;
  return { date: addDays(date, days), time: `${String(Math.floor(rest / 60)).padStart(2, '0')}:${String(rest % 60).padStart(2, '0')}` };
}

/**
 * @param origin  e.g. https://tasks.example  (used for the link back to the task)
 * @param timezone  IANA zone the task's due time is in
 * @param appName  what the link back is labelled with
 * @returns null when the task has no due date
 */
export function googleCalendarUrl(
  task: Pick<StoredTask, 'id' | 'title' | 'due_date' | 'due_time' | 'notes_excerpt'>,
  origin: string,
  timezone: string,
  minutes = 30,
  appName: string = DEFAULT_APP_NAME,
): string | null {
  if (!task.due_date) return null;
  let dates: string;
  if (task.due_time) {
    const end = addMinutes(task.due_date, task.due_time, minutes);
    dates = `${compact(task.due_date)}T${task.due_time.replace(':', '')}00/${compact(end.date)}T${end.time.replace(':', '')}00`;
  } else {
    dates = `${compact(task.due_date)}/${compact(addDays(task.due_date, 1))}`;
  }
  const details = [task.notes_excerpt, `Open in ${appName}: ${origin}/all?t=${task.id}`].filter(Boolean).join('\n\n');
  const params = new URLSearchParams({ action: 'TEMPLATE', text: task.title, dates, details });
  if (task.due_time) params.set('ctz', timezone);
  return `https://calendar.google.com/calendar/render?${params.toString()}`;
}
