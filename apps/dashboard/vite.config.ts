import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

// In dev the dashboard calls /api on its own origin and Vite forwards it to admin-api, so no CORS
// is needed locally. In production set VITE_ADMIN_API_URL to admin-api's public URL (and add the
// dashboard's URL to admin-api's DASHBOARD_ORIGIN).
export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    proxy: { '/api': { target: process.env.ADMIN_API_PROXY_TARGET ?? 'http://localhost:4100', changeOrigin: true } },
  },
});
