import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import react from '@vitejs/plugin-react';
import basicSsl from '@vitejs/plugin-basic-ssl';
import { defineConfig, type Plugin } from 'vite';

/**
 * Generates dist/sw.js after the build: a minimal offline app-shell service worker
 * that precaches exactly the files the build produced (hashed asset names), so both
 * devices can run the app with networking disabled after one online load.
 */
function offlineShell(): Plugin {
  let outDir = 'dist';
  return {
    name: 'afx-offline-shell',
    apply: 'build',
    configResolved(c) {
      outDir = c.build.outDir;
    },
    closeBundle() {
      const files: string[] = [];
      const walk = (dir: string) => {
        for (const name of readdirSync(dir)) {
          const p = join(dir, name);
          if (statSync(p).isDirectory()) walk(p);
          else files.push(relative(outDir, p).split(sep).join('/'));
        }
      };
      walk(outDir);
      const assets = files.filter((f) => f !== 'sw.js' && !f.endsWith('.map'));
      const hash = createHash('sha256');
      for (const f of assets.sort()) hash.update(f).update(readFileSync(join(outDir, f)));
      const version = hash.digest('hex').slice(0, 12);
      const sw = readFileSync('src/sw-template.js', 'utf8')
        .replace('__CACHE_VERSION__', version)
        .replace('__ASSETS__', JSON.stringify(['./', ...assets]));
      writeFileSync(join(outDir, 'sw.js'), sw);
    },
  };
}

export default defineConfig(({ mode }) => ({
  base: './',
  plugins: [react(), offlineShell(), ...(mode === 'lan' ? [basicSsl()] : [])],
  worker: { format: 'es' },
  build: { target: 'es2022', sourcemap: true },
  server: { host: mode === 'lan' },
  test: {
    include: ['tests/**/*.test.ts'],
    environment: 'node',
    testTimeout: 60000,
  },
}));
