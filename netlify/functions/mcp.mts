// The Netlify adapter's entry for /mcp: the app as a tool server for agents.
// It holds no data access of its own. Every tool calls the public API at /api/v1 with the caller's token,
// so the environment rules (production, preview, local) are exactly the API's.
import type { Config } from '@netlify/functions';
import { createMcpApp } from '../../server/mcp';
import { DEFAULT_APP_NAME } from '../../shared/brand';

const app = createMcpApp(process.env.FACET_APP_NAME || DEFAULT_APP_NAME);

export default (req: Request): Response | Promise<Response> => app.fetch(req);

export const config: Config = { path: '/mcp' };
