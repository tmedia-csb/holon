// A task made inside a view should land in that view. This reads a view's filter and works out
// which values a new task needs to match it: "Area is Finance" means a new task gets Area: Finance.
import type { Condition, FilterGroup, ID, Status } from '@shared/types';
import { STATUSES, isGroup } from '@shared/types';
import type { CreateTaskInput } from '@shared/ops';
import { fieldKind, propIdOf, type FilterContext } from '@shared/filter';
import { addDays, resolveDateValue } from '@shared/dates';

function fromCondition(c: Condition, ctx: FilterContext, out: CreateTaskInput & { props: Record<string, unknown> }) {
  const kind = fieldKind(c.field, ctx.properties);
  const pid = propIdOf(c.field);
  if (c.field === 'assignee' && c.op === 'is') {
    out.assignee_id = c.value === '@me' ? ctx.me : (c.value as ID | null) ?? null;
  } else if (c.field === 'status' && c.op === 'is' && STATUSES.includes(c.value as Status)) {
    out.status = c.value as Status;
  } else if (c.field === 'due_date') {
    if (c.op === 'is') {
      const d = resolveDateValue(c.value, ctx.today);
      if (d) out.due_date = d;
    } else if (c.op === 'within') {
      if (c.value === 'today') out.due_date = ctx.today;
      if (c.value === 'tomorrow') out.due_date = addDays(ctx.today, 1);
    }
  } else if (c.field === 'parent' && c.op === 'is' && typeof c.value === 'string') {
    out.parent_id = c.value;
  } else if (pid) {
    if ((kind === 'select' || kind === 'person' || kind === 'text') && c.op === 'is' && c.value !== undefined && c.value !== null && c.value !== '') {
      out.props[pid] = c.value === '@me' ? ctx.me : c.value;
    } else if (kind === 'multi' && (c.op === 'contains' || c.op === 'contains_all' || c.op === 'is')) {
      const list = Array.isArray(c.value) ? c.value : c.value ? [c.value] : [];
      if (list.length) out.props[pid] = list;
    } else if (kind === 'bool' && c.op === 'is_true') {
      out.props[pid] = true;
    } else if (kind === 'date' && c.op === 'is') {
      const d = resolveDateValue(c.value, ctx.today);
      if (d) out.props[pid] = d;
    } else if (kind === 'number' && c.op === 'is' && Number.isFinite(Number(c.value))) {
      out.props[pid] = Number(c.value);
    }
  }
}

/** Only conditions joined by "and" are certain enough to act on; "or" groups are skipped. */
export function defaultsFromFilter(filter: FilterGroup | null | undefined, ctx: FilterContext): CreateTaskInput & { props: Record<string, unknown> } {
  const out: CreateTaskInput & { props: Record<string, unknown> } = { props: {} };
  const walk = (g: FilterGroup) => {
    if (g.combinator !== 'and' && g.conditions.length > 1) return;
    for (const c of g.conditions) {
      if (isGroup(c)) walk(c);
      else fromCondition(c, ctx, out);
    }
  };
  if (filter) walk(filter);
  return out;
}
