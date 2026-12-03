import { useMemo, useState } from 'react';
import summary from '../bench/compare-summary.json';
import { BENCH_STORAGE, download, loadRecords, toCsv, type BenchRecord } from '../utils/benchmark';
import { formatBytes } from '../utils/bytes';

interface Cell {
  impl: string;
  channel: string;
  bytes: number;
  trials: number;
  completed: number;
  skipped?: string;
  medianVerifiedSec: number | null;
  minVerifiedSec: number | null;
  maxVerifiedSec: number | null;
  medianConfirmedSec: number | null;
  medianPlaybackSec: number | null;
  medianGoodputBps: number | null;
  medianOverheadPct: number | null;
  medianRetx: number | null;
  strategy: string | null;
  config: string | null;
}
interface Summary {
  generated: string | null;
  commit: string | null;
  implementations: Array<{ id: string; label: string }>;
  channels: Array<{ id: string; label: string }>;
  cells: Cell[];
}
const data = summary as unknown as Summary;

type Metric = 'verified' | 'confirmed' | 'playback' | 'goodput' | 'completion';
const METRICS: Record<Metric, string> = {
  verified: 'Receiver-verified time (all versions)',
  confirmed: 'Sender-confirmed time (V3+ only)',
  playback: 'Sender playback complete',
  goodput: 'Verified original-file goodput',
  completion: 'Completion rate',
};
const fmtS = (s: number | null) => (s == null ? '—' : s < 10 ? `${s.toFixed(2)} s` : `${s.toFixed(1)} s`);
const fmtR = (b: number | null) => (b == null ? '—' : b >= 1000 ? `${(b / 1000).toFixed(1)} kbit/s` : `${b.toFixed(0)} bit/s`);
const med = (xs: number[]) => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  return s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
};

function value(c: Cell, m: Metric): number | null {
  if (c.skipped || !c.trials) return null;
  if (m === 'completion') return c.completed / c.trials;
  if (!c.completed) return null;
  return m === 'verified' ? c.medianVerifiedSec : m === 'confirmed' ? c.medianConfirmedSec : m === 'playback' ? c.medianPlaybackSec : c.medianGoodputBps;
}

/**
 * Cross-version comparison (Advanced). Simulated results are bundled at build time from
 * `npm run bench:compare`; physical results are this device's own recorded V3 sessions.
 * The two are never merged.
 */
export function ComparisonPanel() {
  const [channel, setChannel] = useState('loopback');
  const [metric, setMetric] = useState<Metric>('verified');
  const impls = data.implementations;
  const sizes = useMemo(() => [...new Set(data.cells.filter((c) => c.channel === channel).map((c) => c.bytes))].sort((a, b) => a - b), [channel]);
  const physical = useMemo(() => loadRecords(BENCH_STORAGE.send), []);
  const physGroups = useMemo(() => {
    const g = new Map<string, BenchRecord[]>();
    for (const r of physical) {
      const k = `${r.appVersion ?? '?'}|${r.timingProfile ?? 'v3.0'}|${r.preference ?? '?'}|${r.originalBytes ?? '?'}`;
      g.set(k, [...(g.get(k) ?? []), r]);
    }
    return [...g.entries()].map(([k, rs]) => {
      const [version, timing, preference, bytes] = k.split('|');
      const ok = rs.filter((r) => r.result === 'receiver-confirmed');
      return {
        version: String(version).split(' ')[0],
        timing,
        preference,
        bytes: Number(bytes),
        runs: rs.length,
        confirmed: ok.length,
        medianSec: med(ok.map((r) => Number(r.elapsedSec)).filter((x) => Number.isFinite(x))),
        strategies: [...new Set(rs.map((r) => r.strategy).filter(Boolean))].join('/'),
      };
    });
  }, [physical]);

  const lowerIsBetter = metric !== 'goodput' && metric !== 'completion';
  return (
    <div className="comparison">
      <h3>Cross-version benchmark</h3>
      {!data.generated ? (
        <p className="small muted">No simulated benchmark is bundled in this build. Run <code>npm run bench:compare</code> and rebuild.</p>
      ) : (
        <>
          <p className="small muted">
            <strong>Simulated</strong> (channel models, no physical audio) — generated {data.generated} at commit {data.commit}. Medians over trials;
            failed trials count against completion. Bold = best in the row among completed results.
          </p>
          <div className="row wrap">
            <label>
              Channel
              <select value={channel} onChange={(e) => setChannel(e.target.value)}>
                {data.channels
                  .filter((c) => data.cells.some((x) => x.channel === c.id))
                  .map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.label}
                    </option>
                  ))}
              </select>
            </label>
            <label>
              Metric
              <select value={metric} onChange={(e) => setMetric(e.target.value as Metric)}>
                {Object.entries(METRICS).map(([k, v]) => (
                  <option key={k} value={k}>
                    {v}
                  </option>
                ))}
              </select>
            </label>
          </div>
          <div className="table-wrap">
            <table className="bench">
              <thead>
                <tr>
                  <th>Size</th>
                  {impls.map((i) => (
                    <th key={i.id} title={i.label}>
                      {i.id}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {sizes.map((b) => {
                  const row = impls.map((i) => data.cells.find((c) => c.impl === i.id && c.channel === channel && c.bytes === b));
                  const vals = row.map((c) => (c ? value(c, metric) : null));
                  const valid = vals.filter((v): v is number => v !== null);
                  const best = valid.length ? (lowerIsBetter ? Math.min(...valid) : Math.max(...valid)) : null;
                  return (
                    <tr key={b}>
                      <td>{formatBytes(b)}</td>
                      {row.map((c, k) => {
                        const v = vals[k];
                        const text = !c ? '' : c.skipped ? 'skipped' : metric === 'completion' ? `${c.completed}/${c.trials}` : v === null ? 'failed' : metric === 'goodput' ? fmtR(v) : fmtS(v);
                        return (
                          <td key={k} title={c ? `${c.completed}/${c.trials} completed${c.strategy ? `, strategy ${c.strategy}` : ''}${c.config ? `, ${c.config}` : ''}` : ''}>
                            {v !== null && v === best && valid.length > 1 ? <strong>{text}</strong> : text}
                          </td>
                        );
                      })}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          <div className="buttons">
            <button onClick={() => download('afx-benchmark-simulated.csv', toCsv(data.cells as unknown as BenchRecord[]), 'text/csv')}>Export simulated CSV</button>
            <button onClick={() => download('afx-benchmark-simulated.json', JSON.stringify(data, null, 1), 'application/json')}>Export simulated JSON</button>
          </div>
        </>
      )}
      <h3>Physical sessions recorded on this device</h3>
      {physGroups.length === 0 ? (
        <p className="small muted">None yet. Every V3 transfer started from Send is recorded (successes and failures) with its timing breakdown.</p>
      ) : (
        <div className="table-wrap">
          <table className="bench">
            <thead>
              <tr>
                <th>App</th>
                <th>Protocol</th>
                <th>Preference</th>
                <th>Size</th>
                <th>Runs</th>
                <th>Receiver-confirmed</th>
                <th>Median time (confirmed runs)</th>
                <th>Strategies</th>
              </tr>
            </thead>
            <tbody>
              {physGroups.map((g, i) => (
                <tr key={i}>
                  <td>{g.version}</td>
                  <td>{g.timing}</td>
                  <td>{g.preference}</td>
                  <td>{Number.isFinite(g.bytes) ? formatBytes(g.bytes) : '?'}</td>
                  <td>{g.runs}</td>
                  <td>{g.confirmed}</td>
                  <td>{fmtS(g.medianSec)}</td>
                  <td>{g.strategies || '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <div className="buttons">
        <button disabled={!physical.length} onClick={() => download('afx-benchmark-physical.csv', toCsv(physical), 'text/csv')}>
          Export physical CSV
        </button>
        <button disabled={!physical.length} onClick={() => download('afx-benchmark-physical.json', JSON.stringify(physical, null, 1), 'application/json')}>
          Export physical JSON
        </button>
      </div>
    </div>
  );
}
