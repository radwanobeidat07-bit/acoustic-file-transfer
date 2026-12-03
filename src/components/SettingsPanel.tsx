import { CUSTOM_PROFILE_ID, PROFILES, rawBitrate } from '../modem/profiles';
import { DEFAULT_SETTINGS, resolveProfile, type AppSettings } from '../settings';
import { MAX_PAYLOAD } from '../protocol/frame';
import { MIN_PACKET_SIZE } from '../protocol/metadata';

interface Props {
  settings: AppSettings;
  onChange: (s: AppSettings) => void;
  disabled?: boolean;
}

export function SettingsPanel({ settings, onChange, disabled }: Props) {
  const set = <K extends keyof AppSettings>(k: K, v: AppSettings[K]) => onChange({ ...settings, [k]: v });
  const setCustom = <K extends keyof AppSettings['custom']>(k: K, v: AppSettings['custom'][K]) =>
    onChange({ ...settings, custom: { ...settings.custom, [k]: v } });
  const resolved = resolveProfile(settings);
  const num = (v: string) => (v === '' ? 0 : Number(v));

  return (
    <details className="panel settings">
      <summary>
        Link settings — <strong>{resolved.ok ? resolved.profile.name : 'invalid custom profile'}</strong>
        <span className="muted"> (sender and receiver must match)</span>
      </summary>
      <fieldset disabled={disabled}>
        <label>
          Profile
          <select value={settings.profileId} onChange={(e) => set('profileId', Number(e.target.value))}>
            {PROFILES.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
            <option value={CUSTOM_PROFILE_ID}>Custom (experimental)</option>
          </select>
        </label>
        {resolved.ok && <p className="muted small">{resolved.profile.description}</p>}

        {settings.profileId === CUSTOM_PROFILE_ID && (
          <div className="grid2">
            <label>
              Baud (symbols/s)
              <input type="number" min={10} max={2000} value={settings.custom.baud} onChange={(e) => setCustom('baud', num(e.target.value))} />
            </label>
            <label>
              Bits per symbol
              <select value={settings.custom.bitsPerSymbol} onChange={(e) => setCustom('bitsPerSymbol', Number(e.target.value))}>
                {[1, 2, 3, 4].map((b) => (
                  <option key={b} value={b}>
                    {b} ({1 << b} tones per set)
                  </option>
                ))}
              </select>
            </label>
            <label className="span2">
              Tone set A (Hz, even symbols)
              <input value={settings.custom.tonesA} onChange={(e) => setCustom('tonesA', e.target.value)} />
            </label>
            <label className="span2">
              Tone set B (Hz, odd symbols)
              <input value={settings.custom.tonesB} onChange={(e) => setCustom('tonesB', e.target.value)} />
            </label>
            <label>
              Detection window (fraction of symbol)
              <input
                type="number"
                step={0.05}
                min={0.4}
                max={1}
                value={settings.custom.windowFraction}
                onChange={(e) => setCustom('windowFraction', num(e.target.value))}
              />
            </label>
            <div className="small">
              {resolved.ok ? (
                <>Raw bitrate: {rawBitrate(resolved.profile.modem)} bit/s</>
              ) : (
                <ul className="errors">
                  {resolved.errors.map((e) => (
                    <li key={e}>{e}</li>
                  ))}
                </ul>
              )}
            </div>
          </div>
        )}

        <div className="grid2">
          <label>
            Packet payload (bytes, sender)
            <input
              type="number"
              min={MIN_PACKET_SIZE}
              max={MAX_PAYLOAD}
              value={settings.packetSize}
              onChange={(e) => set('packetSize', num(e.target.value))}
            />
          </label>
          <label>
            Output amplitude (0–1, sender)
            <input type="number" step={0.05} min={0.05} max={1} value={settings.amplitude} onChange={(e) => set('amplitude', num(e.target.value))} />
          </label>
          <label>
            Repeat META every N packets
            <input type="number" min={1} max={256} value={settings.metaInterval} onChange={(e) => set('metaInterval', num(e.target.value))} />
          </label>
          <label>
            File size limit (KiB, prototype)
            <input type="number" min={1} max={65536} value={settings.maxFileSizeKiB} onChange={(e) => set('maxFileSizeKiB', num(e.target.value))} />
          </label>
          <label>
            Lead-in (ms)
            <input type="number" min={0} max={3000} value={settings.leadInMs} onChange={(e) => set('leadInMs', num(e.target.value))} />
          </label>
          <label>
            Gap between frames (ms)
            <input type="number" min={0} max={1000} value={settings.gapMs} onChange={(e) => set('gapMs', num(e.target.value))} />
          </label>
          <label>
            Detection threshold (0.3–0.9, receiver)
            <input
              type="number"
              step={0.05}
              min={0.3}
              max={0.9}
              value={settings.detectionThreshold}
              onChange={(e) => set('detectionThreshold', num(e.target.value))}
            />
          </label>
          <div>
            <button type="button" onClick={() => onChange(DEFAULT_SETTINGS)}>
              Reset to defaults
            </button>
          </div>
        </div>
      </fieldset>
    </details>
  );
}
