import type { ReactNode } from 'react';

export function Stat({ label, children, title }: { label: string; children: ReactNode; title?: string }) {
  return (
    <div className="stat" title={title}>
      <span className="stat-label">{label}</span>
      <span className="stat-value">{children}</span>
    </div>
  );
}

export function Progress({ value, label }: { value: number; label?: string }) {
  const pct = Math.max(0, Math.min(1, isFinite(value) ? value : 0)) * 100;
  return (
    <div className="progress" role="progressbar" aria-valuenow={Math.round(pct)} aria-valuemin={0} aria-valuemax={100}>
      <div className="progress-bar" style={{ width: `${pct}%` }} />
      <span className="progress-label">{label ?? `${pct.toFixed(1)}%`}</span>
    </div>
  );
}

export function Notice({ kind, children }: { kind: 'info' | 'warn' | 'error' | 'ok'; children: ReactNode }) {
  return <div className={`notice notice-${kind}`}>{children}</div>;
}

export function fmtDb(v: number, digits = 1): string {
  return isFinite(v) ? `${v.toFixed(digits)} dB` : '−∞ dB';
}
