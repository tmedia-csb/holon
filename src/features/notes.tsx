// The notes field on a task: rich text with links, lists and checklists, stored as Markdown so the API reads and writes plain text.
import { useEffect, useRef, useState } from 'react';
import { EditorContent, useEditor } from '@tiptap/react';
import StarterKit from '@tiptap/starter-kit';
import { TaskItem, TaskList } from '@tiptap/extension-list';
import { Placeholder } from '@tiptap/extensions';
import { Markdown } from '@tiptap/markdown';
import { Bold, ChevronDown, ChevronUp, Code, Heading2, Italic, Link2, List, ListChecks, ListOrdered, Quote } from 'lucide-react';
import type { ID } from '@shared/types';
import { notesExcerpt } from '@shared/ops';
import { api } from '@/lib/api';
import { updateTask } from '@/lib/actions';
import { useDebounced } from '@/lib/hooks';
import { Pop, Tip, cn } from '@/ui/kit';

/** How tall the notes box is while folded: about seven lines, so what comes after the notes stays on screen. */
const FOLDED_PX = 176;
/** Notes only this much taller than the fold are shown whole. Hiding a line or two behind a button helps nobody. */
const FOLD_SLACK_PX = 48;

export function NotesEditor({ taskId, excerpt, length }: { taskId: ID; excerpt: string; length: number }) {
  const [loaded, setLoaded] = useState(length === 0);
  const [failed, setFailed] = useState(false);
  const [saved, setSaved] = useState<'idle' | 'saving' | 'saved'>('idle');
  const dirty = useRef(false);
  const current = useRef('');
  // Long notes start folded, with a More button under them. Short notes are never folded.
  const [open, setOpen] = useState(false);
  const [tall, setTall] = useState(false);
  const section = useRef<HTMLDivElement>(null);
  const text = useRef<HTMLDivElement>(null);

  const save = useDebounced((markdown: string) => {
    dirty.current = false;
    setSaved('saving');
    updateTask(taskId, { notes: markdown })
      .then(() => setSaved('saved'))
      .catch(() => setSaved('idle'));
  }, 700);

  const editor = useEditor({
    extensions: [
      StarterKit.configure({ link: { openOnClick: true, autolink: true, linkOnPaste: true, HTMLAttributes: { rel: 'noreferrer noopener', target: '_blank' } } }),
      TaskList,
      TaskItem.configure({ nested: true }),
      Placeholder.configure({ placeholder: 'Add notes, links, anything. Paste as much as you need.' }),
      Markdown,
    ],
    content: '',
    onUpdate: ({ editor: e }) => {
      const markdown = e.getMarkdown();
      if (markdown === current.current) return;
      current.current = markdown;
      dirty.current = true;
      setSaved('idle');
      save.call(markdown);
    },
  });

  // Load the notes when the panel opens.
  useEffect(() => {
    if (!editor || length === 0) return;
    let cancelled = false;
    api.getTask(taskId)
      .then((r) => {
        if (cancelled) return;
        current.current = r.notes ?? '';
        editor.commands.setContent(r.notes ?? '', { contentType: 'markdown', emitUpdate: false });
        setLoaded(true);
      })
      .catch(() => !cancelled && setFailed(true));
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editor, taskId]);

  // If the notes changed somewhere else (another person, or Claude through the API), pick the new text up,
  // unless there are unsaved edits here.
  useEffect(() => {
    if (!editor || !loaded || dirty.current) return;
    if (excerpt === notesExcerpt(current.current)) return;
    let cancelled = false;
    api.getTask(taskId).then((r) => {
      if (cancelled || dirty.current) return;
      current.current = r.notes ?? '';
      editor.commands.setContent(r.notes ?? '', { contentType: 'markdown', emitUpdate: false });
    }).catch(() => undefined);
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [excerpt]);

  // Save anything still pending when the panel closes.
  useEffect(() => () => save.flush(), [save]);

  // Measure the text itself, not the box around it: the box is cut short while the notes are folded.
  useEffect(() => {
    const el = text.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const measure = () => setTall(el.offsetHeight > FOLDED_PX + FOLD_SLACK_PX);
    measure();
    const watch = new ResizeObserver(measure);
    watch.observe(el);
    return () => watch.disconnect();
  }, [loaded, failed]);

  if (failed) return <p className="text-[13px] text-danger">The notes could not be loaded. Close the task and open it again.</p>;

  const folded = tall && !open;
  const fold = () => {
    setOpen(false);
    // Folding from the bottom of long notes would leave the reader looking at whatever came after them.
    requestAnimationFrame(() => section.current?.scrollIntoView({ block: 'nearest' }));
  };

  return (
    <div className="notes" ref={section}>
      <div className="mb-1.5 flex h-7 items-center gap-0.5">
        <span className="section-title mr-2">Notes</span>
        {editor && <Toolbar editor={editor} />}
        <span className={cn('ml-auto text-[11.5px] text-ink-3 transition-opacity', saved === 'idle' ? 'opacity-0' : 'opacity-100')} aria-live="polite">
          {saved === 'saving' ? 'Saving…' : 'Saved'}
        </span>
      </div>
      {!loaded && (
        <div className="space-y-2 py-1" aria-label="Loading notes">
          <div className="h-3.5 w-11/12 animate-[pulse-soft_1.2s_ease-in-out_infinite] rounded bg-hover" />
          <div className="h-3.5 w-9/12 animate-[pulse-soft_1.2s_ease-in-out_infinite] rounded bg-hover" />
          <div className="h-3.5 w-10/12 animate-[pulse-soft_1.2s_ease-in-out_infinite] rounded bg-hover" />
        </div>
      )}
      <div
        id={`notes-${taskId}`}
        className={cn(
          'relative rounded-[3px] border border-line bg-paper/60 px-3.5 py-3 transition-colors focus-within:border-line-2 focus-within:bg-surface',
          !loaded && 'hidden',
          // Clip, not hidden: a clipped box cannot be scrolled from inside, so the top of the notes cannot slide out of sight.
          folded && 'overflow-clip',
        )}
        style={folded ? { maxHeight: FOLDED_PX } : undefined}
        // Putting the cursor in the notes opens them, so the place being typed in is never out of sight.
        // That holds for short notes too: they must not fold up under the cursor once they grow long.
        onFocusCapture={() => setOpen(true)}
      >
        <div ref={text}><EditorContent editor={editor} /></div>
        {folded && <div aria-hidden="true" className="notes-fade pointer-events-none absolute inset-x-0 bottom-0 h-14 rounded-b-[3px]" />}
      </div>
      {tall && loaded && (
        <button
          type="button"
          className="btn btn-ghost btn-sm mt-1 -ml-2 gap-1 px-2 text-ink-2"
          onClick={() => (open ? fold() : setOpen(true))}
          aria-expanded={open}
          aria-controls={`notes-${taskId}`}
          aria-label={open ? 'Less of the notes' : 'More of the notes'}
        >
          {open ? <ChevronUp className="size-[14px]" /> : <ChevronDown className="size-[14px]" />}
          {open ? 'Less' : 'More'}
        </button>
      )}
    </div>
  );
}

function Toolbar({ editor }: { editor: NonNullable<ReturnType<typeof useEditor>> }) {
  const [, force] = useState(0);
  useEffect(() => {
    const rerender = () => force((n) => n + 1);
    editor.on('selectionUpdate', rerender);
    editor.on('transaction', rerender);
    return () => {
      editor.off('selectionUpdate', rerender);
      editor.off('transaction', rerender);
    };
  }, [editor]);
  const btn = (active: boolean) => cn('icon-btn size-6', active && 'bg-active text-ink');
  const chain = () => editor.chain().focus();
  return (
    <>
      <Tip label="Bold" keys="⌘B"><button type="button" className={btn(editor.isActive('bold'))} onClick={() => chain().toggleBold().run()} aria-label="Bold"><Bold className="size-[14px]" /></button></Tip>
      <Tip label="Italic" keys="⌘I"><button type="button" className={btn(editor.isActive('italic'))} onClick={() => chain().toggleItalic().run()} aria-label="Italic"><Italic className="size-[14px]" /></button></Tip>
      <Tip label="Heading"><button type="button" className={btn(editor.isActive('heading', { level: 2 }))} onClick={() => chain().toggleHeading({ level: 2 }).run()} aria-label="Heading"><Heading2 className="size-[14px]" /></button></Tip>
      <Tip label="Bulleted list"><button type="button" className={btn(editor.isActive('bulletList'))} onClick={() => chain().toggleBulletList().run()} aria-label="Bulleted list"><List className="size-[14px]" /></button></Tip>
      <Tip label="Numbered list"><button type="button" className={btn(editor.isActive('orderedList'))} onClick={() => chain().toggleOrderedList().run()} aria-label="Numbered list"><ListOrdered className="size-[14px]" /></button></Tip>
      <Tip label="Checklist"><button type="button" className={btn(editor.isActive('taskList'))} onClick={() => chain().toggleTaskList().run()} aria-label="Checklist"><ListChecks className="size-[14px]" /></button></Tip>
      <Tip label="Quote"><button type="button" className={btn(editor.isActive('blockquote'))} onClick={() => chain().toggleBlockquote().run()} aria-label="Quote"><Quote className="size-[14px]" /></button></Tip>
      <Tip label="Code"><button type="button" className={btn(editor.isActive('code'))} onClick={() => chain().toggleCode().run()} aria-label="Code"><Code className="size-[14px]" /></button></Tip>
      <LinkButton editor={editor} active={editor.isActive('link')} />
    </>
  );
}

function LinkButton({ editor, active }: { editor: NonNullable<ReturnType<typeof useEditor>>; active: boolean }) {
  const [open, setOpen] = useState(false);
  const [url, setUrl] = useState('');
  const apply = () => {
    const href = url.trim();
    if (!href) editor.chain().focus().extendMarkRange('link').unsetLink().run();
    else {
      const full = /^[a-z][a-z0-9+.-]*:/i.test(href) ? href : `https://${href}`;
      if (editor.state.selection.empty && !editor.isActive('link')) {
        editor.chain().focus().insertContent({ type: 'text', text: full, marks: [{ type: 'link', attrs: { href: full } }] }).run();
      } else editor.chain().focus().extendMarkRange('link').setLink({ href: full }).run();
    }
    setOpen(false);
  };
  return (
    <Pop.Root
      open={open}
      onOpenChange={(o) => {
        if (o) setUrl(editor.getAttributes('link').href ?? '');
        setOpen(o);
      }}
    >
      <Tip label="Link" keys="⌘K in text">
        <Pop.Trigger asChild>
          <button type="button" className={cn('icon-btn size-6', active && 'bg-active text-ink')} aria-label="Link"><Link2 className="size-[14px]" /></button>
        </Pop.Trigger>
      </Tip>
      <Pop.Content className="w-[300px] p-2">
        <form
          className="flex gap-1.5"
          onSubmit={(e) => {
            e.preventDefault();
            apply();
          }}
        >
          <input autoFocus value={url} onChange={(e) => setUrl(e.target.value)} placeholder="Paste or type a link" className="field h-8" aria-label="Link address" />
          <button className="btn btn-primary">{url.trim() ? 'Apply' : active ? 'Remove' : 'Apply'}</button>
        </form>
      </Pop.Content>
    </Pop.Root>
  );
}
