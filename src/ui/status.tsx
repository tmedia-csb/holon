// Status is drawn as a shape as well as a colour, so it reads without relying on colour alone.
import type { Status, Task } from '@shared/types';
import { STATUSES, STATUS_LABEL } from '@shared/types';
import { setStatus } from '@/lib/actions';
import { Menu, Tip, cn } from './kit';

export const STATUS_COLOR: Record<Status, string> = {
  not_started: 'var(--ink-3)',
  in_progress: 'var(--accent)',
  blocked: 'var(--danger)',
  needs_review: 'var(--info)',
  complete: 'var(--ink)',
  skipped: 'var(--ink-3)',
};

export function StatusIcon({ status, size = 16, animate }: { status: Status; size?: number; animate?: boolean }) {
  const c = STATUS_COLOR[status];
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" aria-hidden="true" className="shrink-0">
      {status === 'not_started' && <circle cx="8" cy="8" r="6.25" stroke={c} strokeWidth="1.5" />}
      {status === 'in_progress' && (
        <>
          <circle cx="8" cy="8" r="6.25" stroke={c} strokeWidth="1.5" />
          <path d="M8 4v8a4 4 0 0 0 0-8Z" fill={c} />
        </>
      )}
      {status === 'blocked' && (
        <>
          <circle cx="8" cy="8" r="6.25" stroke={c} strokeWidth="1.5" />
          <path d="M5.2 8h5.6" stroke={c} strokeWidth="1.7" strokeLinecap="round" />
        </>
      )}
      {status === 'needs_review' && (
        <>
          <circle cx="8" cy="8" r="6.25" stroke={c} strokeWidth="1.5" strokeDasharray="2.6 2.3" />
          <circle cx="8" cy="8" r="2.4" fill={c} />
        </>
      )}
      {status === 'complete' && (
        <>
          <circle cx="8" cy="8" r="7" fill={c} />
          <path
            d="M4.9 8.3 7 10.4l4.2-4.6"
            stroke="var(--paper)"
            strokeWidth="1.7"
            strokeLinecap="round"
            strokeLinejoin="round"
            strokeDasharray="12"
            style={animate ? { animation: 'tick 0.22s ease-out' } : undefined}
          />
        </>
      )}
      {status === 'skipped' && (
        <>
          <circle cx="8" cy="8" r="6.25" stroke={c} strokeWidth="1.5" />
          <path d="M5 11 11 5" stroke={c} strokeWidth="1.5" strokeLinecap="round" />
        </>
      )}
    </svg>
  );
}

export function StatusMenuItems({ current, onPick }: { current: Status; onPick: (s: Status) => void }) {
  return (
    <>
      {STATUSES.map((s) => (
        <Menu.Check key={s} checked={s === current} onSelect={() => onPick(s)}>
          <StatusIcon status={s} size={15} />
          {STATUS_LABEL[s]}
        </Menu.Check>
      ))}
    </>
  );
}

/**
 * The status circle on a task. A click opens the choice of statuses; it never changes the status by itself.
 */
export function StatusButton({ task, size = 16, className }: { task: Pick<Task, 'id' | 'status'>; size?: number; className?: string }) {
  return (
    <Menu.Root>
      <Tip label="Change status">
        <Menu.Trigger
          type="button"
          aria-label={`Status: ${STATUS_LABEL[task.status]}. Change status.`}
          onClick={(e) => e.stopPropagation()}
          className={cn('inline-flex size-6 shrink-0 items-center justify-center rounded-full transition-transform hover:scale-110 active:scale-95 data-[state=open]:bg-active', className)}
        >
          <StatusIcon status={task.status} size={size} animate />
        </Menu.Trigger>
      </Tip>
      <Menu.Content onClick={(e) => e.stopPropagation()}>
        <Menu.Label>Change status</Menu.Label>
        <StatusMenuItems current={task.status} onPick={(s) => void setStatus(task.id, s)} />
      </Menu.Content>
    </Menu.Root>
  );
}

/** A labelled status control for the task panel: shows the name and opens the menu on click. */
export function StatusSelect({ task }: { task: Pick<Task, 'id' | 'status'> }) {
  return (
    <Menu.Root>
      <Menu.Trigger className="btn btn-ghost btn-sm -ml-2 gap-2 px-2">
        <StatusIcon status={task.status} size={15} />
        {STATUS_LABEL[task.status]}
      </Menu.Trigger>
      <Menu.Content>
        <StatusMenuItems current={task.status} onPick={(s) => void setStatus(task.id, s)} />
      </Menu.Content>
    </Menu.Root>
  );
}
