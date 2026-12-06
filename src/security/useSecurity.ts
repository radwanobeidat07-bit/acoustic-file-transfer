/** V8: React access to this device's identity and trusted devices (shared by the panels). */
import { useCallback, useEffect, useState } from 'react';
import { platformInfo } from '../audio/microphone';
import { securityStore, type DeviceIdentity, type TrustedDevice } from './identity';

const NAME_KEY = 'aft8-device-name';
const listeners = new Set<() => void>();

/** Tell every mounted panel that the trusted list changed. */
export function securityChanged(): void {
  for (const l of listeners) l();
}

/** V9: non-React subscribers (the platform runtime reloads its message keys). */
export function onSecurityChanged(l: () => void): () => void {
  listeners.add(l);
  return () => listeners.delete(l);
}

export function defaultDeviceName(): string {
  const { platform } = platformInfo();
  return platform === 'iOS' ? 'iPhone' : platform === 'iPadOS' ? 'iPad' : platform === 'Android' ? 'Android phone' : platform === 'other' ? 'This device' : `${platform} computer`;
}

export function deviceName(): string {
  try {
    return localStorage.getItem(NAME_KEY) || defaultDeviceName();
  } catch {
    return defaultDeviceName();
  }
}

export function setDeviceName(n: string): void {
  try {
    localStorage.setItem(NAME_KEY, n.slice(0, 24));
  } catch {
    /* storage unavailable */
  }
}

export const cryptoAvailable = (): boolean => typeof crypto !== 'undefined' && !!crypto.subtle && typeof indexedDB !== 'undefined';

export function useSecurity(): {
  identity: DeviceIdentity | null;
  trusted: TrustedDevice[];
  error: string | null;
  ensureIdentity: () => Promise<DeviceIdentity>;
  refresh: () => Promise<void>;
} {
  const [identity, setIdentity] = useState<DeviceIdentity | null>(null);
  const [trusted, setTrusted] = useState<TrustedDevice[]>([]);
  const [error, setError] = useState<string | null>(null);
  const refresh = useCallback(async () => {
    if (!cryptoAvailable()) return;
    try {
      const store = securityStore();
      setIdentity(await store.peekIdentity());
      setTrusted(await store.trusted());
    } catch (e) {
      setError(`Secure storage is unavailable: ${(e as Error).message}`);
    }
  }, []);
  useEffect(() => {
    void refresh();
    listeners.add(refresh);
    return () => void listeners.delete(refresh);
  }, [refresh]);
  const ensureIdentity = useCallback(async () => {
    const id = await securityStore().identity();
    setIdentity(id);
    return id;
  }, []);
  return { identity, trusted, error, ensureIdentity, refresh };
}
