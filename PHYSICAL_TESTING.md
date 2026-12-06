# Physical testing guide (V9.3)

Nothing in V9 has been tested on physical devices yet. This guide lists the tests that would turn simulation results into evidence, in priority order. The earlier V8.2 procedure (docs/V8.2.md, "Physical validation") still applies to file transfers.

## Setup (every session)

1. Build and serve: `npm run build`, then `npm run preview` (localhost), or `npm run dev:lan` (HTTPS on the local network, needed for phones). Load the app once on each device; after that the network can be turned off. All communication between devices is acoustic.
2. On each device, check the badge at the top of the screen reads **v9.2 · <build>**, the same build on both devices (Settings → About this version shows the details).
3. Record: device models, OS and browser versions, distance (tape measure), device volume, room (size, furnishings), background noise (silent / speech / music / machinery), and whether the devices face each other.
4. Phones: turn off Bluetooth audio and headphones. Keep both apps in the foreground.
5. For every failure, copy the reports: the receiver report and microphone report (Home → Receive), the sender report (Home → Send, after a transfer), and the platform event log (Lab → Diagnostics). Where possible, record the transmission with another recorder and decode it later with Home → Receive → Import WAV. Keep failed trials; don't discard them.

## V9.3 procedure (do this first)

Use the same laptop and phone as before. Record k of n for each step. If a step fails, turn on Developer Mode (Settings) on both devices, open Lab → Diagnostics, and press "Copy diagnostic report" on both. The report names the first stage without activity and contains no keys or message text.

1. **Same version:** both badges read `v9.3 · <same build>`. If a "newer version" bar appears, press Reload to update.
2. **Microphone:** on both devices press Start listening (Transfer → Receive, or Nearby). The status must say Listening, not "decoder not running".
3. **Laptop → phone control frame:** in Developer Mode, laptop: Lab → Diagnostics → Send test frame. Phone: the frame is listed as intact.
4. **Phone → laptop control frame:** the same in reverse. *This is the direction that failed before; if it fails, also try Play quiet test tones on the phone and watch the laptop's spectrum.*
5. **Mutual discovery:** Nearby → Find devices on the laptop, then on the phone. Each must list the other.
6. **Two-way connection:** both must show **Connected**. If one shows One-way, press Test connection on it and note the message. In Developer Mode, note "Sending to it with: …"; a 17.5–19 kHz level means the escalation was needed.
7. **Ten short messages each way:** send them quickly one after another. Count arrivals and "Delivered" ticks separately.
8. **Files both ways:** Transfer, 50 B and 1 KiB, 3 trials each direction. Note the time and the success card.
9. **Public channel:** Messages → Channels → create on the laptop. The phone sees it under Channels and joins.
10. **Channel messages:** 5 each way.
11. **Private conversation:** pair (Nearby → Pair a device), then 5 messages each way. Each must show the lock.
12. **Game:** Nearby → Play a game on a Connected device, and play a full game. Both boards must match at the end.
13. **Distance calibration:** Nearby → Distance. Put the devices at 1.00 m (tape), then press Calibrate. Note the correction or the error message.
14. **Distance check:** measure at 0.5 m, 1.5 m and 3 m (tape). Note the estimates against the tape.
15. **Broadcast (if a third device is available):** send one file; all receivers verify it. Then Nearby → Who received your last file?
16. **iPhone (if available):** repeat steps 2, 4 and 6. Note any "AudioSession" error text exactly.

The physical regression counts as fixed only when steps 3–7 pass on the real devices.

## 0. V9.2 connectivity procedure (do this first)

Same laptop and phone as in the failing report. Open Lab → Diagnostics on the **receiving** device for every step. If a step fails, press "Copy diagnostic report" on **both** devices, and note the first stage marked "no activity".

Before starting: both devices show the same `v9.2 · <build>` badge. If either shows a "newer version is available" bar, reload it first.

1. **Live microphone activity on both devices:** Start listening, then speak. Ladder stages 1–4 must show live values, and the waveform must move.
2. **Laptop → phone known quiet test frame:** laptop: "Send test frame". Phone: stage 5 increases and "Test frames received" lists it as intact. Also try "Play quiet test tones" and watch for peaks in the shaded band.
3. **Phone → laptop known quiet test frame:** the same, in the other direction.
4. **Laptop → phone direct file transfer:** Home → Send / Receive, 50 B, 5 trials. If it fails, turn on "V8.2 receiver (comparison)" and repeat.
5. **Phone → laptop direct file transfer:** the same.
6. **Laptop announcement detected by phone:** laptop: Nearby → Announce. Phone: the laptop appears in Devices heard.
7. **Phone announcement detected by laptop:** the same, in reverse.
8. **Verified two-way connection:** both devices list each other as **Connected**. Otherwise press "Check connection" and record the state shown (One-way, Discovered, …).
9. **Ten messages laptop → phone:** Chats, direct conversation.
10. **Ten messages phone → laptop.**
11. **Genuine delivery acknowledgements:** count "Confirmed" ticks against messages actually received.
12. **Public channel:** create a room and join it from the other device.
13. **Private conversation:** pair the devices, then exchange encrypted messages.
14. **Multiplayer game invitation:** Lab → Games.
15. **Distance calibration:** Lab → Distance at a taped 1 m.

Record k of n for each step. The physical regression counts as fixed only when steps 1–8 pass on the real devices.

## 1. Regression: direct file transfer (highest priority)

Goal: confirm that V9 kept V8.2 behaviour on real hardware.

- Send the 50-byte test file (Home → Send → "Use the 50-byte test file") 10 times laptop → phone and 10 times phone → laptop, with the defaults (Quiet on, Automatic).
- Record the success card times (reception time on the receiver, confirmed delivery on the sender) and an external stopwatch time from pressing Send to the success card.
- Expected from history (user reports for V8.x, not controlled): about 2 s for 50 B. Simulation for V9: 1.73 s waveform, verified at 1.82 s.
- Repeat with one multi-packet file (5–10 KiB) in Speed and in Reliability, 5 times each.

## 2. Messaging between two devices

- Both devices: Chats → Start listening. Device A: Nearby → Announce. Device B should list A under "Devices heard", and the reverse once B announces.
- A → B direct message: record send → "Confirmed" time. Simulation: about 1.9 s for a short message.
- Repeat 20 times at 0.5 m, 1 m, 2 m and 4 m. Count Confirmed / Not confirmed and check the text on B.
- Pair the devices (Nearby → Trusted devices). Repeat 10 times and confirm the lock icon and "Encrypted" label on both sides.
- Long message (1000+ characters, including non-Latin text and emoji): it must arrive exactly.
- With speech or music nearby: 10 messages.

## 3. Coexistence with file transfer

- While B listens in Chats, send a file from A (Home). B should still receive the file (Lab → Received files), and messaging should work afterwards.
- Known limitation to observe, not to fix during testing: a message sent from A *while* A plays a file transfer will collide with it.

## 4. Broadcast and receipts (3+ devices)

- One sender, two or more receivers listening (Chats or Home → Receive). Send a file from Home on the sender; then Nearby → Broadcast confirmations → "Ask receivers to confirm".
- Record which receivers report Verified / Incomplete / no answer, compared with what each receiver actually shows.
- Broadcast message ("Everyone nearby" in Chats): count receivers that got it, over 10 messages.

## 5. Distance measurement (experimental)

- Two devices, both listening, line of sight. Measure with a tape measure at 0.5, 1, 2 and 3 m. At each distance run Nearby → Measure distance 5 times. Record every result, including failures.
- Calibrate: at 1.00 m, set the offset (Lab → Distance) so the median reads 1.00 m, then re-measure the other distances without changing it.
- Report median error and spread per distance. The simulation's millimetre accuracy is **not** expected on hardware; the purpose is to measure the real error.

## 6. Games

- Tic-tac-toe and Connect Four between two devices: play 3 full games each. Record every move that showed "not confirmed" or needed Resend, and confirm both boards always matched.

## 7. Data capsules and speaker broadcasting

- Quiet capsule: create one from a 1 KiB file (Lab → Data capsules), play the WAV from a laptop's speakers 1 m from a phone listening in Home → Receive. Then play it from a second device's media player.
- Speaker-compatible capsule (audible): play through a Bluetooth speaker, a TV, and if available a PA system. Then upload the WAV to a messaging app, download it on another device and play it, to test lossy codecs.
- Encrypted capsule: confirm that a wrong password is refused and the right one opens the file.

## 8. Channels and hardware profiles

- Hardware band check: on the receiver press Start listening, then Reset test results; on the sender press Play test tones (Home → Send, quiet tools). Record which tones each device pair passes between 17.5 and 21 kHz. This determines whether FDM (V16) and channel C are worth integrating.
- V27: send 10 multi-packet transfers between one paired pair, then check that Automatic starts in Reliability after lossy runs and not after clean ones. Lab → Diagnostics shows activity; the learned values are in localStorage `aft9-link-profiles`.

## 9. Robustness and permissions

- Deny microphone permission: the app must say so and not claim to listen.
- Interrupt with a phone call or by switching apps during listening: the state must change to interrupted or stopped, not stay "Listening".
- Airplane mode after loading: everything above must still work.

## 10. V9.1 additions

- **Broadcast receipt rounds:** with 3+ receivers, ask for confirmations and note how many rounds were used and which devices answered in which round.
- **Long range:** Lab → Engineering, quiet profile "V9.1 Long range … (experimental)". Send 64 B at increasing distances (2, 4, 6, 8 m, and further if it still works) with Reliability and with Long range. Record the farthest distance with 5/5 successes for each.
- **Replay guard:** pair two devices, record an encrypted message as audio on a third device, reload the receiver, play the recording back. The message must not reappear (Lab → Diagnostics counts replays).
- **Clock estimate:** Lab → Distance → Estimate clock offset, 5 times at 1 m. Report offset spread and drift. There is no external reference; a consistent drift across runs is the useful signal.
- **Position:** place 3 anchor devices at measured positions (tape), enter them in Lab → Distance, measure distances, compare the estimate with the true position.
- **Device configuration:** propose a theme change from a paired device; it must not change until Apply.
- **Chess:** play one full game; try a promotion.
- **Private room:** host + 2 members + 1 non-member listening. The non-member must see nothing; remove a member and confirm it no longer receives new messages.
- **Native (optional):** build the Android project (docs/NATIVE.md) and repeat §1 inside the app.

## Reporting template

| Date | Test | Devices (A → B) | Distance | Room / noise | Trials | Success | Median time | Notes / diagnostics file |
|---|---|---|---|---|---:|---:|---:|---|

Report raw counts. With fewer than about 30 trials per condition, don't compute p95 or percentage reliability; report "k of n".
