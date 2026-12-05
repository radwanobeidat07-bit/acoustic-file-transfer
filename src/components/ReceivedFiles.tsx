/**
 * V8: unmistakable, persistent reception result.
 *
 * The success card appears only for a file the receiver has reconstructed completely and
 * whose SHA-256 matched (and, for an encrypted file, whose authentication tag verified and
 * whose sender is a trusted device). It stays until the user dismisses it; listening and
 * later transfers are shown separately and never replace it. Earlier files stay in an
 * in-session list (memory only — nothing is written to storage).
 */
import { useEffect, useMemo, useState } from 'react';
import type { ReceivedFile } from '../audio/receiverSession';
import { formatBytes } from '../utils/bytes';
import { makeFile, saveSupport, shareFile } from '../utils/save';
import { FilePreview } from './FilePreview';

export interface SecurityInfo {
  encrypted: boolean;
  /** Trusted sender (verified by its paired identity key), if encrypted. */
  sender: string | null;
  /** Security bytes added to the acoustic payload. */
  overheadBytes?: number;
  compressedPayloadBytes?: number;
}

export type ReceivedEntry = ReceivedFile & {
  url: string;
  /** performance.now() when verification completed (this device). */
  receivedAt: number;
  security: SecurityInfo | null;
};

/** Receiver-side duration: first decoded packet to the last one (stream clock of this device). */
export function receptionSeconds(f: ReceivedFile): number | null {
  const d = f.receptionMs === undefined ? f.lastTime - f.firstTime : f.receptionMs / 1000;
  return Number.isFinite(d) && d > 0 ? d : null;
}

function Check() {
  return (
    <svg className="success-check" viewBox="0 0 52 52" aria-hidden="true">
      <circle cx="26" cy="26" r="24" />
      <path d="M14 27 l8 8 l16 -18" />
    </svg>
  );
}

function SaveButtons({ file, primary = true }: { file: ReceivedEntry; primary?: boolean }) {
  const f = useMemo(() => makeFile(file.bytes, file.name, file.mime), [file]);
  const support = useMemo(() => saveSupport(f), [f]);
  const [note, setNote] = useState<string | null>(null);
  return (
    <>
      <a className={`button${primary ? ' primary big' : ''}`} href={file.url} download={file.name || 'received-file'}>
        Download file
      </a>
      {support.share && (
        <button
          className={primary && support.standaloneIos ? 'primary big' : undefined}
          onClick={() => void shareFile(f).then((r) => setNote(r.ok ? null : r.error ? `Sharing failed: ${r.error}` : null))}
        >
          Save / share…
        </button>
      )}
      {note && <span className="small muted">{note}</span>}
      {support.standaloneIos && !support.share && (
        <span className="small muted">Home Screen apps on iOS may not download files: open this page in Safari to save it.</span>
      )}
    </>
  );
}

export function SuccessCard({ file, onDismiss }: { file: ReceivedEntry; onDismiss: () => void }) {
  const secs = receptionSeconds(file);
  const compressedBytes = file.security?.compressedPayloadBytes ?? (file.compression ? file.payloadSize : undefined);
  const [preview, setPreview] = useState(false);
  useEffect(() => {
    // Haptic tick where the browser allows it (not on iOS); never a sound.
    try {
      (navigator as Navigator & { vibrate?: (p: number) => boolean }).vibrate?.(40);
    } catch {
      /* unsupported */
    }
  }, [file.transferId]);
  return (
    <div className="success-card" role="status" aria-live="polite">
      <div className="success-head">
        <Check />
        <div>
          <div className="success-title">File received successfully</div>
          <div className="success-name">{file.name || 'received file'}</div>
        </div>
      </div>
      <dl className="success-facts">
        <dt>Size</dt>
        <dd>
          {formatBytes(file.bytes.length)}
        </dd>
        <dt>Completion</dt>
        <dd>100 % — every byte reconstructed</dd>
        <dt>Integrity</dt>
        <dd>✓ SHA-256 verified</dd>
        {secs !== null && (
          <>
            <dt>{file.receptionMs === undefined ? 'Recorded signal span' : 'Reception time (est.)'}</dt>
            <dd title="Live reception estimates the time from the first accepted burst onset through final verification.">
              {secs.toFixed(1)} s
            </dd>
            <dt>Effective file throughput</dt>
            <dd>{Math.round((file.bytes.length * 8) / secs)} bit/s</dd>
          </>
        )}
        <dt>Security</dt>
        <dd>
          {file.security?.encrypted
            ? `🔒 Encrypted and authenticated${file.security.sender ? ` · sender verified: ${file.security.sender}` : ''}`
            : 'Not encrypted (anyone nearby could have decoded it)'}
        </dd>
      </dl>
      <div className="buttons">
        <SaveButtons file={file} />
        <button onClick={() => setPreview((p) => !p)}>{preview ? 'Hide preview' : 'Preview'}</button>
        <button onClick={onDismiss}>Receive another file</button>
      </div>
      <details className="small">
        <summary>Verification and payload diagnostics</summary>
        <p>Original {file.bytes.length} bytes | Transport payload {file.payloadSize} bytes
          {file.compression && !file.security ? ' (compressed)' : ''}</p>
        {secs !== null && compressedBytes !== undefined && (
          <p>Compressed payload {compressedBytes} bytes | {Math.round(compressedBytes * 8 / secs)} bit/s over reception time</p>
        )}
        <code className="hash">{file.sha256}</code>
      </details>
      {preview && <FilePreview bytes={file.bytes} name={file.name} />}
    </div>
  );
}

/** Earlier verified files of this session (compact). */
export function ReceivedList({ files, onRemove }: { files: ReceivedEntry[]; onRemove: (transferId: number) => void }) {
  if (!files.length) return null;
  return (
    <details open className="received-list">
      <summary>Received this session ({files.length})</summary>
      <ul>
        {files.map((f) => (
          <li key={f.transferId}>
            <span className="received-name">✓ {f.name || 'received file'}</span>
            <span className="small muted">
              {formatBytes(f.bytes.length)} · SHA-256 verified{f.security?.encrypted ? ' · encrypted' : ''}
            </span>
            <span className="buttons">
              <SaveButtons file={f} primary={false} />
              <button onClick={() => onRemove(f.transferId)} title="Remove from this list (frees memory)">Remove</button>
            </span>
          </li>
        ))}
      </ul>
    </details>
  );
}
