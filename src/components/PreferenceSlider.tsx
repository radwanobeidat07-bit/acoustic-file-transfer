import { useId } from 'react';

export type PreferenceValue = 'speed' | 'auto' | 'reliability';

const POSITIONS: Array<{ value: PreferenceValue; label: string; hint: string }> = [
  { value: 'speed', label: 'Speed', hint: 'Minimizes transfer time and unnecessary setup.' },
  { value: 'auto', label: 'Automatic', hint: 'Automatically balances speed and reliability.' },
  { value: 'reliability', label: 'Reliability', hint: 'Prioritizes successful delivery in difficult conditions.' },
];

/**
 * Three-position transmission preference. A native range input (min 0, max 2, step 1)
 * provides snapping, keyboard (arrows / Home / End), touch and screen-reader support;
 * the labels underneath are buttons that select their position.
 */
export function PreferenceSlider({ value, onChange, disabled }: { value: PreferenceValue; onChange: (v: PreferenceValue) => void; disabled?: boolean }) {
  const id = useId();
  const index = Math.max(0, POSITIONS.findIndex((p) => p.value === value));
  const current = POSITIONS[index];
  return (
    <div className={`pref-slider${disabled ? ' disabled' : ''}`}>
      <label htmlFor={id} className="pref-title">
        Transmission preference
      </label>
      <input
        id={id}
        type="range"
        min={0}
        max={2}
        step={1}
        value={index}
        disabled={disabled}
        aria-valuetext={current.label}
        aria-describedby={`${id}-hint`}
        onChange={(e) => onChange(POSITIONS[Number(e.target.value)].value)}
      />
      <div className="pref-labels">
        {POSITIONS.map((p, i) => (
          <button
            key={p.value}
            type="button"
            className={i === index ? 'selected' : ''}
            aria-pressed={i === index}
            disabled={disabled}
            onClick={() => onChange(p.value)}
          >
            {p.label}
          </button>
        ))}
      </div>
      <p id={`${id}-hint`} className="small muted pref-hint">
        {current.hint}
        {disabled ? ' (fixed while a transfer is running)' : ''}
      </p>
    </div>
  );
}
