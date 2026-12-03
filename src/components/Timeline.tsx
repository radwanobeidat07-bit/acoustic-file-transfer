import type { TimelineEvent } from '../protocol/session/senderSession';
import { download } from '../utils/benchmark';

/**
 * Timestamped protocol events of this device (sender: ms since session start; receiver:
 * ms relative to the first event shown). Air times come from the rendered samples; the
 * gaps between events are waiting (turnarounds, the other device's replies, decoding,
 * timeouts). Device clocks are independent, so sender and receiver timelines are
 * exported separately.
 */
export function Timeline({ events, side, filePrefix }: { events: TimelineEvent[]; side: 'sender' | 'receiver'; filePrefix: string }) {
  if (!events.length) return null;
  const t0 = side === 'receiver' ? events[0].t : 0;
  const detail = (e: TimelineEvent) =>
    [
      e.reason,
      e.link,
      e.airMs !== undefined ? `air ${(e.airMs / 1000).toFixed(3)} s` : '',
      e.frames !== undefined ? `${e.frames} frames` : '',
      e.bytes !== undefined ? `${e.bytes} B` : '',
      e.timeoutMs !== undefined ? `${e.event === 'reply-scheduled' ? 'after' : 'timeout'} ${(e.timeoutMs / 1000).toFixed(2)} s` : '',
    ]
      .filter(Boolean)
      .join(' · ');
  return (
    <>
      <h3>Timing timeline ({side})</h3>
      <div className="log">
        {events.map((e, i) => (
          <div key={i}>
            <span className="log-t">{((e.t - t0) / 1000).toFixed(3)}s</span> {e.event} {detail(e)}
          </div>
        ))}
      </div>
      <div className="buttons">
        <button onClick={() => download(`${filePrefix}-${side}-timeline.json`, JSON.stringify({ side, clock: 'monotonic ms of this device', events }, null, 1), 'application/json')}>
          Export timeline JSON
        </button>
      </div>
    </>
  );
}
