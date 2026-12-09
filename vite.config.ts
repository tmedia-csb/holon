import { defineConfig, loadEnv, type Plugin } from 'vite';
import path from 'node:path';
import { getRequestListener } from '@hono/node-server';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { fileURLToPath } from 'node:url';

const r = (p: string) => fileURLToPath(new URL(p, import.meta.url));

// In development, the dev server also answers /api and /mcp, so one command runs the whole app.
// The data goes to .local-data/ (or the folder FACET_LOCAL_DATA names); settings come from .env.
// The server code is reloaded when it changes.
function holonServer(): Plugin {
  return {
    name: 'holon-server',
    apply: 'serve',
    configureServer(server) {
      const env = { ...loadEnv(server.config.mode, process.cwd(), ''), ...process.env };
      const dataDir = path.resolve(process.cwd(), env.FACET_LOCAL_DATA || '.local-data');
      let current: { mod: unknown; handle: (req: Request) => Promise<Response | null> } | null = null;
      const listener = getRequestListener(async (req) => {
        const mod = await server.ssrLoadModule('/server/standalone.ts');
        if (current?.mod !== mod) current = { mod, handle: mod.createHandler({ dataDir, local: true, env }) };
        return (await current.handle(req)) ?? new Response('Not found', { status: 404 });
      });
      server.middlewares.use((req, res, next) => {
        const p = (req.url ?? '').split('?')[0];
        if (p === '/mcp' || p === '/api' || p.startsWith('/api/')) return void listener(req, res);
        next();
      });
    },
  };
}

export default defineConfig({
  plugins: [react(), tailwindcss(), holonServer()],
  resolve: {
    alias: {
      '@shared': r('./shared'),
      '@': r('./src'),
    },
  },
  build: {
    outDir: 'dist',
    sourcemap: false,
    chunkSizeWarningLimit: 1200,
  },
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts'],
  },
} as any);
