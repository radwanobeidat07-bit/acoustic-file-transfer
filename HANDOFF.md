# V9 handoff

State at the final checkpoint: version 9.0.0. Typecheck clean, production build succeeds, **551 of 551 automated tests pass** (32 files). **No V9 feature has been tested on physical devices.** Everything below that is not marked "historical" comes from automated tests or simulation on one development PC.

## 1. What was completed

- **Protocol:** V6 frame type 7 (APP) for compact application frames beside the file-transfer frames. Optional AES-256-GCM per paired device, four physical channels and a speech band. Specified in docs/PROTOCOL_SPEC.md.
- **Messaging (Chats):** direct messages with acknowledgements, selective retries and truthful states; broadcast and rooms; replies, read receipts (opt-in), history (keep / session / clear), attachments via the quiet file path.
- **Nearby:** announce on demand, a list of devices actually heard, rooms on chosen channels, broadcast-file receipts, trusted devices (V8 pairing), experimental distance measurement.
- **Lab:** tic-tac-toe and Connect Four; data capsules (quiet or audible, optional password); three-step delta file sync; received files; distance calibration; channel inspector; developer inspector; diagnostics; all earlier engineering panels.
- **Settings:** transmission preference, device name, discovery, receipts and relay toggles, encryption, read receipts, history, reset learned settings, theme.
- **New interface:** five sections, sidebar or bottom navigation, light and dark themes, first-run explanation.
- **V27 learned link profiles** feeding the existing V8.2 decisions.
- **SDK** (`src/sdk/`) and **CLI** (`tools/acoustic-cli.mjs`).
- **V8.3 review**, plus a regression guard for the V8.2 small-file path.
- **Docs:** README, CHANGELOG, DEVELOPMENT_PROGRESS (feature matrix), KNOWN_LIMITATIONS, PHYSICAL_TESTING, docs/PROTOCOL_SPEC, docs/SDK, and V9 sections in docs/SECURITY, docs/ARCHITECTURE and docs/BENCHMARKS.
- **Screenshots** in `docs/screenshots/v9/`. These are genuine app screens in a headless browser with no second device, so they show truthful empty states.

## 2. What improved

- One app now covers files, messages, presence, games, capsules and sync. All of it is acoustic, and the V8.2 transfer is still one tap from the first screen.
- Encrypted messaging cannot be downgraded: forged plain messages and acknowledgements from a paired device are dropped. This is tested.
- Main bundle 838 kB → 625 kB, because the Lab section is lazy-loaded.
- Fixed during the sprint:
  - the receiver crashed on bands without a quiet profile;
  - the acknowledgement timeout ignored the longer encrypted ACK;
  - a simulator artifact made encrypted messages look 2.5× slower.

## 3. What remains experimental

- Distance measurement: real accuracy is unknown.
- Relay / mesh: off by default.
- Channel C (20–21 kHz).
- Two-channel FDM transfer: a prototype benchmark only, not wired into the app.
- Audible speaker-compatible capsules: tested in simulation only.

## 4. What could not be completed

- Native apps (V10), long-range profile (V12), full duplex (V14), device configuration (V20; frame kind only), spatial discovery (V25), machine learning (V26), alternative environments (V28) and clock synchronisation (V29).
- A retry round for missing broadcast receipts.
- Screenshots of live two-device sessions: a successful reception, a chat, a game in progress.

## 5. Why

- **No physical acoustic path or second device in this session.** This blocks physical validation, live screenshots, and anything that needs hardware measurements (full duplex, long range, ranging calibration).
- **Native builds** need Xcode/macOS, the Android SDK and signing identities, none of which were available. I also did not want a half-working wrapper.
- **Time:** the remaining time went to correctness (the V8.3 review, the downgrade fix, the ACK timing fix) and to honest benchmarks rather than speculative research items.

## 6. Which tests passed

Everything in `npm test`: 551 tests in 32 files. That covers the V1–V8.2 suites plus the new files:
- `v9appframe` (13): frames, crypto, FDM decode, babble, APP frames between file bursts.
- `v18platform` (18): messaging, loss, Unicode, encryption, forgery, downgrade, relay, rooms, receipts, waveform channel.
- `v22games` (8), `v24ranging` (10), `v19v23` (8; delta, capsules, lossy-codec chain), `v27profiles` (5), `v15sdk` (3).
- `v83sender` (4 × 60 adversarial schedules), `v9baseline` (V8.2 timings), `v7ui` (4; shell).

Benchmarks: `tests/benchmark-v9.bench.ts` and `tests/v16fdm.bench.ts` both passed and wrote docs/bench-v9/.

## 7. Which tests failed

None at the final checkpoint. During the sprint:
- 3 `v7ui` assertions failed after the shell change. Two were fixed in code (the server snapshot for SSR); one was rewritten because the V4 panel moved to Lab → Engineering.
- The capsule lossy-channel test initially passed for a bad reason (a too-gentle low-pass filter) and was tightened.
- The V9 benchmark exposed the simulator and ACK-timing issues listed in §2.

## 8. Physical tests to perform

Follow PHYSICAL_TESTING.md. In priority order:
1. **Direct transfer regression:** 50 B × 10 in each direction, plus multi-packet Speed and Reliability. Confirms that V9 kept V8.2.
2. **Two-device messaging** at 0.5–4 m, plain and encrypted, quiet and with speech.
3. **Coexistence** of listening in Chats with file reception.
4. **Hardware band check** (test tones 17.5–21 kHz). Decides whether FDM and channel C are worth pursuing.
5. **Distance at known distances, with calibration.**
6. Games, capsules through real speakers and codecs, 3+ device broadcast and receipts.

## 9. How to launch

```
npm install
npm run dev          # http://localhost:5173 on this computer
npm run dev:lan      # https://<LAN-IP>:5173 for phones (accept the certificate)
npm run build && npm run preview   # production build (offline service worker)
```
Load the app once on each device, then it works offline. Both devices need V9 for messaging; file transfers also work with V8.2 devices.

## 10. How to access the new features

- **Home:** send or receive a file, unchanged.
- **Chats:** press Start listening, then New to pick a heard device or "Everyone nearby".
- **Nearby:** Announce this device; then Message / Play / Measure distance / Forget per heard device; rooms; broadcast confirmations after a Home send; Trusted devices (pairing).
- **Lab:** tabs for Games, Data capsules, File sync, Received files, Distance, Channels, Engineering (every earlier version and setting), Developer and Diagnostics.
- **Settings:** privacy, discovery, relay, receipts, history, theme.
- **CLI:** run `npm run build:sdk`, then `node tools/acoustic-cli.mjs --help`.

## 11. Native targets

None are supported yet. The app is an installable PWA, with an offline service worker generated at build time. A future native wrapper (Capacitor for iOS/Android, Tauri for desktop) must keep microphone permission prompts and play-and-record audio-session handling. The V8 iOS audio-session manager (`src/audio/`) is the place to start.

## 12. How to resume development

Read `DEVELOPMENT_PROGRESS.md` (milestones, feature matrix), then this file, then `KNOWN_LIMITATIONS.md`.
- Protocol logic is in `src/platform/node.ts` (pure, tested with `tests/platformSim.ts`). The UI is in `src/components/{chats,nearby,lab,settings,shell}/`.
- Run `npm test` (about 1 min) and `npm run build` before each checkpoint.
- Benchmarks:

  ```
  npx vitest run --config vitest.bench.config.ts tests/benchmark-v9.bench.ts
  npx vitest run --config vitest.bench.config.ts tests/v16fdm.bench.ts
  ```

## 13. Stable checkpoints

| Commit | Content |
|---|---|
| `f4a8749` | V8.2 baseline (protected) |
| `aa27a9e` | APP frame, routing, channels, ranging DSP |
| `37902ba` | Platform node and simulator |
| `ff84141` | Runtime, games, capsules, delta, speech band |
| `ab773d9` | New interface, Lab, V27 (9.0.0) |
| `6356df3` | SDK, CLI, V8.3 invariants, baseline guard |
| `758ddae` | Benchmarks, spec, downgrade and ACK fixes |
| final commit after `758ddae` | Handoff docs, screenshots (this state) |

## 14. Was V8.2 performance preserved?

**In simulation, yes, exactly.** `tests/v9baseline.test.ts` uses the V8.2 benchmark harness and seeds:
- 50 B Speed: 1.73 s waveform, verified at 1.82 s, identical to docs/V8.2.md.
- 100 B Speed: 2.40 s / 2.42 s.

The direct path changed in only two additive ways: early routing of type-7 frames, and learned evidence that is consulted only when a recipient has a recorded lossy history. With no history, the decisions are identical to V8.2. **Physically: unknown until test §8.1 is run.** Historical user reports were about 2 s for 50 B on V8.x.

## 15. What to prioritise next

1. **Physical validation:** PHYSICAL_TESTING §1–4, starting with the direct-transfer regression and two-device messaging. Every V9 claim rests on simulation until then.
2. Then, depending on the hardware band check, either integrate **two-channel FDM** into Home transfers (the largest measured throughput gain, ≈ 1.5× in simulation) or drop it.
3. A **persistent replay guard** for encrypted messages, and a **retry round for broadcast receipts**.
