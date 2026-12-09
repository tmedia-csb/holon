// Short, URL-safe ids with a type prefix: t_ task, v_ view, p_ property, o_ option, tpl_ template,
// u_ user, ws_ workspace, ev_ event, tok_ token, s_ series.
import type { ID } from './types';

const ALPHABET = '23456789abcdefghjkmnpqrstuvwxyz'; // no 0/1/i/l/o, so ids read cleanly

export function randomString(length: number, alphabet = ALPHABET): string {
  const bytes = new Uint8Array(length * 2);
  globalThis.crypto.getRandomValues(bytes);
  let out = '';
  for (let i = 0; i < bytes.length && out.length < length; i++) {
    // rejection sampling keeps the distribution even
    const limit = 256 - (256 % alphabet.length);
    if (bytes[i] < limit) out += alphabet[bytes[i] % alphabet.length];
  }
  return out.length === length ? out : out + randomString(length - out.length, alphabet);
}

export type IdPrefix = 't' | 'v' | 'p' | 'o' | 'tpl' | 'u' | 'ws' | 'ev' | 'tok' | 's' | 'lnk';

export const newId = (prefix: IdPrefix): ID => `${prefix}_${randomString(12)}`;

const ID_RE = /^[a-z]{1,4}_[23456789abcdefghjkmnpqrstuvwxyz]{8,24}$/;
export const isId = (s: unknown, prefix?: IdPrefix): s is ID =>
  typeof s === 'string' && ID_RE.test(s) && (prefix === undefined || s.startsWith(`${prefix}_`));
