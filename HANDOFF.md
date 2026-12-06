# V9.2 handoff

State: version **9.2.0**, committed locally on top of 9.1.0 (`81f7428`), **not pushed or deployed**. A recoverable tag `pre-v9.2-checkpoint` marks 9.1.0. Typecheck is clean and the production build succeeds. **614 of 614 automated tests pass** (41 files). The V8.2 benchmark reproduces the committed baseline to within ±0.02 s.

**The physical regression is not confirmed fixed.** The 0/0 symptom could not be reproduced on this development PC; the reasons below are findings and plausible causes, each marked as such. Physical validation (PHYSICAL_TESTING.md §0) is pending.

## 1. Answers to the V9.2 report questions

**What caused the 0/0 frame-counter behaviour?**
Not established on the user's phone. On this PC the 9.2 build (and the receive path it shares unchanged with 9.1) decodes files, announcements and test frames from a fake microphone at two signal levels. One mechanism was **reproduced**: when the decoder worker cannot load (its file returns 404), the microphone level still moves but the counters stay at 0 / 0 and 9.1 still said "Ready to receive". That happens when a page that was open during a deployment requests hashed files the server no longer has. 9.2 now shows "Microphone works, but the decoder is not running" with the reason. Other possible causes that only the phone can show: the quiet-band signal not reaching the microphone (stage 4 of the ladder), or the decoder falling behind on a slow CPU (stage 3, "N s behind").

**Were microphone samples reaching the receiver?** In the browser tests, yes (1 010 816 samples in 21 s). On the phone: unknown. Ladder stage 2 measures it.

**Was the incoming signal reaching the modem?** In the browser tests, yes: 7 preamble detections, 7 headers, 7 valid frames, 0 CRC failures. On the phone: unknown. Ladder stages 4–7 measure it.

**Were discovery announcements actually played?** In simulation and in the browser runs, yes. A V9 defect that could silence a device was found and fixed: the platform's audio output was created outside a tap when listening through Home → Receive. A browser can keep such an output paused, and `resume()` then never finishes. One such playback held the transmit queue forever, so every later reply, acknowledgement and announcement from that device was silently dropped. 9.2 creates the output inside the Start-listening tap, limits the wait to 1.5 s, abandons any playback that runs past its air time plus 4 s, and shows "This device could not play its last sound: …". Whether this happened on the user's phone is **not confirmed**.

**Were the devices using compatible frequencies?** Yes, by construction. APP frames go out on channel Main (18.5–20 kHz, band `near`). Home → Receive and Chats/Nearby listening both include that band. The physical frequency response is unknown; the ladder's test tones and spectrum check it.

**Was automatic decoder routing broken?** Not in any test. APP frames reach Chats/Nearby from both the Home receiver and the section's own microphone. Lab → Diagnostics now has a switch that runs Home → Receive with exactly the V8.2 configuration, for comparison on the phone.

**Was the shared scheduler responsible?** Possibly, through the stuck-playback case above (fixed, with a test). Priorities, listen-before-talk deferral (bounded) and retries behaved correctly in all simulations.

**Were stale cached builds involved?** Possibly, but not proven. The service worker, unchanged since V1, called `skipWaiting()` and deleted old caches on activation, so an already-open page could lose its decoder worker. Without a visible version, a user could not tell which build was running. Both are fixed: updates wait until the user presses "Reload to update", and the version is on every screen.

**Which changes introduced the regression?** No change to the modem, decoder DSP or capture since V8.2 (`git diff f4a8749 HEAD`): only the additive APP frame type, the ranging buffer and the forwarding of sync events in platform mode. V9 changes that can cause the reported symptoms: the platform output and transmit queue (stuck playback, V9.0) and the invisible version (V9.0's redesign). The service-worker behaviour is older but became more likely to bite with several deployments a day.

**Which V8.2 components were restored or reused?** All of them, unchanged: the V6 modem, the V7.1–V8.2 transfer layer, the receiver session, the capture worklet and the decoder worker. Nothing needed restoring.

**How does discovery now operate?** The steps:
1. **Announce:** a broadcast HELLO.
2. **Reply:** every device that hears it answers with a HELLO addressed to the announcer, after a random 0.3–1.8 s.
3. **Confirm:** the announcer sends each replier a directed confirmation.

Both ends then hold proof that the other hears them, and show **Connected**. A device heard but not proven is **Discovered**. A device that never answers a directed check is **One-way — return link unavailable**. A device silent for 10 min is **Unavailable**. Paired devices are additionally tagged **Trusted**. An acknowledged message also proves the return direction. "Check connection" sends up to 3 directed checks (answered after 250 ms). A V9.0 or V9.1 peer gets one announcement instead, plus a note to update it.

**How are simultaneous announcements handled?**
- Listen-before-talk defers a transmission while another one is being received, at most a bounded number of times.
- Replies are randomly delayed.
- If nobody answers, the announcer retries once after a random 0.3–1.2 s, then stops: no endless loop.
- Repeated announcements get one reply per 3 s; checks get at most one answer per 1 s.

In the half-duplex simulation, 10 of 10 seeds collided on the first attempt and 10 of 10 ended Connected on both sides.

**What version is displayed?** `v9.2 · <build>` at the top of every screen (a top bar on phones, the sidebar badge on wide screens). <build> is the git commit, for example `v9.2 · 81f7428`.

**How can users verify both devices run compatible builds?**
- Compare the badges.
- Settings → About this version gives version, build, date, protocol feature level, modems and offline-copy state, with "Check for a newer version" and "Copy build information".
- Every diagnostic report starts with the same block.

**Which dependent features were tested?** These were tested in protocol or waveform simulation only:
- messaging with acknowledgements;
- discovery and link states;
- collisions;
- asymmetric and lossy return links;
- older-version peers.

Earlier suites for rooms, games, ranging, capsules and sync still pass. In the browser with a fake microphone: Home file reception at two levels, a missing decoder worker, Nearby discovery, the test frame and the diagnostic ladder.

**Which tests passed?** All 614. New in V9.2:
- `v92discovery` (10): the link states, collisions, asymmetric links, 50 % return loss, rate limits, old peers, ACK proof, unavailability, and waveform mutual discovery;
- `v92pipeline` (11): the decoder liveness rules, the service-worker update rule, the deployed-build check, and the transmit watchdog.

Benchmark `bench:v82` passes with unchanged figures.

**Which tests failed?** None at the checkpoint.

**Which physical tests remain pending?** All of them: PHYSICAL_TESTING.md §0, steps 1–15.

## 2. What changed in V9.2

| Area | Change |
|---|---|
| Version | Central build information (`src/version.ts`); badge on every screen; Settings → About; build block in every report |
| Updates | Service worker waits for "Reload to update"; `version.json` is compared every 30 min and when the page becomes visible; stored data is never touched |
| Receiver truth | Decoder liveness (`src/audio/pipelineHealth.ts`): starting / running / behind / stalled / failed. "Ready to receive" and "Listening" require a running decoder |
| Transmit | Bounded `resume()`, transmit watchdog, failure shown in the listening control; output created inside the listening tap |
| Discovery | Announce / Reply / Confirm / Check, link states, one bounded retry, rate limits, `Cap.LinkCheck` |
| Diagnostics | Lab → Diagnostics: 9-stage ladder with "first stage without activity", live waveform and spectrum, test tones, known test frame (APP kind 10, PROBE), announce, copyable report without keys or message text, V8.2 receiver switch |
| Simulator | Half duplex; per-direction loss |
| Tooling | `tools/rx-e2e.mjs` (Chromium with the WAV as microphone), `tools/mobile-shots.mjs`, `npm run e2e:rx-wav`, `npm run e2e:rx` |

Not done: AudioSession handling on iPhone was not changed beyond creating the output inside the tap. No iPhone was available to test it.

## 3. How to launch and test

```
npm install
npm test                 # 614 tests
npm run build && npm run preview
npm run e2e:rx-wav && npm run e2e:rx   # browser receive checks (needs the Playwright Chromium)
```
Phones: `npm run dev:lan`, or a deployed build. Then follow PHYSICAL_TESTING.md §0.

## 4. Next steps

1. Run PHYSICAL_TESTING §0 on the same laptop and phone, with Lab → Diagnostics open on the receiving device. Copy the diagnostic report from both devices for any failure. The first stage without activity says where to look.
2. If files arrive only with the V8.2 receiver switch on, investigate V9 routing. If stage 4 shows no quiet-band energy, the hardware or volume path is at fault, not the code.
3. Push and deploy 9.2 only when the user asks.

---

# V9.1 handoff (previous release, kept for reference)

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
