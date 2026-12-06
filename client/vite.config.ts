import path from 'node:path';
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

// In dev, Vite serves the UI on :5173 and forwards API + WebSocket calls to the Node server on :3000.
const api = 'http://localhost:3000';

export default defineConfig({
  plugins: [react(), tailwindcss()],
  resolve: { alias: { '@': path.resolve(__dirname, 'src') } },
  server: {
    proxy: {
      '/sessions': api,
      '/config': api,
      '/pos': api,
      '/health': api,
      '/ws': { target: api, ws: true },
    },
  },
  build: { outDir: 'dist', emptyOutDir: true },
});
