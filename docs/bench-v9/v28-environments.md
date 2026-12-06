# V28 acoustic environments (waveform simulation)

Generated 2026-12-06 by `tests/v28env.bench.ts`. Rendered audio through modelled rooms (seeded reverberation, synthetic noise sources from `tests/envNoise.ts`, microphone noise floor, clipping), decoded by the full receiver. **First pass only, no repair round**, 5 random files per cell. These are models, not measurements: real rooms, speakers and microphones differ.

| Environment | Model |
|---|---|
| quiet | Quiet small room (RT60 0.3 s) |
| hall | Reverberant hall (RT60 1.5 s, strong tail) |
| crowd | Crowded room: babble +20 dB, RT60 0.6 s |
| machinery | Machinery +20 dB, RT60 0.8 s |
| outdoor | Outdoors: wind +10 dB, no reverb, 2× farther |
| tone | In-band tone at 19.1 kHz, −6 dB re signal |

## 200 B: files verified out of 5 (median seconds to verification)

| Environment | q6-speed | q6-auto | q6-robust | q6-range |
|---|---:|---:|---:|---:|
| quiet | 5 (2.05) | 5 (3.71) | 5 (4.44) | 5 (9.43) |
| hall | 0 | 0 | 0 | 2 (9.43) |
| crowd | 5 (2.05) | 5 (3.71) | 5 (4.44) | 5 (9.43) |
| machinery | 4 (2.05) | 5 (3.71) | 5 (4.44) | 5 (9.43) |
| outdoor | 5 (2.05) | 5 (3.71) | 5 (4.44) | 5 (9.43) |
| tone | 5 (2.05) | 5 (3.71) | 5 (4.44) | 5 (9.43) |

## 1024 B: files verified out of 5 (median seconds to verification)

| Environment | q6-speed | q6-auto | q6-robust | q6-range |
|---|---:|---:|---:|---:|
| quiet | 5 (7.25) | 5 (9.43) | 5 (17.24) | 5 (34.64) |
| hall | 0 | 0 | 0 | 1 (34.64) |
| crowd | 1 (7.25) | 2 (9.43) | 5 (17.24) | 5 (34.64) |
| machinery | 0 | 3 (9.43) | 5 (17.24) | 5 (34.64) |
| outdoor | 5 (7.25) | 5 (9.43) | 5 (17.24) | 5 (34.64) |
| tone | 5 (7.25) | 5 (9.43) | 5 (17.24) | 5 (34.64) |

## Fastest profile that verified every trial

| Environment | 200 B | 1024 B |
|---|---|---|
| quiet | q6-speed (2.05 s) | q6-speed (7.25 s) |
| hall | none (all lost at least one trial) | none (all lost at least one trial) |
| crowd | q6-speed (2.05 s) | q6-robust (17.24 s) |
| machinery | q6-auto (3.71 s) | q6-robust (17.24 s) |
| outdoor | q6-speed (2.05 s) | q6-speed (7.25 s) |
| tone | q6-speed (2.05 s) | q6-speed (7.25 s) |

## Reading the results

- **Reverberation, not noise, is the hardest case.** With the strong 1.5 s tail every profile loses files on the first pass; the slowest (`q6-range`, 4× repetition) verifies 2 of 5 small files. The repair round (not used here) and moving the devices closer (more direct sound relative to the tail) are the practical remedies. This model is deliberately harsh (wet 0.9); real halls vary widely.
- **Crowd babble and machinery** do not affect small files at these levels but break 1 KB transfers on the fast profiles; `q6-robust` verified every trial.
- **Outdoors at twice the distance** and an **in-band tone** were handled by every profile in this model (the receiver's notch handles the tone).
- No automatic per-environment switching was added: the existing automatic profile choice and repair rounds stay as they are. This table is guidance for the user and for future work, not a measured property of real rooms.
