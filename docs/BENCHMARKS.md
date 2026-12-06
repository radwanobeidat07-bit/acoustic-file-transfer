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

---

# V3 benchmark summary (simulation only)

Raw tables: [benchmark-v3-results.md](benchmark-v3-results.md) (`npm run bench:v3`). V2 baseline
before V3 work: [benchmark-v2-baseline.md](benchmark-v2-baseline.md). No physical results yet.

**Goodput here = original file bits ÷ total session time** (connection, calibration,
feedback turnarounds and retransmissions included). Every run is counted, failures included.

## Headline numbers (median of 2–3 trials)

| Channel (simulated) | V2 one-way Balanced, 50 KiB | V3 Automatic, 50 KiB | V3 Max speed, 50 KiB |
|---|---|---|---|
| clean | 70.6 s (5.8 kbit/s), 3/3 | **25.9 s (15.8 kbit/s)**, 3/3 | **18.8 s (21.9 kbit/s)**, 2/2 |
| speaker/mic response + noise | 70.6 s, 3/3 | **35.1 s (11.7 kbit/s)**, 3/3 | 28.5 s (14.4 kbit/s), 2/2 |
| room (desk echo + reverb) | 70.6 s, 3/3 | 60.9 s (6.7 kbit/s), 3/3 | — |
| clock ±300 ppm | 70.6 s, 3/3 | **42.9 s (9.5 kbit/s)**, 3/3 | — |
| interference 8–20 s | 70.6 s, 3/3 | **39.4 s (10.4 kbit/s)**, 3/3 (40 frames retransmitted) | — |
| uniform noise, in-band SNR ≈ 8 dB | **70.6 s**, 3/3 | 155.2 s (2.6 kbit/s), 3/3 | 114.3 s (3.6 kbit/s), 2/2 |

File-size scaling (clean, Automatic): 50 B 3.3 s · 1 KiB 4.7 s · 10 KiB 7.8 s ·
100 KiB 46.9 s (17.5 kbit/s) · 250 KiB 109 s (18.8 kbit/s). Setup (connection +
calibration) 1.3 s without probe, 2.0 s with.

## What the numbers show — including where V3 is worse

- **Faster on favourable and moderately impaired channels:** 2–3× V2 one-way, and up to
  ~22 kbit/s with Maximum speed in the clean simulation.
- **Completion rate:** V3 completed 100 % of its simulated sessions; V2 one-way also
  verified in one pass on every channel in this table, so these channels do **not**
  demonstrate a completion-rate advantage. (V3's advantage under loss is shown in the
  session tests: interference, lost feedback and interruption are recovered automatically,
  whereas V2 requires the user to notice and repeat manually.)
- **Slower on uniform noise (SNR ≈ 8 dB):** the controller is too conservative there
  (3 dB margin + 2 dB report quantisation → BPSK in a trimmed band), while V2's fixed
  QPSK r½ succeeded. **Known issue, top priority for tuning** (margin / quantisation /
  faster margin reduction at low rates).
- **Small files:** the session costs 1.3–2 s before data flows; a 50-byte file takes
  3.3 s (V2 one-way: 1.7 s, but without any delivery confirmation).
- **Control channel:** the OFDM control link decoded 8/12 messages in the room model vs
  12/12 for V1 MFSK; it is ~3.5× faster (0.64 s vs 2.2 s). Fallback to MFSK after failed
  attempts covers this, at the cost of time.

---

# V3.1 and the permanent cross-version benchmark

See [V3.1.md §3b](V3.1.md) for the summary and [benchmark-compare-results.md](benchmark-compare-results.md) for every cell (`npm run bench:compare`, simulation only).

V3.2 regression matrix: [benchmark-v32-results.md](benchmark-v32-results.md) (`BENCH_PLAN=v32 npm run bench:compare`), summary in [V3.2.md §4](V3.2.md).

## V4 (simulation)

`npm run bench:v4` → [benchmark-v4-results.md](benchmark-v4-results.md). It compares
direct transfer, first transfer after discovery, first after connection, and subsequent
transfers in a session. It also covers 10 small files (direct, separate sessions, one
session with and without cache), bidirectional transfer and recovery. Summary and
interpretation: [V4.md](V4.md) §17. All simulated. Physical figures are pending.

## V5 (simulation)

`npm run bench:v5` → [benchmark-v5-results.md](benchmark-v5-results.md). It covers every quiet
profile across 12 simulated channels (3 seeds), file sizes up to 10 KiB, a cross-version
comparison on the shared harness, generated-waveform spectra (with and without glide) and
receiver processing cost. V5 is also part of `IMPLEMENTATIONS` in
`tests/bench/harness.ts`, so `npm run bench:compare` includes it. The full compare matrix
was not re-run for V5. Physical results, distance and audibility: unavailable.

## V6 (simulation)

`npm run bench:v6` → [benchmark-v6-results.md](benchmark-v6-results.md). The run covers
V5 against V6 profiles on 13 channel models, 13 synthetic sounds at 4 levels with three
receivers (with Wilson intervals), disturbance timing, sizes from 50 B to 100 KiB with V2 for
scale, 13 minutes of noise only, generated spectra, front-end response, CPU and a stage
ablation.

- **Headline:** 50 B in 1.75 s (V5: 9.43 s); ≈ 975 bit/s sustained; 92 % completion at
  +10…+30 dB sound.
- **Worse than V5:** broadband noise, sound loud enough to clip the microphone (+40 dB), and
  RT60 0.6 s reverberation.

Summary and limitations: [V6.md](V6.md) §7–§8. Physical results: unavailable.

## V7 (simulation)

`npm run bench:v7` → [benchmark-v7-results.md](benchmark-v7-results.md): the V6-vs-V7 direct
regression gate (waveform identity, air time, orchestration overhead, receiver-verified time),
the automatic receiver against the preserved V6 receiver on 13 sounds × 3 levels with
identical audio, routing of V1/V2/V5/V6, five minutes of sound without transmissions, file
sizes 50 B – 1 MiB (streamed), file types, and the quiet connected workflow (discovery,
connection, confirmed delivery, session reuse, recovery). Summary: [V7.md](V7.md) §7.
Historical V1–V5 rows are not re-run by this benchmark; their results remain in the earlier
reports. Physical results: unavailable.

---

# V9 benchmark report

Full tables: [bench-v9/v9.md](bench-v9/v9.md) (platform), [bench-v9/v16-fdm.md](bench-v9/v16-fdm.md) (two-channel experiment). Raw data in the matching `.json` files. Commands: `npx vitest run --config vitest.bench.config.ts tests/benchmark-v9.bench.ts` and `… tests/v16fdm.bench.ts`. Direct-path guard: `npx vitest run tests/v9baseline.test.ts`.

## Kinds of evidence

| Kind | In this report |
|---|---|
| Historical physical results (user reports, earlier versions) | ≈ 2 s for a 50 B file; no audible sound on the tested devices; reception during nearby speech; V8.2 success at ≈ 10–13 s for the user's test file. Not controlled, not re-measured. |
| New physical measurements | **None.** No second device or acoustic path was available in this session. |
| Waveform simulation | The real renderer and real decoder with modelled noise, fading, echoes and resampling: direct transfer, FDM, per-frame messaging, capsules through a lossy chain. |
| Protocol simulation | The real node logic, encoding and cryptography on a timing model with distance, loss, carrier sensing and collisions: messaging, broadcast, receipts. |
| Offline processing | Wall-clock timings on the development PC (Node, one thread). |
| Targets | The roadmap's 24 kbit/s target is not reached and is not reachable with the V6 PHY in a 1.5 kHz band. |

## Headline results (all simulation)

| Area | Result |
|---|---|
| Direct transfer (V8.2 path, unchanged) | 50 B Speed: 1.73 s waveform, verified at 1.82 s. 100 B Speed: 2.40 s / 2.42 s. Identical to the V8.2 report. |
| Short message, send → acknowledged | 1.95 s plain, 1.89 s encrypted (median of 20; waveform at 1–2 m: 1.84–1.89 s). |
| 600 B message (4 fragments) | 7.0 s. |
| Message under frame loss | Delivered 20/20 at 10 % loss, 18/20 at 20 %, 15/20 at 40 %. The rest were "unconfirmed"; none were silently lost. |
| Broadcast to 8 receivers | 15 % loss: 6.9 of 8 received on average. Receipts: 6.2 of 8 at 0 % loss and 4.9 of 8 at 15 % (slot collisions), in a 9.4 s round. |
| Encryption overhead | +28 B per frame. +0 to +190 ms air time, depending on whether the larger frame switches from DBPSK to DQPSK. Seal + open ≈ 0.11 ms on the PC. |
| Two channels at once (A+B, equal total power) | 4 KiB in 17.2 s vs 26.9 s for Main Speed (≈ 1.56× goodput) at 20 dB. Under 3 dB fading, A+B delivered 2/3 against 3/3 for Main. |
| Processing | Decoding all four quiet bands runs 50× faster than real time on the PC. |
| Ranging | Valid in 144 of 144 simulated exchanges from 0.3 to 5 m. Constant 3 mm error from idealised geometry. Physical accuracy unknown. |
| Delta sync | A 200 kB file with two small edits needs a 9.4 kB manifest plus a 0.7 kB delta, versus 200 kB for the whole file. Compute 10 ms, apply 2 ms. |
| Learned profiles | A DQPSK r1/2 history with learned loss above 30 % makes Automatic start in Reliability. Evidence decays with a 2-day half-life. |

## V9.1 additions (all simulation)

| Area | Result | Report |
|---|---|---|
| Broadcast receipts, up to 3 rounds | 8 receivers: 8.0 of 8 at 0 % loss (19.5 s), 7.8 of 8 at 15 % (21.2 s); V9.0 one round: 6.2 / 4.9 | docs/bench-v9/v9.md |
| Long-range profile `q6-range` | 64 B: 8/8 at 3 dB in-band SNR and 7/8 at 1 dB, where Reliability gives 6/8 and 0/8; 6.4 s vs 1.9 s | docs/bench-v9/v12-range.md |
| Clock offset (protocol simulation, 2 m, 55 ppm) | offset error < 0.25 ms, drift within 15 ppm of truth, from 4 exchanges | tests/v91clock.test.ts |
| Re-acknowledgement fix | 30 % frame loss: game messages confirmed 8/12 before, ≥ 10/12 after | tests/v91rooms.test.ts |
| Full duplex (adjacent bands) | without cancellation fails at ≥ 10 dB self-interference; ideal subtraction tolerates 40 dB (linear speaker), 30 dB (mild distortion), 20 dB (strong) | docs/bench-v9/v14-duplex.md |
| Environments | strong reverberation (RT60 1.5 s) defeats every profile on the first pass (`q6-range` 2/5); crowd and machinery need `q6-robust` for 1 KB | docs/bench-v9/v28-environments.md |

## Findings fixed during benchmarking

- The simulator let virtual time pass while WebCrypto work was in flight, which made encrypted messages look 2.5× slower than plain ones. Fixed: the simulated clock now waits for in-flight crypto.
- The acknowledgement timeout assumed a 900 ms ACK, while encrypted ACKs are longer. It is now computed from the real ACK air time.
- V9.1: a game move, configuration proposal or room key repeated after a lost acknowledgement was dropped as a duplicate without a new acknowledgement. Found while writing the private-room tests; fixed and measured (above).
- A single trial per broadcast configuration happened to show no loss. The benchmark now runs 10 trials per configuration and reports means.

# V9.3 benchmark notes (simulation only)

**File transfer (V8.2 waveform benchmark, 163 runs):**
- 9.2.0 and 9.3.0 both verify 161 of 161 completed transfers.
- 159 times are identical within 0.03 s; the median is 9.49 s on both.
- Two 1 KiB runs over the fading channel vary between repeated runs of the same code (up to 3.6 s), so that is not a version difference.

**Consecutive messages** (protocol simulation, half duplex, 400 ms carrier-sense delay, 3 laptop → phone messages, 20 seeds = 60 messages):

| Scenario | 9.2 behaviour | 9.3 |
|---|---|---|
| return link works: arrived / confirmed | 55 / 16 | 60 / 60 |
| return link dead: arrived | 48 | 60 (all honestly "unconfirmed") |
| 3 each way, then reverse | — | 120 / 120 in order |
| 20 consecutive incl. Arabic | — | 20 / 20 exact |
| simultaneous sends from both ends (20 pairs) | lockstep retries | ≥ 19/20 arrive, ≥ 17/20 both confirmed |

**Distance (chirp model):** calibrating at 1.00 m, then measuring at 2.40 m, lands within 5 cm. A wrong reference is rejected. With a dead return path, measurement stops after 2 exchanges (about 10 s instead of 30 s).

None of these figures is physical.
