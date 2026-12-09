// Builds the app for one environment from the process's settings (environment variables). Every way of
// running Holon uses it: the plain Node server (server/node.ts), the dev server (vite.config.ts) and the
// Netlify functions (netlify/functions/api.mts).
import { createApp, onOffSetting, type Environment } from './app';
import type { Store } from './store';
import { DEFAULT_APP_NAME } from '../shared/brand';

export type App = ReturnType<typeof createApp>;
export type Settings = Record<string, string | undefined>;

// Signs sessions on a developer's own machine only. Every other environment must set SESSION_SECRET.
const LOCAL_SESSION_SECRET = 'facet-local-development-only';

/** The app, or a sentence saying which setting is missing or wrong. */
export function buildApp(environment: Environment, store: Store, env: Settings): App | string {
  const sessionSecret = env.SESSION_SECRET || (environment === 'local' ? LOCAL_SESSION_SECRET : '');
  if (!sessionSecret) return 'SESSION_SECRET is missing.';
  const starterContent = onOffSetting(env.FACET_STARTER_CONTENT, true);
  if (starterContent === null) return 'FACET_STARTER_CONTENT must be "on" or "off".';

  return createApp({
    store,
    env: {
      sessionSecret,
      googleClientId: env.GOOGLE_CLIENT_ID || null,
      bootstrapSecret: env.FACET_BOOTSTRAP_SECRET || null,
      allowedDomains: (env.FACET_ALLOWED_DOMAINS || '').split(',').map((d) => d.trim().toLowerCase()).filter(Boolean),
      workspaceName: env.FACET_WORKSPACE_NAME || 'Workspace',
      timezone: env.FACET_TIMEZONE || 'America/Chicago',
      appName: env.FACET_APP_NAME || DEFAULT_APP_NAME,
      starterContent,
      environment,
    },
  });
}

/** The answer to every API request while the settings are not usable: refuse rather than run half-configured. */
export function notSetUp(problem: string): Response {
  return Response.json(
    { error: { code: 'internal', message: `The server is not set up yet: ${problem}` } },
    { status: 500, headers: { 'Cache-Control': 'no-store' } },
  );
}
