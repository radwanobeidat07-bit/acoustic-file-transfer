# Benchmark report (V2)

**Scope and honesty statement.** Every number below was produced by running the real
encoder and decoder over *simulated* channels in Node (`npm run bench`). No V2 result
here comes from a physical speaker → air → microphone transmission; those measurements
are pending (procedure: [TESTING.md](TESTING.md#v2-physical-comparison-procedure-v1-vs-balanced-vs-high-speed)).
The V1 MFSK profile was physically validated by the developer with a small text file.

Raw tables: [benchmark-results.md](benchmark-results.md) (V2) and
[benchmark-v1-baseline.md](benchmark-v1-baseline.md) (V1 baseline, recorded before any V2 change).

## Metric definitions

| Metric | Definition |
|---|---|
| Raw modulation rate | data subcarriers × bits per carrier × OFDM symbols/s (MFSK: baud × bits/symbol) |
| After inner code | raw × convolutional code rate |
| Payload goodput | transmitted payload bits ÷ total air time (lead-in, preambles, training, headers, RS, CRC, META repeats, END, gaps) for a verified single-pass transfer |
| Original-file rate | original file bits ÷ air time; includes compression gain, therefore **not** a modem speed. Not used in the tables below (random payloads are incompressible). |
| Byte error rate | wrong bytes in a burst payload after the inner decoder, before Reed–Solomon |
| EVM | RMS distance of equalised data carriers from the nearest constellation point, dB |

## Baseline (V1, measured before V2 work)

| Profile | Raw | Goodput (simulated, 128-byte packets) |
|---|---|---|
| Robust | 200 bit/s | 131 bit/s |
| Standard | 400 bit/s | 260 bit/s |
| Fast | 600 bit/s | 379 bit/s |

## V2 throughput (simulated, clean channel, 10 KiB random, single pass, all verified by SHA-256)

| Profile | Raw | After inner code | Payload goodput | × V1 Standard |
|---|---|---|---|---|
| Reliable / Standard (V1) | 400 bit/s | — | 260 bit/s | 1× |
| **Balanced** — OFDM-QPSK, rate ½ | 14.70 kbit/s | 7.35 kbit/s | **5.58 kbit/s** | **21×** |
| **High Speed** — OFDM-16QAM, rate ½ | 29.40 kbit/s | 14.70 kbit/s | **10.02 kbit/s** | **38×** |

Targets from the V2 brief: Balanced 2–5 kbit/s and ≥ 5× V1; High Speed 5–15 kbit/s.
Both are met **in simulation only**. Overhead accounts for ~24 % (Balanced) and ~32 %
(High Speed) of the post-code rate: bootstrap section (~0.27 s per burst), 2 training
symbols, frame headers + RS(16) + CRC, 30 ms gaps, META every 32 packets, END.

| File | Standard (V1) | Balanced | High Speed |
|---|---|---|---|
| 1 KiB | 33 s | 2.8 s | 2.1 s |
| 10 KiB | 5.3 min | 15 s | 8.5 s |
| 100 KiB | 52 min | 2.3 min | 75 s |
| 1 MiB | 8.9 h | 24 min | 13 min |

## Robustness (simulated; verified 4 KiB in one pass)

| Channel | Robust | Standard | Balanced | High Speed |
|---|---|---|---|---|
| clean / SNR 20 dB / SNR 10 dB | ✔ | ✔ | ✔ | ✔ |
| SNR 5 dB | ✔ | ✔ | ✘ | ✘ |
| speaker/mic response (± noise) | ✔ | ✔ | ✔ | ✔ |
| desk + wall reflections | ✔ | ✔ | ✔ | ✔ |
| + late echoes 9 ms and 17 ms | ✔ | ✔ | ✔ | ✘ |
| reverb RT60 0.4 s (moderate, strong) | ✔ | ✔ | ✔ | ✔ |
| clock +300 ppm | ✔ | ✔ | ✔ | ✔ |
| clock −1000 ppm | ✔ | ✔ | ✔ | ✘ |
| clipping, 6 dB overdrive | ✔ | ✔ | ✔ | ✘ |
| combined (response + echo + noise + 200 ppm) | ✔ | ✔ | ✔ | ✔ |

V1 remains the most robust (it trades ~20–40× speed for it), as intended for the
Reliable fallback. At 5 dB SNR the Balanced bursts were not acquired (header/sync), so
the OFDM acquisition — not the payload code — is the first limit in heavy noise.
High Speed is sensitive to clipping, large clock offsets and long echoes, as expected
for 16-QAM; it stays labelled experimental.

## Configuration ablations (simulated, raw burst payloads)

- **FFT / CP**: at the same raw rate, FFT 1024 / CP 256 beats 512 / 128 on every
  multipath channel (late echoes 21 % vs 31 % uncoded byte errors; strong reverb 0.8 % vs
  11 %). FFT 2048 / CP 512 handles very late echoes best (2.9 %) but loses ~1–3 dB in noise
  and reacts slower to change; it is available as an experimental setting.
- **Code rate**: QPSK rate ½ had 0 residual errors on every hard channel; ⅔ and ¾ leave
  0.5–1.7 % on the late-echo channel. 16-QAM ½ leaves 3.2 % there (beyond RS), ¾ fails.
- **Band**: Extended 1–16 kHz adds 42 % rate but carriers above the simulated speaker's
  roll-off sit at 0 dB EVM (the soft decoder still rescued them here). Narrow 1.5–6 kHz is
  the safest choice for poor speakers (EVM −22 dB on the combined channel).
- **Tone-set / equalisation ablation for V1**: see benchmark-v1-baseline.md.

## Processing performance (Node, one desktop core)

| Item | Measured |
|---|---|
| FFT 1024 | 14.5 µs |
| OFDM encode | ~700× real time |
| OFDM decode, own profile only | 130–200× real time |
| Decode, **auto mode** (3 MFSK detectors + OFDM in parallel) | 30–48× real time |

Auto mode is dominated by the three V1 MFSK detectors. On a phone 3–10× slower than this
desktop core, auto mode would still run at roughly 3–15× real time; if a device shows a
high "Decoder processing load", select a single profile under *Receiver listens for*.

## Known limiting factors (to investigate physically)

1. Speaker/microphone frequency response above ~8–10 kHz on small devices (use the
   per-subcarrier SNR plot; narrow the band if needed).
2. Long reverberation beyond the 5.3 ms cyclic prefix (FFT 2048 / CP 512 option).
3. OFDM acquisition at low SNR (bootstrap is BPSK rate ½ over only 49 carriers).
4. Browser audio processing (AGC, noise suppression) that ignores our request to disable it.
5. Loudspeaker non-linearity at high volume — 16-QAM is the first casualty.
