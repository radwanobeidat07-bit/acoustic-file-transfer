# Acoustic File Transfer — V2

Transfer arbitrary files between two independent devices **using only sound**: the
sender's built-in speaker and the receiver's built-in microphone. No network, Bluetooth,
cable or server carries file data. It is a browser-based, software-defined acoustic modem
with two physical layers:

- **V1 MFSK** (profile family *Reliable*): tone-hopping 4/8-FSK, 200–600 bit/s raw.
  Physically validated by the developer with a small text file.
- **V2 OFDM** (*Balanced* and *High Speed*): FFT-based OFDM with QPSK or 16-QAM, pilots,
  per-subcarrier channel estimation/equalisation, clock-drift tracking, K=7 convolutional
  code with soft-decision Viterbi, Reed–Solomon, interleaving. 14.7 / 29.4 kbit/s raw.

Both feed the same packet protocol (CRC-32, RS, repeat recovery) and the same strict
SHA-256 whole-file verification. Optional lossless DEFLATE compression.

> **Validation status.** 132 automated tests pass (V1 regression + V2 maths, loopback,
> impairments, WAV, compression, auto-detection). In **simulation**, Balanced achieves
> 5.6 kbit/s payload goodput (21× V1) and High Speed 10.0 kbit/s (38×) — see
> [docs/BENCHMARKS.md](docs/BENCHMARKS.md). **V2 OFDM has not yet been tested between
> physical devices.** Follow [docs/TESTING.md](docs/TESTING.md) to measure it.

## Quick start

Requires Node.js 20+ (developed on Node 26).

```bash
npm install
npm test            # automated test suite (132 tests)
npm run dev         # http://localhost:5173 (one device: localhost is a secure context)
npm run dev:lan     # https://<your-ip>:5173 with a self-signed certificate, for phones
npm run build       # type-check + static production build in dist/
npm run bench       # simulated benchmark -> docs/benchmark-results.md (~12 min)
```

## Opening on two devices

Microphones require **HTTPS** (or `localhost`).

- **LAN dev server:** `npm run dev:lan`, open the printed `https://192.168.x.y:5173` on both
  devices and accept the certificate warning.
- **Static HTTPS hosting:** `npm run build` produces a static `dist/` with relative paths;
  deploy to Vercel, Netlify, GitHub Pages, Cloudflare Pages, etc.
- **Offline:** production builds cache the app shell in a service worker (never
  transferred files). Load once online, then airplane mode works.

## Transmitting a file

1. **Receiver:** open *Receive*, press **Start listening**, allow the microphone. By default
   it auto-detects every profile (V1 and OFDM) — no need to match settings.
2. **Sender:** open *Send*, choose a file (or *Benchmark mode → Use test payload*), pick a
   transmission profile in **Link settings**:
   - *Reliable* — V1 MFSK, slowest, most robust, the physically proven fallback (default);
   - *Balanced* — OFDM-QPSK, ~20× faster in simulation;
   - *High Speed* — OFDM-16QAM, ~2× Balanced, needs a clean close link (experimental).
3. Set volume to ~60–80 %, place the speaker 10–30 cm from the microphone, press
   **Start transmission**.
4. If packets are missing after a pass, press **Repeat transmission** (the receiver keeps
   what it has) or resend the receiver's missing-packet list.
5. When the receiver shows **VERIFIED — size and SHA-256 match**, preview or download it.

Verify independently: compare the SHA-256 shown on the sender with
`certutil -hashfile <file> SHA256` (Windows) or `shasum -a 256 <file>` (macOS/Linux).

## Profiles

| Profile | Physical layer | Raw | After coding | Simulated goodput | 100 KiB |
|---|---|---|---|---|---|
| Reliable – Robust | 4-FSK, 100 baud | 200 bit/s | — | 131 bit/s | 104 min |
| Reliable – Standard | 4-FSK, 200 baud | 400 bit/s | — | 260 bit/s | 52 min |
| Reliable – Fast | 8-FSK, 200 baud | 600 bit/s | — | 379 bit/s | 36 min |
| **Balanced** | OFDM-QPSK, FFT 1024, CP 5.3 ms, 1.5–12 kHz | 14.7 kbit/s | 7.35 kbit/s | 5.58 kbit/s | 2.3 min |
| **High Speed** | OFDM-16QAM, same timing/band | 29.4 kbit/s | 14.7 kbit/s | 10.0 kbit/s | 75 s |
| Custom OFDM | any valid FFT 256–2048, CP, band, pilots, BPSK/QPSK/16-QAM, code ½–¾, RS | derived | derived | — | — |

*Raw* = modulation rate; *after coding* = raw × convolutional code rate; *goodput* = file
bits per second of total air time including every overhead, measured on verified
transfers. Compression gains are reported separately and never counted as modem speed.

## Features

- **Send:** file or generated test payload (seeded random / compressible / zeros), profile
  selector, modulation shown, original vs transmitted size, raw / coded / estimated
  effective rate, estimated duration, start / stop / repeat / selective resend, playback
  progress with measured peak/RMS and PAPR clipping, WAV export with the selected modem,
  sender run log (CSV/JSON).
- **Receive:** automatic profile detection, detected modulation, synchronisation state,
  received / missing / invalid packets, measured payload throughput, ETA, RS repairs,
  SHA-256 verification, safe inline preview, download, WAV/recording import, receiver
  measurement log (CSV/JSON).
- **Diagnostics:** spectrum, input level, decoder processing load, packet error rate;
  OFDM: constellation diagram, per-subcarrier SNR and channel response, EVM, mean SNR,
  clock offset, FFT window re-alignment, sync/timing scores, FFT/CP/carrier layout; V1:
  tone energies, contrast, confidence, timing drift.
- **Experimental configuration:** custom OFDM (FFT size, CP, band presets or Hz, pilot
  spacing, modulation, code rate, RS parity, frames per burst) and custom MFSK, validated
  mathematically, with reset to defaults.

## Documentation

- [docs/PROTOCOL.md](docs/PROTOCOL.md) — V1 wire format and V2 additions (burst structure, header, META2)
- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) — modules, auto-detection, design decisions with evidence
- [docs/TESTING.md](docs/TESTING.md) — automated stages A–F, physical procedures, V1 vs V2 comparison template
- [docs/BENCHMARKS.md](docs/BENCHMARKS.md) — V1 baseline vs V2 (simulated), metric definitions

## Known limitations

- **V2 OFDM is unvalidated on physical devices.** Simulation does not capture all speaker
  distortion, browser audio processing or real room acoustics.
- High Speed (16-QAM) fails in simulation with clipping, −1000 ppm clocks or long echoes;
  Balanced fails below ~5 dB in-band SNR (acquisition limit). V1 remains the robust fallback.
- One-way only: no acoustic ACK/NACK; recovery is a manual repeat or selective resend.
- Auto-detect runs four detectors; it decodes ~30–48× real time on a desktop core. On a
  slow phone select a single profile if "Decoder processing load" approaches 100 %.
- Compressed transfers (META2) cannot be received by the deployed V1 app; uncompressed
  transfers on Reliable profiles remain V1-compatible.
- Browsers may ignore requests to disable echo cancellation / AGC / noise suppression;
  the app shows the applied settings.
- iOS before 17 mutes Web Audio when the silent switch is on; keep the screen on.
- No encryption or authentication: anyone in earshot can receive; frames can be forged.
  SHA-256 protects against channel errors, not attackers.
