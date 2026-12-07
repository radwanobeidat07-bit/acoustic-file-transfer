# V9.4 handoff

State: version **9.4.0** on `main`, on top of 9.3.0 (`79c62c0`). Pushed to `main` on 2026-12-07 at the user's request; Vercel builds the deployment from that push. Recovery tag: `pre-v9.4-checkpoint` (= `79c62c0`, pushed). Typecheck clean, production build OK, **687 of 687 automated tests pass** (45 files), browser checks pass. **Nothing in 9.4 has been tested between physical devices, and the cause of the reported failure is not established.**

The report that started this release: after 9.3 the Android phone lists the Windows laptop as "One-way: return link unavailable", and the laptop lists no device. Laptop → phone works; phone → laptop does not.

9.4 does two things. It measures where the reverse direction stops (Nearby → Fix connection), and it lets each direction of a link use its own way of transmitting, chosen by what the other device actually decoded. It does not add retries and does not raise any level.

## 1. Engineering report

**1. Source-code defects confirmed (and corrected).** Each is visible in the 9.3 source; none is known to be the cause of the reported failure.
- *Two receiver configurations.* Home → Receive passed the user's acquisition threshold and receiver stages to the decoder; the platform's own listener (Nearby, Messages, games) used the decoder defaults. Now one function builds both (`src/platform/rxConfig.ts`).
- *Response windows built from the wrong frame.* After an announcement or a connection check, a device kept the channel free for the air time of its **own** HELLO, with no allowance for the other device's output start-up. An answer from a device with a longer name is up to 0.4 s longer (about 0.1 s with the default names). Now: the longest answer the other device can send, plus 350 ms, still under the 4.5 s cap.
- *A failed connection check after an older success still showed "Connected".* The newest evidence now decides.
- *File-completion answers had one fixed path:* main quiet band, 80 ms wake-up, platform player, microphone open. If that is the path the other device cannot decode, a file arrives and its sender never learns it. They now use the validated return profile.
- *Advice without evidence:* "try moving closer, raising the volume".
- *Phone top bar* wider than a 320 px screen by 7 px.
- *Build identifier* of an uncommitted build equalled the commit under it (now ends in `-dirty`).
- *The capture gap counter (V7.1) was not shown anywhere a user would look.* It is now part of the receive-test result, next to the browser's own dropout count.

**2. Physical hypotheses that remain.** None is established.
- **A.** The phone's high-frequency output changes while its own microphone is open. Chrome on Android switches the system to communication mode while a page captures, which changes the output route and volume stream (sources at the end of this file). The laptop plays to the phone with the phone's microphone open and that works, so the phone's *capture* is fine; this is about what the phone's *speaker* emits in that state.
- **B.** The laptop's microphone array, or an audio effect in Windows or the manufacturer's audio application, removes 17.5–20 kHz before the browser gets samples. The development machine is an ASUS Vivobook with a Realtek microphone array; whether it is the laptop in the report was not confirmed, and its microphone was not tested.
- **C.** A software difference between the path that works and the path that fails, beyond the defects above.
- Whether a direct phone → laptop file transfer has ever worked on these devices is not known. It is step 5 of the physical procedure.

**3. Direct file path versus platform path** (from the source):

| | Direct file sender (Transfer) | Platform frames (discovery, messages, answers) |
|---|---|---|
| Audio output | a new output context per transfer, latency class "playback", the device's own rate, 150 ms start margin (`src/audio/player.ts`) | one long-lived context, latency class "interactive", forced to 48 kHz, 20 ms start margin (`src/audio/waveformPlayer.ts`) |
| Microphone while playing | opened as playback starts, to hear the receiver's answers (so it comes up during the first bursts) | already open and decoding |
| What is played | the bursts of a file plan, one after another | one burst after an 80 ms wake-up pilot |
| Receiver configuration | user's threshold and stages | decoder defaults (**corrected**: now the same) |
| Level | the same setting (default 0.35) | the same setting |

The transmit test plays the same test frame through both players, with the microphone open and released, and with four pilot lengths, so each difference is measured on its own.

**4. Diagnostic tools implemented** (Nearby → Fix connection; `src/diag/`, `src/platform/linkDiag.ts`, `src/components/nearby/FixConnection.tsx`): microphone facts and live counters; receive test (receive-only mode, per-band stages, conclusions); transmit test (tones, frames, direct file); self-test; microphone selection; output levels; event log; copyable report; sending a result to the other device.

**5. Frequencies and profiles tested automatically** (waveform simulation, real modulator and real receiver):
- Tones at 3, 8, 12, 15, 16, 17, 17.5, 18, 18.5, 19, 19.5, 20, 20.5 kHz (both tone sets), at 48, 44.1 and 32 kHz capture.
- Test frames on all eight bands (18.5–20, 17.5–19, 19–20, 20–21, 16.5–18, 16–17.5, 15.25–16.75, 2.25–3.75 kHz) with 80 and 300 ms pilots; 44.1 ↔ 48 kHz in both directions.
- Paths: low-pass at 16.5, 17 and 6 kHz; a speaker silent for its first 240 ms; damaged payloads; clipping; a dropped pass.
- Measured there: an 80 ms pilot survives a speaker that is silent for up to 120 ms, a 150 ms pilot up to 160 ms, 250 and 300 ms pilots up to 320 ms.

**6. Playback initialisation: not changed, because no defect was confirmed.** The platform player is created inside the user's tap and resumed (9.2). 9.4 adds: the output state, the reported output latency and the start delay of every frame in the event log; the message "Playback context interrupted." when a playback fails that way; and a second player configuration equal to the direct file player's, usable as part of a profile.

**7. Receiver configuration discrepancy: corrected** (item 1). Tested: a direct file at 44.1 kHz and an APP frame both decode through the shared configuration.

**8. Speaker wake-up: no change to any default.** Whether these devices need a longer pilot is unknown. The transmit test measures 80, 150, 250 and 300 ms; a longer pilot becomes part of that device's profile only when the other device decoded it and not the shorter one. File transmissions are not lengthened.

**9. Asymmetric profiles: supported.** Each device keeps its own transmit profile per peer (band, robust mode, microphone release, pilot, player), found by an offer train that needs no return link, stored across restarts. A's profile towards B and B's towards A are independent.

**10. Completion acknowledgements: yes, they reuse it.** File-completion answers and repair requests take band, pilot and microphone release from the validated profile; acknowledgements and receipts use the per-peer profile. Tested with real waveforms. A sender older than 9.4 only hears answers on the main quiet band.

**11. Automated results** (2026-12-07, this machine):
- `npx tsc --noEmit`: clean. `npm run build`: OK.
- `npx vitest run`: **687 passed, 0 failed, 45 files, 48 s.** The 628 tests of 9.3 pass unchanged; 59 are new (`tests/v94link.test.ts` 23, `tests/v94diag.test.ts` 36).
- `npm run e2e:rx` (built app, headless Chromium, recorded file as microphone): file verified, device discovered, test frame intact.
- `npm run e2e:fix` (new): receive test 16 checks, transmit test and self-test 8 checks; all pass. The recording models a phone that is heard only with its microphone released; that is a model chosen to exercise the conclusions, not a measurement.
- **A rare glitch in that check, not explained:** over 27 runs of the browser receive test, 6 runs lost one burst (a CRC failure at 39 dB SNR in a clean recording; about 7 bursts in 970). The browser's capture statistics and the app's gap counter show no loss; the app's capture worklet copies every block; and the same recording decodes offline with no failure at twelve block alignments (so the receiver's stages are not the cause). The break is inside the browser, before this app's code; whether it is specific to the file-backed fake microphone is not known. Consequences drawn: the direct test file is now played twice (as every test frame already was), both counters are in the report, and the check prints `WARN` for exactly one lost frame instead of failing or hiding it.
- Not run: the V8.2 timing benchmark (`npm run bench:v82`). The file-transfer modem and sender were not modified; the `v9baseline` timing guard in the suite passes.

**12. Physical tests that remain: all of them.** PHYSICAL_TESTING.md, "V9.4 procedure": eight observations, about ten minutes. Then the dependent functions (files with completion answers, messages, channels, private conversation, game, distance calibration).

**13. Build identifier.** The build is the short git hash of the release commit, shown in the header as `v9.4 · <hash>` and at the top of every report. Read it with `git log -1 --format=%h main`. A deployment built from that commit shows the same hash, and `/version.json` on the deployed site returns it. The code of 9.4.0 is commits `3786f9a` and `1b1ea9e`; the commit after them changes this document only.

## 2. What happens after the physical procedure

| Result on the laptop | Then |
|---|---|
| A profile is validated and "Both directions verified" appears | Mutual discovery should follow (step 8). If it does, retest the dependent functions. |
| Quiet tones arrive only with the phone's microphone released | Hypothesis A, measured. The validated profile releases the microphone; no code change expected. |
| Audible arrives, nothing quiet | A excluded. Find which side loses the range (self-tests, another microphone). If no quiet profile works, the user may allow a compatibility mode. |
| Energy but no synchronisation | Audio processing or distortion: Windows enhancements, clipping. The report shows the per-band stages. |
| Everything decodes in the test, discovery still fails | Software. The two event logs show every frame scheduled, played, decoded and rejected. |

## 3. How to resume

```
npm install
npm test                                  # 687 tests
npm run build && npm run preview          # http://127.0.0.1:4173 (the checks below expect port 4179: npx vite preview --port 4179 --host 127.0.0.1)
npm run e2e:rx-wav && npm run e2e:rx      # historical browser receive check
npm run e2e:fix                           # Fix connection in a real browser (fake microphone, muted output)
node tools/ui-shots.mjs http://127.0.0.1:4179/ test-results/ui/shot   # screenshots, including the Fix connection panel
```

Where things are:
- `src/platform/linkProfile.ts`: profiles, the candidate ladder, consent rules, the one-byte codec, persistence.
- `src/platform/node.ts`: `findReturnProfile`, `offerTrain`, `onLink`, `linkState`, `setSilent` (receive-only), the announce and check handlers.
- `src/platform/rxConfig.ts`: the shared receiver configuration.
- `src/diag/toneSweep.ts`, `transmitTest.ts`, `receiveTest.ts`, `linkLog.ts`: test signals, the test plan, the diagnosis rules (pure functions), the event log.
- `src/platform/linkDiag.ts`: drives the tests on a device. `src/components/nearby/FixConnection.tsx`: the screen.
- `tests/platformSim.ts`: `m.passes = (tx, to) => boolean` is a per-direction hardware model; `m.sent` lists every transmission. `tests/diagSim.ts`: low-pass, resampling, late speakers, a real receiver.

Things that cost time in this sprint:
- In protocol tests, never `await` a node transmission before running the virtual clock: start it, run the clock, then await.
- Vitest hides `console.log`. Write traces to a file.
- The level meter of a band also rises from frames on a neighbouring band (about 20 dB). Do not read band energy as evidence for that band alone.
- `npm run bench:v82` rewrites `docs/benchmark-v82-*.json`; restore them with `git checkout` afterwards.

Sources for hypothesis A (Chrome on Android and communication mode while capturing): https://chromium.googlesource.com/chromium/src/+/78d0de138346e6edfc8c33bdd22c45b3eec4f3d0 · https://groups.google.com/g/discuss-webrtc/c/oaEO8EcsO54 · https://devforum.zoom.us/t/google-chrome-android-wired-headset-volume-adjusting-issue/135395 · https://lists.w3.org/Archives/Public/public-webrtc-logs/2019Sep/0251.html

---

# (previous) V9.3 handoff

State: version **9.3.0**, on top of 9.2.0 (`efdf822`). Pushed and deployed (build `79c62c0`). Recovery tag: `pre-v9.3-checkpoint`. Typecheck clean, production build OK, **628 of 628 automated tests pass** (43 files). **Nothing in V9.0–V9.3 has been tested between physical devices.** Your feedback (phone hears laptop, laptop does not hear phone, 2 of 3 messages, calibration does nothing) was used as preliminary evidence only; no physical result below is invented.

## 1. Answers to the report questions

**How much of the overnight sprint was implemented?**
Most areas have real code and automated tests. VERSION_STATUS.md lists every roadmap version with its files. In short:
- **Implemented and simulation-validated:** messaging, discovery, channels, games, receipts, capsules, sync, SDK and CLI, protocol spec.
- **Experimental:** ranging, long range, relay, private channels, clock offset, positioning, device configuration.
- **Partial:** V9 broadcast, V10, V11, V16, V21, V27.
- **Study only:** V14, V28.
- **Not started:** V26.

**Which roadmap versions are genuinely complete?** None beyond V8.2 is physically validated. V10 is **not** complete: the PWA works offline, but the native projects were never built (no JDK, Android SDK or Xcode here). V11 is partial: 9.3 simplifies the interface, but there has been no usability test.

**What version runs now?** 9.3.0, shown as `v9.3 · <build>` at the top of every screen.

**How can the user verify both devices run compatible builds?**
- Compare the two badges.
- Settings → About this version shows version, build, protocol level and features, and can check for a newer build.
- Every diagnostic report starts with the build block.
- The 9.3 fixes need 9.3 on both devices.

**Why could the phone discover the laptop but not the reverse?**
**Not established for your devices.** One protocol defect that produces exactly this pattern is confirmed in simulation: see "messages" below. When the phone's answers are not heard, nothing in 9.2 adapted. Whether the phone's speaker, the laptop's microphone, or iOS audio routing also weakens phone → laptop is unverified. 9.3 adds two things:
- a per-direction escalation to a more robust quiet band (17.5–19 kHz, robust mode);
- Developer-Mode tools (test frame, test tones, spectrum, diagnostic ladder) that show which stage fails on the real devices.

**Did phone-side playback work? Did the laptop microphone detect the phone?** Unknown: no logs from your devices were available. PHYSICAL_TESTING.md steps 3–4 measure exactly this.

**Which confirmed defects were responsible?** Each of these is confirmed in code or simulation; its share in your physical result is unknown.
1. **Response collisions.** The sender played its next queued frame straight after a message, over the receiver's acknowledgement. Half-duplex simulation with a 400 ms carrier-sense delay, 3 quick messages, 20 seeds:
   - with a dead return link, 48/60 messages arrived;
   - with both directions working, 55/60 arrived and only 16/60 were confirmed.
   - Fixed by response windows: 60/60 arrive in both cases; 60/60 are confirmed when both directions work, and all 60 honestly show "unconfirmed" when the return link is dead.
2. **No adaptation of the return direction.** 9.2 kept sending at the same configuration however often its answers went unheard.
3. **Retries in lockstep.** Two devices that collided retried at the same moment.
4. **Distance "calibration" was only a number field.**
5. **A React hook called after an early return in Nearby.**

**Which possible causes remain unverified?**
- phone speaker response at 18.5–20 kHz;
- the laptop microphone's high-frequency roll-off or Windows audio enhancements;
- iOS routing of output to the earpiece while the microphone is active;
- the actual carrier-sense delay on real devices.

**Why did one of the three messages fail?** Most likely mechanism (reproduced in simulation, not confirmed physically): the phone's acknowledgement of one message overlapped the laptop's next message. The phone could not hear while it played, so that message was lost, and the laptop's retries met further acknowledgements. The 48/60 (80 %) figure for the dead-return-link case matches "2 of 3".

**How does message recovery work now?**
- After a direct message, the sender keeps the channel free for the acknowledgement (response window).
- Without an acknowledgement, it retries up to 3 times after a growing random back-off, each retry one transmit level more robust.
- A receiver that gets a message it already confirmed only confirms again: no duplicate appears.
- It also raises its own level for that sender, because its confirmation was evidently not heard.
- "Delivered" appears only after a real acknowledgement; otherwise the message shows "Delivery unconfirmed", with Send again.

**How is mutual discovery established?** Find devices sends a broadcast HELLO. Listening devices reply after a random 0.3–1.8 s, and the announcer confirms each reply it hears.
- Both ends then show Connected.
- A replier that gets no confirmation answers once more at the most robust level.
- An announcer that hears nobody announces once more at the most robust level.
- Both repeats are bounded: no loops.

**How does the app identify a one-way connection?** A device that hears a peer but has no proof the peer hears it (no reply, confirmation or acknowledgement addressed to it) shows Discovered. After Test connection fails 3 times (each more robust), it shows **One-way**, with a plain explanation; Developer Mode shows each direction separately. Connected requires proof in both directions; Expired means not heard for 10 minutes.

**How do games and channels reuse the shared protocol?** Both go through the same `PlatformNode` transmit queue, response windows, retries and transmit levels:
- game moves use the acknowledged `sendReliable`;
- channels are APP ROOM frames, and channel messages are TEXT frames with a channel id.

No feature has its own discovery or transport.

**Was calibration a placeholder or broken?** A placeholder: a number input labelled "speaker-to-microphone offset", plus instructions to adjust it by hand. The ranging behind it is real (two-way chirp time of flight). Measuring without a working return direction waited about 30 s and then said "no valid measurement".

**What does calibration do now?** With the devices at a distance you measured, Calibrate runs 4 chirp exchanges without any offset. It needs at least 2 valid exchanges agreeing within 10 cm, and a result within 0.5 m of your entry. It stores the difference as the offset. Measuring then:
- checks its prerequisites first (listening, ranging support, a verified two-way link);
- stops after 2 unanswered exchanges, giving the reason;
- can be cancelled.

**Remaining ranging limitations:**
- browser audio timing accuracy on real devices is unknown;
- one offset is stored per device (the last calibrated pair);
- there is no temperature compensation;
- it is still experimental.

**Which UI improvements were implemented?**
- **Navigation:** three sections (Transfer, Messages, Nearby) plus a Settings gear; Developer Mode, off by default, adds the Lab.
- **Transfer:** profiles, hashes, packet counts, volume, WAV export and diagnostics are hidden unless Developer Mode is on, and duplicate headings are removed.
- **Nearby:** the device list comes first, with state-appropriate actions and inline distance; pairing is collapsed.
- **Messages:** channels moved here.
- **Version badge:** a neutral badge on one line.
- **Other:** no emoji in controls.
- **Checked:** headless screenshots at 375 px and 1280 px, with no horizontal overflow.

**What does Developer Mode offer?** Lab → Diagnostics, Engineering, Developer, Channels, Distance (clock and anchors), Data capsules, File sync and Received files. The diagnostics include the diagnostic ladder, live waveform and spectrum, test tones, test frame, announce test, copyable report and the V8.2 receiver switch. In Transfer it adds profiles, hashes, packet tables and sender/receiver reports; in Nearby, per-direction link data and the transmit level.

**Was V8.2 file-transfer performance preserved?** Yes, in simulation. The V8.2 waveform benchmark (163 runs, real audio rendered and decoded) was run on 9.2.0 and on 9.3.0. All 161 completed transfers verify in both. 159 of 161 times agree within 0.03 s, and the median is identical (9.49 s). The two other runs are 1 KiB transfers over the fading channel. They also differ between two runs of the same 9.3 code (23.6 s vs 27.2 s), so that is run-to-run variation in the harness, not a change. The 50 B regression guard (`v9baseline`) passes. The file-transfer code is unchanged. Physical re-measurement on 9.3 is still needed.

**Which tests passed?** All 628. New in 9.3:
- `v93link` (8): consecutive messages each way over 20 seeds, 20 messages including Arabic, dead return link, simultaneous senders, escalation (protocol and waveform), bounded escalation;
- `v93ranging` (6): prerequisites, missing ranging support, calibration then measurement at 2.40 m (±5 cm in the chirp model), wrong reference rejected, early stop, cancel.

Updated: `v7ui` (new shell), `v18platform` (3 retries), `v92discovery` ("Expired").

Browser checks (Chromium, recorded audio as microphone): Transfer → Receive verified the file at two signal levels; Nearby heard the announcement; the diagnostic ladder showed the test frame intact.

**Which tests failed?** None at the checkpoint. During the work:
- the first escalation design stopped at a level identical to the starting one, and simultaneous senders retried in lockstep; both were fixed;
- the 20-seed simultaneous-sender test reaches 19/20 arrivals, not 20/20, so its threshold reflects that.

**Which tests require physical devices?** Everything in PHYSICAL_TESTING.md "V9.3 procedure" (16 steps), above all steps 3–7 (both directions, discovery, connection, messages).

**What remains unfinished?**
- physical validation;
- native builds (V10);
- usability testing (V11);
- persisting transmit levels per device;
- per-pair calibration;
- per-member signatures in private channels;
- V26.

## 2. How to resume

```
npm install
npm test                         # 628 tests
npm run build && npm run preview
npm run e2e:rx-wav && npm run e2e:rx   # browser receive checks
node tools/ui-shots.mjs http://127.0.0.1:4179/ test-results/ui/shot   # screenshots (?dev for Developer Mode)
```
Read VERSION_STATUS.md, this file, then KNOWN_LIMITATIONS.md. Protocol logic lives in `src/platform/node.ts` (tested with `tests/platformSim.ts`: `clock.run(t)` takes an absolute time; `halfDuplex`, `senseDelayMs`, `directedLoss` and `configLoss` model the medium).

---


# (previous) V9.2 handoff

State at the time: version **9.2.0** on top of 9.1.0 (`81f7428`). It was later pushed and deployed (build `efdf822`). A recoverable tag `pre-v9.2-checkpoint` marks 9.1.0. Typecheck is clean and the production build succeeds. **614 of 614 automated tests pass** (41 files). The V8.2 benchmark reproduces the committed baseline to within ±0.02 s.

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
