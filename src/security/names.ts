/** V8: how an encrypted transfer is marked in the (unencrypted) META frame. Dependency-free (used in the decoder worker). */

/** MIME type of an encrypted envelope (the real type is inside the envelope). */
export const SEALED_MIME = 'application/x-aft-sealed';

/**
 * The name a sealed transfer's META carries: "aft8-<sender device id>.sealed" (the real name is
 * encrypted). Filename-safe, so the receiver's filename sanitiser leaves it unchanged.
 */
export function sealedMetaName(senderId: string): string {
  return `aft8-${senderId}.sealed`;
}

export function senderIdFromMetaName(name: string | null | undefined): string | null {
  const m = /^aft8-([0-9a-f]{16})\.sealed$/.exec(name ?? '');
  return m ? m[1] : null;
}
