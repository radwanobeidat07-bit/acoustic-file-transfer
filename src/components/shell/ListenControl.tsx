import { useEffect, useState } from 'react';
import { usePlatform } from '../../platform/usePlatform';
import { platform } from '../../platform/runtime';

/**
 * Shared listening status for Chats / Nearby / Games. Shows the truth: listening through
 * Home → Receive, through this section's own microphone, starting, or off.
 */
export function ListenControl({ compact }: { compact?: boolean }) {
  const p = usePlatform();
  // V9.2: "Listening" only when the decoder really processes microphone audio (checked every second).
  const [, setTick] = useState(0);
  const active = p.externalListening || p.ownListening;
  useEffect(() => {
    if (!active) return;
    const id = window.setInterval(() => setTick((x) => x + 1), 1000);
    return () => window.clearInterval(id);
  }, [active]);
  const pipe = active ? platform.pipeline() : null;
  const running = p.health?.state === 'running' || p.externalListening;
  const decoderProblem = pipe && (pipe.state === 'failed' || pipe.state === 'stalled') ? { text: 'Microphone works, decoder not running', kind: 'problem', title: pipe.detail }
    : pipe && pipe.state === 'behind' ? { text: `Listening — decoding ${pipe.backlogSec?.toFixed(0)} s late`, kind: 'problem', title: pipe.detail }
    : pipe && pipe.state === 'starting' ? { text: 'Starting the decoder…', kind: 'busy', title: pipe.detail } : null;
  const state = running && decoderProblem ? decoderProblem : p.externalListening
    ? { text: 'Listening (via Transfer → Receive)', kind: 'on' }
    : p.ownStarting
      ? { text: 'Starting microphone…', kind: 'busy' }
      : p.ownListening
        ? running ? { text: 'Listening', kind: 'on' } : { text: p.health?.state === 'starting' || !p.health ? 'Waiting for microphone audio…' : 'Microphone interrupted', kind: p.health?.state === 'starting' || !p.health ? 'busy' : 'problem' }
        : { text: 'Not listening', kind: 'off' };
  return (
    <div className={`listen-control ${compact ? 'compact' : ''}`}>
      <span className={`status-dot status-${state.kind}`} aria-hidden="true" />
      <span className="listen-text" title={'title' in state ? state.title : undefined}>{state.text}</span>
      {!p.externalListening && (
        p.ownListening || p.ownStarting
          ? <button type="button" onClick={() => p.stopListening()}>Stop</button>
          : <button type="button" className="primary" onClick={() => void p.startListening()}>Start listening</button>
      )}
      {p.ownError && <span className="listen-error" role="alert">{p.ownError}</span>}
      {running && decoderProblem && decoderProblem.kind === 'problem' && <span className="listen-error" role="alert">{decoderProblem.title}</span>}
      {p.node?.txError && performance.now() - p.node.txError.at < 120_000 && <span className="listen-error" role="alert">This device could not play its last sound: {p.node.txError.message}</span>}
    </div>
  );
}
