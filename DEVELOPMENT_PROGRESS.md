# V9–V11 sprint progress and feature matrix

Baseline: V8.2 at `f4a8749`. Current: 9.0.0. **To resume, read this file, then HANDOFF.md.**

## Milestones

| # | Milestone | Status | Checkpoint |
|---|---|---|---|
| M0 | Baseline, plan, tracking | done | DEVELOPMENT_PLAN.md |
| M1 | V8.3 completion / timer review | done: randomised state-machine invariants, no defect found; ACK-timing fix for the new messaging layer | `6356df3`, `758ddae` |
| M2 | APP frame, engine routing, renderer, waveform tests | done | `aa27a9e` |
| M3 | PlatformNode: messaging, presence, rooms, secure messages, relay | done | `37902ba` |
| M4 | Browser runtime, five-section shell, theme | done | `ff84141`, `ab773d9` |
| M5 | Broadcast receipts | done (simulation) | `37902ba` |
| M6 | Two-way ranging | done (simulation) | `aa27a9e`, `37902ba` |
| M7 | Games | done (simulation) | `ff84141` |
| M8 | Capsules, delta sync, speaker band | done (simulation) | `ff84141` |
| M9 | Learned link profiles | done (unit tests) | `ab773d9` |
| M10 | Channels inspector, FDM experiment | done (simulation); long-range profile **not done** | `ab773d9`, `758ddae` |
| M11 | SDK and CLI | done | `6356df3` |
| M12 | Docs, protocol spec, benchmarks, handoff | done | final checkpoint |

## Feature completion matrix

Status words: **Implemented**: works end to end in the app. **Partial**: a usable subset. **Experimental**: works, off by default or clearly labelled, limited evidence. **Prototype**: code and tests, not wired into the app. **Not started**.

Physical testing: none of the V9 rows has been tested on physical devices.

| Version | Feature | Implementation | Automated tests | Physical | In the app | Known limitations | Remaining work |
|---|---|---|---|---|---|---|---|
| V8.3 | Completion sync, statistics, Speed | Reviewed. No change needed in V8.2 sender. | 240 adversarial schedules; small-file regression guard | not re-tested | Home (unchanged) | needs paired physical logs | Physical runs per PHYSICAL_TESTING §1 |
| V9 | Multi-device broadcast (file to all listeners) | Implemented (the quiet direct path is a broadcast) | V8.2 suite | historical only | Home | one-way, no per-receiver repair | — |
| V9 | Presence / discovery | Implemented | protocol + waveform sim | none | Nearby | names self-declared; no beaconing by design | physical test |
| V9 | Broadcast receipts | Implemented; V9.1 retry rounds (up to 3, exclude list) | protocol sim (10 trials) | none | Nearby → Broadcast confirmations | 8.0/8 at 0 % loss, 7.8/8 at 15 % (≈ 20 s) | physical 3+ device test |
| V10 | PWA / offline | Implemented (from earlier versions) | build check | earlier | install from browser | iOS background audio | — |
| V10 | Native apps (iOS/Android/desktop) | Scaffolding only (V9.1): Capacitor 9 Android + iOS projects | none (nothing built) | — | `npm run native:android` / `native:ios` | no JDK/SDK/Xcode here; default icons; no desktop wrapper | build and test on devices (docs/NATIVE.md) |
| V11 | Professional UI (5 sections, themes, mobile) | Implemented | SSR shell test, headless screenshots | none | everywhere | no live-session screenshots | usability test |
| V12 | Long-range profile | Experimental (V9.1): burst modes 4/5, profile `q6-range` | waveform sim (≈ 3 dB over Reliability) | none | Lab → Engineering (manual) | 2–3× slower; DBPSK limit | coherent detection; physical range tests |
| V13 | Relay / mesh | Experimental (opt-in, TTL 2) | protocol sim incl. hidden terminal | none | Settings → Relay | no routing; collisions | physical multi-hop test |
| V14 | Full duplex | Feasibility study only (V9.1) | waveform sim | none | no | fails ≥ 10 dB self-interference without cancellation | echo cancellation on real hardware |
| V15 | SDK | Implemented | unit tests | n/a | `src/sdk/` | not published (by instruction) | — |
| V15 | CLI | Implemented | manual end-to-end round trips | n/a | `tools/acoustic-cli.mjs` | local files only | — |
| V16 | Throughput: two-channel FDM | Prototype | waveform-sim benchmark (1.56× at 20 dB) | none | no | lost 1/3 under fading; hardware must pass 17.5–20 kHz | physical band check, then integration |
| V16 | 24 kbit/s target | Not reached | — | — | — | needs a different PHY or bandwidth | research |
| V17 | Logical channels (rooms) | Implemented; V9.1 experimental private rooms (group key over pair encryption) | protocol sim | none | Nearby → Rooms, Chats | ordinary rooms not private; private-room members not distinguished; key in memory | per-member signatures |
| V17 | Physical channels (FDM) | Implemented for messaging/rooms | simultaneous A+B decode test | none | room channel picker, Lab → Channels | C needs 48 kHz + capable hardware | — |
| V18 | Offline messaging | Implemented | protocol + waveform sim, loss, Unicode, encryption, forgery, downgrade | none | Chats | half duplex; LBT needs mic on | physical test |
| V19 | Delta sync | Implemented (3 manual steps) | unit tests, benchmark | none | Lab → File sync | no automatic folder sync | automation |
| V20 | Device configuration | Experimental (V9.1): whitelist schema, paired + encrypted, explicit Apply | unit + protocol sim | none | Lab → Developer (propose), Settings (approve) | five preferences only | — |
| V21 | Speaker-system broadcast | Partial: audible capsule mode | lossy-chain waveform sim | none | Lab → Data capsules | audible; no live speaker-band messaging | PA / codec physical tests |
| V22 | Games | Implemented (3 games: + chess in V9.1, chess.js rules) | rules + protocol sim | none | Lab → Games | turn-based, 2 players; chess resync ≤ 127 moves | — |
| V23 | Data capsules | Implemented | unit + waveform sim | none | Lab → Data capsules, CLI | quiet needs lossless audio | — |
| V24 | Distance measurement | Experimental | waveform-level sim (mm in ideal model) | none | Nearby → Measure distance, Lab → Distance | real accuracy unknown | calibration study |
| V25 | Spatial discovery | Experimental (V9.1): distance-sorted list; position from ≥ 3 user-placed anchors | numerical tests | none | Nearby, Lab → Distance | no directions; anchors entered by hand | physical anchor test |
| V26 | Machine learning | Not started | — | — | — | — | — |
| V27 | Self-optimising hardware profiles | Partial: learns Automatic start per recipient | unit tests, benchmark table | none | automatic (Settings → reset) | one decision only | packet size / band choice |
| V28 | Alternative environments | Study only (V9.1): 6 modelled rooms × 4 profiles | waveform sim | none | no (guidance table) | models, first pass; no underwater/solids | room measurements |
| V29 | Clock synchronisation | Experimental (V9.1): offset + drift of microphone sample clocks via chirps | unit + protocol sim (< 0.25 ms) | none | Lab → Distance | not wall clocks; hardware accuracy unknown | physical test |
| V30 | Protocol specification | Implemented | spec checked against code | n/a | docs/PROTOCOL_SPEC.md | — | keep in sync |

## V9.1 continuation sprint (started 2026-12-06, after 9.0.0 was pushed and deployed)

Resume rule: work items in this order; tick them here with the checkpoint commit.

| # | Item | Status | Checkpoint |
|---|---|---|---|
| N1 | Persistent replay guard for encrypted APP frames (security gap from V9.0) | done (protocol sim, 7 tests) | `dde4386` |
| N2 | Broadcast receipt retry rounds | done (protocol sim; 8 rx: 6.2 → 8.0 receipts) | `dde4386` |
| N3 | V12 long-range profile (waveform sim at low SNR) | done, experimental: ≈ 3 dB more margin than Robust at 2–3× time; manual profile in Lab → Engineering | `02239f5` |
| N4 | V29 clock offset/drift estimation with uncertainty (simulation) | done, experimental: microphone sample clocks; Lab → Distance | `02239f5` |
| N5 | V25 multilateration from ≥ 3 measured distances, distance-sorted list | done, experimental (numerical tests; user-placed anchors) | committed |
| N6 | V20 device configuration: schema, authenticated, explicit approval | done, experimental (whitelist; paired + encrypted; Apply/Reject); no-downgrade rule extended to games, config, read receipts | committed |
| N7 | V22 third game | done: chess (chess.js rules, 2-byte moves, lazy chunk); protocol sim | committed |
| N8 | Experimental private rooms (group key delivered over pairwise encryption) | done, experimental: grants, rotation on removal, no-downgrade; plus re-ACK of repeated acknowledged frames (V8.3-class reliability fix) | committed |
| N9 | V14 full-duplex and V28 environment research benchmarks (simulation only) | done (waveform simulation): docs/bench-v9/v14-duplex.md, v28-environments.md; full duplex stays off; no automatic environment switching (recommendation table only) | committed |
| N10 | V10 native project scaffolding | done (scaffolding only): Capacitor 9 Android + iOS projects, mic permissions, no INTERNET on Android; nothing built (no JDK/SDK/Xcode); docs/NATIVE.md | committed |
| N11 | Docs, regression suite, build, handoff update | done: 593/593 tests, build OK, version 9.1.0 | final V9.1 commit |

## V9.2 critical connectivity release (2026-12-06)

Unrelated features frozen. Phases from the V9.2 brief:

| Phase | Item | Status |
|---|---|---|
| 1 | Repository inspection, checkpoint (`pre-v9.2-checkpoint`), visible version | done |
| 2 | Regression against V8.2 | modem, decoder and capture unchanged; V9 causes found: stuck-playback queue block, invisible version; service-worker update design (older) |
| 3 | Microphone capture and playback | decoder liveness and backlog; bounded resume; transmit watchdog. **Phone: pending** |
| 4 | Direct quiet file transmission | browser fake-mic reception at two levels; V8.2 benchmark unchanged. **Physical: pending** |
| 5 | Known test frames both ways | PROBE frame and ladder; browser test intact. **Physical: pending** |
| 6 | Discovery announcements and responses | Announce/Reply/Confirm/Check; simulation incl. half duplex and waveform. **Physical: pending** |
| 7 | Reliable bidirectional connections | link states, Check connection, asymmetric/lossy tests. **Physical: pending** |
| 8 | Messaging, channels, games, ranging | existing suites pass; nothing new. **Physical: pending** |
| 9 | Tests, typecheck, build | 614/614, tsc clean, build OK |

## V9.3 stabilisation release (2026-12-06)

| Phase | Item | Status |
|---|---|---|
| 1 | Audit, checkpoint `pre-v9.3-checkpoint`, version 9.3.0, VERSION_STATUS.md (V1–V30) | done |
| 2 | Shared infrastructure: response windows, retry back-off, per-peer transmit levels, link states, connection test | done (protocol + waveform simulation). **Physical: pending** |
| 3 | Messaging: lost-message cause found and fixed (simulation), Send again; channels in Messages; games reachable from connected devices | done (simulation) |
| 4 | Distance: real calibration, prerequisites, early stop, cancel; first node-level ranging tests | done (chirp-model simulation). **Physical: pending** |
| 5 | Interface: three sections, Settings gear, Developer Mode, simplified Transfer and Nearby | done (headless screenshots at 375 px and 1280 px, no horizontal overflow) |
| 6 | Validation: full suite, typecheck, build, browser receive checks, V8.2 benchmark | see HANDOFF.md |

## Test status at the final checkpoint

See HANDOFF.md §6–7 for the exact counts from the last full run.

## Relevant source files

`src/platform/` (appFrame, payloads, node, runtime, channels, air, ranging, capsule, delta, profiles, games/), `src/sdk/`, `src/components/{chats,nearby,lab,settings,shell}/`, `src/App.tsx`, `src/styles.css`; engine and worker routing in `src/transfer/engine.ts`, `src/workers/decoder.worker.ts`, `src/audio/receiverSession.ts`.
