// Dragging rows in a tree: drop on the top edge to go before, the bottom edge to go after, the middle to nest inside.
import { useState } from 'react';

export type DropPos = 'before' | 'inside' | 'after';
export interface DragPayload {
  kind: 'task' | 'view' | 'template';
  id: string;
}

let current: DragPayload | null = null;

export const dnd = {
  start(e: React.DragEvent, payload: DragPayload) {
    current = payload;
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/plain', payload.id);
  },
  end() {
    current = null;
  },
  get: () => current,
};

function positionOf(e: React.DragEvent, allowInside: boolean): DropPos {
  const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
  const y = (e.clientY - r.top) / Math.max(1, r.height);
  if (!allowInside) return y < 0.5 ? 'before' : 'after';
  return y < 0.3 ? 'before' : y > 0.7 ? 'after' : 'inside';
}

export function useDropTarget(opts: {
  kind: DragPayload['kind'];
  /** Return false to refuse (for example, dropping a row on itself). */
  accepts?: (payload: DragPayload, pos: DropPos) => boolean;
  onDrop: (payload: DragPayload, pos: DropPos) => void;
  allowInside?: boolean;
}) {
  const [pos, setPos] = useState<DropPos | null>(null);
  const allowInside = opts.allowInside !== false;
  return {
    pos,
    dropClass: pos === 'before' ? 'drop-before' : pos === 'after' ? 'drop-after' : pos === 'inside' ? 'drop-inside' : '',
    handlers: {
      onDragOver: (e: React.DragEvent) => {
        const payload = current;
        if (!payload || payload.kind !== opts.kind) return;
        const p = positionOf(e, allowInside);
        if (opts.accepts && !opts.accepts(payload, p)) {
          if (pos !== null) setPos(null);
          return;
        }
        e.preventDefault();
        e.stopPropagation();
        e.dataTransfer.dropEffect = 'move';
        if (p !== pos) setPos(p);
      },
      onDragLeave: () => setPos(null),
      onDrop: (e: React.DragEvent) => {
        const payload = current;
        const p = pos;
        setPos(null);
        if (!payload || payload.kind !== opts.kind || !p) return;
        e.preventDefault();
        e.stopPropagation();
        current = null;
        opts.onDrop(payload, p);
      },
    },
  };
}
