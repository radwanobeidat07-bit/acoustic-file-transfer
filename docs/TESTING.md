# Testing

## Automated (Stages A–D)

```bash
npm test          # 69 tests: protocol, RS, CRC, transfer logic, full audio loopback, impairments, WAV
npm run bench     # simulated-channel success rates -> docs/benchmark-results.md
npm run typecheck
```

| Stage | File | Covers |
|---|---|---|
| A | `tests/protocol.test.ts`, `tests/transfer.test.ts`, `tests/modem.test.ts` | CRC/SHA vectors, RS correction, header/frame/META serialisation + wire test vector, malicious metadata, fuzzing, duplicates, missing, out-of-order, corrupted, hash-mismatch never reported as success, empty file, concurrent transfers, symbol packing |
| B | `tests/endToEnd.test.ts` | text message, 100 B binary, all byte values, 1 KiB × 3 profiles × {44.1, 48} kHz, 10 KiB, 44.1→48 kHz resampled |
| C | `tests/endToEnd.test.ts`, `npm run bench` | noise, −46 dBFS signal, leading silence + random offset, ±300/−1000 ppm (bench: ±5000), clipping, multipath echo, combined, 1-sample..20k-sample chunking, pure noise/steady tones (no false frames), interrupted pass + repeat recovery, in-band bursts corrected by RS |
| D | `tests/endToEnd.test.ts` | file → 16-bit WAV (48 k and 44.1 k) → parse → decode → identical |

A digital loopback proves the software chain; it does **not** prove that real speakers,
microphones and rooms work. That is Stage E.

## Stage E — physical acoustic tests (manual)

> Status: **not yet performed.** No physical device-to-device transfer had been run when V1
> was written. Fill in the log below as you test.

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
