# V12 long-range profile (waveform simulation)

Generated 2026-12-06 by `tests/v12range.bench.ts`. Real rendered audio, attenuated and mixed with white Gaussian noise (optionally a 1.3 ms echo at 0.6 amplitude), decoded by the full receiver. **First pass only, no repair.** 8 random files per cell. In-band SNR is measured over the 1.5 kHz the band occupies. This is not a physical range measurement.

| Profile | Data mode | Information rate |
|---|---|---:|
| q6-auto | DQPSK, rate 1/2 (metadata: DBPSK, rate 1/2) | 1200 bit/s |
| q6-robust | DBPSK, rate 1/2 (metadata: DBPSK, rate 1/2) | 600 bit/s |
| q6-range | DBPSK, rate 1/2, 2× repetition (long range) (metadata: DBPSK, rate 1/2, 4× repetition (long range)) | 300 bit/s |
| q6-range4 | DBPSK, rate 1/2, 4× repetition (long range) (metadata: DBPSK, rate 1/2, 4× repetition (long range)) | 150 bit/s |

One 64-byte burst lasts 1.56 s in DBPSK r1/2, 2.90 s with ×2, 5.59 s with ×4 (100-byte body).

## 64 B file, noise only: files verified out of 8 (median seconds to verification)

| Profile | Playback (s) | 10 dB | 6 dB | 3 dB | 1 dB | -1 dB | -3 dB | -5 dB |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| q6-auto | 1.87 | 8 (1.88) | 8 (1.88) | 6 (1.88) | 0 | 0 | 0 | 0 |
| q6-robust | 1.87 | 8 (1.88) | 8 (1.88) | 6 (1.88) | 0 | 0 | 0 | 0 |
| q6-range | 6.37 | 8 (6.4) | 8 (6.4) | 8 (6.4) | 7 (6.4) | 2 (6.4) | 0 | 0 |
| q6-range4 | 6.37 | 8 (6.4) | 8 (6.4) | 8 (6.4) | 7 (6.4) | 2 (6.4) | 0 | 0 |

## 600 B file, noise only: files verified out of 8 (median seconds to verification)

| Profile | Playback (s) | 10 dB | 6 dB | 3 dB | 1 dB | -1 dB | -3 dB | -5 dB |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| q6-auto | 6.88 | 8 (5.97) | 0 | 0 | 0 | 0 | 0 | 0 |
| q6-robust | 11.4 | 8 (10.49) | 8 (10.49) | 4 (10.49) | 0 | 0 | 0 | 0 |
| q6-range | 24.46 | 8 (21.5) | 8 (21.5) | 8 (21.5) | 1 (21.5) | 0 | 0 | 0 |
| q6-range4 | 41.66 | 8 (38.7) | 8 (38.7) | 8 (38.7) | 4 (38.7) | 0 | 0 | 0 |

## 64 B file, with a 1.3 ms echo: files verified out of 8 (median seconds to verification)

| Profile | Playback (s) | 10 dB | 6 dB | 3 dB | 1 dB | -1 dB | -3 dB | -5 dB |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| q6-auto | 1.87 | 8 (1.88) | 8 (1.88) | 5 (1.88) | 0 | 0 | 0 | 0 |
| q6-robust | 1.87 | 8 (1.88) | 8 (1.88) | 5 (1.88) | 0 | 0 | 0 | 0 |
| q6-range | 6.37 | 8 (6.4) | 8 (6.4) | 8 (6.4) | 8 (6.4) | 7 (6.4) | 0 | 0 |
| q6-range4 | 6.37 | 8 (6.4) | 8 (6.4) | 8 (6.4) | 8 (6.4) | 7 (6.4) | 0 | 0 |

## 600 B file, with a 1.3 ms echo: files verified out of 8 (median seconds to verification)

| Profile | Playback (s) | 10 dB | 6 dB | 3 dB | 1 dB | -1 dB | -3 dB | -5 dB |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| q6-auto | 6.88 | 8 (5.97) | 1 (5.97) | 0 | 0 | 0 | 0 | 0 |
| q6-robust | 11.4 | 8 (10.49) | 8 (10.49) | 1 (10.49) | 0 | 0 | 0 | 0 |
| q6-range | 24.46 | 8 (21.5) | 8 (21.5) | 8 (21.5) | 7 (21.5) | 0 | 0 | 0 |
| q6-range4 | 41.66 | 8 (38.7) | 8 (38.7) | 8 (38.7) | 8 (38.7) | 2 (38.7) | 0 | 0 |

