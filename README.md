# Acoustic File Transfer — V9.4

> **V9.4 (reverse-link diagnosis, hardware-adaptive link)**. Reported with 9.3: the phone finds the laptop, the laptop does not find the phone. The cause is not established.
> - **Fix connection** (Nearby): measures where a direction stops, without needing a connection. Receive test on the device that does not hear the other; Transmit test on the device that is not heard. Microphone check, tone and frame measurements per band, a real direct file, a copyable report.
> - **Each direction can transmit its own way** (band, microphone released while sending, speaker wake-up, player), chosen from what the other device actually decoded, and remembered. File answers and acknowledgements use it too.
> - **Compatibility modes** (15.25–18 kHz, not silent; 2.25–3.75 kHz, audible): experimental, only with your permission on the transmitting device, never part of Quiet Mode.
> - The procedure for the laptop and phone: [PHYSICAL_TESTING.md](PHYSICAL_TESTING.md), "V9.4 procedure". **Not yet tested between physical devices.**

> **V9.3 (stabilisation)**:
> - **Fixed (simulation):** three quick messages no longer collide with the acknowledgements. In a half-duplex simulation, 48/60 arrived before and 60/60 now.
> - **Weak return direction:** a device whose answers are not heard moves to a more robust quiet band (17.5–19 kHz) for that peer only.
> - **Distance calibration:** now actually calibrates, at a distance you measure with a tape.
> - **Interface:** Transfer, Messages and Nearby, plus Settings. The Engineering Lab and technical details are behind Developer Mode (Settings).
>
> What exists and what is tested: [VERSION_STATUS.md](VERSION_STATUS.md). **Not yet tested between physical devices.**
>
> **Using it:**
> - **Version:** the badge at the top of every screen (`v9.4 · <build>`); Settings → About this version.
> - **Stale builds:** a bar offers "Reload to update". It keeps settings, messages, trusted devices and keys.
> - **Two-way connection:** start listening on both devices, then Nearby → Find devices. Devices show *Connected* when both directions are proven; otherwise use *Test connection*. *One-way* means this device hears the other but its answers do not arrive.
> - **Messages:** Messages → New, pick a device. *Delivered* appears only after the other device confirms. Unconfirmed messages offer *Send again*.
> - **Channels:** Messages → Channels: create a public channel, or join one another device announced.
> - **Games:** Nearby → Play a game (needs a Connected device).
> - **Distance:** Nearby → Distance. Calibrate at a measured distance first, then measure (experimental).
> - **Developer Mode:** Settings → Developer Mode. It adds Lab → Diagnostics (diagnostic ladder, live spectrum, test frame, "Copy diagnostic report") and the other engineering tools.


> **V9.1** adds, still sound-only and still simulation-validated: a persistent replay guard for
> encrypted messages, broadcast-receipt retry rounds, an experimental long-range profile, clock
> offset/drift estimation, position from user-placed anchors, device configuration proposals that
> wait for your approval, chess, experimental private rooms, and native (Capacitor) project
> scaffolding that has not been built. Research notes on full duplex and room environments are in
> [docs/bench-v9/](docs/bench-v9/). Details: [CHANGELOG.md](CHANGELOG.md) · [HANDOFF.md](HANDOFF.md).

> **V9** turns the quiet file transfer into a small communication platform. **Every byte between
> devices still travels as sound**, with no Wi-Fi, Bluetooth or internet. The direct V8.2 file
> transfer is unchanged and remains the first screen.
> - **New interface:** Home (send / receive a file), Chats, Nearby, Lab and Settings, with a
>   sidebar on desktop and bottom navigation on phones, plus light and dark themes.
> - **Messages:** direct (acknowledged, retried, encrypted between paired devices), to
>   everyone nearby, or in rooms on chosen sound channels. Truthful states: Sending · Sent ·
>   Confirmed · Not confirmed.
> - **Nearby:** announce on demand (never automatically), a list of devices actually heard,
>   broadcast-file confirmations, and experimental distance measurement.
> - **Lab:** two-player games, password-encrypted **data capsules** (WAV files, including an
>   audible speaker-compatible mode), **file sync** that sends only changes, received files,
>   a channel inspector, developer tools, diagnostics, and every earlier engineering panel.
> - **Developers:** an SDK (`src/sdk/`) and an offline CLI (`tools/acoustic-cli.mjs`).
>
> **Simulation only; no V9 feature has been tested on physical devices.** The V8.2 small-file
> timings are pinned by a regression test (50 B: 1.73 s waveform, verified at 1.82 s).
> Start here: [HANDOFF.md](HANDOFF.md) · [protocol](docs/PROTOCOL_SPEC.md) · [SDK](docs/SDK.md) ·
> [benchmarks](docs/bench-v9/v9.md) · [limitations](KNOWN_LIMITATIONS.md) · [physical tests](PHYSICAL_TESTING.md).


> **V8.2** schedules scoped quiet feedback windows and limits a missing reply to a status poll.
> Secure delivery confirmation follows authenticated file opening. The sender reports estimated
> rendered airtime separately from session time, and the Speed preset uses smaller packets for
> compact multi-packet payloads. Both devices need V8.2 for scoped feedback.
> [Engineering report and physical test procedures](docs/V8.2.md).
>
> **V8.1** makes transfers end cleanly. It is based on the physical V8 report (Speed 1 KiB lost
> packets and recovered for ~30 s without success; Reliability 1 KiB kept transmitting after
> the receiver showed success).
> - **Stop after delivery:** a receiver's "done" is final in any state and stops playback at
>   once. When the first pass's recovery packets are long, the sender asks first and plays them
>   only if they are needed (Reliability 1 KiB, simulated: 8.8 s → 1.3 s of sound after the
>   receiver verified).
> - **Answers get through more often:** the two copies of each answer are combined before
>   decoding (≈ +1.5–2 dB). Encrypted transfers can be confirmed again: V8's decoder worker
>   dropped their authenticated answers.
> - **Speed:** data coding r⅔ instead of r¾ (+9 % air time). Simulated first attempt: 5 KiB at
>   fading ≈ 12 dB, 35 % → 90 %.
> - Sender statuses come from its state machine: Transmitting · Repairing missing data ·
>   Awaiting confirmation · Delivered successfully · Transmission finished — delivery
>   unconfirmed · Transfer failed.
>
> Simulation only; **no physical V8.1 test yet**. With no reverse path at all, the sender still
> keeps trying for a bounded time after delivery. Details: [docs/V8.1.md](docs/V8.1.md).

> **V8** fixes microphone start on iPhone, makes results unmistakable, and adds optional
> encryption between paired devices.
> - **iPhone:** "Could not start the microphone: AudioSession category is not compatible with
>   audio capture" was caused by the app itself. It set the iOS audio session to playback-only,
>   and from V7.1 on the receiver created its reply speaker before asking for the microphone.
>   One audio-session manager now selects *play-and-record* before any capture. Microphone
>   errors are explained in plain words, interruptions offer **Resume listening**, and a
>   copyable microphone report is provided.
> - **Results:** a persistent **File received successfully** card (size, time, rate, SHA-256
>   verified, security status, Download, Save/share on iPhone) and a list of the files
>   received. Sender states never claim delivery from the end of playback.
> - **Encryption (optional):** pair two devices once by typing a 6-digit code (SPAKE2, over
>   quiet sound; the code is never transmitted). Then choose **Encrypt for <device>**: HPKE
>   per file, no handshake, authenticated "delivered" confirmations, replay protection.
>   Costs 123 B plus the name length per file (≈ +1.1 s for 1 KiB with Speed).
>   Unencrypted transfers are unchanged and labelled "not encrypted".
>
> Simulated: the V7.2 baseline from 50 B to 1 MiB; long transfers verified at 44.1 kHz and with
> clock drift; an encrypted 1.41 KiB transfer with lost packets is repaired and decrypted.
> **No physical V8 test has been made**, on iPhone or otherwise; the iPhone fix is confirmed
> in code and against a mocked WebKit rule only. Details: [docs/V8.md](docs/V8.md),
> [docs/SECURITY.md](docs/SECURITY.md).


> **V7.2** makes Speed-mode repair converge instead of stalling. The physical V7.1 report
> (laptop → phone, ≈ 1.41 KiB, Speed) ended with five "need 2" requests and no progress. The
> reason: V7.1 sent Speed's repair packets in the same fast coding that had just failed, and
> never in the most robust one.
> - **Adaptive repair:** each recovery round climbs a modulation ladder chosen from the
>   measured loss (Speed: DQPSK r¾ → DQPSK r½ → DBPSK r½), same band, never louder. It
>   only ever sends new recovery equations.
> - **Sturdier answers:** the receiver's request is sent twice; the sender waits for the
>   second copy, re-asks at once if an answer arrives unreadable, sends one robust repair pass
>   if it hears nothing, and uses a computed listen window.
> - **Automatic adapts** after a heavy loss on the same channel; Speed suggests Automatic.
> - **Copyable diagnostic reports** on both devices: timestamped protocol events, playback
>   start/end of every reply, applied microphone settings. No audio is recorded.
>
> Simulated (two simulated devices exchanging rendered audio, 912 transfers from 512 B to
> 5 KiB): every transfer delivered, 0 wrong files. Speed's median time is shorter than
> V7.1's wherever repair is needed, e.g. 1.41 KiB in reverberation 30.2 s vs 33.8 s, 2 KiB
> 34.8 s vs 49.2 s. On a channel where Speed's fast coding fails, Automatic is still 2–3 ×
> faster. The 50-byte path is unchanged (bit-identical, ≈ 2 s). **No physical V7.2 test has
> been made.** Details and the engineering report: [docs/V7.2.md](docs/V7.2.md).


> **V7.1** made quiet transfers of several packets reliable. V7 needed every data packet to
> arrive, and multi-packet data used modes with 4–7 dB less margin than the 50-byte burst. One
> lost packet, typically detected but damaged, lost the file.
> - **Recovery packets:** any K of the K + R packets of a group rebuild it (Reed–Solomon).
> - **Repair on request:** after each pass the receiver quietly answers "done" or how many
>   packets it still needs, and only that many new recovery packets are sent. Later rounds use
>   the most robust modulation, never more volume.
> - **Meaningful preferences:** Speed (fast coding, light recovery), Automatic (default) and
>   Reliability (most robust mode, more recovery; small files sent twice).
> - **Receiver fix:** a false or interrupted header no longer deafens the receiver for up to 27 s.
> - **Packet journal** in the receiver diagnostics: what happened to every burst.
>
> **The 50-byte path is unchanged** (bit-identical) with Speed and Automatic. Simulated (20
> trials, fading channel around 9 dB, 1 KiB): Automatic completes the first attempt 18/20
> (V7: 7/20). With repair on request, 4 KiB at 9 dB completes 12/12. A clean channel costs
> ≈ 13–41 % more air time for files of 1 KiB or more. **No physical V7.1 test has been made.** Details:
> [docs/V7.1.md](docs/V7.1.md).


> **V7** keeps the V6 quiet transfer exactly as it was and adds convenience around it:
> - **Direct Quiet** (default) is the unchanged V6 transmission: same code path, waveforms
>   bit-identical to V6 6.0.0, no extra frame or air time, no discovery or handshake. The
>   **Speed–Automatic–Reliability** slider now picks the V6 profile (no acoustic exchange).
> - **Automatic receiver:** press Receive. Quiet (V6, V5) and audible (V1, V2) one-way
>   transmissions are recognised without choosing a mode. The V6 decoders get exactly the
>   same samples as before (simulated: identical results in 156/156 trials, 50 B verified
>   in 1.96 s with both receivers).
> - **Quiet transmission is on by default** for new installations.
> - **Optional quiet Nearby sessions:** discovery (7.2 s), connection (3.0 s), offers and
>   receiver-confirmed delivery (50 B confirmed in 2.8 s; next file in the session 2.8 s),
>   with selective repeat, all in 18.5–20 kHz.
>
> V6 was reported by the user to transfer the 50-byte file physically in about 2 s or less
> with no perceptible sound. Everything else here is simulation: **no physical V7 test, and
> no physical V6 test in noise or with larger files, has been made.** Details:
> [docs/V7.md](docs/V7.md).

> **V6** makes Quiet transmission faster and more resistant to nearby sounds. The new default
> quiet modem is narrowband OFDM in **18.5–20 kHz** (32 carriers, differential PSK,
> convolutional code with soft decoding). The receiver removes everything below 17 kHz
> (≥ 79 dB), notches persistent in-band tones and blanks clicks.
>
> **Simulated, receiver-verified:**
> - the 50-byte test file takes **1.75 s** (V5: 9.4 s; V6 Standard: 1.07 s);
> - sustained rate is **≈ 975 bit/s** (V5: 131);
> - completion is **92 %** with sound up to 30 dB louder than the signal (V5: 77 %).
>
> **Worse than V5:** broadband noise, sound loud enough to clip the microphone, and very
> reverberant rooms. For these, choose the *Original V5 modem*, which is still available and
> unchanged; the V6 receiver also decodes V5. **No physical V6 test has been made.** Details:
> [docs/V6.md](docs/V6.md).

> **V5** adds **Quiet transmission**, an On/Off toggle on Send and Receive. It is a one-way
> modem in the **18.5–20 kHz** band (tone-hopping FSK with frequency glides and long fades),
> plus 17.5–19 kHz and an experimental 20–21 kHz band. Files are SHA-256 verified, and Quiet
> Mode never switches to audible sound on its own. Simulated: generated-waveform energy
> below 16 kHz is about 99 dB under the signal; payload rate is about 130 bit/s (Robust)
> or 170 bit/s (Fast); the 50-byte test file verifies in 9.4 s. **No physical V5 test has
> been made**: whether your speakers and microphones reproduce these frequencies, and how
> audible it is, is unverified. Use the built-in frequency compatibility test. Details:
> [docs/V5.md](docs/V5.md).

> **V4** adds an optional **Nearby devices** mode. You can find devices by sound, connect
> to one with the other user's consent, and share several files in either direction in one
> session (multi-file queue, per-batch consent, cancel/retry, bounded reconnection). It is
> still sound only, offline, and SHA-256 verified. **Direct Send/Receive are unchanged**
> (sample-identical in simulation). In simulation a single small file is *slower*
> connected than direct (offer/consent round trip), and batches and repeated transfers gain
> over separate sessions. **Physical V4 tests: pending. Physical V3.2 validation: still
> pending.** Not encrypted or authenticated. Details: [docs/V4.md](docs/V4.md).

> **V3.2** fixes the 38-second small-file transfers seen with V3.1. The file arrived in under
> a second; the time went into retries because the receiver's confirmation was not heard
> over OFDM. V3.2 asks for a status update and a robust MFSK reply instead of
> re-handshaking. Simulated 50 B with lost OFDM replies: 20.2 s → 4.6 s. Speed now starts on
> the V2 High Speed configuration. Details: [docs/V3.2.md](docs/V3.2.md). Physical tests: pending.

> **V3.1**: small files start immediately (no handshake) and are confirmed in one acoustic
> round trip — 50 B in 1.3 s instead of 3.4 s in simulation; a three-position
> **Speed / Automatic / Reliability** slider; permanent cross-version benchmark
> (`npm run bench:compare`). Details: [docs/V3.1.md](docs/V3.1.md). Physical V3.1 tests: pending.

Transfer arbitrary files between two independent devices **using only sound** — speakers
and microphones, no network, Bluetooth or server. V3 makes it automatic:

- **Bidirectional acoustic sessions.** Both devices talk (half-duplex): the receiver
  answers the sender through its own speaker with capabilities, a measured channel report,
  missing-packet bitmaps and a final SHA-256 confirmation.
- **Calibration and adaptation.** A short wideband probe measures the channel; a
  deterministic controller picks band, per-group bit loading (BPSK…64-QAM), code rate
  (½…⅚) and adapts during the transfer, falling back down to the V1 MFSK modem when needed.
- **Selective repeat.** Only missing packets are resent; interrupted transfers resume.
- **Receiver-confirmed completion.** The sender reports success only after the receiver
  has verified the SHA-256 and said so acoustically.
- **V1 (MFSK) and V2 (OFDM) are preserved**: the V3 receiver decodes legacy transmissions,
  and the old one-way tools remain under *Advanced engineering settings*.

The user chooses only a file and, optionally, a preference on the slider: **Speed**,
**Automatic** (default) or **Reliability**.

> **Validation status.** All automated tests pass, including bidirectional sessions over
> simulated audio (noise, room echo, clock drift, interference, lost feedback, interruption
> and resume, fallback) and a real-time run of the two built worker bundles
> (`npm run e2e:built`). **V3 has not yet been tested between physical devices**; V1 was
> physically validated, and V2 was reported working by the developer. Details:
> [docs/V3.md](docs/V3.md) §14, procedures in [docs/TESTING.md](docs/TESTING.md).

## Using V3

1. Load the site on both devices (HTTPS); both should show the **V3** badge.
2. Receiver: **Receive → Start listening** (allow the microphone).
3. Sender: choose a file, keep **Automatic**, press **Start transfer** (allow the
   microphone — the sender listens for the receiver's feedback).
4. Wait for *Transfer complete — receiver confirmed the SHA-256 match*; download on the
   receiver.

## Using V5 (Quiet transmission)

1. Both devices: **Quiet transmission** on the Send / Receive tab (on by default since V7).
2. Receiver: **Start listening**. Optionally run the *Frequency compatibility test* first.
3. Sender: choose a file (or *Use the 50-byte test file*) and press **Start quiet
   transmission**. Keep the device volume at a normal level.
4. The receiver shows progress and offers the file only after its SHA-256 matches. One-way:
   if packets are missing, send them again with *Send only packets*.

The modem (V6, default, or the original V5), profile, band, amplitude and receiver stages are
under *Advanced engineering settings → Quiet modem*. If V6 fails in a very loud or very
reverberant room, try *V6 Robust*, then the *Original V5 modem* on the sender; a V6 receiver
decodes both. Children, young adults and animals may hear these frequencies: stop if
anyone is bothered, and never test with headphones on.

## Using V4 (Nearby devices)

1. Both devices: open the **Nearby devices** tab and set a device name (any label; names
   are not verified).
2. Receiving device: tick **Discoverable** (allow the microphone).
3. Other device: **Find devices** → **Connect** next to the listed name.
4. Receiving device: **Accept** the connection prompt.
5. Either device: **Send files…** (several at once). The other device accepts the offer,
   and each file is verified by SHA-256. More files can follow in the same session, in
   either direction.
6. **Disconnect** or **Go offline** when finished (releases microphone and speaker).

V4 can be switched off in *Advanced engineering settings → Nearby devices*.

## Quick start

Requires Node.js 20+ (developed on Node 26).

```bash
npm install
npm test            # automated test suite (V1–V9)
npm run build:sdk   # V9: bundle the offline SDK for Node / the CLI (dist-sdk/)
npm run cli -- encode file.pdf -o file.wav   # V9 CLI (see docs/SDK.md)
npx vitest run --config vitest.bench.config.ts tests/benchmark-v9.bench.ts   # V9 benchmark -> docs/bench-v9/
npm run e2e:built   # real-time V3 session between the two built worker bundles
npm run e2e:v4      # real-time V4 discovery/connect/offer/transfer between built workers
npm run bench:v4    # V4 simulated benchmark -> docs/benchmark-v4-results.md
npm run bench:v5    # V5 quiet-mode simulated benchmark -> docs/benchmark-v5-results.md
npm run bench:v6    # V6 quiet-mode benchmark (V5 vs V6, noise, sizes) -> docs/benchmark-v6-results.md
npm run bench:v7    # V7 regression gate, automatic receiver, sizes, quiet sessions -> docs/benchmark-v7-results.md
npm run bench:v3    # V3 simulated benchmark -> docs/benchmark-v3-results.md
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

- [HANDOFF.md](HANDOFF.md), [DEVELOPMENT_PROGRESS.md](DEVELOPMENT_PROGRESS.md) (feature matrix), [CHANGELOG.md](CHANGELOG.md), [KNOWN_LIMITATIONS.md](KNOWN_LIMITATIONS.md), [PHYSICAL_TESTING.md](PHYSICAL_TESTING.md): V9 status and handoff
- [docs/PROTOCOL_SPEC.md](docs/PROTOCOL_SPEC.md): V9 APP frames, channels, messaging, receipts, games, ranging, relay, containers
- [docs/SDK.md](docs/SDK.md): offline SDK, live client, CLI
- [docs/bench-v9/v9.md](docs/bench-v9/v9.md), [docs/bench-v9/v16-fdm.md](docs/bench-v9/v16-fdm.md): V9 simulation benchmarks; [v12-range](docs/bench-v9/v12-range.md), [v14-duplex](docs/bench-v9/v14-duplex.md), [v28-environments](docs/bench-v9/v28-environments.md): V9.1
- [docs/NATIVE.md](docs/NATIVE.md): native project scaffolding (V9.1, not built)
- [docs/V8.2.md](docs/V8.2.md): V8.2 coordination, timing definitions, Speed decisions, physical procedures

- [docs/V8.1.md](docs/V8.1.md) — V8.1 diagnosis of the V8 physical report, absorbing completion, checkpoint, answer combining, Speed r⅔, results, physical procedures ([benchmark](docs/benchmark-v81-results.md))
- [docs/V8.md](docs/V8.md) — V8 iPhone microphone diagnosis and fix, receiver/sender states, performance baseline and ablation, engineering report, physical procedures ([benchmark](docs/benchmark-v8-results.md))
- [docs/SECURITY.md](docs/SECURITY.md) — V8 threat model, pairing (SPAKE2), encrypted envelope (HPKE), authenticated repair, storage, limitations
- [docs/V7.2.md](docs/V7.2.md) — V7.2 diagnosis of Speed-mode failures, adaptive repair, answer channel, diagnostics, results, engineering report, physical procedure ([benchmark](docs/benchmark-v72-results.md))
- [docs/V7.1.md](docs/V7.1.md) — V7.1 diagnosis of multi-packet failures, recovery packets, repair on request, preferences, results, limitations, physical procedure ([diagnosis](docs/v71-diagnosis.md), [benchmark](docs/benchmark-v71-results.md))
- [docs/V7.md](docs/V7.md) — V7 integration: protected V6 direct path, strategy controller, automatic receiver, quiet Nearby sessions, results, limitations, physical procedure
- [docs/V6.md](docs/V6.md) — V6 quiet modem: diagnosis of V5 failures, design, interference rejection, results, where it is worse, physical procedure
- [docs/V5.md](docs/V5.md) — V5 quiet transmission: modulation choice (measured), profiles, spectrum, safety, results, physical procedure, limitations
- [docs/V4.md](docs/V4.md) — V4 discovery, connections, sessions, file sharing, security, benchmarks, physical procedures, limitations
- [docs/V3.2.md](docs/V3.2.md) — V3.2 regression investigation, root cause, fixes, results
- [docs/V3.1.md](docs/V3.1.md) — V3.1 regression analysis, strategies, preference, results
- [docs/V3.md](docs/V3.md) — V3 session protocol, control channel, adaptation, ARQ, compatibility matrix, security, status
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
- V4 sessions are logical, not authenticated: names, device ids and session ids can be
  imitated by anyone in earshot; consent prompts are the safeguard, not proof of identity.
- Unencrypted transfers (the default, and every transfer between unpaired devices): anyone
  in earshot can receive; frames and confirmations can be forged. SHA-256 protects against
  channel errors, not attackers. Encrypted transfers (V8, paired devices, quiet direct
  transfers only) hide contents, name and type but not size, timing or which devices talk;
  no independent audit; no forward secrecy against later theft of the recipient's key.
- V8's iPhone microphone fix has not been tested on a physical iPhone.
