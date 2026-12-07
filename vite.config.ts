import { execSync } from 'node:child_process';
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
      // V9.2: identity of this build, fetched uncached by running pages to detect a newer deployment.
      writeFileSync(join(outDir, 'version.json'), JSON.stringify({ version: pkg.version, build: buildId(), date: new Date().toISOString().slice(0, 10) }) + '\n');
      const files: string[] = [];
      const walk = (dir: string) => {
        for (const name of readdirSync(dir)) {
          const p = join(dir, name);
          if (statSync(p).isDirectory()) walk(p);
          else files.push(relative(outDir, p).split(sep).join('/'));
        }
      };
      walk(outDir);
      // legacy/ holds the frozen V1/V2 apps, which cache themselves with their own service workers.
      const assets = files.filter((f) => f !== 'sw.js' && f !== 'version.json' && !f.endsWith('.map') && !f.startsWith('legacy/'));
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

const pkg = JSON.parse(readFileSync('package.json', 'utf8')) as { version: string };

/** Short commit id: Vercel provides it as an env var; locally ask git; otherwise "dev". */
function buildId(): string {
  const env = process.env.VERCEL_GIT_COMMIT_SHA;
  if (env) return env.slice(0, 7);
  try {
    const head = execSync('git rev-parse --short HEAD', { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();
    // A build from uncommitted changes must not carry the identifier of the commit below it.
    const dirty = execSync('git status --porcelain --untracked-files=no', { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim().length > 0;
    return dirty ? `${head}-dirty` : head;
  } catch {
    return 'dev';
  }
}

export default defineConfig(({ mode }) => ({
  base: './',
  define: {
    __APP_VERSION__: JSON.stringify(pkg.version),
    __BUILD_ID__: JSON.stringify(buildId()),
    __BUILD_DATE__: JSON.stringify(new Date().toISOString().slice(0, 10)),
  },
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
