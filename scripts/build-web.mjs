#!/usr/bin/env node
// Bundle the dashboard into docs/ (the folder GitHub Pages serves).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const web = path.join(root, 'web');
const docs = path.join(root, 'docs');

fs.mkdirSync(docs, { recursive: true });

await build({
  entryPoints: [path.join(web, 'src', 'main.js')],
  outfile: path.join(docs, 'app.bundle.js'),
  bundle: true,
  minify: true,
  format: 'iife',
  platform: 'browser',
  target: ['es2020'],
  define: {
    global: 'globalThis',
    'process.env.NODE_ENV': '"production"',
  },
  logLevel: 'info',
});

for (const file of ['index.html', 'styles.css', 'config.js']) {
  fs.copyFileSync(path.join(web, file), path.join(docs, file));
}

const size = fs.statSync(path.join(docs, 'app.bundle.js')).size;
console.log(`docs/ ready — app.bundle.js ${(size / 1024).toFixed(0)} KB`);
