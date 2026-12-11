import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

function quietProxy(target, ws = false) {
  return {
    target,
    changeOrigin: true,
    ws,
    configure: (proxy) => {
      proxy.on('error', (err, _req, res) => {
        if (err.code === 'ECONNREFUSED' && res && !res.headersSent && res.writeHead) {
          res.writeHead(503, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Collector starting up...' }));
        }
      });
    },
  };
}

export default defineConfig({
  plugins: [react(), tailwindcss()],
  server: {
    port: 5173,
    proxy: {
      '/api': quietProxy('http://localhost:4100'),
      '/v1': quietProxy('http://localhost:4100'),
      '/socket.io': quietProxy('http://localhost:4100', true),
    },
  },
});
