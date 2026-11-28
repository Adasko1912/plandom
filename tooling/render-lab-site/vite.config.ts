import { defineConfig } from 'vite';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import { fileURLToPath } from 'node:url';
export default defineConfig({
  root: fileURLToPath(new URL('.', import.meta.url)),
  plugins: [svelte({ configFile: false })],
  resolve: { alias: {
    '$app/env': fileURLToPath(new URL('./environment.ts', import.meta.url)),
    '$app/paths': fileURLToPath(new URL('./environment.ts', import.meta.url))
  } },
  build: { outDir: process.env.RENDER_LAB_OUTPUT || '/tmp/openplan3d-render-site', emptyOutDir: true }
});
