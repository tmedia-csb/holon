// The front door, set as a title card. It has two entrances of the same size: people sign in, agents connect.
// People come in with Google, with a one-time link, or (on a developer's own machine only) by typing an address.
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Check, Copy } from 'lucide-react';
import { DEFAULT_APP_NAME, NAME_NOTE, POSITION_LINE } from '@shared/brand';
import { api } from '@/lib/api';
import { load, useAppState } from '@/lib/store';
import { navigate, useRoute } from '@/lib/router';
import { useTheme } from '@/lib/theme';

declare global {
  interface Window {
    google?: any;
  }
}

let gsiLoading: Promise<void> | null = null;
function loadGsi(): Promise<void> {
  if (window.google?.accounts?.id) return Promise.resolve();
  if (!gsiLoading) {
    gsiLoading = new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = 'https://accounts.google.com/gsi/client';
      s.async = true;
      s.onload = () => resolve();
      s.onerror = () => {
        gsiLoading = null;
        reject(new Error('Could not load Google sign-in.'));
      };
      document.head.appendChild(s);
    });
  }
  return gsiLoading;
}

/** The address an agent connects to, with a button that copies it. */
function CopyLine({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      onClick={() => {
        void navigator.clipboard?.writeText(text);
        setCopied(true);
        window.setTimeout(() => setCopied(false), 1500);
      }}
      className="flex h-[52px] w-full items-center gap-3 rounded-full border border-line-2 px-5 text-left font-mono text-[13px] text-ink transition-colors hover:border-ink-3"
      aria-label="Copy the address agents connect to"
    >
      <span className="text-accent-text">→</span>
      <span className="min-w-0 flex-1 truncate">{text}</span>
      <span className="flex shrink-0 items-center gap-1.5 text-[10px] font-medium tracking-[0.24em] uppercase text-ink-3">
        {copied ? <Check className="size-3" /> : <Copy className="size-3" />}
        {copied ? 'Copied' : 'Copy'}
      </span>
    </button>
  );
}

/** One of the two entrances. Both are the same size and are set the same way. */
function Door({ who, title, lead, children }: { who: string; title: string; lead: ReactNode; children: ReactNode }) {
  return (
    <section className="flex flex-col items-center text-center sm:px-11">
      <div className="text-[10px] font-medium tracking-[0.4em] text-ink-3 uppercase">{who}</div>
      <h2 className="wordmark mt-3.5 text-[19px] leading-none">{title}</h2>
      <div className="mt-6 w-full">{children}</div>
      <p className="mt-3.5 max-w-[340px] text-[12.5px] leading-relaxed text-ink-3">{lead}</p>
    </section>
  );
}

function Frame({ title, lead, children, note }: { title: string; lead: ReactNode; children?: ReactNode; note?: ReactNode }) {
  const config = useAppState().config;
  const appName = config?.app_name ?? DEFAULT_APP_NAME;
  const origin = window.location.origin;
  return (
    <div className="titlecard flex min-h-full flex-col bg-paper text-ink">
      <div className="flex h-[60px] shrink-0 items-center px-6 sm:h-[84px] sm:px-14">
        {note && (
          <span className="flex items-center gap-2.5 text-[10px] font-medium tracking-[0.24em] uppercase text-ink-3">
            <span className="size-[7px] rounded-full bg-accent" />
            {note}
          </span>
        )}
      </div>

      {/* The card: a wide band, lit from below, with the name in the middle and both kinds of user billed above it. */}
      <div
        className="relative flex min-h-[300px] flex-1 flex-col items-center justify-center overflow-hidden px-6 py-12 text-center sm:py-16"
        style={{ background: 'radial-gradient(76% 46% at 50% 118%, var(--glow), transparent 62%), linear-gradient(180deg, var(--surface), var(--paper) 55%, var(--surface))' }}
      >
        <div aria-hidden="true" className="pointer-events-none absolute inset-x-0 top-0 h-px bg-line" />
        <div aria-hidden="true" className="pointer-events-none absolute inset-x-0 bottom-0 h-px opacity-60" style={{ background: 'linear-gradient(90deg, transparent, var(--accent), transparent)' }} />
        <div className="w-full animate-rise">
          <div className="flex items-center justify-center gap-7 text-[11px] font-medium tracking-[0.42em] text-ink-2 sm:gap-10 sm:text-[12.5px]">
            <span className="-mr-[0.42em]">PEOPLE</span>
            <span className="h-3.5 w-px bg-line-2" />
            <span className="-mr-[0.42em]">AGENTS</span>
          </div>
          <h1 className="wordmark mt-8 -mr-[0.08em] text-[clamp(38px,10.4vw,148px)] leading-none tracking-[0.08em] sm:mt-10">{appName}</h1>
          <p className="mx-auto mt-8 max-w-[300px] text-[10px] leading-[1.9] font-medium tracking-[0.3em] text-balance text-ink-2 uppercase sm:mt-10 sm:max-w-none sm:text-[13px] sm:tracking-[0.44em]">{POSITION_LINE.replace(/\.$/, '')}</p>
        </div>
      </div>

      <div className="shrink-0 px-6 pt-10 pb-10 sm:px-14 sm:pt-12">
        <div className="mx-auto grid max-w-[880px] gap-y-11 sm:grid-cols-[1fr_1px_1fr]">
          <Door who="For people" title={title} lead={lead}>{children}</Door>
          <span className="hidden bg-line-2 sm:block" />
          <Door
            who="For agents"
            title="Connect"
            lead={<>With a token from Settings. The guide is at <a className="underline decoration-line-2 underline-offset-2 hover:text-ink" href="/api/v1/guide" target="_blank" rel="noreferrer">/api/v1/guide</a>.</>}
          >
            <CopyLine text={`${origin}/mcp`} />
          </Door>
        </div>
        {appName === DEFAULT_APP_NAME && (
          <p className="mx-auto mt-12 max-w-[880px] text-center text-[9.5px] leading-relaxed font-medium tracking-[0.3em] text-ink-3 uppercase">{NAME_NOTE.text}</p>
        )}
      </div>
    </div>
  );
}

export function Login() {
  const { config } = useAppState();
  const { dark } = useTheme();
  const slot = useRef<HTMLDivElement>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const clientId = config?.google_client_id ?? null;

  useEffect(() => {
    if (!clientId || !slot.current) return;
    let cancelled = false;
    loadGsi()
      .then(() => {
        if (cancelled || !slot.current) return;
        window.google.accounts.id.initialize({
          client_id: clientId,
          ux_mode: 'popup',
          auto_select: false,
          callback: async (resp: { credential?: string }) => {
            if (!resp.credential) return;
            setBusy(true);
            setError(null);
            try {
              await api.signInGoogle(resp.credential);
              await load();
            } catch (e) {
              setError((e as Error).message);
            } finally {
              setBusy(false);
            }
          },
        });
        slot.current.innerHTML = '';
        window.google.accounts.id.renderButton(slot.current, {
          type: 'standard', theme: dark ? 'filled_black' : 'outline', size: 'large', shape: 'pill', text: 'continue_with', logo_alignment: 'left',
          width: Math.max(200, Math.min(340, Math.floor(slot.current.clientWidth))),
        });
      })
      .catch((e) => !cancelled && setError((e as Error).message));
    return () => {
      cancelled = true;
    };
  }, [clientId, dark]);

  return (
    <Frame
      title="Sign in"
      lead={clientId ? 'With your work Google account.' : 'Google sign-in is not switched on yet. If you were given a sign-in link, open it to get in.'}
      note={config?.environment && config.environment !== 'production' ? `${config.environment} environment` : undefined}
    >
      {clientId && <div ref={slot} className="gsi-slot" />}
      {busy && <p className="mt-3 text-[12.5px] text-ink-2">Signing you in…</p>}
      {error && <p role="alert" className="mt-3 rounded-[6px] bg-accent-soft px-3 py-2 text-[12.5px] text-danger">{error}</p>}
      {config?.dev_login && <DevLogin />}
    </Frame>
  );
}

function DevLogin() {
  const [email, setEmail] = useState('');
  const [name, setName] = useState('');
  const [error, setError] = useState<string | null>(null);
  return (
    <form
      className="text-left"
      onSubmit={async (e) => {
        e.preventDefault();
        setError(null);
        try {
          await api.signInDev(email.trim(), name.trim());
          await load();
        } catch (err) {
          setError((err as Error).message);
        }
      }}
    >
      <div className="mb-2 text-center text-[9.5px] font-medium tracking-[0.3em] text-ink-3 uppercase">Local development</div>
      <div className="flex flex-col gap-2">
        <input className="field h-10 rounded-full px-4" placeholder="you@your-domain" value={email} onChange={(e) => setEmail(e.target.value)} type="email" required aria-label="Email" />
        <input className="field h-10 rounded-full px-4" placeholder="Your name" value={name} onChange={(e) => setName(e.target.value)} aria-label="Name" />
        <button className="btn btn-primary btn-lg rounded-full font-semibold">Sign in locally</button>
      </div>
      {error && <p role="alert" className="mt-2 text-center text-[12.5px] text-danger">{error}</p>}
    </form>
  );
}

/** Where a one-time sign-in link lands. */
export function Welcome() {
  const route = useRoute();
  const token = route.query.get('token') ?? '';
  const [email, setEmail] = useState('');
  const [name, setName] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  return (
    <Frame
      title={token ? 'Finish setting up' : 'Sign in'}
      lead={token ? 'Enter the work email you will sign in with from now on. Google sign-in will recognise the same address.' : 'This sign-in link is missing its code. Ask for a new one.'}
      note={token ? 'This link works once' : undefined}
    >
      {token && (
        <form
          className="flex flex-col gap-2 text-left"
          onSubmit={async (e) => {
            e.preventDefault();
            setBusy(true);
            setError(null);
            try {
              await api.signInLink(token, email.trim(), name.trim());
              navigate('/', { replace: true });
              await load();
            } catch (err) {
              setError((err as Error).message);
            } finally {
              setBusy(false);
            }
          }}
        >
          <input className="field h-10 rounded-full px-4" type="email" required autoFocus value={email} onChange={(e) => setEmail(e.target.value)} placeholder="Work email" aria-label="Work email" />
          <input className="field h-10 rounded-full px-4" required value={name} onChange={(e) => setName(e.target.value)} placeholder="Your name, first and last" aria-label="Your name" />
          <button className="btn btn-primary btn-lg rounded-full font-semibold" disabled={busy}>{busy ? 'Signing in…' : 'Continue'}</button>
          {error && <p role="alert" className="rounded-[6px] bg-accent-soft px-3 py-2 text-center text-[12.5px] text-danger">{error}</p>}
        </form>
      )}
    </Frame>
  );
}
