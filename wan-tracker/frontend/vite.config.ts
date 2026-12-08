import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

// `npm run dev` proxies the API to a router running the backend: WT_ROUTER=http://<router>:8088 npm run dev
export default defineConfig({
  base: '/static/',
  plugins: [react(), tailwindcss()],
  build: {
    outDir: '../../wan-tracker-native/go/static', // embedded into the Go binary
    emptyOutDir: true,
    sourcemap: false,
  },
  server: {
    proxy: {
      '/api': process.env.WT_ROUTER || 'http://192.168.1.1:8088',
    },
  },
});
