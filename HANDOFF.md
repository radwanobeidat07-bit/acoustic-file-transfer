# V9.1 handoff

State at the final checkpoint: version **9.1.0**. Typecheck clean, production build succeeds, **593 of 593 automated tests pass** (39 files). **No V9 or V9.1 feature has been tested on physical devices.** Anything below not marked "historical" comes from automated tests or simulation on one development PC. V9.0.0 was pushed and deployed earlier (`a1e868e`); **V9.1 is committed locally and has not been pushed or deployed.**

## 1. What was completed

**V9.0** (unchanged, see CHANGELOG): the APP frame protocol; messaging, presence, rooms and receipts; games; capsules; delta sync; experimental ranging and relay; V27 learned profiles; SDK and CLI; the five-section interface.

**V9.1 continuation sprint** (DEVELOPMENT_PROGRESS.md, N1–N11):

| Item | State |
|---|---|
| Persistent replay guard for encrypted frames | done |
| Broadcast receipt retry rounds | done |
| V12 long-range profile (`q6-range`, burst modes 4/5) | experimental |
| V29 clock offset and drift (microphone sample clocks) | experimental |
| V25 distance-sorted list, position from ≥ 3 user-placed anchors | experimental |
| V20 device configuration with explicit approval | experimental |
| V22 chess | done |
| V17 private rooms (group key over pair encryption) | experimental |
| Re-acknowledgement of repeated acknowledged frames | done (bug fix) |
| V14 full duplex, V28 environments | simulation studies only; nothing enabled |
| V10 native projects (Capacitor Android + iOS) | scaffolding only, **not built** |
| Docs | PROTOCOL_SPEC to V9.1, CHANGELOG, SECURITY, BENCHMARKS, KNOWN_LIMITATIONS, PHYSICAL_TESTING §10, README, NATIVE.md, feature matrix |

## 2. What improved

- **Security:** a recorded encrypted message can no longer be replayed after a reload. The no-downgrade rule now also covers game moves, configuration proposals and read receipts.
- **Reliability:** a game move, configuration proposal or room key whose acknowledgement was lost is acknowledged again instead of being dropped. At 30 % simulated loss, game messages confirmed went from 8/12 to at least 10/12. The private-room tests exposed this pre-existing V9.0 bug.
- **Broadcast receipts:** 8 receivers returned 6.2 → 8.0 receipts at 0 % loss and 4.9 → 7.8 at 15 %, at the cost of about 10 s more.
- **Range margin:** `q6-range` decodes 64 B at 1 dB in-band SNR (7/8) where Reliability gives 0/8 (waveform simulation).
- **New capabilities:** clock estimation, anchor positioning, approved remote preferences, chess, private rooms.
- **Bundle size:** chess.js is loaded on demand. The main bundle grew only 625 → 647 kB, from the new features.

## 3. What remains experimental

Distance measurement, clock estimation, anchor positioning, the long-range profile, private rooms, device configuration, relay, channel C, two-channel FDM (benchmark only), audible capsules. All are labelled in the UI.

## 4. What could not be completed

- **Native builds** (V10): projects were generated but no APK or iOS app was built or run.
- **Full duplex** (V14): not implemented. The study shows it needs echo cancellation that only real hardware can validate.
- **V26 machine learning** beyond V27; **V28 alternative media** (underwater, through solids); remaining **V30** ecosystem items.
- Coherent (pilot-aided) detection for longer range.
- Per-member authentication in private rooms; persistent room keys.
- Screenshots of live two-device sessions.

## 5. Why

- **No physical acoustic path or second device** in this session. That blocks physical validation, live screenshots, and real measurements for full duplex, range, ranging, clock and positioning.
- **No JDK, Android SDK, Gradle, Xcode or macOS** on this machine, so native projects could be generated but not built.
- **Scope discipline:** full duplex, coherent detection and per-member room signatures each need design work and physical data. Shipping guesses would break the "no fabricated results" rule. They are documented as next steps.

## 6. Which tests passed

All of `npm test`: **593 tests in 39 files**, including the V1–V8.2 suites, the V8.2 timing regression guard (`v9baseline`) and the V9.0 files. New in V9.1:
- `v91replay` (9): replay guard across reloads, forged frames, receipt rounds;
- `v91range` (3): repetition modes, byte-exact long-range transfer, decoding below Reliability's limit;
- `v91clock` (6): offset/drift recovery, echo rejection, two-device estimate;
- `v91spatial` (5): trilateration, uncertainty, refusals;
- `v91config` (6): whitelist, approval inbox, encrypted delivery, downgrade drops;
- `v91chess` (4): rules, 2-byte moves, resync, size limit;
- `v91rooms` (5): member-only reading, key rotation, forged grants, re-ACK.

Benchmarks (`vitest.bench.config.ts`) all completed and wrote their reports to docs/bench-v9/:
- `benchmark-v9` (receipt rounds);
- `v12range`;
- `v14duplex`;
- `v28env`.

## 7. Which tests failed

None at the final checkpoint. Failures fixed during V9.1:
- **v6quiet registry assertion:** updated for the new profile 68.
- **Range test:** an SNR formula was corrected.
- **Clock test:** the expected delay now includes the self-path.
- **Re-ACK fix:** the loss test was verified to fail with the fix disabled (8/12) before it was kept.

## 8. Physical tests to perform

PHYSICAL_TESTING.md, in order:
1. **§1 direct-transfer regression:** 50 B × 10 each way. Confirms that V9.x kept V8.2.
2. **§2 two-device messaging.**
3. **§3 coexistence** with file transfers.
4. **§8 hardware band check.**
5. **§5 distance with calibration:** this decides whether clock estimation and positioning are useful.
6. **§10 V9.1:** long range vs Reliability by distance, replay guard, receipt rounds, private rooms, chess, configuration approval.

## 9. How to launch

```
npm install
npm run dev          # http://localhost:5173
npm run dev:lan      # https://<LAN-IP>:5173 for phones (accept the certificate)
npm run build && npm run preview   # production build with offline service worker
```
Both devices need V9.1 for the V9.1 features. File transfers still work with V8.2 devices, and V9.0 features with V9.0.

## 10. How to access the new features

- **Nearby → Rooms:** "Private room with paired devices (experimental)". The host also gets "Resend key" and "Remove …" buttons. Devices with a measured distance are listed by distance.
- **Nearby → Broadcast confirmations:** retry rounds are automatic.
- **Lab → Games:** Chess.
- **Lab → Distance:** clock offset estimate; position from anchors.
- **Lab → Developer:** propose settings to a paired device.
- **Settings:** "Settings proposed by paired devices", with Apply and Reject.
- **Lab → Engineering:** quiet profile "V9.1 Long range … (experimental)".
- **Lab → Diagnostics:** replay count.

## 11. Native targets

- **Android and iOS:** Capacitor 9 projects exist in `android/` and `ios/`, with microphone permissions; the Android manifest has no INTERNET permission. Build with `npm run native:android` or `npm run native:ios`. **Untested:** docs/NATIVE.md lists what to verify on a device.
- **Desktop:** install the PWA from Chrome or Edge.
- **Still the supported app:** the PWA.

## 12. How to resume development

Read DEVELOPMENT_PROGRESS.md (milestones, feature matrix), then this file, then KNOWN_LIMITATIONS.md.
- **Protocol logic:** `src/platform/node.ts` (pure; tested with `tests/platformSim.ts`, where `clock.run(t)` takes an *absolute* virtual time).
- **New modules:** `replay.ts`, `clockSync.ts`, `spatial.ts`, `config.ts`, `games/chess.ts`.
- **Before each checkpoint:** run `npm test` (about 1–2 min) and `npm run build`.
- **Benchmarks:**

  ```
  npx vitest run --config vitest.bench.config.ts tests/<name>.bench.ts
  ```

  where `<name>` is benchmark-v9, v16fdm, v12range, v14duplex or v28env.

## 13. Stable checkpoints

| Commit | Content |
|---|---|
| `f4a8749` | V8.2 baseline (protected) |
| `a1e868e` | V9.0.0, pushed and deployed |
| `dde4386` | Replay guard, receipt rounds |
| `02239f5` | Long range, clock estimation |
| `236ac5a` | Spatial |
| `e8e2145` | Device configuration, extended no-downgrade |
| `838f16d` | Chess |
| `f361528` | Private rooms, re-ACK fix |
| `70e1913` | Native scaffolding, full-duplex study |
| `70b229f` | Environment study, protocol spec V9.1 |
| final commit after `70b229f` | Docs, 9.1.0 (this state) |

## 14. Was V8.2 performance preserved?

**In simulation, yes, exactly.** `tests/v9baseline.test.ts` still passes with the V8.2 harness and seeds: 50 B Speed takes 1.73 s of waveform and is verified at 1.82 s.

V9.1 did not change the direct path. The new burst modes are used only by the manual `q6-range` profile, and older receivers reject them through the CRC-checked header. Automatic profile selection is unchanged. **Physically:** unknown until PHYSICAL_TESTING §1 is run; historical user reports were about 2 s for 50 B.

## 15. What to prioritise next

1. **Physical validation:** PHYSICAL_TESTING §1–5, then §10.
2. **Native:** build the Android project on a machine with Android Studio. Check microphone capture in the WebView, then repeat §1 in the app.
3. **Depending on the band check and range results:** integrate two-channel FDM into Home, or pursue pilot-aided coherent detection for range.
4. **Private rooms:** per-member signatures, and persistent keys with explicit user consent.
5. **Full duplex:** only after measuring self-interference and OS echo cancellation on real phones.
