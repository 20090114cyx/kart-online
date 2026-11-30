import { defineConfig } from 'vite';

export default defineConfig({
  server: {
    // 允许临时内网穿透域名访问（cloudflared / pinggy / localtunnel）
    allowedHosts: ['.trycloudflare.com', '.pinggy.link', '.loca.lt', '.ngrok-free.app', '.bore.pub'],
    proxy: {
      '/ws': { target: 'ws://127.0.0.1:8787', ws: true },
      // 开发模式也把内网地址接口代理过去，大厅里的「同一 WiFi」提示才能显示
      '/lan.json': { target: 'http://127.0.0.1:8787' },
    },
  },
});
