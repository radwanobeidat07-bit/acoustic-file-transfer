import { mulberry32 } from './hash';

export const BENCH_SIZES = [1, 10, 50, 100, 256, 512, 1024, 5120, 10240, 25600, 51200, 102400, 256000, 512000, 1048576];
export type BenchPayloadKind = 'random' | 'text' | 'zeros';

/**
 * Deterministic test payloads.
 *  random: incompressible pseudo-random bytes (use for modem comparisons)
 *  text:   highly compressible structured text (shows compression gains — not modem speed)
 *  zeros:  pathological constant data (checks scrambling/PAPR handling)
 */
export function benchPayload(kind: BenchPayloadKind, size: number, seed: number): Uint8Array {
  const out = new Uint8Array(size);
  if (kind === 'random') {
    const r = mulberry32(seed);
    for (let i = 0; i < size; i++) out[i] = Math.floor(r() * 256);
  } else if (kind === 'text') {
    const r = mulberry32(seed);
    const words = ['acoustic', 'modem', 'subcarrier', 'pilot', 'symbol', 'channel', 'frame', 'burst', 'speaker', 'microphone', 'sync', 'packet'];
    let o = 0;
    let line = 0;
    while (o < size) {
      const s = `${line++}: ${Array.from({ length: 8 }, () => words[Math.floor(r() * words.length)]).join(' ')}\n`;
      for (let i = 0; i < s.length && o < size; i++) out[o++] = s.charCodeAt(i);
    }
  }
  return out;
}

export function benchName(kind: BenchPayloadKind, size: number, seed: number): string {
  return `bench-${kind}-${size}B-seed${seed}.${kind === 'text' ? 'txt' : 'bin'}`;
}

export type BenchRecord = Record<string, string | number | boolean | null>;

export function toCsv(rows: BenchRecord[]): string {
  if (!rows.length) return '';
  const cols = [...new Set(rows.flatMap((r) => Object.keys(r)))];
  const esc = (v: unknown) => {
    const s = v === null || v === undefined ? '' : String(v);
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  return [cols.join(','), ...rows.map((r) => cols.map((c) => esc(r[c])).join(','))].join('\n');
}

export function download(name: string, text: string, type: string): void {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}

/** Small table + export buttons for benchmark records. */
export const BENCH_STORAGE = { send: 'afx.bench.send.v2', receive: 'afx.bench.receive.v2' };

export function loadRecords(key: string): BenchRecord[] {
  try {
    return JSON.parse(localStorage.getItem(key) ?? '[]') as BenchRecord[];
  } catch {
    return [];
  }
}

export function saveRecords(key: string, rows: BenchRecord[]): void {
  try {
    localStorage.setItem(key, JSON.stringify(rows.slice(-500)));
  } catch {
    /* ignore */
  }
}
