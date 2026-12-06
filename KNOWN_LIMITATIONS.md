# Known limitations (V9.0)

This list is deliberately blunt. "Simulation" means automated tests with modelled channels. No V9 feature has been tested on physical devices yet.

## Validation

- **No physical validation of any V9 feature.** Messaging, presence, rooms, receipts, games, ranging, capsules over loudspeakers, FDM channels and relay have run only in protocol simulation and per-frame waveform simulation. Hardware frequency response, automatic gain control, echo cancellation, OS audio routing and real rooms are not modelled.
- **Ranging accuracy on real devices is unknown.** The simulation is accurate to a few centimetres because it assumes ideal transducers and a known self-path. Real speakers and microphones add group delay and device-specific offsets. The calibration offset exists for that, but it has never been measured.
- The historical physical results (≈ 2 s for 50 B, quiet operation, reception during speech, V8.2 success at ≈ 10–13 s) were reported by the user for earlier versions. They were not re-measured in this session.

## Messaging and multi-device

- **Half duplex, shared medium.** Only one device should transmit at a time on a physical channel. Listen-before-talk needs the microphone to be on. A device that is not listening transmits blindly. APP frames are not blocked while the same device plays a Home file transfer, so a message and a file transfer from the same device can overlap. Don't chat while sending a file from the same device.
- **Throughput.** A short message takes about 0.5–0.8 s of air time; 1280 bytes (the maximum) takes several seconds. Long messages and large rooms do not scale.
- **Broadcast receipts** are one-shot: each receiver answers once in a random 900 ms slot. In simulation, 8 receivers with no frame loss returned 6.2 receipts on average (collisions); with 15 % loss, 4.9. Silence never counts as failure. A retry round for missing answers is not implemented.
- **Broadcast messages** have no acknowledgement. In simulation with 15 % frame loss, 8 receivers got 6.9 copies on average.
- **Unconfirmed ≠ not delivered.** A direct message can reach the recipient while its acknowledgement is lost.
- **Replay after history clearing:** duplicate suppression is per session. A recorded encrypted message replayed after the recipient cleared its history appears again as an authentic old message from the paired device. Its content is genuine but its timing is not. There is no persistent replay counter yet.
- **Room membership is local.** Rooms are not private, have no access control, and anyone can announce a room with any name.
- **Presence names are self-declared.** Only paired devices (V8 pairing, key fingerprints) are authenticated.
- **Relay (V13)** is experimental and opt-in, with a TTL of 2 hops. Hidden-terminal collisions are only partly mitigated by hold-off and suppression. No routing tables, no multi-path, no physical test.

## Ranging (V24)

- Needs both devices to be listening, to support 18–20 kHz in both directions, and to play the response chirp within the capture window. Bluetooth speakers or headsets, and OS effects such as echo cancellation and noise suppression, can break it.
- No direction finding (V25): the app shows a distance only, never a position or bearing.
- Not a clock-synchronisation service (V29): the method cancels clock offset and does not estimate it.

## Data capsules (V23) and speaker broadcasting (V21)

- Quiet capsules need lossless audio (WAV) and playback equipment that reproduces 18.5–20 kHz. MP3, AAC, Opus, phone calls, video platforms and most PA systems remove that range.
- Speaker-compatible capsules are **clearly audible**. They survived a simulated 7 kHz low-pass, 44.1 kHz resampling, 8-bit quantisation and noise, but no real loudspeaker system or real lossy codec has been tested.
- Capsule playback is one-way: no repair, no confirmation. Heavy recovery coding (50 %) makes capsules slow, about 14 s for 600 B.
- There is no live speaker-band mode for messaging. The speech band is used only for capsules and the CLI.

## Delta sync (V19)

- Three manual steps across two devices (signature list → changes → rebuild). No automatic folder sync, no conflict handling, no multi-file manifests.
- Blocks are fixed-size with a weak rolling checksum and an 8-byte strong hash. Compressed or encrypted files change everywhere after an edit, so the delta will not be smaller.

## Games (V22)

- Turn-based two-player games only (tic-tac-toe, Connect Four). Each move takes about 1–2 s including acknowledgement. No spectators, no real-time play.

## Channels and throughput (V16, V17)

- Two-channel FDM (A + B at once) is an **experiment**. In simulation it raised goodput by about 1.6× at equal total power, but it lost one of three trials under fading (Main lost none). It is not wired into Home transfers. It needs hardware that passes 17.5–20 kHz, and channel A is more audible.
- Channel C (20–21 kHz) is experimental. Most phone speakers and microphones attenuate it strongly, and it needs a 48 kHz capture rate.
- The 24 kbit/s target from the roadmap is not reachable with the V6 PHY in a 1.5 kHz band. The highest raw rate here is 2400 bit/s per 32-carrier band.

## Learned link profiles (V27)

- The only learned decision is the existing one: whether Automatic starts in Reliability (and Speed's rate-1/2 fallback). Packet sizes, bands and amplitudes are not optimised.
- Unencrypted transfers are recorded under a single "any" profile, because a broadcast sender does not know its receivers. Profiles are per sending device.

## Not implemented in this sprint

- **V10 native apps** (iOS/Android/desktop wrappers): not started. iOS needs macOS, Xcode and signing; none were available. The PWA (offline service worker and manifest) from earlier versions remains.
- **V12 long range:** no new long-range profile or measurements. The existing Reliability (DBPSK rate 1/2) profile is the most robust option.
- **V14 full duplex:** not attempted. It needs acoustic self-interference measurements on real hardware.
- **V20 device configuration:** only the CONFIG frame kind and size bound exist. There is no UI, no schema and no application of received configuration (deliberately: remote configuration needs a trust design).
- **V25 spatial discovery, V26 machine learning, V28 alternative environments (underwater and others), V29 clock synchronisation:** not implemented.
- **Screenshots of live sessions** (an actual successful reception, messages between two devices, a game in progress): not captured. The headless browser has no second device or audio path, and fabricated screens are not allowed.

## Environment

- Browsers need HTTPS or localhost for the microphone, Web Crypto and IndexedDB. iOS Safari may suspend audio in the background. Keep both apps in the foreground.
- The main JavaScript bundle is about 625 kB minified (197 kB gzip). Lab is a separate 213 kB chunk.
