# Testing

## Automated tests

```bash
npm test          # all suites (V1 regression + V2)
npm run bench     # simulated channels + performance -> docs/benchmark-results.md (~15 min)
npm run typecheck
npm run build
```

| Stage | Files | Covers |
|---|---|---|
| A — maths & framing | `tests/dsp.test.ts`, `tests/ofdm.test.ts`, `tests/protocol.test.ts`, `tests/modem.test.ts`, `tests/transfer.test.ts` | FFT vs reference DFT (8 sizes), impulse/DC/tone vectors, FFT↔IFFT round trip, Hermitian → real signal; BPSK/QPSK/16-QAM unit power, every point demapped, Gray adjacency, documented mappings; bit packing; interleaver bijection and burst spreading; resampler accuracy, anti-aliasing, chunk independence; carrier plan maths; CP = copy of symbol end; burst header round trip, RS repair, malformed-field rejection, fuzzing; convolutional code at ½, ⅔, ¾; scrambler / PAPR; V1: CRC/SHA vectors, RS, frame/META test vectors, malicious metadata, duplicates/missing/out-of-order |
| B — digital loopback | `tests/ofdm.test.ts`, `tests/endToEnd.test.ts` | OFDM raw bursts for 8 configurations (FFT 256–2048, CP 64–512, BPSK/QPSK/16-QAM, uncoded and coded, narrow/balanced/extended bands); full protocol transfers incl. every byte value, multi-burst files, 50-byte file, text message; V1 suite unchanged; 1 KiB on every profile (V1 and OFDM) at 44.1 and 48 kHz |
| C — impairments | `tests/ofdm.test.ts`, `tests/endToEnd.test.ts`, `npm run bench` | noise, −40 dBFS signal, speaker/mic response, multipath beyond the CP, reverberation, ±300/−500/−1000 ppm clocks, fractional offsets, clipping, combined channel, interruption + repeat, no false detection on noise / tones / V1 audio; clock-offset estimate accuracy; automatic detection of V1 + OFDM in one mixed stream |
| D — WAV | `tests/ofdm.test.ts`, `tests/endToEnd.test.ts` | V1 WAV round trip (unchanged); OFDM QPSK and 16-QAM → 16-bit WAV → decode at 48 kHz and 44.1 kHz; 44.1 kHz capture of a 48 kHz signal through the resampler |
| E — regression | all | the complete V1 suite runs unmodified in intent (only type names changed for the profile union) |
| F — performance | `npm run bench` §6 | FFT time, encode/decode speed vs real time for own-profile and auto mode |
| compression | `tests/ofdm.test.ts` | DEFLATE choice, incompressible skip, exact round trip, zip-bomb bound, META2 validation, compressed transfers on V1 and OFDM verified against the original SHA-256 |

Digital loopback proves the software chain only. Physical speaker → air → microphone
performance is Stage E below.

## Stage E — physical acoustic tests (manual)

> Status: V1 (Reliable) was physically validated by the developer with a small text file.
> **V2 OFDM profiles have not been tested physically.** Nothing in this repository claims
> otherwise. Fill in the log below as you test.

### Setup

1. Serve the app over HTTPS to both devices (see README → "Opening on two devices").
   Load it once on each device while online.
2. On both devices, open **Link settings** and check the same profile is selected
   (default *Standard*).
3. Sender: set system volume to ~70–80 %. Disable Bluetooth audio so the built-in
   speaker is used. On iPhone, turn off silent mode (older iOS mutes Web Audio otherwise).
4. Receiver: tap **Start listening** and allow the microphone. Check the line under the
   status grid: echo cancellation / noise suppression / auto gain should read `false`.
   If the browser forces them on, note it in the log.
5. **Offline check**: after both pages are loaded, turn on airplane mode / disable Wi-Fi
   on both devices and reload; the page should still load (service worker), then run the
   test fully offline.

### Procedure (per test)

1. Place devices at the test distance, speaker facing the microphone.
2. Sender: choose the file, note *Est. duration per pass*, press **Start transmission**.
3. Receiver: watch *Signal*, *Preambles detected*, *Valid frames*, tone contrast.
   Healthy: contrast > 10 dB, confidence > 85 %.
4. At the end of the pass, if *Missing packets* > 0: press **Repeat transmission**, or copy
   the receiver's missing list into *Resend only packets* on the sender.
5. When the receiver shows **VERIFIED**, press **Download**. Independently confirm:
   - Windows: `certutil -hashfile <file> SHA256`
   - macOS/Linux: `shasum -a 256 <file>`
   - Compare with the SHA-256 shown on the sender.
6. Record: passes needed, *Measured payload throughput*, *Elapsed*, valid / invalid /
   abandoned frames, RS-repaired bytes, last-frame contrast and timing drift.

Packet error rate = invalid frames / (valid + invalid) for the first pass.

### Test matrix

| # | Sender → Receiver | Distances | Files |
|---|---|---|---|
| 1 | Laptop → laptop | 10 cm, 30 cm, 1 m | 100 B text, 1 KiB, 10 KiB |
| 2 | Laptop → smartphone | 10 cm, 30 cm, 1 m, 2 m | same + 50 KiB |
| 3 | Smartphone → laptop | 10 cm, 30 cm, 1 m | same |
| 4 | Smartphone → smartphone | 10 cm, 30 cm, 1 m | same |
| 5 | Interruption | 30 cm | 10 KiB: cover the speaker or talk loudly for ~5 s mid-pass, then repeat |
| 6 | Noise | 30 cm | 1 KiB with music/conversation in the room |
| 7 | Volume sweep | 30 cm | 1 KiB at 30 %, 60 %, 100 % volume |
| 8 | Profiles | 30 cm / 1 m | 1 KiB with Robust, Standard, Fast |
| 9 | Formats | 30 cm | .pdf, .jpg, .zip, .exe (download only; never opened) |
| 10 | Offline | 30 cm | 1 KiB with networking disabled on both devices |

Browsers to cover: Chrome (desktop + Android) first, then Safari (macOS + iOS), Firefox, Edge.

### Recording mode (when live decoding fails)

Record the sender with any voice recorder at 44.1/48 kHz (WAV preferred; phones' m4a is
also accepted via browser decoding), then use **Import recorded WAV** on the receiver.
This separates acoustic problems from capture/real-time problems, and the recording can
be shared for offline debugging. **Export encoded WAV** on the sender produces the exact
transmitted signal for comparison.

### Log template

| Date | Sender device / OS / browser | Receiver device / OS / browser | Profile | Distance | Environment | File size | Raw bit/s | Passes | Duration | Measured throughput | Valid / invalid / abandoned | RS bytes | Contrast | SHA-256 match |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| | | | | | | | | | | | | | | |

### Troubleshooting

| Symptom | Likely cause / action |
|---|---|
| "Preamble correlation" stays < 0.3 | Signal not reaching the mic: raise volume, reduce distance, check profile match, check the spectrum shows peaks at the tone markers |
| Preambles detected, many *abandoned* | Signal too weak/distorted: move closer; if the spectrum shows peaks but heavy clipping, lower amplitude |
| Many *invalid frames*, contrast < 6 dB | Reverberation/noise: try **Robust**, move closer, point speaker at mic, avoid hard reflective surfaces |
| Large *timing drift* (> L/2) | Large clock offset; still tracked up to ~±5000 ppm in simulation |
| Mic settings show `true` | Browser ignored the request; try Chrome, or another browser |
| Nothing plays on iPhone | Silent switch / low-power mode; tap Start again; iOS < 17 mutes Web Audio in silent mode |
| Mic button fails with "not a secure context" | Use HTTPS (not plain `http://<ip>`) |


## V2 physical comparison procedure (V1 vs Balanced vs High Speed)

Goal: measure real acoustic performance of the OFDM profiles against the V1 baseline under
identical conditions, with repeated trials.

1. Deploy the current build (HTTPS) and load it once on both devices; then disable
   networking on both (airplane mode) and reload to confirm the offline shell works.
2. Receiver: **Link settings → Receiver listens for: Auto-detect**. Start listening. Note
   the "Decoder processing load" (must stay well below 100 %).
3. Sender: open **Benchmark mode**, choose *Random*, seed 1, size 10 KiB. Compression is
   irrelevant for random data (it will be skipped) — this isolates the modem.
4. For each profile — Reliable/Standard, Balanced, High Speed — and each distance
   (10, 30, 50, 100, 200 cm):
   - run **3 trials** (same seed, same volume, same orientation: speaker facing mic);
   - per trial record: passes needed, receiver "Measured payload throughput", transfer
     time, valid/invalid frames, packet error rate, RS-repaired bytes, mean subcarrier
     SNR, EVM, clock offset, SHA-256 result;
   - use the receiver's **Receiver measurements → Export CSV** and the sender's
     **Sender run log → Export CSV** after each series.
5. Inspect the OFDM diagnostics when a profile struggles:
   - per-subcarrier SNR bars: amber bars (< 8 dB) above some frequency → speaker or mic
     roll-off → try a narrower band (Custom OFDM, band preset "Narrow 1.5–6 kHz");
   - EVM worse than about −10 dB (QPSK) or −17 dB (16-QAM) → too noisy / reverberant →
     reduce distance or use Balanced / Reliable;
   - many "header / timing failures" → acquisition problem; note the environment.
6. Repeat the 10 KiB test at 30 cm with **compressible text** to observe compression
   separately (report original-file rate and payload rate separately; compression is not
   a modem speed-up).
7. Acceptance benchmark (prompt §25): 100 KiB random, Balanced profile, favourable
   conditions (quiet room, 10–30 cm), **5 consecutive verified transfers**. Record median
   and spread of throughput and the number of passes.

### V2 log template

| Date | Sender device / browser | Receiver device / browser | Profile | Distance | Environment | Volume | Payload (type, size) | Trial | Passes | Transfer time | Measured payload goodput | Valid / invalid frames | PER | RS bytes | Mean SNR | EVM | Clock ppm | Processing load | SHA-256 |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| | | | | | | | | | | | | | | | | | | | |

Summarise each condition as median goodput, min–max, completion rate (verified in one
pass / trials) and median PER. Report failures as well as successes.

### Interpreting V2 results honestly

- The sender's estimate is computed from air time; only the **receiver's measured**
  throughput of a **verified** transfer counts as a result.
- Simulated results (docs/benchmark-results.md) are upper bounds under modelled channels;
  real speakers add distortion, AGC and noise processing the models do not capture.
- If High Speed fails where Balanced works, keep Balanced as the stable OFDM profile —
  that is the expected outcome on many consumer devices.

---

# V3 testing

## Automated (V3 additions)

```bash
npm test           # everything, including V3 suites below
npm run bench:v3   # V3 vs V2, preferences, sizes, control channel -> docs/benchmark-v3-results.md
```

| Stage | File | Covers |
|---|---|---|
| A — maths | `tests/v3phy.test.ts` | 64/256-QAM (every point, Gray, unit power, LLR signs), consistent LLR scale, rate 5/6, V3 header round trip + malformed rejection + fuzzing, bit-loading allocation, mixed BPSK…256-QAM loopback, disabled groups, bit loading vs uniform on a weak upper band, V2/V3 bursts interleaved |
| B — protocol | `tests/v3session.test.ts` | control message round trips and sizes, report quantisation, SACK bitmaps, capability intersection (V1-only, V2-only, low-bandwidth peers) |
| C — selective repeat | `tests/v3session.test.ts` | lost ACKs (every 3rd reply dropped), lost completion confirmation, retransmitting only missing packets, resume after interruption |
| D — bidirectional acoustic | `tests/sim.ts` + `tests/v3session.test.ts` | two endpoints exchanging rendered audio through independent forward/reverse channels with self-echo and fault injection |
| E — adaptive | `tests/v3session.test.ts` | weak → conservative, strong → fast, preference ordering, band trimming, fast downshift / slow upshift without oscillation, fallback to V1 MFSK, 20 s interference mid-transfer (down, recover, complete) |
| F — resources | `npm run bench`, `npm run bench:v3` | decode speed vs real time; session CPU vs simulated time |
| G — regression | `tests/legacy.test.ts` (+ all V1/V2 suites) | WAV fixtures generated by tag v2.0.0 decode in fixed and auto mode |
| H — hostile input | `tests/v3session.test.ts` | malformed/oversized/unknown control messages, 65k-bit bitmaps, giant probe filler, duplicates, own-direction echoes, 2000-message fuzzing |

Real-time check of the *built* app: `npm run e2e:built [bytes]` (`tools/v3-e2e.mjs`: two
`dist/assets/decoder.worker-*.js` bundles in Node worker threads, audio exchanged in real
time through a simulated air gap; exit code 0 only on a receiver-confirmed, byte-identical
transfer).

## V3 physical test procedure

> Status: **pending** — no physical V3 session has been run.

1. Deploy the build over HTTPS; load once on both devices; enable airplane mode and
   reload (offline shell).
2. Both devices show the same app version (header badge **V3**, build id in the footer).
3. Receiver: **Receive → Start listening** (allow the microphone).
4. Sender: choose a file (or Send → Advanced → Benchmark → Random 10 KiB), leave the
   preference on **Automatic**, press **Start transfer** (allow the microphone: the
   sender listens for feedback).
5. Expected sequence on the sender: *Looking for receiver… → Sending file… → Waiting for
   receiver feedback… → Transfer complete — receiver confirmed the SHA-256 match*.
6. On the receiver: preview/download; confirm the SHA-256 matches the sender's file
   (`certutil -hashfile` / `shasum -a 256`).
7. Export *Session results* (sender) and *Receiver measurements* after each series.

### Mandatory adaptive demonstration

Use a 250–500 KiB random file at 30 cm, Automatic preference.
1. Start the transfer; wait until *Sending file…* and some packets are confirmed.
2. Introduce interference for 10–20 s (talk loudly next to the receiver, play music,
   or cover the receiver's microphone with a hand).
3. Observe on the sender (Advanced → Adaptation decisions / Session log): reduced
   speed or fallback entries with the measured loss, *Recovering missing data…*, and
   confirmed packets never going backwards.
4. Remove the interference; observe *Increased speed* entries after a few clean windows.
5. The transfer completes with *receiver confirmed*; verify the hash.
Record whether each step happened. Report steps that did not occur.

### V2 vs V3 comparison

Same devices, distance, volume and random payload (seed 1, 50 KiB):
- V2: Advanced engineering settings → Transfer engine → Legacy one-way → Balanced;
  count passes needed and total time until the receiver shows VERIFIED.
- V3: Transfer engine → V3 (default), preference Automatic; total time until receiver
  confirmation on the sender.
Run 3 trials each at 30 cm and 1 m; report medians, spread and completion rates
(including failures).

### V3 log template

| Date | Sender device/browser | Receiver device/browser | Distance | Environment | Preference | Payload | Trial | Result (confirmed / failed / interrupted) | Total time | Setup time | Windows | Retransmitted frames | Timeouts | Final configuration | Adaptation events | SHA-256 |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| | | | | | | | | | | | | | | | | |

---

# V3.1 testing

## Automated (V3.1 additions)

```bash
npm test                                # includes tests/v31.test.ts
npm run bench:compare                   # permanent cross-version benchmark -> docs/benchmark-compare-results.{md,json}
BENCH_QUICK=1 npm run bench:compare     # 10-second smoke run of the same matrix
npm run e2e:built                       # built worker bundles, real time
```

`tests/v31.test.ts` covers: the compact DONE message and the backward-compatible POLL flag;
air-time-optimal burst packing (a tiny-file window is > 25 % shorter than V3.0's grouping);
strategy selection (tiny files → fast under every preference, large files never in one
unacknowledged window, forced strategies, cache reuse and expiry, Reliability ignoring the
cache); fast-path delivery in one round trip (< 2 s simulated for 50 B); > 2 s gain over the
V3.0 protocol; escalation when the first window is lost; recovery when the DONE is lost; the
lightweight path calibrating from data and speeding up without a handshake; V3.0 ↔ V3.1
interoperability in both directions; link reuse making a repeat transfer faster; Reliability
surviving a noisy channel; MFSK-detector gating with a working MFSK fallback; and large device
latency (400 ms output + 500 ms input each way) causing no spurious timeouts (with the
timeout extension disabled the same test produces 4 timeouts).

## Regression policy (permanent)

Before any version is called stable:

1. Add it to `IMPLEMENTATIONS` in `tests/bench/harness.ts` (keep every earlier entry).
2. Run `npm test` and `npm run bench:compare`; commit the regenerated
   `docs/benchmark-compare-results.{md,json}` and `src/bench/compare-summary.json`.
3. Compare against the previous version for: tiny-file latency (1–100 B), small-file latency
   (256 B–5 KiB), medium throughput (10–50 KiB), large sustained throughput (≥ 250 KiB),
   difficult-channel completion (noise, multipath, weak reverse, changing), recovery
   (interrupted signal) and repeated-transfer latency (link reuse test).
4. Any cell that got slower by more than ~10 %, or any completion-rate drop, must be
   explained in the version's document (cause and accepted trade-off) or fixed.
5. Physical results (below) are reported separately from simulated ones and never merged.

## V3.1 physical test procedure

> Status: **pending** — no physical V3.1 session has been run by the developer.

Setup as for V3 (same app version on both devices: header badge **V3.1**, same build id in
the footer; HTTPS; volume 60–80 %; 30 cm). The sender records every session automatically
(*Send → Advanced → Session results*, and the per-device table in *Advanced engineering
settings → Cross-version benchmark → Physical sessions*), including start-up time (click →
first sound), strategy, escalation and the time breakdown.

### A. Small-file latency: V3.0 vs V3.1 (the reported 2 s → 10 s regression)

Payload: *Send → Advanced → Benchmark → Random*, 100 B and 1 KiB, seed 1.
1. On **both** devices: *Send → Advanced → Protocol timing → V3.0 original*. Receiver: Start
   listening. Sender: Start transfer. 5 trials per size.
2. Switch **both** devices to *V3.1 (default)*; 5 trials per size.
3. For reference, V2 one-way: *Advanced engineering settings → Transfer engine → Legacy*,
   profile Balanced, time until the receiver shows VERIFIED (stopwatch or receiver log).
4. Report per configuration: median and spread of total time, start-up time, strategy,
   timeouts and escalations. Expect (from simulation) V3.1 well below V3.0; if a run shows
   timeouts, export the session log — that is the most likely physical cause of slow runs.

### B. Preference behaviour

10 KiB and 250 KiB random, Automatic vs Speed vs Reliability, 3 trials each at 30 cm and at
1–2 m with background noise. Record strategy, final configuration, time, completion.
Expected: Speed ≤ Automatic in time on a good link; Reliability completes at least as often
as the others on the difficult link.

### C. Repeated transfer (link reuse)

With *Reuse last confirmed configuration* on, send the same 2 KiB file three times within a
minute. Expected: runs 2–3 start immediately (strategy fast or light, configuration marked
"reused") and are not slower than run 1. Then move the receiver 2 m away and repeat once:
the reused configuration may fail; the session must escalate and still complete.

### D. Escalation

Start a 200 B transfer with the receiver **not** listening; start listening ~1 s later.
Expected: no answer → *escalating to the full adaptive handshake* → completes.

### V3.1 log template

| Date | Devices / browsers | Distance | Environment | Protocol timing | Preference | Payload | Trial | Result | Start-up | Total | Strategy | Escalated | Timeouts | Final configuration |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| | | | | | | | | | | | | | | |

---

# V3.2 physical test procedure (the 50-byte regression)

> Status: **pending** — requires the two physical devices. Nothing below has been run by the
> developer of V3.2.

Both devices: same build (badge **V3.2**, same build id in the footer). Reload both after
deploying (the service worker may serve the previous build until a reload). Volume 60–80 %,
30 cm, quiet room. Payload: *Send → Advanced → Benchmark → Compressible text*, **50 B**,
seed 1 (or your own 50-byte text file — the same file every time).

For **every** run, export three things from the two devices (they are the evidence the
report needs):
1. Sender: *Send → Advanced → Timing timeline → Export timeline JSON*.
2. Receiver: *Receive → Advanced → Timing timeline → Export timeline JSON*.
3. Sender: *Session results → Export CSV* after the series.

| # | Sender protocol (Send → Advanced → Protocol timing) | Receiver protocol | Preference | Trials |
|---|---|---|---|---|
| 1 | V3.0 original | V3.0 original | Speed | 3 |
| 2 | V3.1 as released | V3.1 as released | Speed | 3 |
| 3 | V3.2 (default) | V3.2 (default) | Speed | 5 |
| 4 | V3.2 | V3.2 | Automatic | 3 |
| 5 | V3.2 | V3.2 | Reliability | 3 |
| 6 | Legacy one-way V2 (Advanced engineering settings → Transfer engine → Legacy, profile High Speed, then Balanced) | auto | — | 3 each |

Set *Protocol timing* on **both** devices for rows 1–5 (the receiver's choice affects its
turnaround and reply behaviour). For row 6 time from pressing *Start transmission* to the
receiver showing VERIFIED.

What to read from the timelines:
- **Sender** `tx-start`/`tx-end` events give each transmission's air time; `wait` gives each
  timeout armed; `timeout`, `status-query`, `escalate` mark recovery; `rx` marks every
  decoded reply and on which link (ofdm / mfsk(n)).
- **Receiver** `rx` shows each request decoded; `reply-scheduled` + `tx` show every reply,
  its link and air time; `verified` the SHA-256 check.
- If the receiver shows replies (`tx … DONE via ofdm`) that the sender never logs as `rx`,
  the receiver → sender OFDM path is failing on these devices: that was the reproduced cause
  of the long V3.1 runs. V3.2 should then show *robust reply* on MFSK after one timeout.
- In the **Session results** CSV, `startupSec` (click → first sound) separates microphone /
  audio start-up from protocol time.

Expected (simulation, not physical): V3.2 Speed ≈ 1.3–1.5 s sender-confirmed when replies
are heard; ≈ 4.7 s when the receiver's OFDM replies are lost (one timeout, then a robust
MFSK reply); repeat transfers within 15 min then avoid the timeout.

# V4 testing

## Automated (V4 additions)

```bash
npm test            # includes tests/v4link.test.ts (30) and tests/v4mesh.test.ts (19)
npm run e2e:v4      # real-time discovery → connect → offer → transfer both ways (built workers)
npm run bench:v4    # docs/benchmark-v4-results.md
```

`tests/v4mesh.test.ts` runs independent `LinkNode` instances that exchange **rendered
audio** through `tests/meshSim.ts`. The simulator mixes every device's playback into every
other device's microphone through per-pair channels: latency, noise, band-limiting,
reverberation, clock drift, blocked pairs (hidden terminals), self-echo and dropped
transmissions. It covers discovery, connections, sessions, the file queue, recovery and a
harsh room. List in [V4.md](V4.md) §16.

Regression policy: the direct-mode path must stay sample-identical to the V3.2 checkpoint
(tag `v3.2.0`). It was checked for V4 by running the same direct-transfer simulation at
both commits.

## V4 physical test procedure

See [V4.md](V4.md) §18: two laptops, laptop + phone, two phones, three or more devices,
and the log template. Record failures as well as successes. Do not record a V4 result as
validated without the receiver's SHA-256 check.

# V5 testing

```bash
npm test            # includes tests/v5quiet.test.ts (25)
npm run bench:v5    # docs/benchmark-v5-results.md (simulation)
```

`tests/v5quiet.test.ts` covers maths, spectral checks, digital loopback of every quiet
profile at 44.1 and 48 kHz, WAV round trips and simulated acoustic impairments: high-frequency
roll-off, in-band noise, multipath, reverberation, drift, rate mismatch, a weak signal,
clipping, nonlinear distortion, random start offsets, interruption with resend, corrupted
frames, and hardware without high-frequency response. Regression: the whole suite, with V1
waveforms checked bit-identical.

Physical procedure and log template: [V5.md](V5.md) §12. Physical V5 results: **none yet**.

# V6 testing

```bash
npm test                    # includes tests/v6quiet.test.ts (40)
npm run bench:v6            # docs/benchmark-v6-results.md (simulation, ≈ 16 min)
npm run bench:v6-diagnosis  # docs/v6-diagnosis.md (V5 failure analysis)
```

`tests/v6quiet.test.ts` covers:
- **front end:** rejection, flatness, 44.1 kHz, downconversion sign, chunk invariance;
- **filter designs** (Kaiser, Butterworth) and **parameters:** rates, band edges, Nyquist
  validation without substitution;
- **header** CRC and **preamble** cross-correlation between bands;
- **generated spectrum:** peak limit and energy below 16 kHz;
- **raw modem loopback:** every mode at 44.1 and 48 kHz with irregular chunking;
- **CFO** at +500 ppm and **noise-only** false detections;
- **frame round trips** with corruption rejection;
- **end to end:** every profile from a 48 kHz sender to a 44.1 kHz receiver; empty and
  compressed files; interrupted reception with selective resend; a lying SHA-256; speech,
  in-band tone and keyboard; a deep comb; a device without high frequencies;
- **V5 reception** by the V6 receiver.

Synthetic environmental sounds are in `tests/envNoise.ts`. Physical procedure: [V6.md](V6.md)
§11. Physical V6 results: **none yet**.

# V7 testing

```bash
npm test             # includes tests/v7.test.ts (17) and tests/v7ui.test.ts (3)
npm run bench:v7     # docs/benchmark-v7-results.md (simulation)
```

`tests/v7.test.ts` covers:
- **protected V6 path:** 26 golden waveforms (every V6 profile, 48/44.1 kHz, 50 B text and
  1 KiB random) bit-identical to V6 6.0.0; V7 Direct Quiet default = V6 default (one FILE
  burst, no extra frame, no extra air time); orchestration overhead ≤ 50 ms (measured
  ≈ 0.003 ms) and < 50 µs per strategy decision;
- **strategy:** preference → profile mapping, manual override, session evidence, never audible;
- **automatic receiver:** identical V6 results to the V6 receiver (clean, speech, weak);
  V1/V2/V5/V6 recognised and routed; audible decoders asleep in silence and during V6, woken
  for V1 after 5 s of silence without losing the preamble; 60 s of six environmental sounds
  decode nothing; pre-roll continuity across random block boundaries;
- **quiet control:** CONTROL frame round trip and corruption/size rejection; QUIET_POLL/ACK
  codec bounds; control bursts ≥ 60 dB below the band under 16 kHz and decoded as CONTROL;
- **quiet sessions** (two simulated devices, rendered audio): discovery → connection →
  offer → two files confirmed, every transmission quiet, session reuse without discovery or
  connection; recovery of a lost chunk by POLL/ACK selective repeat; declined connection;
- **larger file:** 10 KiB through the automatic receiver.

`tests/v7ui.test.ts` server-renders the App with default settings (Quiet on, slider on the
quiet sender, automatic receiver, quiet Nearby mode).

Physical procedure: [V7.md](V7.md) §10. Physical V7 results: **none yet**.

# V7.1 testing

```bash
npm test                     # includes tests/v71.test.ts (45)
npm run bench:v71-diagnosis  # docs/v71-diagnosis.md — why multi-packet transfers failed (simulation, ≈ 7 min)
npm run bench:v71            # docs/benchmark-v71-results.md — V7 vs V7.1, 50 B … 100 KiB (simulation)
```

`tests/v71.test.ts` covers:
- **erasure code:** GF(2⁸) inverses and distributivity; every one of the 256 loss patterns of a K = 5, R = 3
  group (exactly the 93 with ≥ 5 survivors rebuild); K = 64; layouts and their bounds;
- **frames and plan:** REPAIR/TRAILER round trips and rejection of malformed fields; without
  protection the plan is identical to V6; pass ordering; the single-burst repeat;
- **reconstruction from decoded frames:** first / middle / last / two / consecutive packets
  lost, both METAs lost, repairs before META, out of order, insufficient packets (reports the
  exact shortfall), layout conflicts, memory bound before META, a lying REPAIR never verifies;
- **waveform level** (rendered audio, real receiver): the V6 transmission loses the file where
  V7.1 rebuilds it; noise bursts appear as CRC failures in the packet journal; an
  unrecoverable case reports how many packets are needed; a lost burst does not affect the
  next ones; a header claiming a long body no longer deafens the receiver (lookahead);
- **repair messages and the hybrid loop** (two simulated devices exchanging rendered audio):
  clean transfer confirmed with no repair round; losses beyond the proactive repair → one
  NEED, one repair pass with need + margin; lost NEED → poll; damaged repair pass → second
  round; lost DONE → poll; no feedback → the receiver still verifies, the sender reports "not
  confirmed"; destroyed channel → failed, no file; cancel;
- **strategy and settings:** what each preference sends for one-burst and multi-packet files,
  recovery off = V7 behaviour, manual profile, stored V7 settings load with V7.1 defaults, the
  band is validated at the real sample rate and never substituted.

The V6 golden waveforms (`tests/v7.test.ts`) still pass: an unprotected plan is bit-identical
to V6 6.0.0.

Physical procedure: [V7.1.md](V7.1.md) §9. Physical V7.1 results: **none yet**.

# V7.2 testing

```bash
npm test                          # includes tests/v72.test.ts (28)
npm run bench:v72                 # docs/benchmark-v72-results.md (simulation; several hours in one process)
SECTION=d1 npm run bench:v72      # one section; sections: d1 b1 c d2-512 d2-1024 d2-1444 d2-2048 d2-5120 e f
SECTION=merge npm run bench:v72   # assemble docs/bench-v72/*.md into the results document
```

`tests/v72.test.ts` covers:
- **plan:**
  - the repair ladders per profile;
  - repair passes in an explicit mode, with META/TRAILER at least as robust and new repair
    indices only;
  - a data-mode round is identical to V7.1;
  - bursts rendered in escalated modes are decoded by the unchanged receiver (the file is
    rebuilt from 3 repairs alone).
- **sender state machine** (deterministic clock, no audio):
  - the computed listen window;
  - one step up after a 75 % loss, and still one step (not two) after losing all 11 packets;
  - a round without progress never repeats its mode;
  - repair indices never repeat;
  - the paired-copy guard: waits for the second copy, responds once, and responds anyway
    when the second copy is lost;
  - late duplicates are ignored and logged;
  - an unreadable answer causes an early DBPSK poll, while its own echo right after playback
    is ignored;
  - silence leads to exactly one bounded blind pass in DBPSK with META, then "not confirmed"
    (V7.1 mode: no blind pass);
  - the bound on repair rounds;
  - DONE confirms;
  - sender and receiver reports.
- **receiver requester:**
  - NEED is sent as two copies, even then odd seq;
  - its log records queued, playback started and playback completed;
  - TRAILERs heard are logged.
- **waveform level** (two simulated devices exchanging rendered audio):
  - missing first packet, first two, a middle packet, the final packet;
  - repairs lost in the data mode, then an escalated round completes;
  - first NEED copy destroyed: no poll needed;
  - whole reply lost: poll;
  - a reply delayed by 700 ms still lands inside the listen window;
  - dead reverse channel: the blind pass delivers the file and the sender honestly says
    "not confirmed";
  - insufficient information: no file;
  - V7.1↔V7.2 compatibility both ways;
  - a noisy reverse channel;
  - the unchanged NEED format.
- **channel memory:**
  - Automatic starts in the Reliability profile after a heavy DQPSK loss (> 30 %) or a
    near-total r¾ loss (> 90 %);
  - Speed, Reliability and one-burst files are unaffected;
  - expiry after 10 minutes;
  - the sender reports the first-pass loss.

`tests/v71.test.ts`: the test of V7.1's escalation rule now runs the sender with
`adaptive: false` (V7.1 behaviour), which is still available and is what the V7.1 benchmark
rows use.

Not covered by automated tests: frequency offset and clock drift in the *two-way* simulator.
Both are covered one-way by the V6 tests (`tests/v6.test.ts`). The repair bursts use the
unchanged V6 demodulator.

Physical procedure: [V7.2.md](V7.2.md) §8. Physical V7.2 results: **none yet**.

# V8 testing

## Automated (V8 additions)

```
npm test                       # includes tests/v8audio.test.ts (14) and tests/v8security.test.ts (21) — 440 tests in total
SECTION=baseline npm run bench:v8   # also: long, ablation, security, merge
```

- `tests/v8audio.test.ts` (14) — **mocked browser APIs, not iPhone tests.** A fake
  `navigator.audioSession` and a `getUserMedia` that enforce WebKit's rule (capture is refused
  with InvalidStateError while the session type is `playback`/`ambient`/`transient`…):
  reproduces the V7.2 failure; the manager selects play-and-record before capture and never
  downgrades it while capture is held; send/receive/send sequences; no Audio Session API =
  no-op; rejected/ignored assignments; a single fallback to `auto`; statechange forwarding;
  the constraint ladder (raw mono → raw → browser defaults), no retry after a permission
  denial, one retry when the device is busy, cancellation; error classification (never
  "move closer" for a microphone failure); the copyable diagnostics text; platform detection.
- `tests/v8security.test.ts` (21) — see [SECURITY.md](SECURITY.md) §7 (RFC 9382 and RFC 9180
  vectors, tampering, replay, impersonation, pairing over rendered quiet audio, an encrypted
  transfer with lost packets and authenticated repair).
- Browser check (Chrome on Windows, dev server, no audio): the Secure devices tab, the
  encryption selector, sealing a file and opening it with the IndexedDB replay memory (a
  replayed envelope is rejected) were exercised in a real page. **This is not an iPhone test.**

Physical procedures (iPhone microphone, pairing, encrypted transfer): [V8.md](V8.md) §9.
Physical V8 results: **none yet**.

# V8.1 testing

## Automated (V8.1 additions)

```
npm test                              # includes tests/v81.test.ts (23) — 463 tests in total
SECTION=speed npm run bench:v81       # also: versions, reverse, dead, checkpoint, then SECTION=merge
```

`tests/v81.test.ts` (23):

- **Absorbing completion** (deterministic clock): a DONE for an earlier pass confirms (V8
  ignored it); DONE during playback stops it at once and nothing is transmitted afterwards;
  NEED and duplicate DONE after confirmation change nothing; a stale NEED never starts a round.
- **Checkpoint**: data first and no recovery packets before the TRAILER; DONE → no recovery
  packets ever played; silence → the proactive packets follow in the same pass; NEED → targeted
  round with loss counted over the data packets; the default threshold keeps the V8 first pass
  for short files; `v81: false` never uses it.
- **Listening and bounds**: a preamble near the end of the window extends it (≤ 3 times);
  with nothing ever heard, one poll after the blind pass (V8: two); phases transmitting →
  listening → repair requested → repairing → delivered; the report carries the phase and the
  transmission log.
- **Receiver completed cache**: a verified transfer evicted from the live table still reports
  verified, a duplicate burst does not reopen it, and the requester answers DONE.
- **Copy combining**: the two copies differ by exactly the precomputed Δ; combined soft bits
  decode where single copies fail; pairs too far apart or of different lengths are refused.
- **Worker filter**: 0x71 and 0x81 replies are forwarded (the V8 predicate rejected 0x81).
- **Speed profile and settings**: r⅔ for multi-packet Speed, r¾ with V8 coordination,
  one-burst files unchanged; the coordination setting defaults to V8.1 and migrates.
- **Waveform level** (rendered audio both ways): Reliability 1 KiB clean confirmed with
  < 2 s sent after verification (V8: > 5 s); Speed 1 KiB with two lost packets repaired and
  confirmed; dead reverse channel → file delivered, sender "unconfirmed" sooner than V8.

The V7.1/V7.2 tests that describe the earlier sender and the r¾ Speed profile are pinned to
the V8 behaviour (`v81: false`, `generation: 'v8'`).

Physical procedures: [V8.1.md](V8.1.md) §8. Physical V8.1 results: **none yet**.

## Automated (V9.4 additions)

Two suites, both part of `npm test`. Neither is a physical test.

- **`tests/v94link.test.ts` (23, protocol simulation).** Real `PlatformNode` instances over the
  modelled medium of `tests/platformSim.ts`, extended with a per-direction hardware model
  (`medium.passes = (tx, to) => boolean` decides which transmit profiles a receiver decodes).
  Covers: the candidate ladder, the one-byte profile codec and the consent rules; receive-only
  mode (nothing leaves the device, including ranging answers); the return-profile search when
  only microphone release works, when only a compatibility band works with and without consent,
  after a repeated connection check, after a restart, and towards a 9.3 device; applying a
  diagnostic result; what the discovery handler does with every frame; response windows computed
  from the encoded air time.
- **`tests/v94diag.test.ts` (36, waveform simulation).** Real modulator, synthetic path
  (`tests/diagSim.ts`: attenuation, noise, low-pass, 44.1/48/32 kHz conversion, a speaker that
  starts late), real receiver. Covers: every test tone in both tone sets; test frames on all
  eight bands; the stage a band reaches (no energy … valid application frame) from real receiver
  snapshots; every conclusion of the diagnosis and the rule that no device is blamed without
  evidence; the transmit plan; the direct test file; the shared receiver configuration; file
  answers on a validated band.

Browser checks of the built app (headless Chromium, a WAV file as the microphone, muted output;
serve `dist` on port 4179 first):

```
npm run e2e:rx-wav     # writes test-results/e2e/*.wav, including a recorded transmit test
npm run e2e:rx         # historical: file receive, discovery, diagnostic ladder
npm run e2e:fix        # Fix connection: receive test (16 checks), transmit test and self-test (8 checks)
```

`e2e:fix` prints `WARN` instead of `PASS` for observation 4 when exactly one of the 22 test frames
was lost, with the counters of that run. This happens in roughly one run in five and is not
explained (KNOWN_LIMITATIONS.md, "Rare corrupted bursts"). Anything worse fails.

Physical procedure: [PHYSICAL_TESTING.md](../PHYSICAL_TESTING.md), "V9.4 procedure". Physical V9.4 results: **none yet**.
