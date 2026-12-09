// Proving who is calling: session cookies, Google ID tokens, API tokens and one-time sign-in links.
// Nothing here touches storage; app.ts decides what to look up and what to save.
import { createHash, timingSafeEqual } from 'node:crypto';
import { SignJWT, createRemoteJWKSet, jwtVerify } from 'jose';
import type { ID } from '../shared/types';
import { randomString } from '../shared/ids';

export const SESSION_COOKIE = 'facet_session';
export const SESSION_SECONDS = 30 * 24 * 60 * 60;
export const LINK_HOURS = 72;
export const TOKEN_PREFIX = 'fct_';
/** A token's last-used time is saved at most this often, so reading does not cause a write per request. */
export const LAST_USED_EVERY_MS = 10 * 60 * 1000;

// ---------------------------------------------------------------- secrets

/** SHA-256 as hex. Tokens and links are stored only in this form. */
export const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex');

/** Compares two secrets in constant time. Hashing first makes the lengths equal without revealing either. */
export function safeEqual(a: string, b: string): boolean {
  return timingSafeEqual(createHash('sha256').update(a).digest(), createHash('sha256').update(b).digest());
}

/** The token after "Bearer " in an Authorization header, or null. */
export function bearerOf(header: string | undefined | null): string | null {
  const match = /^Bearer\s+(\S+)\s*$/i.exec(header ?? '');
  return match ? match[1] : null;
}

/** A new API token. The caller shows `token` once and stores only `hash` and `prefix`. */
export function newApiToken(): { token: string; hash: string; prefix: string } {
  const token = TOKEN_PREFIX + randomString(40);
  return { token, hash: sha256(token), prefix: token.slice(0, TOKEN_PREFIX.length + 4) };
}

/** A new one-time sign-in link token. Only `hash` is stored. */
export function newLinkToken(): { token: string; hash: string } {
  const token = randomString(40);
  return { token, hash: sha256(token) };
}

// ---------------------------------------------------------------- sessions

// The secret may be any length; hashing it gives HS256 the 32-byte key it wants.
const sessionKey = (secret: string) => createHash('sha256').update(secret).digest();

// A session names the environment it was made for, so one from a preview deploy is no use in production
// even if both were given the same secret.
const audienceFor = (environment: string) => `facet-${environment}`;

export async function signSession(userId: ID, secret: string, environment: string, now: Date): Promise<string> {
  const issued = Math.floor(now.getTime() / 1000);
  return new SignJWT({})
    .setProtectedHeader({ alg: 'HS256' })
    .setSubject(userId)
    .setAudience(audienceFor(environment))
    .setIssuedAt(issued)
    .setExpirationTime(issued + SESSION_SECONDS)
    .sign(sessionKey(secret));
}

/** The user id a session cookie stands for, or null when it is missing, forged, expired or from elsewhere. */
export async function readSession(jwt: string | undefined, secret: string, environment: string, now: Date): Promise<ID | null> {
  if (!jwt) return null;
  try {
    const { payload } = await jwtVerify(jwt, sessionKey(secret), {
      algorithms: ['HS256'],
      audience: audienceFor(environment),
      currentDate: now,
    });
    return typeof payload.sub === 'string' && payload.sub ? payload.sub : null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------- Google

export interface GoogleProfile {
  email: string;
  name: string;
  picture: string | null;
  /** The Google Workspace domain, when the account belongs to one. */
  hd: string | null;
  email_verified: boolean;
}

// Fetched on first use and cached by jose; creating it makes no request.
const googleKeys = createRemoteJWKSet(new URL('https://www.googleapis.com/oauth2/v3/certs'));

/** Checks a Google ID token's signature, issuer, audience and expiry. Throws when any of them is wrong. */
export async function verifyGoogleCredential(credential: string, clientId: string): Promise<GoogleProfile> {
  const { payload } = await jwtVerify(credential, googleKeys, {
    issuer: ['https://accounts.google.com', 'accounts.google.com'],
    audience: clientId,
  });
  return {
    email: typeof payload.email === 'string' ? payload.email : '',
    name: typeof payload.name === 'string' ? payload.name : '',
    picture: typeof payload.picture === 'string' ? payload.picture : null,
    hd: typeof payload.hd === 'string' ? payload.hd : null,
    email_verified: payload.email_verified === true,
  };
}

// ---------------------------------------------------------------- email addresses

/** A trimmed, lower-case address, or null when the text is not one. */
export function cleanEmail(input: unknown): string | null {
  if (typeof input !== 'string') return null;
  const email = input.trim().toLowerCase();
  return email.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ? email : null;
}

export const domainOf = (email: string): string => email.slice(email.lastIndexOf('@') + 1).toLowerCase();

/** "example.test", "@Example.test " -> "example.test". Null when it is not a domain. */
export function cleanDomain(input: unknown): string | null {
  if (typeof input !== 'string') return null;
  const domain = input.trim().toLowerCase().replace(/^@/, '');
  return /^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(domain) ? domain : null;
}
