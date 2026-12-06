# Version status and implementation audit

| | |
|---|---|
| Application release | **9.3.0**, shown as `v9.3 · <build>` at the top of every screen (the build is the git commit) |
| APP frame protocol | version 1, platform feature level 9.2 (frame formats unchanged in 9.3; 9.3 changes timing and transmit choices only) |
| File transfer | V6 quiet modem with the V7.1–V8.2 transfer layer, **unchanged since V8.2** apart from the additive APP frame type |
| Physical validation | **None for V9.0–V9.3.** The last physically validated release is V8.2 (user report: one file in about 10–13 s). |
| Native apps | Unbuilt Capacitor projects only (no JDK, Android SDK, Xcode or macOS on the development machine) |

## Release numbers versus roadmap numbers

Application releases (8.2.0, 9.0.0, 9.1.0, 9.2.0, 9.3.0) are builds of one app. Roadmap labels (V9 "broadcasting" … V30 "protocol specification") are feature areas. A release contains parts of several roadmap areas. **No roadmap area beyond V8.2 is physically validated, and V10 and V11 are not complete.**

## Status words

- **Not started:** no code.
- **Partial:** a usable subset of the objective.
- **Implemented:** works end to end in the app; automated tests exist.
- **Automatically validated:** implemented, and exercised by protocol and/or waveform simulation of the real code path (not only unit tests of helpers).
- **Physically validated:** tested on real devices by the user.
- **Experimental:** works, but is labelled or hidden; the evidence is limited.
- **Blocked:** cannot proceed without something this environment lacks.

"Protocol simulation" passes frames between real `PlatformNode` instances through a modelled medium (loss, half duplex, collisions, sensing delay). "Waveform simulation" renders real audio and decodes it with the real receiver. Neither is a physical test.

## Audit

| Version | Objective | Status | Source | User-facing | Automated tests | Waveform tests | Physical | Known defects / limits | Remaining work |
|---|---|---|---|---|---|---|---|---|---|
| V1 | Audible MFSK modem + protocol | Physically validated (historical) | `src/modem/mfsk*.ts`, `src/protocol/` | Receive (automatic), audible send when Quiet is off | yes | yes | historical | slow | — |
| V2 | Audible OFDM | Physically validated (historical) | `src/modem/ofdm/` | as V1 | yes | yes | historical | — | — |
| V3–V4 | Two-way audible sessions | Physically validated (historical) | `src/protocol/`, `src/components/V3*Panel.tsx` | Lab → Engineering (engine choice) | yes | yes | historical | audible | — |
| V5 | First quiet modem | Physically validated (historical) | `src/modem/quiet/` | receive; Lab | yes | yes | historical | slower than V6 | — |
| V6 | Fast quiet modem (≈ 2 s for 50 B) | Physically validated (historical) | `src/modem/quiet6/` | Transfer | yes (`v9baseline` timing guard) | yes | historical (user, earlier versions) | — | re-measure on 9.3 |
| V7–V7.2 | Erasure coding, repair on request | Physically validated (historical) | `src/v7/`, `src/v71/`, `src/transfer/` | Transfer | yes | yes | historical | — | — |
| V8–V8.2 | Stable transfer, pairing, encryption | Physically validated (V8.2, user) | `src/security/`, `src/transfer/` | Transfer, Nearby → Pair a device | yes | yes | yes (10–13 s file, user report) | — | re-test on 9.3 |
| V8.3 | Core stability refinement | Automatically validated | state-machine tests | — | 240 adversarial schedules | — | none | needs paired physical logs | physical runs |
| V9 | Multi-device broadcast | Partial (automatically validated) | quiet direct path is a broadcast; `node.ts` receipts | Transfer; Nearby → "Who received your last file?" | yes | yes (file) | none | receipts are the only per-receiver feedback | 3-device physical test |
| V9 | Discovery and two-way link | Automatically validated (9.2 handshake, 9.3 escalation) | `src/platform/node.ts` (announce, checkConnection, TX_LEVELS) | Nearby → Find devices, Test connection | `v92discovery`, `v93link` | yes (mutual discovery, escalation) | none | half duplex; collisions resolved by back-off only | physical laptop ↔ phone test |
| V10 | Universal compatibility, native apps | **Partial / blocked** | PWA: `src/sw-template.js`; native: `android/`, `ios/` | installable PWA; offline | SW unit tests | — | PWA historical | native never built (no JDK, SDK or Xcode); no desktop wrapper | build Android on a machine with Android Studio |
| V11 | Product refinement, UI/UX | Partial (9.3 simplification) | `src/App.tsx`, `src/components/` | 3 sections + Settings + Developer Mode | build, headless screenshots | — | none | no usability test; transfer history is per session | usability test with users |
| V12 | Long range | Experimental | burst modes 4/5, profile `q6-range` | Lab → Engineering | yes | yes (≈ 3 dB over Reliability) | none | 2–3× slower | physical range test |
| V13 | Mesh networking | Experimental (relay, TTL 2) | `node.ts` relay | Settings → Relay | protocol sim | — | none | no routing | multi-hop physical test |
| V14 | Full duplex | Study only | `docs/bench-v9/v14-duplex.md` | no | waveform study | yes | none | needs echo cancellation | hardware measurement |
| V15 | SDK and API | Implemented | `src/sdk/`, `tools/acoustic-cli.mjs` | developers | unit tests | — | n/a | not published | — |
| V16 | Maximum throughput | Prototype (two-channel FDM benchmark) | `tests/v16fdm.bench.ts` | no | benchmark | yes | none | 24 kbit/s not reached | band check on hardware |
| V17 | Multiple channels | Implemented (logical channels); experimental private channels; physical bands in Developer Mode | `node.ts` rooms, `channels.ts` | Messages → Channels | protocol sim | partial | none | public channels not private; private members not told apart | per-member signatures |
| V18 | Offline messaging | Automatically validated | `node.ts` sendText/sendFrames/onText, `retryMessage` | Messages | `v18platform`, `v93link` (20 messages, Arabic, lost acks, collisions) | yes | none | half duplex; first attempt of simultaneous sends collides | physical 10 + 10 messages |
| V19 | File synchronisation | Implemented (manual steps) | `src/platform/delta.ts` | Lab → File sync (Developer Mode) | unit, benchmark | — | none | not automatic | — |
| V20 | Acoustic device configuration | Experimental | `src/platform/config.ts` | Settings (approve), Lab (propose) | unit + protocol sim | — | none | five preferences only | — |
| V21 | Broadcasting through speaker systems | Partial (audible capsule mode) | `src/platform/capsule.ts`, speech band | Lab → Data capsules | lossy-chain sim | yes | none | audible | PA/codec tests |
| V22 | Offline multiplayer games | Automatically validated (protocol) | `src/platform/games/` | Nearby → Play a game (connected devices) | rules + protocol sim | — | none | 2 players, turn-based | physical full game |
| V23 | Acoustic data capsules | Implemented | `src/platform/capsule.ts` | Lab (Developer Mode), CLI | unit + waveform | yes | none | quiet capsules need lossless audio | — |
| V24 | Distance measurement | Experimental (9.3: real calibration, prerequisites, cancel) | `node.ts` measureDistance/calibrateRanging, `ranging.ts` | Nearby → Distance | `v93ranging` (chirp model) | ranging chirps (V9.0) | none | browser audio timing unverified; 9.0–9.2 "calibration" was only a manual offset field | tape-measure comparison |
| V25 | Spatial discovery | Experimental | `src/platform/spatial.ts` | distance shown per device; anchors in Lab | numerical | — | none | no directions | physical anchor test |
| V26 | Machine-learning modem | Not started | — | — | — | — | — | — | — |
| V27 | Self-optimising hardware profiles | Partial | `src/platform/profiles.ts`; 9.3 per-peer transmit levels in `node.ts` | automatic | unit, `v93link` | yes (escalation) | none | levels kept per session only | persist per device |
| V28 | Alternative environments | Study only | `docs/bench-v9/v28-environments.md` | no | waveform study | yes | none | models only | measurements |
| V29 | Clock synchronisation | Experimental | `src/platform/clockSync.ts` | Lab → Distance | unit + protocol sim | — | none | microphone clocks only | physical test |
| V30 | Open protocol specification | Implemented | `docs/PROTOCOL_SPEC.md` | developers | checked against code | — | n/a | — | keep in sync (9.3 timing rules added in §5) |

## How to check which build a device runs

1. Look at the badge at the top of the screen: `v9.3 · <build>`.
2. Settings → About this version shows version, build, date, protocol level, modems, implemented and experimental features, and the latest deployed build.
3. Every copied diagnostic report starts with the same build block.
4. Two devices are compatible for the two-way connection check when both show v9.2 or later. File transfer works with V8.2 and later. The 9.3 fixes (response windows, escalation, retries) only help a device that runs 9.3.

If a newer build is deployed, a bar offers "Reload to update". It is disabled during a transfer, and reloading never deletes settings, messages, trusted devices or keys.
