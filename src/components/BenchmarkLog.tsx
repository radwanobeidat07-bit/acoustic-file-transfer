import { download, toCsv, type BenchRecord } from '../utils/benchmark';

/** Compact table of recorded measurements with CSV/JSON export. Shows only measured values. */
export function BenchmarkLog({ title, rows, columns, onClear, filePrefix }: { title: string; rows: BenchRecord[]; columns: string[]; onClear: () => void; filePrefix: string }) {
  return (
    <details className="diagnostics">
      <summary>
        {title} ({rows.length})
      </summary>
      {rows.length === 0 ? (
        <p className="small muted">No measurements recorded yet.</p>
      ) : (
        <div className="table-wrap">
          <table className="bench">
            <thead>
              <tr>
                {columns.map((c) => (
                  <th key={c}>{c}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows
                .slice(-50)
                .reverse()
                .map((r, i) => (
                  <tr key={i}>
                    {columns.map((c) => (
                      <td key={c}>{r[c] === null || r[c] === undefined ? '—' : String(r[c])}</td>
                    ))}
                  </tr>
                ))}
            </tbody>
          </table>
        </div>
      )}
      <div className="buttons">
        <button disabled={!rows.length} onClick={() => download(`${filePrefix}.csv`, toCsv(rows), 'text/csv')}>
          Export CSV
        </button>
        <button disabled={!rows.length} onClick={() => download(`${filePrefix}.json`, JSON.stringify(rows, null, 2), 'application/json')}>
          Export JSON
        </button>
        <button disabled={!rows.length} onClick={onClear}>
          Clear
        </button>
      </div>
    </details>
  );
}
