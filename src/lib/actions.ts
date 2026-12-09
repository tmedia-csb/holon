// What the interface can do. Each action shows its result at once and sends one API call.
import * as ops from '@shared/ops';
import type { ID, Status, Task } from '@shared/types';
import { isClosed } from '@shared/types';
import { newId } from '@shared/ids';
import { formatDateShort } from '@shared/dates';
import { googleCalendarUrl } from '@shared/calendar';
import { api } from './api';
import { derive, dispatch, getAppName, getData, localToday, mergeResponse, type Data } from './store';
import { toast } from './toast';
import { closeTask } from './router';

const quiet = (p: Promise<unknown>) => {
  p.catch(() => undefined); // the store has already shown the error
};

// ---------------------------------------------------------------- tasks

export function createTask(input: ops.CreateTaskInput): ID {
  const id = newId('t');
  const full: ops.CreateTaskInput = { ...input, id };
  quiet(
    dispatch({
      optimistic: (d, ctx, fx) => void ops.createTask(d, ctx, fx, full),
      request: () => api.createTask({ ...full, today: localToday() }),
    }),
  );
  return id;
}

export function updateTask(id: ID, patch: ops.UpdateTaskInput): Promise<unknown> {
  const task = getData()?.tasks.find((t) => t.id === id);
  const closing = patch.status !== undefined && isClosed(patch.status) && !!task && !isClosed(task.status);
  // Closing a repeating task makes the server pick the next date and, in one mode, create a new task.
  // That is left to the server so the screen never shows a task under an id the server does not know.
  const repeating = closing && !!task?.recurrence;
  const p = dispatch({
    optimistic: repeating ? undefined : (d, ctx, fx) => void ops.updateTask(d, ctx, fx, id, patch),
    request: () => api.updateTask(id, { ...patch, today: localToday() }),
  });
  if (repeating) {
    p.then((r) => {
      if (!r.next_due) {
        toast('Done. That was the last one in the series.');
        return;
      }
      // "due tomorrow", "due Fri", "due Dec 11": only the relative words go lower-case.
      const label = formatDateShort(r.next_due, localToday());
      toast(`Done. The next one is due ${/^(Today|Tomorrow|Yesterday)$/.test(label) ? label.toLowerCase() : label}.`);
    }).catch(() => undefined);
  }
  if (closing) {
    // A closed task with open subtasks is usually an oversight. Offer to close them in one click.
    p.then(() => {
      const data = getData();
      if (!data) return;
      const d = derive(data);
      const now = d.byId.get(id);
      if (!now || !isClosed(now.status)) return; // a repeating task that reset is open again
      const open: ID[] = [];
      const walk = (parent: ID) => {
        for (const child of d.children.get(parent) ?? []) {
          if (!isClosed(child.status)) open.push(child.id);
          walk(child.id);
        }
      };
      walk(id);
      if (!open.length) return;
      toast(open.length === 1 ? 'One subtask under it is still open.' : `${open.length} subtasks under it are still open.`, {
        action: { label: open.length === 1 ? 'Close it too' : 'Close them too', onClick: () => open.forEach((child) => void updateTask(child, { status: patch.status })) },
      });
    }).catch(() => undefined);
  }
  quiet(p);
  return p;
}

export const setStatus = (id: ID, status: Status) => updateTask(id, { status });

export function toggleDone(task: Pick<Task, 'id' | 'status'>) {
  return updateTask(task.id, { status: isClosed(task.status) ? 'not_started' : 'complete' });
}

export function moveTask(id: ID, input: ops.MoveInput) {
  quiet(
    dispatch({
      optimistic: (d, ctx, fx) => void ops.moveTask(d, ctx, fx, id, input),
      request: () => api.moveTask(id, input),
    }),
  );
}

export async function duplicateTask(id: ID): Promise<ID | null> {
  try {
    const r = await dispatch({ request: () => api.duplicateTask(id) });
    toast('Duplicated.');
    return r.task.id;
  } catch {
    return null;
  }
}

export function deleteTask(id: ID) {
  const task = getData()?.tasks.find((t) => t.id === id);
  // If the task being deleted is the one open in the panel, close the panel with it.
  if (new URLSearchParams(window.location.search).get('t') === id) closeTask();
  const p = dispatch({
    optimistic: (d, ctx, fx) => void ops.deleteTask(d, ctx, fx, id),
    request: () => api.deleteTask(id),
  });
  p.then((r) => {
    const n = r.removed.length;
    toast(n > 1 ? `Moved "${task?.title ?? 'task'}" and ${n - 1} subtask${n > 2 ? 's' : ''} to the trash.` : `Moved "${task?.title ?? 'task'}" to the trash.`, {
      action: { label: 'Undo', onClick: () => restoreTask(id) },
    });
  }).catch(() => undefined);
}

export function restoreTask(id: ID) {
  quiet(dispatch({ request: () => api.restoreTask(id) }));
}

export function purgeTask(id: ID) {
  return dispatch({ request: () => api.purgeTask(id) });
}

export async function addComment(id: ID, body: string) {
  return dispatch({ request: () => api.comment(id, body) });
}

/** Opens Google Calendar with the event filled in, and marks the task as sent. */
export function sendToCalendar(task: Task) {
  const d = getData();
  if (!d) return;
  const url = googleCalendarUrl(task, window.location.origin, d.workspace.timezone, 30, getAppName());
  if (!url) {
    toast('Give the task a due date first. The calendar event needs a day.');
    return;
  }
  window.open(url, '_blank', 'noopener');
  quiet(
    dispatch({
      optimistic: (dd, ctx, fx) => void ops.updateTask(dd, ctx, fx, task.id, { calendar_sent: true }),
      request: () => api.calendar(task.id),
      silent: true,
    }),
  );
}

// ---------------------------------------------------------------- views

export function createView(input: ops.ViewInput): ID {
  const id = newId('v');
  const full = { ...input, id };
  quiet(
    dispatch({
      optimistic: (d, ctx) => void ops.createView(d, ctx, full),
      request: () => api.createView(full),
    }),
  );
  return id;
}

export function updateView(id: ID, patch: ops.ViewInput) {
  quiet(
    dispatch({
      optimistic: (d, ctx) => void ops.updateView(d, ctx, id, patch),
      request: () => api.updateView(id, patch),
    }),
  );
}

export function deleteView(id: ID) {
  quiet(
    dispatch({
      optimistic: (d, ctx) => void ops.deleteView(d, ctx, id),
      request: () => api.deleteView(id),
    }),
  );
}

export async function duplicateView(id: ID): Promise<ID | null> {
  try {
    const r = await dispatch({ request: () => api.duplicateView(id) });
    return r.view.id;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------- properties

export function createProperty(input: ops.PropertyInput): ID {
  const id = newId('p');
  const full = { ...input, id };
  quiet(
    dispatch({
      optimistic: (d, ctx) => void ops.createProperty(d, ctx, full),
      request: () => api.createProperty(full),
    }),
  );
  return id;
}

export function updateProperty(id: ID, patch: ops.PropertyInput) {
  return dispatch({
    optimistic: (d, ctx, fx) => void ops.updateProperty(d, ctx, fx, id, patch),
    request: () => api.updateProperty(id, patch),
  });
}

export function deleteProperty(id: ID) {
  quiet(
    dispatch({
      optimistic: (d, ctx, fx) => void ops.deleteProperty(d, ctx, fx, id),
      request: () => api.deleteProperty(id),
      merge: (d: Data, r) => {
        const next = mergeResponse(d, r);
        return { ...next, properties: next.properties.filter((p) => p.id !== id) };
      },
    }),
  );
}

// ---------------------------------------------------------------- templates

export function createTemplate(input: ops.TemplateInput): ID {
  const id = newId('tpl');
  const full = { ...input, id };
  quiet(
    dispatch({
      optimistic: (d, ctx) => void ops.createTemplate(d, ctx, full),
      request: () => api.createTemplate(full),
    }),
  );
  return id;
}

export function updateTemplate(id: ID, patch: ops.TemplateInput) {
  quiet(
    dispatch({
      optimistic: (d, ctx) => void ops.updateTemplate(d, ctx, id, patch),
      request: () => api.updateTemplate(id, patch),
    }),
  );
}

export function deleteTemplate(id: ID) {
  quiet(
    dispatch({
      optimistic: (d, ctx) => void ops.deleteTemplate(d, ctx, id),
      request: () => api.deleteTemplate(id),
    }),
  );
}

// ---------------------------------------------------------------- workspace

export async function clearSamples() {
  const r = await dispatch({
    request: () => api.clearSamples(),
    merge: (d: Data, res) => {
      const next = mergeResponse(d, res);
      // Example views and templates are not in `removed`; drop them here.
      return { ...next, views: next.views.filter((v) => !v.sample), templates: next.templates.filter((t) => !t.sample), tasks: next.tasks.filter((t) => !t.sample) };
    },
  });
  toast(`Removed ${r.cleared.tasks} example tasks, ${r.cleared.views} views and ${r.cleared.templates} templates.`);
}
