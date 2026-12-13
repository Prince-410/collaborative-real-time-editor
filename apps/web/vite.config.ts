import react from '@vitejs/plugin-react';
import { defineConfig, loadEnv } from 'vite';

export default defineConfig(({ mode }) => {
  const env = { ...loadEnv(mode, '../..', ''), ...process.env };
  const target = `http://localhost:${env.VITE_SERVER_PORT ?? 4000}`;
  return {
    plugins: [react()],
    envDir: '../..',
    server: {
      port: Number(env.WEB_PORT ?? 5173),
      strictPort: true,
      // Same-origin API and WebSocket in development; `?server=host:port` bypasses this.
      proxy: {
        '/api': { target },
        '/healthz': { target },
        '/ws': { target, ws: true },
      },
    },
  };
});
