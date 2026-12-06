/**
 * V9.2 application update state (service worker + deployed build identity).
 *
 * - The service worker installs a new version in the background and waits (src/sw-template.js).
 * - The page compares its own build id with dist/version.json (fetched uncached) when it loads,
 *   when it becomes visible again and every 30 minutes, so a newer deployment is noticed even
 *   before its service worker has installed.
 * - "Reload to update" activates the waiting worker (if any) and reloads. The app never reloads
 *   by itself, and the button is disabled while a transfer is active.
 * Nothing here touches stored data (settings, messages, trusted devices, keys): only the cached
 * application files change.
 */
import { BUILD_ID } from './version';

export interface UpdateState {
  /** A newer build is deployed or installed and waiting. */
  available: boolean;
  /** Version and build of the newer build, when known. */
  version: string | null;
  build: string | null;
  /** The new service worker has finished installing (the update also works offline). */
  installed: boolean;
  /** Last check outcome, for Settings → About. */
  lastCheck: string | null;
  /** Whether a service worker controls this page. */
  controlled: boolean;
}

let state: UpdateState = { available: false, version: null, build: null, installed: false, lastCheck: null, controlled: false };
const listeners = new Set<(s: UpdateState) => void>();
let registration: ServiceWorkerRegistration | null = null;

function set(p: Partial<UpdateState>): void {
  state = { ...state, ...p };
  for (const l of listeners) l(state);
}

export function updateState(): UpdateState {
  return state;
}

export function onUpdateState(fn: (s: UpdateState) => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

/** Compare the running build with the deployed one (network, never cached). */
export async function checkDeployedBuild(fetchFn: typeof fetch = fetch, running = BUILD_ID): Promise<void> {
  try {
    const r = await fetchFn(`./version.json?t=${Date.now()}`, { cache: 'no-store' });
    if (!r.ok) { set({ lastCheck: `version check: HTTP ${r.status}` }); return; }
    const v = (await r.json()) as { version?: string; build?: string };
    const newer = typeof v.build === 'string' && v.build !== running && v.build !== 'dev' && running !== 'dev';
    set({ lastCheck: `checked ${new Date().toLocaleTimeString()}: deployed ${v.version ?? '?'} (build ${v.build ?? '?'})`, ...(newer ? { available: true, version: v.version ?? null, build: v.build ?? null } : {}) });
  } catch {
    set({ lastCheck: 'version check: offline or unreachable' });
  }
}

function watchInstalling(w: ServiceWorker | null): void {
  if (!w) return;
  const done = () => { if (w.state === 'installed' && navigator.serviceWorker.controller) set({ available: true, installed: true }); };
  w.addEventListener('statechange', done);
  done();
}

export function registerServiceWorker(): void {
  if (!('serviceWorker' in navigator) || !window.isSecureContext) return;
  set({ controlled: !!navigator.serviceWorker.controller });
  navigator.serviceWorker
    .register('./sw.js')
    .then((reg) => {
      if (!reg) return; // some embedded browsers resolve without a registration
      registration = reg;
      if (reg.waiting && navigator.serviceWorker.controller) set({ available: true, installed: true });
      watchInstalling(reg.installing);
      reg.addEventListener('updatefound', () => watchInstalling(reg.installing));
    })
    .catch((e) => console.warn('service worker registration failed', e));
  const check = () => {
    void registration?.update().catch(() => undefined);
    void checkDeployedBuild();
  };
  void checkDeployedBuild();
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') check(); });
  window.setInterval(check, 30 * 60 * 1000);
}

/** Activate the waiting version (if any) and reload. Call only when no transfer is active. */
export function applyUpdate(): void {
  const waiting = registration?.waiting;
  if (waiting && navigator.serviceWorker.controller) {
    let reloaded = false;
    navigator.serviceWorker.addEventListener('controllerchange', () => { if (!reloaded) { reloaded = true; location.reload(); } });
    waiting.postMessage({ type: 'SKIP_WAITING' });
    // If activation stalls (another tab of the old version), reload anyway: navigation is network-first.
    window.setTimeout(() => { if (!reloaded) { reloaded = true; location.reload(); } }, 3000);
  } else {
    location.reload();
  }
}
