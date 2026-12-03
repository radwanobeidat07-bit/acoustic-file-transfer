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
