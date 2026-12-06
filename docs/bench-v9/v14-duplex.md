# V14 full-duplex feasibility (waveform simulation)

Generated 2026-12-06 by `tests/v14duplex.bench.ts`. A device receives a 300-byte transfer on channel A (17.5–19 kHz) while its own speaker plays on channel B (19–20 kHz). SIR = how much louder its own signal is at its own microphone than the remote one. 4 trials per cell; the receiver listens to channel A only. Not a physical result.

| Speaker | Cancellation | SIR 0 dB | SIR 10 dB | SIR 20 dB | SIR 30 dB | SIR 40 dB |
|---|---|---:|---:|---:|---:|---:|
| linear | none | 4/4 | 0/4 | 0/4 | 0/4 | 0/4 |
| linear | known-waveform subtraction | 4/4 | 4/4 | 4/4 | 4/4 | 4/4 |
| mild | none | 4/4 | 0/4 | 0/4 | 0/4 | 0/4 |
| mild | known-waveform subtraction | 4/4 | 4/4 | 4/4 | 4/4 | 0/4 |
| strong | none | 4/4 | 0/4 | 0/4 | 0/4 | 0/4 |
| strong | known-waveform subtraction | 4/4 | 4/4 | 4/4 | 0/4 | 0/4 |
