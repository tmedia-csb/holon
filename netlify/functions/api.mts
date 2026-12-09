// The Netlify adapter's entry for everything under /api. For each request it works out which environment the
// request belongs to, picks that environment's data, and hands the request to the app.
//
//   local       `netlify dev`, or a localhost address   files under .local-data/, dev sign-in on
//   production  the site's own address                   Blobs store "facet-prod"
//   preview     any other deployed address               Blobs store "facet-preview"
//
// A preview deploy can never reach production data: production is chosen only when the request's host is
// exactly the site's address (or one listed in FACET_PROD_HOSTS).
//
// A site that should start empty sets FACET_STARTER_CONTENT=off. Then nobody's first sign-in loads the
// example tasks, views, templates and properties. Left unset, the example content loads as before.
import path from 'node:path';
import type { Config, Context } from '@netlify/functions';
import { environmentFor, type Environment } from '../../server/app';
import { BlobStore } from '../../server/blobStore';
import { FileStore } from '../../server/store';
import { buildApp, notSetUp, type App } from '../../server/settings';

const apps = new Map<Environment, App>();

/**
 * The app for an environment, built once and kept while this function instance lives.
 * When the site's settings are not usable, the answer is a sentence saying what is wrong.
 */
function appFor(environment: Environment): App | string {
  const ready = apps.get(environment);
  if (ready) return ready;
  const env = process.env;
  // Local data goes to .local-data/ unless FACET_LOCAL_DATA names another folder, which lets a second,
  // empty copy run on the same machine.
  const store =
    environment === 'local'
      ? new FileStore(path.resolve(process.cwd(), env.FACET_LOCAL_DATA || '.local-data'))
      : new BlobStore(environment === 'production' ? 'facet-prod' : 'facet-preview');
  const app = buildApp(environment, store, env);
  if (typeof app !== 'string') apps.set(environment, app);
  return app;
}

export default async (req: Request, context: Context): Promise<Response> => {
  const environment = environmentFor(new URL(req.url).host, {
    netlifyDev: process.env.NETLIFY_DEV === 'true',
    siteUrl: context.site?.url,
    prodHosts: process.env.FACET_PROD_HOSTS,
  });
  const app = appFor(environment);
  // Without a secret, sessions could not be trusted. With a mistyped on/off setting, a workspace meant to
  // start empty could be filled with example content. Refuse everything rather than run half-configured.
  if (typeof app === 'string') return notSetUp(app);
  return app.fetch(req);
};

export const config: Config = { path: '/api/*' };
