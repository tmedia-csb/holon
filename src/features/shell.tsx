// The frame around everything: the sidebar with its tree of views, the page area, the task panel, the command palette.
import { createContext, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { Command } from 'cmdk';
import {
  Bot, Check, ChevronRight, Copy, Ellipsis, FolderInput, KeyRound, Layers, LogOut, Monitor, Moon, PanelLeft, Pencil, Plus, Search, Settings,
  Share2, Smile, Sun, Trash2, Users,
} from 'lucide-react';
import type { ID } from '@shared/types';
import type { ViewOut } from '@shared/ops';
import { DEFAULT_APP_NAME } from '@shared/brand';
import { signOut, useAppState, useData, useDerived } from '@/lib/store';
import { navigate, openTask, useRoute, viewPath } from '@/lib/router';
import { createView, deleteView, duplicateView, updateView } from '@/lib/actions';
import { useHotkeys, useIsNarrow, useLocalStorage, useViewCounts } from '@/lib/hooks';
import { dnd, useDropTarget } from '@/lib/dnd';
import { setTheme, useTheme, type Theme } from '@/lib/theme';
import { Avatar, InlineEdit, Logo, Menu, Pop, Tip, cn, confirmDialog } from '@/ui/kit';
import { StatusIcon } from '@/ui/status';
import { Glyph, ICON_KEYS, iconName } from '@/ui/icons';
import { dueLabel } from '@/ui/date';
import { ViewPage } from './view';
import { TaskPanel } from './task-panel';
import { SettingsPage, TrashPage } from './settings';
import { requestNewTask } from './new-task';

interface ShellState {
  narrow: boolean;
  sidebarOpen: boolean;
  setSidebarOpen: (open: boolean) => void;
  openPalette: () => void;
}
const ShellCtx = createContext<ShellState>({ narrow: false, sidebarOpen: true, setSidebarOpen: () => undefined, openPalette: () => undefined });
export const useShell = () => useContext(ShellCtx);

/** A view that was just created opens with its name ready to type over. */
export const freshView = { id: null as ID | null };

export function Shell() {
  const route = useRoute();
  const data = useData();
  const d = useDerived();
  const narrow = useIsNarrow();
  const [wide, setWide] = useLocalStorage('facet.sidebar', true);
  const [drawer, setDrawer] = useState(false);
  const [palette, setPalette] = useState(false);
  const sidebarOpen = narrow ? drawer : wide;
  const setSidebarOpen = (open: boolean) => (narrow ? setDrawer(open) : setWide(open));

  const section = route.parts[0] ?? '';

  // "/" goes to the first view, or to All tasks when there are none.
  useEffect(() => {
    if (route.path !== '/') return;
    const first = (d.viewChildren.get(null) ?? []).find((v) => v.owner_id === data.me.id);
    navigate((first ? viewPath(first.id) : '/all') + window.location.search, { replace: true });
  }, [route.path, d, data.me.id]);

  // Close the drawer after moving to another page on a small screen.
  useEffect(() => {
    if (narrow) setDrawer(false);
  }, [route.path, narrow]);

  useHotkeys({
    'mod+k': (e) => {
      e.preventDefault();
      setPalette((p) => !p);
    },
    'mod+\\': (e) => {
      e.preventDefault();
      setSidebarOpen(!sidebarOpen);
    },
    n: (e) => {
      e.preventDefault();
      requestNewTask();
    },
  }, [sidebarOpen, narrow]);

  const ctx = useMemo<ShellState>(() => ({ narrow, sidebarOpen, setSidebarOpen, openPalette: () => setPalette(true) }), [narrow, sidebarOpen]);

  let page: ReactNode = null;
  if (section === 'v') page = <ViewPage key={route.parts[1]} viewId={route.parts[1] ?? null} />;
  else if (section === 'all' || section === 't') page = <ViewPage key="all" viewId={null} />;
  else if (section === 'trash') page = <TrashPage />;
  else if (section === 'settings') page = <SettingsPage section={route.parts[1] ?? 'properties'} />;

  // A bare /t/<id> link opens the task over All tasks.
  useEffect(() => {
    if (section === 't' && route.parts[1]) navigate(`/all?t=${route.parts[1]}`, { replace: true });
  }, [section, route.parts]);

  return (
    <ShellCtx.Provider value={ctx}>
      <div className="flex h-full overflow-hidden">
        {narrow && sidebarOpen && <div className="fixed inset-0 z-30 bg-black/30 animate-fade" onClick={() => setDrawer(false)} />}
        <aside
          className={cn(
            'z-40 flex h-full w-[264px] shrink-0 flex-col border-r border-line bg-side transition-[margin,transform] duration-200 ease-out',
            narrow ? 'fixed inset-y-0 left-0 shadow-pop' : '',
            sidebarOpen ? '' : narrow ? '-translate-x-full' : '-ml-[264px]',
          )}
        >
          <Sidebar />
        </aside>
        <main className="flex min-w-0 flex-1 flex-col bg-paper">{page}</main>
        {route.taskId && <TaskPanel key={route.taskId} taskId={route.taskId} />}
        <Palette open={palette} onOpenChange={setPalette} />
      </div>
    </ShellCtx.Provider>
  );
}

/** The button that brings the sidebar back when it is hidden. */
export function SidebarToggle() {
  const { sidebarOpen, setSidebarOpen } = useShell();
  if (sidebarOpen) return null;
  return (
    <Tip label="Show sidebar" keys="⌘\">
      <button className="icon-btn" onClick={() => setSidebarOpen(true)} aria-label="Show sidebar">
        <PanelLeft className="size-4" />
      </button>
    </Tip>
  );
}

// ---------------------------------------------------------------- sidebar

function Sidebar() {
  const data = useData();
  const d = useDerived();
  const route = useRoute();
  const { setSidebarOpen, openPalette } = useShell();
  const counts = useViewCounts();
  const roots = d.viewChildren.get(null) ?? [];
  const mine = roots.filter((v) => v.owner_id === data.me.id);
  const shared = roots.filter((v) => v.owner_id !== data.me.id);
  const openCount = useMemo(() => d.tasks.filter((t) => t.status !== 'complete' && t.status !== 'skipped').length, [d.tasks]);

  const rootDrop = useDropTarget({
    kind: 'view',
    allowInside: false,
    onDrop: (p) => updateView(p.id, { parent_id: null }),
  });

  const newView = (parent_id: ID | null = null) => {
    const id = createView({ name: 'New view', parent_id });
    freshView.id = id;
    navigate(viewPath(id));
  };

  return (
    <>
      <div className="flex h-[56px] shrink-0 items-center gap-1 px-2.5">
        <UserMenu />
        <Tip label="Hide sidebar" keys="⌘\">
          <button className="icon-btn ml-auto" onClick={() => setSidebarOpen(false)} aria-label="Hide sidebar">
            <PanelLeft className="size-4" />
          </button>
        </Tip>
      </div>

      <div className="flex gap-1.5 px-2.5 pb-2">
        <button
          onClick={openPalette}
          className="flex h-8 min-w-0 flex-1 items-center gap-2 rounded-[8px] border border-line-2 px-2.5 text-[13.5px] text-ink-3 transition-colors hover:border-ink-3"
        >
          <Search className="size-[14px]" />
          <span className="flex-1 text-left">Search</span>
          <span className="font-mono text-[10.5px]">⌘K</span>
        </button>
        <Tip label="New task" keys="N">
          <button className="btn btn-primary size-8 px-0" onClick={() => requestNewTask()} aria-label="New task">
            <Plus className="size-4" />
          </button>
        </Tip>
      </div>

      <nav className="min-h-0 flex-1 overflow-y-auto px-2 pb-3">
        <NavRow active={route.parts[0] === 'all'} onClick={() => navigate('/all')} icon={<Layers className="size-[15px]" />} label="All tasks" count={openCount} />

        <div className="mt-4 mb-1 flex items-center justify-between pr-1 pl-2">
          <span className="section-title">Views</span>
          <Tip label="New view">
            <button className="icon-btn size-6" onClick={() => newView(null)} aria-label="New view">
              <Plus className="size-[14px]" />
            </button>
          </Tip>
        </div>
        <div {...rootDrop.handlers} className={cn('min-h-2 rounded-[3px] pb-1', rootDrop.pos && 'bg-hover')}>
          {mine.map((v) => <ViewNode key={v.id} view={v} depth={0} counts={counts} onNew={newView} />)}
          {mine.length === 0 && (
            <button onClick={() => newView(null)} className="mx-1 mt-1 w-[calc(100%-8px)] rounded-[3px] border border-dashed border-line-2 px-3 py-3 text-left text-[12.5px] leading-relaxed text-ink-3 hover:text-ink-2">
              A view is a saved way of looking at your tasks. Make the first one.
            </button>
          )}
        </div>

        {shared.length > 0 && (
          <>
            <div className="mt-4 mb-1 pl-2"><span className="section-title">Shared with me</span></div>
            {shared.map((v) => <ViewNode key={v.id} view={v} depth={0} counts={counts} onNew={newView} />)}
          </>
        )}
      </nav>

      <Members />

      <div className="shrink-0 border-t border-line px-2 py-2">
        <NavRow active={route.parts[0] === 'trash'} onClick={() => navigate('/trash')} icon={<Trash2 className="size-[15px]" />} label="Trash" />
        <NavRow active={route.parts[0] === 'settings'} onClick={() => navigate('/settings/properties')} icon={<Settings className="size-[15px]" />} label="Settings" />
      </div>
    </>
  );
}

// ---------------------------------------------------------------- members

/**
 * Everyone in the workspace, people and agents in one list, each with what they have in progress.
 * It is worked out from the tasks the person looking can already see, so it shows nothing they could not find themselves.
 */
function Members() {
  const data = useData();
  const d = useDerived();
  const [open, setOpen] = useLocalStorage('facet.members.open', true);
  const rows = useMemo(() => {
    const by = new Map<ID, { working: typeof d.tasks; open: number; nextDue: string | null }>();
    for (const t of d.tasks) {
      if (!t.assignee_id || t.status === 'complete' || t.status === 'skipped') continue;
      let e = by.get(t.assignee_id);
      if (!e) by.set(t.assignee_id, (e = { working: [], open: 0, nextDue: null }));
      e.open++;
      if (t.status === 'in_progress') e.working.push(t);
      if (t.due_date && (!e.nextDue || t.due_date < e.nextDue)) e.nextDue = t.due_date;
    }
    return d.members.map((u) => {
      const e = by.get(u.id);
      const working = e ? [...e.working].sort((a, b) => (a.updated_at < b.updated_at ? 1 : -1)) : [];
      return { user: u, working, open: e?.open ?? 0, nextDue: e?.nextDue ?? null };
    });
  }, [d.tasks, d.members]);
  const people = d.humans.length;
  const agents = d.agents.length;
  const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

  return (
    <div className="shrink-0 border-t border-line px-2 pt-2 pb-1 [--avatar-ring:var(--side)]">
      <button onClick={() => setOpen(!open)} className="flex h-7 w-full items-center gap-2 px-2 text-left" aria-expanded={open}>
        <span className="section-title">Members</span>
        <span className="ml-auto text-[12px] text-ink-3">{plural(people, 'person', 'people')} · {plural(agents, 'agent', 'agents')}</span>
      </button>
      {open && (
        <div className="max-h-[200px] overflow-y-auto pb-1">
          {rows.map(({ user, working, open: openCount, nextDue }) => {
            const now = working[0];
            const line = now
              ? now.title
              : openCount > 0
                ? `${openCount} open${nextDue ? ` · next due ${dueLabel(nextDue, null, data.today).toLowerCase()}` : ''}`
                : 'Nothing assigned';
            return (
              <button
                key={user.id}
                onClick={() => now && openTask(now.id)}
                title={now ? `In progress: ${now.title}` : line}
                className={cn('flex h-8 w-full items-center gap-2.5 rounded-[7px] px-2 text-left text-ink-2 transition-colors', now ? 'hover:bg-hover hover:text-ink' : 'cursor-default')}
              >
                <Avatar user={user} size={20} live={!!now} />
                <span className="min-w-0 flex-1 truncate text-[14px]">{user.name}{user.id === data.me.id && <span className="text-ink-3"> (you)</span>}</span>
                {openCount > 0 && <span className="tabular shrink-0 text-[12px] text-ink-3">{openCount}</span>}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}

function NavRow({ active, onClick, icon, label, count }: { active: boolean; onClick: () => void; icon: ReactNode; label: string; count?: number }) {
  return (
    <button
      onClick={onClick}
      className={cn(
        'flex h-8 w-full items-center gap-2.5 rounded-[7px] px-2 text-[14px] transition-colors',
        active ? 'bg-active text-ink' : 'text-ink-2 hover:bg-hover hover:text-ink',
      )}
    >
      <span className="flex size-5 items-center justify-center text-ink-3">{icon}</span>
      <span className="flex-1 truncate text-left">{label}</span>
      {count !== undefined && count > 0 && <span className="tabular text-[12px] text-ink-3">{count}</span>}
    </button>
  );
}


export function EmojiPicker({ value, onPick, children }: { value: string | null; onPick: (emoji: string | null) => void; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  return (
    <Pop.Root open={open} onOpenChange={setOpen}>
      <Pop.Trigger asChild>{children}</Pop.Trigger>
      <Pop.Content className="w-[236px] p-2">
        <div className="grid grid-cols-8 gap-0.5">
          {ICON_KEYS.map((e) => (
            <button
              key={e}
              title={iconName(e)}
              aria-label={iconName(e)}
              className={cn('flex size-7 items-center justify-center rounded-[5px] text-ink-2 hover:bg-hover hover:text-ink', value === e && 'bg-active text-ink')}
              onClick={() => {
                onPick(e);
                setOpen(false);
              }}
            >
              <Glyph value={e} size={17} />
            </button>
          ))}
        </div>
        <button className="btn btn-ghost btn-sm mt-1.5 w-full text-ink-2" onClick={() => { onPick(null); setOpen(false); }}>No icon</button>
      </Pop.Content>
    </Pop.Root>
  );
}

function ViewNode({ view, depth, counts, onNew }: { view: ViewOut; depth: number; counts: Map<ID, number>; onNew: (parent: ID | null) => void }) {
  const data = useData();
  const d = useDerived();
  const route = useRoute();
  const children = d.viewChildren.get(view.id) ?? [];
  const [collapsed, setCollapsed] = useLocalStorage<Record<string, boolean>>('facet.views.collapsed', {});
  const isOpen = !collapsed[view.id];
  const active = route.parts[0] === 'v' && route.parts[1] === view.id;
  const mine = view.owner_id === data.me.id;
  const [renaming, setRenaming] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const count = counts.get(view.id) ?? 0;
  const isShared = view.shared_with !== 'none';

  const drop = useDropTarget({
    kind: 'view',
    accepts: (p) => mine && p.id !== view.id,
    onDrop: (p, pos) => {
      if (pos === 'inside') {
        updateView(p.id, { parent_id: view.id });
        setCollapsed((c) => ({ ...c, [view.id]: false }));
      } else updateView(p.id, { parent_id: view.parent_id, ...(pos === 'before' ? { before_id: view.id } : { after_id: view.id }) });
    },
  });

  const remove = async () => {
    const nested = children.length;
    const ok = await confirmDialog({
      title: `Delete “${view.name}”?`,
      body: nested ? `The ${nested === 1 ? 'view' : `${nested} views`} nested inside it will be deleted too. Your tasks are not affected.` : 'Your tasks are not affected.',
      confirmLabel: 'Delete view',
      danger: true,
    });
    if (!ok) return;
    if (active) navigate('/all');
    deleteView(view.id);
  };

  const setShare = (next: ViewOut['shared_with']) => updateView(view.id, { shared_with: next });
  const others = d.humans.filter((u) => u.id !== data.me.id);
  const sharedIds = Array.isArray(view.shared_with) ? view.shared_with : [];

  return (
    <div>
      <div
        draggable={mine && !renaming}
        onDragStart={(e) => dnd.start(e, { kind: 'view', id: view.id })}
        onDragEnd={() => dnd.end()}
        {...drop.handlers}
        onClick={() => !renaming && navigate(viewPath(view.id))}
        style={{ paddingLeft: 4 + depth * 14 }}
        className={cn(
          'group/v relative flex h-8 cursor-pointer items-center gap-1 rounded-[7px] pr-1 text-[14px] transition-colors',
          active ? 'bg-active text-ink' : 'text-ink-2 hover:bg-hover hover:text-ink',
          drop.dropClass,
        )}
      >
        <button
          className={cn('flex size-5 shrink-0 items-center justify-center rounded-[2px] text-ink-3 hover:bg-active hover:text-ink', children.length === 0 && 'invisible')}
          onClick={(e) => {
            e.stopPropagation();
            setCollapsed((c) => ({ ...c, [view.id]: isOpen }));
          }}
          aria-label={isOpen ? 'Collapse' : 'Expand'}
        >
          <ChevronRight className={cn('size-[13px] transition-transform', isOpen && 'rotate-90')} />
        </button>
        <span className="flex w-[20px] shrink-0 items-center justify-center text-[13.5px] leading-none text-ink-3">
          {view.icon ? <Glyph value={view.icon} size={16} /> : <span className="size-[5px] rounded-full bg-ink-3/70" />}
        </span>
        {renaming ? (
          <InlineEdit value={view.name} editing onEditingChange={setRenaming} onCommit={(name) => updateView(view.id, { name })} className="min-w-0 flex-1 text-[13px]" ariaLabel="View name" />
        ) : (
          <span className="min-w-0 flex-1 truncate">{view.name}</span>
        )}
        {!mine && <Tip label={`Shared by ${d.users.get(view.owner_id)?.name ?? 'someone'}`}><Users className="size-[13px] shrink-0 text-ink-3" /></Tip>}
        {mine && isShared && <Tip label="You share this view"><Share2 className="size-[12px] shrink-0 text-ink-3 group-hover/v:hidden" /></Tip>}
        {!renaming && count > 0 && <span className={cn('tabular shrink-0 pr-1 text-[12px] text-ink-3', (mine || true) && 'group-hover/v:hidden', menuOpen && 'hidden')}>{count}</span>}
        <div className={cn('shrink-0 items-center', menuOpen ? 'flex' : 'hidden group-hover/v:flex')} onClick={(e) => e.stopPropagation()}>
          {mine && (
            <Tip label="New view inside">
              <button className="icon-btn size-6" onClick={() => { setCollapsed((c) => ({ ...c, [view.id]: false })); onNew(view.id); }} aria-label="New view inside">
                <Plus className="size-[13px]" />
              </button>
            </Tip>
          )}
          <Menu.Root open={menuOpen} onOpenChange={setMenuOpen}>
            <Menu.Trigger className="icon-btn size-6" aria-label="View options"><Ellipsis className="size-[14px]" /></Menu.Trigger>
            <Menu.Content>
              {mine ? (
                <>
                  <Menu.Item onSelect={() => window.setTimeout(() => setRenaming(true), 30)}><Pencil />Rename</Menu.Item>
                  <Menu.Sub>
                    <Menu.SubTrigger><Smile />Icon</Menu.SubTrigger>
                    <Menu.SubContent className="w-[236px] p-2">
                      <div className="grid grid-cols-8 gap-0.5">
                        {ICON_KEYS.map((e) => (
                          <Menu.Item key={e} title={iconName(e)} className="!h-7 !w-7 justify-center !p-0" onSelect={() => updateView(view.id, { icon: e })}><Glyph value={e} size={17} /></Menu.Item>
                        ))}
                      </div>
                      <Menu.Item className="mt-1 justify-center text-ink-2" onSelect={() => updateView(view.id, { icon: null })}>No icon</Menu.Item>
                    </Menu.SubContent>
                  </Menu.Sub>
                  <Menu.Item onSelect={() => { setCollapsed((c) => ({ ...c, [view.id]: false })); onNew(view.id); }}><Plus />New view inside</Menu.Item>
                  <Menu.Item onSelect={async () => { const id = await duplicateView(view.id); if (id) navigate(viewPath(id)); }}><Copy />Duplicate</Menu.Item>
                  <Menu.Sub>
                    <Menu.SubTrigger><Share2 />Share</Menu.SubTrigger>
                    <Menu.SubContent className="w-[250px]">
                      <Menu.Check checked={view.shared_with === 'none'} onSelect={() => setShare('none')}>Only me</Menu.Check>
                      <Menu.Check checked={view.shared_with === 'workspace'} onSelect={() => setShare('workspace')}>Everyone in {data.workspace.name}</Menu.Check>
                      {others.length > 0 && <Menu.Separator />}
                      {others.map((u) => (
                        <Menu.Check
                          key={u.id}
                          keepOpen
                          checked={sharedIds.includes(u.id)}
                          onSelect={() => setShare(sharedIds.includes(u.id) ? sharedIds.filter((x) => x !== u.id) : [...sharedIds, u.id])}
                        >
                          <Avatar user={u} size={18} />{u.name}
                        </Menu.Check>
                      ))}
                      <div className="px-2 pt-2 pb-1.5 text-[11.5px] leading-snug text-ink-3">
                        Sharing a view shares the lens, not the tasks. Each person sees only the tasks they can already see.
                      </div>
                    </Menu.SubContent>
                  </Menu.Sub>
                  {view.parent_id && <Menu.Item onSelect={() => updateView(view.id, { parent_id: null })}><FolderInput />Move to top level</Menu.Item>}
                  <Menu.Separator />
                  <Menu.Item danger onSelect={() => void remove()}><Trash2 />Delete</Menu.Item>
                </>
              ) : (
                <Menu.Item onSelect={async () => { const id = await duplicateView(view.id); if (id) navigate(viewPath(id)); }}><Copy />Copy to my views</Menu.Item>
              )}
            </Menu.Content>
          </Menu.Root>
        </div>
      </div>
      {isOpen && children.map((c) => <ViewNode key={c.id} view={c} depth={depth + 1} counts={counts} onNew={onNew} />)}
    </div>
  );
}

// ---------------------------------------------------------------- user menu

function UserMenu() {
  const data = useData();
  const appName = useAppState().config?.app_name ?? DEFAULT_APP_NAME;
  const { theme } = useTheme();
  const themes: { value: Theme; label: string; icon: ReactNode }[] = [
    { value: 'light', label: 'Light', icon: <Sun /> },
    { value: 'dark', label: 'Dark', icon: <Moon /> },
    { value: 'system', label: 'Match system', icon: <Monitor /> },
  ];
  return (
    <Menu.Root>
      <Menu.Trigger className="flex h-9 min-w-0 items-center gap-2.5 rounded-[6px] px-1.5 text-left transition-colors hover:bg-hover data-[state=open]:bg-hover">
        <Logo size={19} />
        <span className="wordmark shrink-0 text-[12px]">{appName}</span>
        <span className="min-w-0 truncate text-[13px] text-ink-3">{data.workspace.name}</span>
        <ChevronRight className="size-[13px] shrink-0 rotate-90 text-ink-3" />
      </Menu.Trigger>
      <Menu.Content className="w-[240px]">
        <div className="flex items-center gap-2.5 px-2 py-2">
          <Avatar user={data.me} size={30} />
          <div className="min-w-0">
            <div className="truncate text-[13px] font-medium">{data.me.name}</div>
            <div className="truncate text-[12px] text-ink-3">{data.me.email}</div>
          </div>
        </div>
        <Menu.Separator />
        <Menu.Label>Appearance</Menu.Label>
        {themes.map((t) => (
          <Menu.Check key={t.value} checked={theme === t.value} onSelect={() => setTheme(t.value)} keepOpen>
            {t.icon}{t.label}
          </Menu.Check>
        ))}
        <Menu.Separator />
        <Menu.Item onSelect={() => navigate('/settings/properties')}><Settings />Settings</Menu.Item>
        <Menu.Item onSelect={() => navigate('/settings/api')}><KeyRound />Agents and API</Menu.Item>
        <Menu.Separator />
        <Menu.Item onSelect={() => void signOut()}><LogOut />Sign out</Menu.Item>
      </Menu.Content>
    </Menu.Root>
  );
}

// ---------------------------------------------------------------- command palette

function Palette({ open, onOpenChange }: { open: boolean; onOpenChange: (o: boolean) => void }) {
  const data = useData();
  const d = useDerived();
  const [q, setQ] = useState('');
  useEffect(() => {
    if (!open) setQ('');
  }, [open]);
  const go = (fn: () => void) => () => {
    onOpenChange(false);
    fn();
  };
  const tasks = useMemo(() => {
    const s = q.trim().toLowerCase();
    if (!s) return d.tasks.filter((t) => t.status !== 'complete' && t.status !== 'skipped').slice(0, 6);
    return d.tasks.filter((t) => t.title.toLowerCase().includes(s) || t.notes_excerpt.toLowerCase().includes(s)).slice(0, 30);
  }, [q, d.tasks]);
  const item = 'flex h-9 cursor-default items-center gap-2.5 rounded-[3px] px-2.5 text-[13.5px] data-[selected=true]:bg-hover';

  return (
    <Command.Dialog
      open={open}
      onOpenChange={onOpenChange}
      label="Search"
      shouldFilter={false}
      overlayClassName="fixed inset-0 z-[60] bg-black/30 backdrop-blur-[2px] animate-fade dark:bg-black/55"
      contentClassName="fixed top-[12vh] left-1/2 z-[61] w-[min(600px,calc(100vw-24px))] -translate-x-1/2 overflow-hidden rounded-[4px] bg-raised shadow-pop outline-none animate-rise"
    >
      <div className="flex items-center gap-2.5 border-b border-line px-4">
        <Search className="size-4 text-ink-3" />
        <Command.Input value={q} onValueChange={setQ} placeholder="Find a task or a view, or run a command…" className="h-12 flex-1 bg-transparent text-[15px] outline-none" />
        <span className="kbd">esc</span>
      </div>
      <Command.List className="max-h-[52vh] overflow-y-auto p-1.5">
        <Command.Empty className="px-3 py-8 text-center text-[13px] text-ink-3">Nothing matches “{q}”.</Command.Empty>
        {tasks.length > 0 && (
          <Command.Group heading={<div className="menu-label">{q ? 'Tasks' : 'Open tasks'}</div>}>
            {tasks.map((t) => (
              <Command.Item key={t.id} value={`task-${t.id}`} className={item} onSelect={go(() => openTask(t.id))}>
                <StatusIcon status={t.status} size={15} />
                <span className="min-w-0 flex-1 truncate">{t.title}</span>
                {t.path.length > 0 && <span className="max-w-[40%] truncate text-[12px] text-ink-3">{t.path.map((p) => p.title ?? 'Private').join(' › ')}</span>}
              </Command.Item>
            ))}
          </Command.Group>
        )}
        <PaletteViews q={q} item={item} go={go} />
        <PaletteCommands q={q} item={item} go={go} myId={data.me.id} />
      </Command.List>
    </Command.Dialog>
  );
}

function PaletteViews({ q, item, go }: { q: string; item: string; go: (fn: () => void) => () => void }) {
  const data = useData();
  const s = q.trim().toLowerCase();
  const views = data.views.filter((v) => !s || v.name.toLowerCase().includes(s)).slice(0, s ? 12 : 5);
  if (!views.length) return null;
  return (
    <Command.Group heading={<div className="menu-label">Views</div>}>
      {views.map((v) => (
        <Command.Item key={v.id} value={`view-${v.id}`} className={item} onSelect={go(() => navigate(viewPath(v.id)))}>
          <span className="flex w-[15px] justify-center text-[14px] leading-none text-ink-2">{v.icon ? <Glyph value={v.icon} size={15} /> : '·'}</span>
          <span className="truncate">{v.name}</span>
        </Command.Item>
      ))}
    </Command.Group>
  );
}

function PaletteCommands({ q, item, go }: { q: string; item: string; go: (fn: () => void) => () => void; myId: ID }) {
  const s = q.trim().toLowerCase();
  const commands: { key: string; label: string; icon: ReactNode; run: () => void; hint?: string }[] = [
    { key: 'new-task', label: 'New task', icon: <Plus className="size-[15px] text-ink-2" />, run: () => requestNewTask(), hint: 'N' },
    { key: 'new-view', label: 'New view', icon: <Layers className="size-[15px] text-ink-2" />, run: () => { const id = createView({ name: 'New view' }); freshView.id = id; navigate(viewPath(id)); } },
    { key: 'all', label: 'Go to All tasks', icon: <Layers className="size-[15px] text-ink-2" />, run: () => navigate('/all') },
    { key: 'light', label: 'Use the light theme', icon: <Sun className="size-[15px] text-ink-2" />, run: () => setTheme('light') },
    { key: 'dark', label: 'Use the dark theme', icon: <Moon className="size-[15px] text-ink-2" />, run: () => setTheme('dark') },
    { key: 'settings', label: 'Settings', icon: <Settings className="size-[15px] text-ink-2" />, run: () => navigate('/settings/properties') },
    { key: 'api', label: 'Agents and API', icon: <Bot className="size-[15px] text-ink-2" />, run: () => navigate('/settings/api') },
    { key: 'trash', label: 'Trash', icon: <Trash2 className="size-[15px] text-ink-2" />, run: () => navigate('/trash') },
  ].filter((c) => !s || c.label.toLowerCase().includes(s));
  if (!commands.length) return null;
  return (
    <Command.Group heading={<div className="menu-label">Commands</div>}>
      {commands.map((c) => (
        <Command.Item key={c.key} value={`cmd-${c.key}`} className={item} onSelect={go(c.run)}>
          {c.icon}
          <span className="flex-1">{c.label}</span>
          {c.hint && <span className="kbd">{c.hint}</span>}
        </Command.Item>
      ))}
    </Command.Group>
  );
}

export { Check };
