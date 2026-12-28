import path from 'node:path';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
export default defineConfig({ root: import.meta.dirname, base: '/zz/', plugins: [react()], build: { outDir: path.resolve(import.meta.dirname, '../dist/public/zz'), emptyOutDir: true, rollupOptions: { input: path.resolve(import.meta.dirname, 'zz.html') } } });
