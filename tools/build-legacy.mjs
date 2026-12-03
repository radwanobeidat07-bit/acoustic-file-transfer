#!/usr/bin/env node
/**
 * Builds the frozen V1 and V2 apps from their git tags into public/legacy/<id>/ so the
 * current app can offer "revert to V1/V2" from its version dropdown. The output is
 * committed (Vercel clones shallowly, so tags may be unavailable at deploy time).
 *
 *   node tools/build-legacy.mjs          # rebuild all
 *   node tools/build-legacy.mjs v1       # rebuild one
 *
 * Each legacy build is patched so it can live next to the current app:
 *  - its service-worker cache prefix is renamed, so its activate step no longer deletes
 *    the current app's cache (and vice versa);
 *  - its settings use their own localStorage key, so newer settings (unknown profiles,
 *    engine fields) never reach the old code;
 *  - a small version picker is injected to switch back to the current app.
 */
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmdirSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const ROOT = resolve(import.meta.dirname, '..');
const LEGACY = [
  { id: 'v1', tag: 'v1.0.0', label: 'V1 (MFSK)' },
  { id: 'v2', tag: 'v2.0.0', label: 'V2 (OFDM)' },
];
const only = process.argv.slice(2);
const targets = only.length ? LEGACY.filter((l) => only.includes(l.id)) : LEGACY;
if (!targets.length) throw new Error(`unknown target(s): ${only.join(', ')}`);

const git = (...args) => execFileSync('git', args, { cwd: ROOT, stdio: ['ignore', 'pipe', 'inherit'] }).toString().trim();

function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, out);
    else out.push(p);
  }
  return out;
}

function picker(current) {
  const opts = [['../../', 'Latest version'], ...LEGACY.map((l) => [`../${l.id}/`, l.label])]
    .map(([href, text]) => `<option value="${href}"${text === current.label ? ' selected' : ''}>${text}</option>`)
    .join('');
  return (
    `<div style="position:fixed;top:8px;right:8px;z-index:9999;font:13px system-ui,sans-serif;background:#fff;color:#111;` +
    `border:1px solid #999;border-radius:6px;padding:4px 6px;box-shadow:0 1px 4px rgba(0,0,0,.2)">` +
    `<label>App version <select onchange="location.href=this.value">${opts}</select></label></div>`
  );
}

for (const l of targets) {
  const wt = mkdtempSync(join(tmpdir(), `afx-${l.id}-`));
  console.log(`\n== ${l.tag} -> public/legacy/${l.id} (worktree ${wt})`);
  git('worktree', 'add', '--detach', wt, l.tag);
  try {
    // Dependencies are identical across tags (same package-lock), so reuse ours.
    symlinkSync(join(ROOT, 'node_modules'), join(wt, 'node_modules'), 'junction');
    execFileSync(process.execPath, [join(ROOT, 'node_modules/vite/bin/vite.js'), 'build'], { cwd: wt, stdio: 'inherit' });

    const out = join(ROOT, 'public/legacy', l.id);
    rmSync(out, { recursive: true, force: true });
    cpSync(join(wt, 'dist'), out, { recursive: true, filter: (src) => !src.endsWith('.map') });

    for (const f of walk(out)) {
      if (f.endsWith('.js')) {
        let s = readFileSync(f, 'utf8');
        const before = s;
        s = s.replaceAll('afx-shell-', `afx-legacy-${l.id}-shell-`).replaceAll('afx.settings.v1', `afx.settings.legacy-${l.id}`);
        s = s.replace(/\n\/\/# sourceMappingURL=.*$/m, '');
        if (s !== before) writeFileSync(f, s);
      }
    }
    const indexPath = join(out, 'index.html');
    const html = readFileSync(indexPath, 'utf8');
    if (!html.includes('</body>')) throw new Error('index.html has no </body>');
    writeFileSync(indexPath, html.replace('</body>', `${picker(l)}</body>`));
    if (!existsSync(join(out, 'sw.js'))) console.warn('  (no sw.js in this build)');
    console.log(`  done: ${walk(out).length} files`);
  } finally {
    // Remove only the junction itself, never what it points to.
    const link = join(wt, 'node_modules');
    if (existsSync(link)) {
      try {
        unlinkSync(link);
      } catch {
        rmdirSync(link);
      }
    }
    if (!existsSync(join(ROOT, 'node_modules/vite'))) throw new Error('node_modules was damaged while cleaning up');
    git('worktree', 'remove', '--force', wt);
  }
}
