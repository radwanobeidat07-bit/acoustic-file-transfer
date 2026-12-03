import { codeRateValue } from '../dsp/convolutional';
import { planCarriers } from '../modem/ofdm/params';
import {
  BALANCED_PROFILE_ID,
  CUSTOM_OFDM_PROFILE_ID,
  CUSTOM_PROFILE_ID,
  HIGHSPEED_PROFILE_ID,
  MFSK_PROFILES,
  modulationLabel,
  PROFILES,
  profileInfoBitrate,
  profileRawBitrate,
} from '../modem/profiles';
import { MAX_PAYLOAD } from '../protocol/frame';
import { MIN_PACKET_SIZE } from '../protocol/metadata';
import { BAND_PRESETS, DEFAULT_SETTINGS, listenProfiles, resolveProfile, type AppSettings, type CustomOfdmSettings } from '../settings';
import { compressionAvailable } from '../utils/compression';

interface Props {
  settings: AppSettings;
  onChange: (s: AppSettings) => void;
  disabled?: boolean;
}

type Family = 'reliable' | 'balanced' | 'highspeed' | 'custom-ofdm' | 'custom-mfsk';

function familyOf(id: number): Family {
  if (id === BALANCED_PROFILE_ID) return 'balanced';
  if (id === HIGHSPEED_PROFILE_ID) return 'highspeed';
  if (id === CUSTOM_OFDM_PROFILE_ID) return 'custom-ofdm';
  if (id === CUSTOM_PROFILE_ID) return 'custom-mfsk';
  return 'reliable';
}

const fmtRate = (b: number) => (b >= 1000 ? `${(b / 1000).toFixed(2)} kbit/s` : `${b.toFixed(0)} bit/s`);

export function SettingsPanel({ settings, onChange, disabled }: Props) {
  const set = <K extends keyof AppSettings>(k: K, v: AppSettings[K]) => onChange({ ...settings, [k]: v });
  const setCustom = <K extends keyof AppSettings['custom']>(k: K, v: AppSettings['custom'][K]) => onChange({ ...settings, custom: { ...settings.custom, [k]: v } });
  const setOfdm = <K extends keyof CustomOfdmSettings>(k: K, v: CustomOfdmSettings[K]) => onChange({ ...settings, customOfdm: { ...settings.customOfdm, [k]: v } });
  const resolved = resolveProfile(settings);
  const listen = listenProfiles(settings);
  const fam = familyOf(settings.profileId);
  const num = (v: string) => (v === '' ? 0 : Number(v));
  const setFamily = (f: Family) => {
    const id = f === 'balanced' ? BALANCED_PROFILE_ID : f === 'highspeed' ? HIGHSPEED_PROFILE_ID : f === 'custom-ofdm' ? CUSTOM_OFDM_PROFILE_ID : f === 'custom-mfsk' ? CUSTOM_PROFILE_ID : 2;
    set('profileId', id);
  };
  const co = settings.customOfdm;
  const coPlan = (() => {
    try {
      return planCarriers({ ...co, codeRate: co.codeRate });
    } catch {
      return null;
    }
  })();

  return (
    <details className="panel settings">
      <summary>
        Link settings — sending with <strong>{resolved.ok ? resolved.profile.name : 'invalid custom profile'}</strong>
        <span className="muted"> · receiver: {settings.receiveMode === 'auto' ? 'auto-detect' : 'fixed profile'}</span>
      </summary>
      <fieldset disabled={disabled}>
        <div className="grid2">
          <label>
            Transmission profile (sender)
            <select value={fam} onChange={(e) => setFamily(e.target.value as Family)}>
              <option value="reliable">V1 · Reliable — MFSK (physically validated)</option>
              <option value="balanced">V2 · Balanced — OFDM-QPSK (not yet physically validated)</option>
              <option value="highspeed">V2 · High Speed — OFDM-16QAM (experimental)</option>
              <option value="custom-ofdm">V2 · Custom OFDM (experimental)</option>
              <option value="custom-mfsk">V1 · Custom MFSK (experimental)</option>
            </select>
          </label>
          {fam === 'reliable' && (
            <label>
              V1 Reliable sub-profile
              <select value={settings.profileId} onChange={(e) => set('profileId', Number(e.target.value))}>
                {MFSK_PROFILES.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </select>
            </label>
          )}
          <label>
            Receiver listens for
            <select value={String(settings.receiveMode)} onChange={(e) => set('receiveMode', e.target.value === 'auto' ? 'auto' : Number(e.target.value))}>
              <option value="auto">Auto-detect every profile (recommended)</option>
              {PROFILES.map((p) => (
                <option key={p.id} value={p.id}>
                  Only: {p.name}
                </option>
              ))}
              <option value={CUSTOM_PROFILE_ID}>Only: V1 · custom MFSK</option>
            </select>
          </label>
          <label>
            Compression (sender)
            <select value={settings.compression} onChange={(e) => set('compression', e.target.value as 'auto' | 'off')} disabled={!compressionAvailable()}>
              <option value="auto">Auto — lossless DEFLATE when it helps</option>
              <option value="off">Off</option>
            </select>
          </label>
        </div>
        {resolved.ok && (
          <p className="small muted">
            {resolved.profile.description} Modulation: {modulationLabel(resolved.profile)}. Raw {fmtRate(profileRawBitrate(resolved.profile))}
            {resolved.profile.kind === 'ofdm' && `, ${fmtRate(profileInfoBitrate(resolved.profile))} after channel coding`}.
          </p>
        )}
        {!listen.ok && <p className="errors">Receiver profile invalid: {listen.errors.join('; ')}</p>}

        {fam === 'custom-mfsk' && (
          <div className="grid2 experimental">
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
            {(['tonesA', 'tonesB', 'tonesC'] as const).map((k, i) => (
              <label className="span2" key={k}>
                Tone set {'ABC'[i]} (Hz){i === 2 ? ' — optional' : ''}
                <input value={settings.custom[k]} onChange={(e) => setCustom(k, e.target.value)} />
              </label>
            ))}
            <label>
              Detection window (fraction of symbol)
              <input type="number" step={0.05} min={0.4} max={1} value={settings.custom.windowFraction} onChange={(e) => setCustom('windowFraction', num(e.target.value))} />
            </label>
          </div>
        )}

        {fam === 'custom-ofdm' && (
          <div className="grid2 experimental">
            <label>
              FFT size
              <select value={co.fftSize} onChange={(e) => setOfdm('fftSize', Number(e.target.value))}>
                {[256, 512, 1024, 2048].map((n) => (
                  <option key={n} value={n}>
                    {n} ({((n / 48000) * 1000).toFixed(1)} ms, {(48000 / n).toFixed(1)} Hz spacing)
                  </option>
                ))}
              </select>
            </label>
            <label>
              Cyclic prefix (samples @ 48 kHz)
              <input type="number" min={16} max={co.fftSize / 2} value={co.cpLength} onChange={(e) => setOfdm('cpLength', num(e.target.value))} />
            </label>
            <label>
              Band preset
              <select
                value={BAND_PRESETS.findIndex((b) => b.loHz === co.loHz && b.hiHz === co.hiHz)}
                onChange={(e) => {
                  const b = BAND_PRESETS[Number(e.target.value)];
                  if (b) onChange({ ...settings, customOfdm: { ...co, loHz: b.loHz, hiHz: b.hiHz } });
                }}
              >
                <option value={-1}>Custom range</option>
                {BAND_PRESETS.map((b, i) => (
                  <option key={b.name} value={i}>
                    {b.name}
                  </option>
                ))}
              </select>
            </label>
            <label>
              Lower / upper frequency (Hz)
              <span className="row">
                <input type="number" value={co.loHz} onChange={(e) => setOfdm('loHz', num(e.target.value))} />
                <input type="number" value={co.hiHz} onChange={(e) => setOfdm('hiHz', num(e.target.value))} />
              </span>
            </label>
            <label>
              Pilot spacing (every N-th carrier)
              <input type="number" min={2} max={32} value={co.pilotSpacing} onChange={(e) => setOfdm('pilotSpacing', num(e.target.value))} />
            </label>
            <label>
              Modulation
              <select value={co.bitsPerCarrier} onChange={(e) => setOfdm('bitsPerCarrier', Number(e.target.value) as 1 | 2 | 4)}>
                <option value={1}>BPSK (1 bit/carrier)</option>
                <option value={2}>QPSK (2 bits/carrier)</option>
                <option value={4}>16-QAM (4 bits/carrier)</option>
              </select>
            </label>
            <label>
              Inner code (convolutional, K=7)
              <select value={co.codeRate} onChange={(e) => setOfdm('codeRate', Number(e.target.value) as 0 | 1 | 2 | 3)}>
                <option value={0}>Uncoded</option>
                <option value={1}>Rate 1/2</option>
                <option value={2}>Rate 2/3</option>
                <option value={3}>Rate 3/4</option>
              </select>
            </label>
            <label>
              Outer Reed–Solomon parity per block
              <select value={co.bodyParity} onChange={(e) => setOfdm('bodyParity', Number(e.target.value))}>
                {[0, 8, 16, 24, 32].map((v) => (
                  <option key={v} value={v}>
                    {v} bytes {v ? `(corrects ${v / 2})` : '(off)'}
                  </option>
                ))}
              </select>
            </label>
            <label>
              Frames per burst
              <input type="number" min={1} max={64} value={co.framesPerBurst} onChange={(e) => setOfdm('framesPerBurst', num(e.target.value))} />
            </label>
            <div className="small span2">
              {resolved.ok && coPlan ? (
                <>
                  {coPlan.data.length} data + {coPlan.pilots.length} pilot carriers ({coPlan.loBin}–{coPlan.hiBin}), {coPlan.symbolsPerSecond.toFixed(1)} symbols/s, CP{' '}
                  {((co.cpLength / 48000) * 1000).toFixed(2)} ms → raw {fmtRate(coPlan.rawBitrate)}, {fmtRate(coPlan.rawBitrate * codeRateValue(co.codeRate))} after
                  inner code.
                </>
              ) : (
                !resolved.ok && (
                  <ul className="errors">
                    {resolved.errors.map((e) => (
                      <li key={e}>{e}</li>
                    ))}
                  </ul>
                )
              )}
            </div>
          </div>
        )}

        <div className="grid2">
          <label>
            Packet payload, MFSK (bytes)
            <input type="number" min={MIN_PACKET_SIZE} max={MAX_PAYLOAD} value={settings.packetSize} onChange={(e) => set('packetSize', num(e.target.value))} />
          </label>
          <label>
            Packet payload, OFDM (bytes)
            <input type="number" min={MIN_PACKET_SIZE} max={MAX_PAYLOAD} value={settings.ofdmPacketSize} onChange={(e) => set('ofdmPacketSize', num(e.target.value))} />
          </label>
          <label>
            Output amplitude (0–1, sender)
            <input type="number" step={0.05} min={0.05} max={1} value={settings.amplitude} onChange={(e) => set('amplitude', num(e.target.value))} />
          </label>
          <label>
            Repeat META every N packets (MFSK)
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
            Gap between frames/bursts (ms)
            <input type="number" min={0} max={1000} value={settings.gapMs} onChange={(e) => set('gapMs', num(e.target.value))} />
          </label>
          <label>
            MFSK detection threshold (0.3–0.9)
            <input type="number" step={0.05} min={0.3} max={0.9} value={settings.detectionThreshold} onChange={(e) => set('detectionThreshold', num(e.target.value))} />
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
