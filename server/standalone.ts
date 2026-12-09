// Holon's API and tool server as one request handler with its data in a folder of files. The plain Node
// server (server/node.ts) and the dev server (vite.config.ts) both use it.
//
//   /api/*   the API
//   /mcp     the tool server for agents
//
// Anything else is not handled here (the answer is null), so the caller can serve the app's pages.
import { FileStore } from './store';
import { createMcpApp } from './mcp';
import { buildApp, notSetUp, type Settings } from './settings';
import { DEFAULT_APP_NAME } from '../shared/brand';

export function createHandler(opts: { dataDir: string; local: boolean; env: Settings }) {
  const built = buildApp(opts.local ? 'local' : 'production', new FileStore(opts.dataDir), opts.env);
  const mcp = createMcpApp(opts.env.FACET_APP_NAME || DEFAULT_APP_NAME);

  return async (req: Request): Promise<Response | null> => {
    const { pathname } = new URL(req.url);
    if (pathname === '/mcp') return mcp.fetch(req);
    if (pathname === '/api' || pathname.startsWith('/api/')) return typeof built === 'string' ? notSetUp(built) : built.fetch(req);
    return null;
  };
}
