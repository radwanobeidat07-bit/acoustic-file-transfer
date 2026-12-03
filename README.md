# Acoustic File Transfer — V1 prototype

Transfer arbitrary files between two independent devices **using only sound**: the
sender's built-in speaker and the receiver's built-in microphone. No network, Bluetooth,
cable or server carries file data. It is a browser-based, software-defined acoustic modem:
tone-hopping MFSK + Reed–Solomon FEC + CRC-32 packets + SHA-256 whole-file verification.

> **Validation status.** The full chain (file → audio → decoder → verified file) passes
> 74 automated tests, including simulated noise, echo, clock drift, clipping, interruption
> and WAV round-trips (see [docs/BENCHMARKS.md](docs/BENCHMARKS.md)). **Physical
> device-to-device transmission has not yet been tested.** Follow
> [docs/TESTING.md](docs/TESTING.md) Stage E and record the results.

## Quick start

Requires Node.js 20+ (developed on Node 26).

```bash
npm install
npm test            # automated test suite
npm run dev         # http://localhost:5173 (one device only: localhost is a secure context)
npm run build       # type-check + static production build in dist/
npm run preview     # serve dist/ locally
npm run bench       # regenerate docs/benchmark-results.md
```

## Opening on two devices

Browsers only allow the microphone on **HTTPS** pages (or `localhost`). Pick one:

**A. LAN dev server with a self-signed certificate (quickest)**

```bash
npm run dev:lan
```

Vite prints a `https://192.168.x.y:5173` address. Open it on both devices (same Wi-Fi only for
*loading* the page). Accept the certificate warning ("Advanced → Proceed"; on iOS, "Show
Details → visit this website"). Once loaded, you can switch networking off (see below).

**B. Static HTTPS hosting (recommended for repeat testing)**

`npm run build` produces a fully static `dist/` folder with relative paths. Upload it to
any HTTPS static host: GitHub Pages, Netlify, Cloudflare Pages, Vercel, or
`npx serve dist` behind an HTTPS tunnel. No server-side code is needed.

**Offline:** production builds register a service worker that caches the app shell
(only the app's own files, never transferred files). After loading the HTTPS site once on
each device, you can enable airplane mode and the app still works.

## Transmitting a file

1. Open the app on both devices. Make sure **Link settings** shows the same profile on both
   (default *Standard, 400 bit/s raw*).
2. **Receiver** (e.g. phone): select **Receive**, press **Start listening**, allow the microphone.
3. **Sender** (e.g. laptop): select **Send**, drop or choose a file, set volume to ~70–80 %,
   place the speaker 10–30 cm from the receiver's microphone, press **Start transmission**.
4. Watch the receiver: preambles detected, valid frames, packet count, progress.
5. If packets are missing when the pass ends, press **Repeat transmission** on the sender
   (the receiver keeps what it has), or type the receiver's *missing packet numbers* into
   *Resend only packets*.
6. When the receiver shows **VERIFIED — size and SHA-256 match**, press **Download**.

### Verifying the copy is identical

The receiver only reports success after the reconstructed file's SHA-256 matches the
sender's. To check independently, compare the SHA-256 shown on the sender with:

```bash
certutil -hashfile received.bin SHA256    # Windows
shasum -a 256 received.bin                # macOS / Linux
```

Expect about 36 s for 1 KiB and 5 min for 10 KiB on the Standard profile (single pass).

## What's implemented

- **Send**: file picker + drag-and-drop, size/duration/throughput estimate, start / stop /
  repeat, selective resend of packet ranges, playback progress, **WAV export**.
- **Receive**: live microphone decoding in an AudioWorklet + Web Worker, signal state,
  filename/size from metadata, received/missing/corrupted counts, missing packet list,
  progress, verification status, **inline preview** (images, audio, video, PDF, text, hex dump; type detected from content, HTML/scripts shown as source only), download, **WAV/recording import**.
- **Diagnostics**: live spectrum with tone markers, per-tone detector levels, input
  level, preamble correlation, frame counters, FEC repairs, tone contrast, symbol
  confidence, timing drift, measured throughput and ETA, event log.
- **Modem**: 3 profiles (Robust 200, Standard 400, Fast 600 bit/s raw) plus a custom
  profile (baud, bits/symbol, tone frequencies, window). Continuous-phase tone-hopping
  MFSK, sliding-DFT detector, preamble correlation, plateau timing, early/late timing
  tracking (±5000 ppm), per-tone equalisation, arbitrary input chunking.
- **Protocol**: versioned binary frames, RS(255) FEC on header and body, CRC-16 header,
  CRC-32 body, META/DATA/END, periodic META, transfer ids, validated untrusted metadata.
  Spec + test vectors: [docs/PROTOCOL.md](docs/PROTOCOL.md).
- **Safety**: configurable file-size limit (default 1 MiB), bounded memory, sanitised
  filenames, files downloaded as `application/octet-stream` and never executed; previews are inert and typed from content, not the sender's MIME type.

## Raw bitrate vs effective throughput

*Raw* is the modulation rate (baud × bits per symbol). *Effective* is file bytes delivered
per second of air time after preambles, headers, FEC, CRC, metadata repeats and gaps:
about 65–75 % of raw for one clean pass (Standard: 260–300 bit/s). Repeat passes lower it further.
The receiver displays the **measured** effective rate. The sender only knows what it
played: there is no acoustic acknowledgement in V1.

## Project layout

```
src/modem/       MFSK modulator & demodulator, profiles, modem interfaces
src/protocol/    frame header, META/END, Reed–Solomon, frame codec
src/transfer/    sender plan, lazy audio rendering, receiver state, ReceiverEngine
src/audio/       playback, microphone capture, WAV, browser capability checks
src/workers/     decoder Web Worker
src/components/  React UI (no signal processing)
public/          capture AudioWorklet, web manifest
tests/           Vitest suites + benchmark
docs/            PROTOCOL, ARCHITECTURE, TESTING, BENCHMARKS
```

See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for the signal-processing design.

## Known limitations

- **No physical validation yet**, so real-world reliability and range are unknown.
- One-way only: no acoustic ACK/NACK. Recovery is a manual repeat or selective resend.
- Slow by design: ~260 bit/s effective on Standard. The 1 MiB limit is a guard, not a practical
  size (≈ 9 h on Standard). The comfortable range is up to ~50 KiB.
- Simulations show the 200-baud profiles failing when echo energy exceeds about 2× the direct
  sound (large reverberant rooms at a distance). Use Robust, or move closer.
- Browsers may ignore requests to disable echo cancellation / AGC / noise suppression;
  the app shows what was actually applied.
- iOS before 17 mutes Web Audio when the silent switch is on; the screen must stay on
  during transfers (the app requests a wake lock where supported).
- Sender and receiver must choose the same profile manually (no auto-detection).
- No encryption or authentication: anyone within earshot can receive, and frames can be
  forged. SHA-256 protects integrity against channel errors, not against an attacker.
