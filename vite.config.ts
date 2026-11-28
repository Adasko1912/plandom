import adapter from '@sveltejs/adapter-static';
import { sveltekit } from '@sveltejs/kit/vite';
import tailwindcss from '@tailwindcss/vite';
import { defineConfig } from 'vite';
import { renderLabAsset } from './tooling/render-lab-asset.ts';
import { catalogAssets } from './tooling/catalog-assets.mjs';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const base = (process.env.BASE_PATH ?? '') as '' | `/${string}`;
if (base !== '' && (!/^\/[A-Za-z0-9._~-]+(?:\/[A-Za-z0-9._~-]+)*$/.test(base) || base.split('/').some(part => part === '.' || part === '..'))) {
  throw new Error('BASE_PATH must be empty or a path like /plandom (leading slash, no trailing slash).');
}

let production = true;

export default defineConfig(({ isPreview }) => isPreview ? {
  // Preview the Pages artifact alone, without SvelteKit's server build.
  base,
  build: { outDir: 'build' },
  appType: 'mpa',
  plugins: [{
    name: 'static-pages-preview',
    configurePreviewServer(server) {
      server.middlewares.use((req, res, next) => {
        if (req.url?.startsWith(`${base}/_app/immutable/`)) res.setHeader('Cache-Control', 'public,max-age=31536000,immutable');
        next();
      });
      return () => server.middlewares.use((req, res, next) => {
        // Vite has resolved extensionless routes, but serves their HTML after this hook.
        const pathname = new URL(req.url!, 'http://localhost').pathname;
        if (pathname.endsWith('.html') && existsSync(resolve('build', `.${decodeURIComponent(pathname)}`))) return next();
        res.writeHead(404, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(readFileSync('build/404.html'));
      });
    },
  }],
} : {
	plugins: [
    {
      // `svelte-kit sync` also resolves this config as a build, so check only when a build really starts.
      name: 'require-production-build',
      apply: 'build',
      configResolved(config) { production = config.isProduction; },
      buildStart() {
        if (!production) {
          throw new Error('Production builds require NODE_ENV=production. Use NPM_CONFIG_INCLUDE=dev to install build tools.');
        }
      },
    },
    renderLabAsset(), catalogAssets(), tailwindcss(),
    sveltekit({
      adapter: adapter({ pages: 'build', assets: 'build', fallback: '404.html', precompress: false, strict: true }),
      paths: { base, relative: false },
    }),
  ]
});
