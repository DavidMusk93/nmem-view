import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// Build-time deployment path (e.g. "/nmem-view/"). Reverse-proxy sub-path
// deployments must build the SPA with the same prefix the server is told to
// strip, so that asset and API URLs resolve under the prefix.
const basePath = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process
  ?.env?.NMEM_VIEW_BASE_PATH?.trim();

const buildId =
  (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env
    ?.NMEM_VIEW_BUILD_VERSION || Date.now().toString(36);

export default defineConfig({
  define: {
    __BUILD_ID__: JSON.stringify(buildId),
  },
  base: basePath ? `${basePath.replace(/^\//, '/').replace(/\/$/, '')}/` : '/',
  plugins: [react()],
  server: {
    port: 5173,
    proxy: {
      '/api': {
        target: 'http://127.0.0.1:8787',
        changeOrigin: true,
      },
    },
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
  },
});
