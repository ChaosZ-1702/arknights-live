import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');

await build({
  configFile: path.resolve(root, 'vite.config.mjs'),
  logLevel: process.argv.includes('--quiet') ? 'warn' : 'info',
});
