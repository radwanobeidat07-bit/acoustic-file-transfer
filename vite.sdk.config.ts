import { readFileSync } from 'node:fs';
import { defineConfig } from 'vite';

/** V15: bundles the offline SDK (src/sdk/offline.ts) as one ES module for Node and the CLI. */
const pkg = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8'));
export default defineConfig({
  define: {
    __APP_VERSION__: JSON.stringify(pkg.version),
    __BUILD_ID__: JSON.stringify('sdk'),
    __BUILD_DATE__: JSON.stringify(new Date().toISOString().slice(0, 10)),
  },
  build: {
    ssr: 'src/sdk/offline.ts',
    outDir: 'dist-sdk',
    target: 'node20',
    emptyOutDir: true,
    sourcemap: false,
    rollupOptions: { output: { entryFileNames: 'acoustic-offline.mjs' } },
  },
});
