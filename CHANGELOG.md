# Changelog

Earlier versions (V1–V8.2) are described in README.md and in docs/V3.md … docs/V8.2.md.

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
