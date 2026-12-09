import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// 开发服务器端口固定 5173；/api 代理到后端 Sidecar（http://127.0.0.1:18000）。
// 真实契约基址为 /api/v1，代理保留 /api 前缀。
export default defineConfig({
  plugins: [react()],
  server: {
    host: '127.0.0.1',
    port: 5173,
    proxy: {
      '/api': {
        target: 'http://127.0.0.1:18000',
        changeOrigin: true,
      },
    },
  },
});
