// The production Store: Netlify Blobs, read with strong consistency so a write is visible to the very next read.
import { getStore } from '@netlify/blobs';
import type { Store, WriteCondition } from './store';

export class BlobStore implements Store {
  /** `name` is the site-wide blob store: 'facet-prod' or 'facet-preview'. */
  constructor(private name: string) {}

  // Looked up on each call rather than once: Netlify hands the function its Blobs credentials per request.
  private blobs() {
    return getStore({ name: this.name, consistency: 'strong' });
  }

  async get<T>(key: string): Promise<{ value: T; etag: string } | null> {
    const found = await this.blobs().getWithMetadata(key, { type: 'json' });
    if (!found) return null;
    // Without an etag a later write could not be made conditional, and would silently overwrite someone else's.
    if (!found.etag) throw new Error(`Blob ${key} came back without an etag.`);
    return { value: found.data as T, etag: found.etag };
  }

  async set<T>(key: string, value: T, cond: WriteCondition = {}): Promise<boolean> {
    // The Blobs client treats an empty etag as "no condition", which would turn a guarded write into a blind one.
    if (cond.ifMatch === '') throw new Error(`Refusing to write ${key} with an empty etag.`);
    // It also refuses an options object that names both conditions, so build exactly one.
    const options = cond.ifNew ? { onlyIfNew: true as const } : cond.ifMatch !== undefined ? { onlyIfMatch: cond.ifMatch } : {};
    const result = await this.blobs().setJSON(key, value, options);
    return result.modified;
  }

  async getText(key: string): Promise<string | null> {
    // Typed as string, but the client returns null for a key that does not exist.
    return (await this.blobs().get(key, { type: 'text' })) as string | null;
  }

  async setText(key: string, text: string): Promise<void> {
    await this.blobs().set(key, text);
  }

  async delete(key: string): Promise<void> {
    await this.blobs().delete(key);
  }
}
