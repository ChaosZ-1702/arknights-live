import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, 'ui');
const outDir = path.resolve(__dirname, 'dist', 'ui');

export default defineConfig({
  root: rootDir,
  base: './',
  esbuild: {
    jsx: 'automatic',
    jsxImportSource: 'preact',
  },
  resolve: {
    alias: {
      '@shared': path.resolve(rootDir, 'shared'),
      '@engine': path.resolve(__dirname, 'src', 'engine'),
    },
  },
  build: {
    outDir,
    emptyOutDir: true,
    target: 'chrome130',
    sourcemap: false,
    minify: 'esbuild',
    cssCodeSplit: true,
    rollupOptions: {
      input: {
        overlay: path.resolve(rootDir, 'overlay', 'index.html'),
        rail: path.resolve(rootDir, 'rail', 'index.html'),
        studio: path.resolve(rootDir, 'studio', 'index.html'),
      },
    },
  },
});
