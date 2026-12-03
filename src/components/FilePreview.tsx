import { useEffect, useMemo, useState } from 'react';
import { asText, classify, hexDump, TEXT_PREVIEW_LIMIT } from '../utils/preview';

/**
 * Inline preview of a received file. The presentation is chosen from the file's
 * content (see utils/preview.ts), never from the sender's MIME type, and nothing is
 * executed: text is escaped by React, media use inert elements.
 */
export function FilePreview({ bytes, name }: { bytes: Uint8Array; name: string }) {
  const info = useMemo(() => classify(bytes), [bytes]);
  const [url, setUrl] = useState<string | null>(null);
  const [mediaError, setMediaError] = useState(false);

  const needsUrl = info.kind === 'image' || info.kind === 'audio' || info.kind === 'video' || info.kind === 'pdf';
  useEffect(() => {
    if (!needsUrl) return;
    const u = URL.createObjectURL(new Blob([bytes.slice().buffer as ArrayBuffer], { type: info.mime }));
    setUrl(u);
    return () => URL.revokeObjectURL(u);
  }, [bytes, info.mime, needsUrl]);

  const text = useMemo(() => {
    if (info.kind !== 'text') return null;
    const t = asText(bytes) ?? '';
    return t.length > TEXT_PREVIEW_LIMIT ? `${t.slice(0, TEXT_PREVIEW_LIMIT)}\n\n… (preview truncated; ${t.length - TEXT_PREVIEW_LIMIT} more characters)` : t;
  }, [bytes, info.kind]);

  let body: React.ReactNode;
  if (mediaError) {
    body = (
      <>
        <p className="small muted">This browser cannot display this {info.format}. Raw bytes:</p>
        <pre className="preview-text">{hexDump(bytes)}</pre>
      </>
    );
  } else if (info.kind === 'empty') {
    body = <p className="muted">The file is empty (0 bytes).</p>;
  } else if (info.kind === 'text') {
    body = <pre className="preview-text">{text}</pre>;
  } else if (info.kind === 'binary') {
    body = <pre className="preview-text">{hexDump(bytes)}</pre>;
  } else if (!url) {
    body = null;
  } else if (info.kind === 'image') {
    body = <img className="preview-media" src={url} alt={`Preview of ${name}`} onError={() => setMediaError(true)} />;
  } else if (info.kind === 'audio') {
    body = <audio className="preview-media" src={url} controls onError={() => setMediaError(true)} />;
  } else if (info.kind === 'video') {
    body = <video className="preview-media" src={url} controls playsInline onError={() => setMediaError(true)} />;
  } else {
    body = <iframe className="preview-pdf" src={url} title={`Preview of ${name}`} referrerPolicy="no-referrer" />;
  }

  return (
    <div className="preview">
      <div className="small muted">
        Detected from content: <strong>{info.format}</strong>
        {info.kind === 'text' && ' — shown as plain text; markup and scripts are not rendered'}
        {info.kind === 'binary' && ' — no visual preview; first bytes shown in hex'}
      </div>
      {body}
    </div>
  );
}
