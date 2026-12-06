import { useEffect, useSyncExternalStore } from 'react';
import { platform, type PlatformRuntime } from './runtime';

/** Re-render on any platform change; initialises the runtime on first use. */
export function usePlatform(): PlatformRuntime {
  useSyncExternalStore((l) => platform.subscribe(l), () => platform.snapshotVersion, () => platform.snapshotVersion);
  useEffect(() => {
    void platform.init();
  }, []);
  return platform;
}

export function timeLabel(ms: number): string {
  const d = new Date(ms);
  const now = new Date();
  const same = d.toDateString() === now.toDateString();
  return same ? d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : d.toLocaleDateString([], { month: 'short', day: 'numeric' }) + ' ' + d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

export function agoLabel(msAgo: number): string {
  const s = Math.round(msAgo / 1000);
  if (s < 10) return 'just now';
  if (s < 60) return `${s} s ago`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min ago`;
  return `${Math.round(m / 60)} h ago`;
}
