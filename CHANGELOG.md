# Changelog

Earlier versions (V1–V8.2) are described in README.md and in docs/V3.md … docs/V8.2.md.

## 9.3.0 (2026-12-06), stabilisation release, not physically tested

Based on preliminary physical feedback:
- the phone discovered the laptop, but not the other way round;
- 2 of 3 laptop → phone messages arrived;
- distance calibration did nothing;
- the interface was too complicated.

Frame formats are unchanged; the file-transfer path is unchanged.

### Fixed
- **Consecutive messages lost under half duplex** (confirmed in simulation). A sender played its next queued frame immediately, over the receiver's acknowledgement of the previous one. A device cannot hear while it plays, so frames and acknowledgements were lost; when the receiver could not sense the sender in time, its own acknowledgement destroyed the next message.
  - In a half-duplex simulation with a 400 ms carrier-sense delay, 3 quick laptop → phone messages with a dead return link arrived 48/60 times; with both directions working, only 16/60 were confirmed.
  - With response windows: 60/60 arrive, 60/60 confirmed when both directions work, and honest "unconfirmed" when the return link is dead.
- **Collisions:** retries now have growing random back-off, and up to 3 retries instead of 2.
- **Distance calibration was not a calibration:** it was a number field with instructions. Calibrate now runs real exchanges at a distance the user measured, and stores the pair offset.
  - Measuring checks its prerequisites first (listening, ranging support, a verified two-way link).
  - It stops after 2 unanswered exchanges with the reason, instead of ~30 s of apparent inactivity, and can be cancelled.
- **A React hook was called after an early return in Nearby** (render-order bug).

### Added
- **Direction-specific transmit levels.** Main/automatic → Main/robust → 17.5–19 kHz/robust, per peer, raised on evidence that the peer does not hear this device; retries step up a level. All quiet bands; nothing audible.
- **Link states and connection test:** "Connecting…", "Expired", and per-direction details in Developer Mode. Test connection reports each direction in plain words.
- **Send again** for unconfirmed or failed direct messages. It reuses the same id, so a receiver that already has the message only re-confirms it; encrypted messages are never resent unencrypted.
- **Settings → About:** implemented and experimental features, release notes. Plus VERSION_STATUS.md with the full V1–V30 audit.

### Interface
- **Navigation:** Transfer, Messages, Nearby, plus a Settings gear. The Lab is only in Developer Mode (off by default).
- **Transfer:** profiles, hashes, packet counts, volume, WAV export and diagnostics moved to Developer Mode. The safety note is now one line, and the success card is unchanged.
- **Nearby:** devices first, with actions that fit the state (Test connection, Message, Play a game, Distance). Pairing is collapsed. Channels moved to Messages.
- **Messages:** a Channels area (create, join, leave public channels; experimental private channels).

### Tests
- **New suites:** `v93link` (8, including a waveform escalation test) and `v93ranging` (6).
- **Simulator:** carrier-sense delay and per-configuration loss.
- **Updated:** UI smoke tests updated for the new shell.
- **Tooling:** `tools/ui-shots.mjs` (phone and desktop screenshots, overflow check).

## 9.2.0 (2026-12-06), critical connectivity release, not physically tested

Bug-fix release after reports that a phone showed 0 / 0 frames and the devices did not discover each other. Unrelated features were frozen. The modem, decoder and file transfer layer are unchanged since V8.2. The symptom was not reproduced on the development PC, so the physical fix is unconfirmed (HANDOFF.md §1).

### Fixed
- **"Ready to receive" with a dead decoder:** the receiver now measures decoder liveness and backlog. It reports "Microphone works, but the decoder is not running" (with the reason, for example a missing worker file after an update) or "decoding N s late" instead of claiming readiness.
- **A stuck playback silenced a device:** a paused audio output could hold the transmit queue forever, so announcements, replies and acknowledgements stopped without any error. Output is now created inside the listening tap, resume waits at most 1.5 s, a watchdog abandons playbacks that overrun, and the failure is shown.
- **Updates broke open pages:** the service worker took over and deleted old caches immediately. It now waits until the user presses "Reload to update" (disabled during transfers), and then removes only old application caches. Stored data is never touched.
- **Version invisible on phones:** `v9.2 · <build>` is now on every screen.

### Discovery
- **Handshake:** Announce → Reply (random 0.3–1.8 s) → Confirm, plus directed Check (×3) for an explicit "Check connection".
- **Link states:** Discovered, Checking, Connected, One-way — return link unavailable, Unavailable, plus the Trusted tag. An acknowledged message also proves the return direction.
- **Collisions and limits:** one bounded announcement retry with random back-off. Reply and check answers are rate-limited. Older peers (no `LinkCheck` capability) are explained, not counted as failures.

### Diagnostics
- **Lab → Diagnostics, diagnostic ladder:** 9 live stages (microphone → samples → decoder → levels → preambles → headers → frames → APP frames → announcements) with the first stage without activity. Unmeasurable values show "unavailable".
- **Tests:** live waveform and spectrum, quiet test tones, a known test frame (APP kind 10, ignored by older versions) and an announce test.
- **Report:** copyable, without keys or message contents.
- **V8.2 receiver switch:** for comparison.
- **Settings → About this version:** build, protocol level, modems, offline-copy and update state. Every report includes the build block. `dist/version.json` holds the deployed build.

### Tests and tooling
- **New suites:** `v92discovery` (10) and `v92pipeline` (11). The simulator gains half duplex and per-direction loss. Total: 614 tests.
- **Browser receive harness:** `tools/rx-e2e.mjs`, Chromium with a generated WAV as microphone (`npm run e2e:rx-wav`, `npm run e2e:rx`), and phone screenshots with `tools/mobile-shots.mjs`.

## 9.1.0 (2026-12-06), simulation-validated, not physically tested

Continuation of the V9 sprint. File transfers, the APP frame header and all V9.0 frames are unchanged; every addition below needs V9.1 on both devices and is ignored safely by V9.0 and V8.2.

### Security and reliability
- **Persistent replay guard:** encrypted APP frames whose nonce was accepted in an earlier session are dropped before decryption (1024 nonces per paired device, local storage). A recorded encrypted message can no longer reappear after a reload or history clear. Forged frames never enter the store.
- **No downgrade extended:** plain game moves, configuration proposals and read receipts claiming to come from a paired device are dropped, like plain text and acknowledgements in V9.0.
- **Re-acknowledgement fix:** a game move, configuration proposal or room key repeated because its acknowledgement was lost is now acknowledged again (it was silently dropped as a duplicate, so the sender ended "unconfirmed"). At 30 % simulated frame loss, 10+ of 12 game messages end confirmed against 8 before.

### Features
- **Broadcast receipt rounds (V9):** up to 3 rounds; later requests list devices already heard, which stay silent. 8 receivers: 6.2 → 8.0 receipts at 0 % loss, 4.9 → 7.8 at 15 % (protocol simulation).
- **Long-range profile (V12, experimental):** new burst modes 4/5 (DBPSK r1/2 with 2×/4× repetition) and the manual profile `q6-range` in Lab → Engineering. About 3 dB more noise margin than Reliability at 2–3× the time (waveform simulation).
- **Clock offset and drift (V29, experimental):** NTP-style four-timestamp exchange on microphone sample clocks via ranging chirps; drift by least squares; echo-locked exchanges rejected. Lab → Distance.
- **Position from anchors (V25, experimental):** distance-sorted device list; this device's position from ≥ 3 user-placed anchors by least-squares trilateration with GDOP-based uncertainty. Refuses collinear anchors; flags inconsistent distances. Never shows directions.
- **Device configuration (V20, experimental):** a paired device can propose name, theme, discoverability and receipt settings over an encrypted frame; nothing changes until the user taps Apply (Settings). Whitelist schema; any unknown key rejects the proposal.
- **Chess (V22):** third game, rules from chess.js (BSD-2-Clause) loaded on demand in a separate 36 kB chunk; 2-byte moves; promotion choice.
- **Private rooms (V17, experimental):** a random room key sent to each chosen paired device inside its encrypted pair channel; removing a member rotates the key. Members are not distinguished cryptographically. Nearby → Rooms.
- **Native scaffolding (V10):** Capacitor 9 Android and iOS projects with microphone permissions (no INTERNET permission on Android). **Nothing was built or run natively**; see docs/NATIVE.md.

### Research (simulation only, nothing enabled)
- **Full duplex (V14):** adjacent-band reception fails at ≥ 10 dB self-interference without cancellation; ideal known-waveform subtraction reaches 20–30 dB with speaker distortion. Full duplex stays off. docs/bench-v9/v14-duplex.md.
- **Environments (V28):** six modelled rooms × four profiles; strong reverberation is the hardest case. Guidance table only. docs/bench-v9/v28-environments.md.

### Docs
- docs/PROTOCOL_SPEC.md updated to V9.1 (burst modes, replay guard, ROOM Grant, receipt exclude list, ClockRequest/ClockReport, chess moves, CONFIG schema).

## 9.0.0 (2026-12-06), simulation-validated, not physically tested

### Protocol
- New V6 frame type 7 (**APP**) for compact application frames, routed outside file reassembly. Older receivers ignore it. Header: kind, flags, 32-bit short ids, optional destination, channel and relay fields. Reserved flag bits are rejected. See docs/PROTOCOL_SPEC.md.
- Encrypted APP frames between paired devices: AES-256-GCM with a key derived by HKDF from the V8 pair key. The header is authenticated except for the relay fields.
- **No downgrade:** with encryption on, plain direct messages, acknowledgements and game moves claiming to come from a paired device are dropped.
- Physical channels: Main (18.5–20 kHz), A (17.5–19), B (19–20), C (20–21, experimental), plus an audible 2.25–3.75 kHz speech band for capsules.

### Features
- **Messaging (V18):** direct messages with fragment bitmaps, selective retransmission (2 retries) and truthful states. Also broadcast to everyone nearby, rooms, replies, read receipts (off by default), local history (keep or session-only, clearable) and attachments through the quiet file path.
- **Nearby (V9):** presence on demand with random-delay replies, a list of heard devices with signal strength, rooms on chosen channels, broadcast-file receipts in random slots, and trusted-device management.
- **Distance (V24, experimental):** two-way chirp ranging, with each device measuring in its own recording so latencies cancel. Median of repeats, calibration offset.
- **Games (V22):** tic-tac-toe and Connect Four over acknowledged frames, with rule and turn validation, state hashes and resynchronisation.
- **Data capsules (V23):** files as WAV recordings, optionally password-encrypted (PBKDF2 600 000 + AES-GCM). Quiet or audible speaker-compatible sound (V21). Open from a WAV.
- **File sync (V19):** rsync-style signature list → delta → rebuild, bound to the SHA-256 of both versions.
- **Learned link profiles (V27):** per-recipient, decaying first-pass loss history that feeds the existing V8.2 Automatic/Speed decisions.
- **Relay (V13, experimental, off by default):** TTL 2, randomised hold-off with suppression. Cannot read encrypted frames.
- **SDK and CLI (V15):** `src/sdk/offline.ts` (encode, decode, capsules, delta, protocol) for Node and browsers; `AcousticClient` for web apps; `tools/acoustic-cli.mjs`.

### Interface (V11)
- Five sections (Home, Chats, Nearby, Lab, Settings), with a sidebar on desktop and bottom navigation on mobile.
- Graphite and warm off-white palette with one teal accent; light, dark and system themes; inline SVG icons; a short first-run explanation.
- Home keeps the V8.2 sender and receiver unchanged. The receiver stays mounted while you use other sections.
- All earlier engineering panels (V1/V2 links, V3 audible, legacy one-way, V4 sessions, quiet modem settings, comparison) moved intact to Lab → Engineering.
- The Lab section is lazy-loaded, which reduced the main bundle from 838 kB to 625 kB.

### Reliability and correctness
- V8.3 review: 240 randomised adversarial schedules against the V8.2 sender state machine. No defect was found. Terminal states are absorbing, there is no playback after a terminal state, DONE is scoped, statistics are consistent, and the sender cannot hang.
- The acknowledgement timeout accounts for the longer encrypted ACK.
- Engine: bands without a registered quiet profile (the speech band) no longer crash the receiver.
- One microphone owner: Home → Receive hands APP frames to the platform, and the platform yields its own capture before Home starts listening.

### Tests and benchmarks
- New test files: `v9appframe`, `v18platform`, `v22games`, `v24ranging`, `v19v23`, `v27profiles`, `v15sdk`, `v83sender`, `v9baseline`; `v7ui` was updated for the new shell.
- New benchmarks: `benchmark-v9.bench.ts` and `v16fdm.bench.ts` (results in docs/bench-v9/).
- Simulator fix: virtual time no longer advances while WebCrypto work is in flight.
