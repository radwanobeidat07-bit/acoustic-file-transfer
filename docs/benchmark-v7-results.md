# V7 benchmark results (simulation)

Generated 2026-12-04T03:22:49.455Z by `npm run bench:v7`. **Simulation only: no number here is a physical measurement.**

Signal model: V6 rendered at peak 0.35, attenuated ×0.04 to the microphone, white floor RMS 0.0003. Every result decodes genuinely rendered audio with the real receive engine.

## 1. Direct transfer regression gate (V6 vs V7 Direct Quiet)

| Measure | V6 (6.0.0 path) | V7 Direct Quiet | Gate |
|---|---|---|---|
| Waveform, 50 B text, 48 kHz | 92192 samples | 92192 samples, bit-identical | pass |
| Acoustic air time (50 B) | 1.921 s | 1.921 s | pass (0 extra) |
| Mandatory frames before/after data | none | none (one FILE burst) | pass |
| Send orchestration: decision + plan + first audio (median / p90, 100 runs) | 0.099 / 0.147 ms | 0.094 / 0.139 ms | pass (Δ -0.004 ms ≤ 50 ms) |
| Strategy decision alone | — | 0.027 µs | — |
| Receiver-verified time, 50 B, clean (median over 8 seeds; V6 receiver vs V7 automatic receiver) | 1.96 s (8/8) | 1.96 s (8/8) | pass |
| Receiver CPU per audio second (Node, this machine) | 51.7 ms | 51.2 ms (audible decoders asleep: gate open 0.0 s) | — |

### Transmission preference (direct quiet; air time of one pass)

| Size | Automatic (= V6 default) | Speed | Reliability |
|---|---|---|---|
| 50 B | q6-auto: 1.68 s (238 bit/s) | q6-auto: 1.68 s (238 bit/s) | q6-robust: 1.68 s (238 bit/s) |
| 100 B | q6-auto: 2.35 s (341 bit/s) | q6-auto: 2.35 s (341 bit/s) | q6-robust: 2.35 s (341 bit/s) |
| 512 B | q6-auto: 6.30 s (651 bit/s) | q6-fast: 4.38 s (936 bit/s) | q6-robust: 10.23 s (400 bit/s) |
| 1024 B | q6-auto: 10.32 s (793 bit/s) | q6-fast: 7.23 s (1133 bit/s) | q6-robust: 18.14 s (452 bit/s) |
| 5120 B | q6-auto: 43.78 s (936 bit/s) | q6-fast: 30.76 s (1331 bit/s) | q6-robust: 82.69 s (495 bit/s) |
| 10240 B | q6-auto: 85.28 s (961 bit/s) | q6-fast: 60.00 s (1365 bit/s) | q6-robust: 164.34 s (498 bit/s) |
| 51200 B | q6-auto: 421.43 s (972 bit/s) | q6-fast: 296.74 s (1380 bit/s) | q6-robust: 818.09 s (501 bit/s) |
| 102400 B | q6-auto: 840.54 s (975 bit/s) | q6-fast: 591.90 s (1384 bit/s) | q6-robust: 1635.12 s (501 bit/s) |
| 512000 B | q6-auto: 4197.19 s (976 bit/s) | q6-fast: 2955.70 s (1386 bit/s) | q6-robust: 8171.33 s (501 bit/s) |
| 1048576 B | q6-auto: 8594.19 s (976 bit/s) | q6-fast: 6052.16 s (1386 bit/s) | q6-robust: 16734.30 s (501 bit/s) |

Speed equals Automatic for one-burst files (≤ 240 B) by design: the single V6 FILE burst is the physically proven fast path.

## 2. Automatic receiver vs preserved V6 receiver (identical audio and seeds)

50 B text file, V6 Automatic, 4 seeds per cell. Interference level relative to the V6 signal RMS at the microphone. Cell: completions V6 receiver / automatic receiver · median verified s · automatic receiver audible-decoder activity.

| Sound | +10 dB | +20 dB | +30 dB |
|---|---|---|---|
| One nearby talker | 4/4 of 4 · 1.96 s · 90 % | 4/4 of 4 · 1.96 s · 90 % | 4/4 of 4 · 1.96 s · 90 % |
| Four simultaneous talkers | 4/4 of 4 · 1.96 s · 81 % | 4/4 of 4 · 1.96 s · 81 % | 4/4 of 4 · 1.96 s · 81 % |
| Café (babble, clinks, rumble) | 4/4 of 4 · 1.96 s · 85 % | 4/4 of 4 · 1.96 s · 85 % | 4/4 of 4 · 1.96 s · 85 % |
| Music (chords, kick, hi-hat) | 4/4 of 4 · 1.96 s · 83 % | 4/4 of 4 · 1.96 s · 83 % | 4/4 of 4 · 1.96 s · 83 % |
| Keyboard typing | 4/4 of 4 · 1.96 s · 95 % | 4/4 of 4 · 1.96 s · 95 % | 4/4 of 4 · 1.96 s · 95 % |
| Desk fan | 4/4 of 4 · 1.96 s · 0 % | 4/4 of 4 · 1.96 s · 0 % | 4/4 of 4 · 1.96 s · 0 % |
| Air conditioner (60 Hz) | 4/4 of 4 · 1.96 s · 0 % | 4/4 of 4 · 1.96 s · 0 % | 4/4 of 4 · 1.96 s · 0 % |
| Machinery | 4/4 of 4 · 1.96 s · 43 % | 4/4 of 4 · 1.96 s · 43 % | 4/4 of 4 · 1.96 s · 43 % |
| Traffic | 4/4 of 4 · 1.96 s · 62 % | 4/4 of 4 · 1.96 s · 62 % | 4/4 of 4 · 1.96 s · 62 % |
| Wind on the microphone | 4/4 of 4 · 1.96 s · 98 % | 4/4 of 4 · 1.96 s · 98 % | 4/4 of 4 · 1.96 s · 98 % |
| Claps, door, dropped objects | 4/4 of 4 · 1.96 s · 93 % | 4/4 of 4 · 1.96 s · 93 % | 3/3 of 4 · 1.96 s · 93 % |
| Broadband white noise | 0/0 of 4 · — s · 0 % | 0/0 of 4 · — s · 0 % | 0/0 of 4 · — s · 0 % |
| Steady tone at 19.1 kHz (in band) | 4/4 of 4 · 1.96 s · 0 % | 4/4 of 4 · 1.96 s · 0 % | 4/4 of 4 · 1.96 s · 0 % |

Totals: V6 receiver 143, automatic receiver 143 completions of 156. Identical outcome and identical verification sample time in 156/156 trials (the V6 decoders receive exactly the same samples in both receivers).

### Routing and false detections (automatic receiver)

| Signal (200 B, after 2 s of silence) | Decoded | Detected as | Verified after start (s) | Audible decoders active |
|---|---|---|---|---|
| V1 MFSK Standard (audible) | yes | V1 · V1 · Reliable – Standard (4-FSK, 200 baud, 400 bit/s raw) | 8.84 | 11.6 of 13.6 s |
| V2 OFDM Balanced (audible) | yes | V2 · V2 · OFDM QPSK r1/2, FFT 1024, CP 256 | 1.20 | 2.6 of 4.6 s |
| V5 quiet MFSK | yes | V1 · Quiet 18.5–20 kHz · Robust (4-FSK, 100 baud) | 17.46 | 0.0 of 23.9 s |
| V6 quiet OFDM | yes | V6 · V6 Robust · 18.5–20 kHz · DBPSK r1/2 (reverberant or noisy rooms) | 3.72 | 0.0 of 6.7 s |

False detections: 300 s of sound without any transmission (speech, babble, music, keyboard, fan, machinery, traffic, impulses, white, tone): 0 valid frames, 0 transfers, preambles locked 37 (all rejected by header/CRC checks). Audible decoders active 300 of 300 s.

## 3. File sizes (V7 Direct Quiet, Automatic preference, automatic receiver, clean channel at the microphone)

Random (incompressible) data. Audio is rendered and decoded in a stream (bounded memory).

| Size | Profile | Bursts | Air time (s) | Receiver-verified (s) | Goodput (bit/s) | OK | Decoder CPU / audio |
|---|---|---|---|---|---|---|---|
| 50 B | q6-auto | 1 | 1.68 | 1.72 | 232 | yes | 8.90 % |
| 100 B | q6-auto | 1 | 2.35 | 2.39 | 335 | yes | 8.00 % |
| 512 B | q6-auto | 5 | 6.30 | 5.42 | 756 | yes | 7.48 % |
| 1024 B | q6-auto | 7 | 10.32 | 9.45 | 867 | yes | 7.37 % |
| 5120 B | q6-auto | 25 | 43.78 | 42.90 | 955 | yes | 7.54 % |
| 10240 B | q6-auto | 47 | 85.28 | 84.41 | 971 | yes | 7.48 % |
| 51200 B | q6-auto | 229 | 421.43 | 420.53 | 974 | yes | 7.61 % |
| 102400 B | q6-auto | 455 | 840.54 | 839.64 | 976 | yes | 7.98 % |
| 512000 B | q6-auto | 2269 | 4197.19 | 4196.29 | 976 | yes | 7.72 % |
| 1048576 B | q6-auto | 4645 | 8594.19 | 8593.29 | 976 | yes | 7.40 % |

### File types (compression Auto, as in the app)

| Content | Size | Sent payload | Air time (s) |
|---|---|---|---|
| Text (compressible) | 10240 B | 1869 B (DEFLATE) | 16.82 |
| Random binary (≈ JPEG/PNG/MP3/ZIP/PDF streams: already compressed) | 10240 B | 10240 B | 85.07 |
| Zeros / sparse (e.g. uncompressed WAV silence, BMP) | 10240 B | 27 B (DEFLATE) | 1.33 |

## 4. Quiet connected workflow (two simulated devices, rendered audio both ways)

Quiet control burst air time: QUIET_POLL 19 B → 761 ms; QUIET_ACK (verified) 21 B → 787 ms (80 ms wake-up pilot + V6 DBPSK r½ burst + 25 ms gap).

| Step (median over 5 runs, simulated time) | Duration |
|---|---|
| Quiet discovery scan (3 rounds × 4 response slots, one discoverable device) | 7.21 s |
| Quiet connection (request → user accepts at once → confirmed) | 2.97 s |
| 50 B file: start → receiver-confirmed delivery at the sender | 2.77 s (V6 data playback 1.68 s + confirmation) |
| 1 KB file confirmed | 11.22 s |
| 10 KB file confirmed | 86.34 s |
| Another 50 B file later in the same session (session reuse: no discovery, connection or handshake) | 2.77 s |
| First-time connected workflow for 50 B (discovery + connection + confirmed file; offer/consent excluded) | 12.95 s |
| Files confirmed | 20/20 |

Recovery: 6000 B file whose first 8 data bursts were lost in the air → complete, confirmed after 73.11 s (one clean pass: 50.65 s); Delivered — the receiver verified the SHA-256 (73.11 s).

Benchmark wall time: 1340 s.
