// Where the app keeps its documents. One small interface, so the same server code runs on plain files (the
// Node server and local development), on a host's own storage through an adapter (blobStore.ts, for
// Netlify), and on a Map in tests.
import { createHash } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

export interface WriteCondition {
  /** Write only if the stored document still has this etag. */
  ifMatch?: string;
  /** Write only if nothing is stored under the key yet. */
  ifNew?: boolean;
}

export interface Store {
  /** Strongly consistent read of a JSON document. The value is a fresh copy the caller may change. */
  get<T>(key: string): Promise<{ value: T; etag: string } | null>;
  /** Returns false when the condition was not met, and writes nothing in that case. */
  set<T>(key: string, value: T, cond?: WriteCondition): Promise<boolean>;
  getText(key: string): Promise<string | null>;
  setText(key: string, text: string): Promise<void>;
  delete(key: string): Promise<void>;
}

// ---------------------------------------------------------------- tests: a Map

export class MemoryStore implements Store {
  // Documents are kept as text, so nothing a caller holds can alias what is stored.
  private items = new Map<string, { text: string; etag: string }>();
  private writes = 0;

  async get<T>(key: string): Promise<{ value: T; etag: string } | null> {
    const item = this.items.get(key);
    return item ? { value: JSON.parse(item.text) as T, etag: item.etag } : null;
  }

  async set<T>(key: string, value: T, cond: WriteCondition = {}): Promise<boolean> {
    const current = this.items.get(key);
    if (cond.ifNew && current) return false;
    if (cond.ifMatch !== undefined && current?.etag !== cond.ifMatch) return false;
    this.put(key, JSON.stringify(value));
    return true;
  }

  async getText(key: string): Promise<string | null> {
    return this.items.get(key)?.text ?? null;
  }

  async setText(key: string, text: string): Promise<void> {
    this.put(key, text);
  }

  async delete(key: string): Promise<void> {
    this.items.delete(key);
  }

  /** Every key currently stored. Tests use it to check what was written and what was cleaned up. */
  keys(): string[] {
    return [...this.items.keys()].sort();
  }

  private put(key: string, text: string) {
    this.items.set(key, { text, etag: `v${++this.writes}` });
  }
}

// ---------------------------------------------------------------- local dev: files

const hashOf = (text: string) => createHash('sha256').update(text).digest('hex');

async function readOrNull(file: string): Promise<string | null> {
  try {
    return await readFile(file, 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw e;
  }
}

/**
 * One file per document under a folder (`.local-data/` in the repo). JSON documents are `<key>.json`,
 * text documents are `<key>.txt`. The etag is a hash of the file's content.
 * Conditional writes are safe inside one process, which is how the Node server runs.
 */
export class FileStore implements Store {
  private queues = new Map<string, Promise<unknown>>();

  constructor(private dir: string) {}

  async get<T>(key: string): Promise<{ value: T; etag: string } | null> {
    const text = await readOrNull(this.file(key, 'json'));
    return text === null ? null : { value: JSON.parse(text) as T, etag: hashOf(text) };
  }

  async set<T>(key: string, value: T, cond: WriteCondition = {}): Promise<boolean> {
    const file = this.file(key, 'json');
    const text = JSON.stringify(value, null, 2);
    // Check and write as one step, so two requests in this process cannot both pass the same check.
    return this.oneAtATime(key, async () => {
      if (cond.ifNew || cond.ifMatch !== undefined) {
        const current = await readOrNull(file);
        if (cond.ifNew && current !== null) return false;
        if (cond.ifMatch !== undefined && (current === null || hashOf(current) !== cond.ifMatch)) return false;
      }
      await this.write(file, text);
      return true;
    });
  }

  async getText(key: string): Promise<string | null> {
    return readOrNull(this.file(key, 'txt'));
  }

  async setText(key: string, text: string): Promise<void> {
    await this.write(this.file(key, 'txt'), text);
  }

  async delete(key: string): Promise<void> {
    await rm(this.file(key, 'json'), { force: true });
    await rm(this.file(key, 'txt'), { force: true });
  }

  private file(key: string, ext: 'json' | 'txt'): string {
    // Keys are built from ids the server made, but a key still must never climb out of the folder.
    if (!/^[A-Za-z0-9_-]+(\/[A-Za-z0-9_-]+)*$/.test(key)) throw new Error(`Unsafe storage key: ${key}`);
    return `${path.join(this.dir, ...key.split('/'))}.${ext}`;
  }

  /** Writes to a temporary file and renames it, so a reader never sees half a document. */
  private async write(file: string, text: string): Promise<void> {
    await mkdir(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`;
    await writeFile(tmp, text, 'utf8');
    await rename(tmp, file);
  }

  private oneAtATime<R>(key: string, work: () => Promise<R>): Promise<R> {
    const before = this.queues.get(key) ?? Promise.resolve();
    const run = before.then(work, work);
    const tail = run.catch(() => undefined);
    this.queues.set(key, tail);
    void tail.then(() => {
      if (this.queues.get(key) === tail) this.queues.delete(key);
    });
    return run;
  }
}

// ---------------------------------------------------------------- compare-and-swap

/** Thrown when a document kept changing under us for every attempt. */
export class StoreBusyError extends Error {
  constructor(key: string) {
    super(`Could not save ${key}: it kept changing.`);
    this.name = 'StoreBusyError';
  }
}

export const CAS_ATTEMPTS = 12;

// Waiting a short, random time before trying again keeps several writers from colliding in step with each
// other. Without it, ten simultaneous saves to one document left two of them refused; with it they all land.
const pause = (attempt: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, Math.random() * Math.min(200, 10 * 2 ** attempt)));

/**
 * Changes a JSON document safely when several requests may be changing it at once:
 * read it, run `mutate` on that fresh copy, and write only if nobody else wrote in between.
 * If somebody did, start over with what they wrote.
 *
 * `mutate` may therefore run more than once. It must only change the value it is given.
 * If it throws, nothing is written and the error passes through.
 */
export async function updateJSON<T, R>(
  store: Store,
  key: string,
  initial: () => T,
  mutate: (value: T) => R,
): Promise<{ value: T; result: R }> {
  for (let attempt = 0; attempt < CAS_ATTEMPTS; attempt++) {
    if (attempt > 0) await pause(attempt);
    const current = await store.get<T>(key);
    const value = current ? current.value : initial();
    const before = JSON.stringify(value);
    const result = mutate(value);
    // Nothing changed, so there is nothing to save and nothing to collide with.
    if (JSON.stringify(value) === before) return { value, result };
    const saved = await store.set(key, value, current ? { ifMatch: current.etag } : { ifNew: true });
    if (saved) return { value, result };
  }
  throw new StoreBusyError(key);
}
