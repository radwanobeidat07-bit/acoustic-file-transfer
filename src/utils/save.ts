/**
 * V8: saving a verified file. Three user-initiated routes, feature-detected:
 *   - a download link (Blob object URL + download attribute): desktop, Android, iOS Safari 13+
 *   - the share sheet with the file (navigator.share({ files })): iOS "Save to Files",
 *     AirDrop, Android apps — the reliable route in iOS Home Screen apps, where download
 *     links may do nothing
 *   - opening the file in a new tab (inert types only) as a last resort
 * The bytes are never modified; received files are never opened or executed automatically.
 */

export interface SaveSupport {
  share: boolean;
  download: boolean;
  /** iOS / iPadOS standalone (Home Screen) app: download links are unreliable there. */
  standaloneIos: boolean;
}

export function makeFile(bytes: Uint8Array, name: string, mime: string): File {
  return new File([bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer], name || 'received-file', {
    type: mime || 'application/octet-stream',
  });
}

export function saveSupport(file?: File): SaveSupport {
  const nav = typeof navigator !== 'undefined' ? (navigator as Navigator & { standalone?: boolean }) : undefined;
  let share = false;
  try {
    share = !!nav?.canShare && !!file && nav.canShare({ files: [file] });
  } catch {
    share = false;
  }
  const download = typeof document !== 'undefined' && 'download' in document.createElement('a');
  const ios = !!nav && (/iPhone|iPad|iPod/.test(nav.userAgent) || (/Macintosh/.test(nav.userAgent) && (nav.maxTouchPoints ?? 0) > 1));
  const standaloneIos = ios && (nav?.standalone === true || (typeof matchMedia !== 'undefined' && matchMedia('(display-mode: standalone)').matches));
  return { share, download, standaloneIos };
}

/** Open the share sheet with the file. Resolves false if the user cancelled or sharing failed. */
export async function shareFile(file: File): Promise<{ ok: boolean; error?: string }> {
  try {
    await navigator.share({ files: [file], title: file.name });
    return { ok: true };
  } catch (e) {
    const err = e as DOMException;
    if (err?.name === 'AbortError') return { ok: false };
    return { ok: false, error: err?.message ?? String(e) };
  }
}

/**
 * Object URLs for received files: created once per file, revoked only when the file is
 * removed from the list (or the receiver is cleared), never right after a click — Safari
 * may still be reading the Blob when the click handler returns.
 */
export class ObjectUrls {
  private urls = new Map<string, string>();

  get(key: string, make: () => Blob): string {
    let u = this.urls.get(key);
    if (!u) {
      u = URL.createObjectURL(make());
      this.urls.set(key, u);
    }
    return u;
  }

  revoke(key: string): void {
    const u = this.urls.get(key);
    if (u) URL.revokeObjectURL(u);
    this.urls.delete(key);
  }

  revokeAll(): void {
    for (const u of this.urls.values()) URL.revokeObjectURL(u);
    this.urls.clear();
  }
}
