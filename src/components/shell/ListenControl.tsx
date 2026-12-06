import { usePlatform } from '../../platform/usePlatform';

/**
 * Shared listening status for Chats / Nearby / Games. Shows the truth: listening through
 * Home → Receive, through this section's own microphone, starting, or off.
 */
export function ListenControl({ compact }: { compact?: boolean }) {
  const p = usePlatform();
  const running = p.health?.state === 'running';
  const state = p.externalListening
    ? { text: 'Listening (via Receive)', kind: 'on' }
    : p.ownStarting
      ? { text: 'Starting microphone…', kind: 'busy' }
      : p.ownListening
        ? running ? { text: 'Listening', kind: 'on' } : { text: p.health?.state === 'starting' || !p.health ? 'Waiting for microphone audio…' : 'Microphone interrupted', kind: p.health?.state === 'starting' || !p.health ? 'busy' : 'problem' }
        : { text: 'Not listening', kind: 'off' };
  return (
    <div className={`listen-control ${compact ? 'compact' : ''}`}>
      <span className={`status-dot status-${state.kind}`} aria-hidden="true" />
      <span className="listen-text">{state.text}</span>
      {!p.externalListening && (
        p.ownListening || p.ownStarting
          ? <button type="button" onClick={() => p.stopListening()}>Stop</button>
          : <button type="button" className="primary" onClick={() => void p.startListening()}>Start listening</button>
      )}
      {p.ownError && <span className="listen-error" role="alert">{p.ownError}</span>}
    </div>
  );
}
