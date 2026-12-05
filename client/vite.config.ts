import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';

const clientDir = path.dirname(fileURLToPath(import.meta.url));
const pdfjsDistDir = path.resolve(clientDir, '../node_modules/pdfjs-dist');

function selfHostedPdfjsAssetsPlugin(): Plugin {
  const mountMap: Array<{ prefix: string; dir: string }> = [
    { prefix: '/pdfjs/cmaps/', dir: path.join(pdfjsDistDir, 'cmaps') },
    { prefix: '/pdfjs/standard_fonts/', dir: path.join(pdfjsDistDir, 'standard_fonts') },
  ];

  return {
    name: 'pdfly-self-hosted-pdfjs-assets',
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const reqUrl = (req.url ?? '').split('?')[0];
        for (const { prefix, dir } of mountMap) {
          if (reqUrl.startsWith(prefix)) {
            const fileName = path.basename(reqUrl.slice(prefix.length));
            const fullPath = path.join(dir, fileName);
            if (fileName && fs.existsSync(fullPath) && fs.statSync(fullPath).isFile()) {
              res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
              res.setHeader('Content-Type', 'application/octet-stream');
              fs.createReadStream(fullPath).pipe(res);
              return;
            }
          }
        }
        next();
      });
    },
  };
}

export default defineConfig({
  plugins: [react(), selfHostedPdfjsAssetsPlugin()],
  server: {
    port: 5173,
    proxy: {
      '/api': {
        target: 'http://localhost:3001',
        changeOrigin: true,
      },
    },
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
  },
});
