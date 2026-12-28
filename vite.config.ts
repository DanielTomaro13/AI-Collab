import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import fs from 'node:fs';
import path from 'node:path';

const PDFJS = path.resolve(import.meta.dirname, 'node_modules/pdfjs-dist');

/**
 * Puts the files next to the app that the PDF library asks for by name: tables for Asian letters,
 * and readers for two formats of scanned pages. They are loaded only for a PDF that needs them.
 */
function pdfFiles(): Plugin {
  const { version } = JSON.parse(fs.readFileSync(path.join(PDFJS, 'package.json'), 'utf8')) as { version: string };
  const base = `assets/pdfjs-${version}`;
  const wanted = { cmaps: /\.bcmap$|^LICENSE/, wasm: /_nowasm_fallback\.js$|^LICENSE_(?:PDFJS_)?(?:JBIG2|OPENJPEG)$/ };
  const files = Object.entries(wanted).flatMap(([folder, names]) =>
    fs.readdirSync(path.join(PDFJS, folder)).filter((name) => names.test(name)).map((name) => `${folder}/${name}`),
  );
  return {
    name: 'pdf-files',
    writeBundle({ dir }) {
      for (const file of files) fs.cpSync(path.join(PDFJS, file), path.join(dir!, base, file));
    },
    configureServer(server) {
      server.middlewares.use(`/${base}`, (req, res, next) => {
        const file = files.find((name) => req.url === `/${name}`);
        if (!file) return next();
        res.setHeader('Content-Type', file.endsWith('.js') ? 'text/javascript' : 'application/octet-stream');
        res.end(fs.readFileSync(path.join(PDFJS, file)));
      });
    },
  };
}

export default defineConfig({
  root: path.resolve(import.meta.dirname, 'src/web'),
  publicDir: path.resolve(import.meta.dirname, 'src/web/public'),
  plugins: [react(), pdfFiles()],
  build: {
    outDir: path.resolve(import.meta.dirname, 'dist/public'),
    emptyOutDir: true,
    sourcemap: false,
  },
  server: {
    host: '127.0.0.1',
    port: 5173,
    proxy: {
      '/api': {
        target: `http://127.0.0.1:${process.env.PORT || 8787}`,
        changeOrigin: false,
        ws: false,
        configure: (proxy) => {
          // Ensure SSE responses are never buffered in dev proxy
          proxy.on('proxyRes', (proxyRes) => {
            if (proxyRes.headers['content-type']?.includes('text/event-stream')) {
              proxyRes.headers['x-accel-buffering'] = 'no';
            }
          });
        },
      },
    },
  },
});
