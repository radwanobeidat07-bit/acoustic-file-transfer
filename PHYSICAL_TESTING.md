# Physical testing guide (V9.4)

Nothing in V9 has been tested on physical devices yet. This guide lists the tests that would turn simulation results into evidence, in priority order. The earlier V8.2 procedure (docs/V8.2.md, "Physical validation") still applies to file transfers.

## Setup (every session)

1. Build and serve: `npm run build`, then `npm run preview` (localhost), or `npm run dev:lan` (HTTPS on the local network, needed for phones). Load the app once on each device; after that the network can be turned off. All communication between devices is acoustic.
2. On each device, check the badge at the top of the screen reads **v9.4 · <build>**, the same build on both devices (Settings → About this version shows the details).
3. Record: device models, OS and browser versions, distance (tape measure), device volume, room (size, furnishings), background noise (silent / speech / music / machinery), and whether the devices face each other.
4. Phones: turn off Bluetooth audio and headphones. Keep both apps in the foreground.
5. For every failure, copy the reports: the receiver report and microphone report (Home → Receive), the sender report (Home → Send, after a transfer), and the platform event log (Lab → Diagnostics). Where possible, record the transmission with another recorder and decode it later with Home → Receive → Import WAV. Keep failed trials; don't discard them.

## V9.4 procedure (do this first): eight observations

The report after 9.3 was: the phone lists the laptop as "One-way: return link unavailable"; the laptop lists no device. So laptop → phone works and phone → laptop does not. **Why is not known.** Three explanations fit the report, and none is established:

- **A.** The phone's high-frequency output changes while its own microphone is open (Android routes audio differently while a page captures).
- **B.** The laptop's microphone array, or a Windows or manufacturer audio effect, removes 17.5–20 kHz before the browser gets the samples.
- **C.** Something in software differs between the path that works (direct file transfer, laptop → phone) and the path that fails (scheduling, playback path, receiver configuration, discovery handling).

The procedure below takes about ten minutes and separates them. Everything is in **Nearby → Fix connection**, which needs no connection. Each step produces one of the eight observations; write down what the screen says, and press **Copy report** on both devices at the end (the report holds measurements and settings: no message text, no keys, no audio).

Before starting: both badges read `v9.4 · <same build>`. Devices about one metre apart, speaker towards microphone, quiet room, phone media volume where you normally keep it (note the value; do not raise it for this test). No Bluetooth audio or headphones on either device. Keep both screens on and both apps in front.

### Part 1: the laptop's own microphone (observation 1)

1. Laptop: Nearby → Fix connection → **1 · Microphone** → Start listening. Speak.
   - Expected: "Live: microphone samples arrive and the decoder is processing them", both sample counters rising, "Level now" rising when you speak.
   - Note **Input**, **Capture rate**, **Processing applied** and **Capture dropouts** (it should stay at 0, or say that the browser does not report it).
   - "Samples from microphone" stays at 0: Windows is not delivering this input to the browser (privacy setting, another application, wrong input).
   - "Microphone samples are not reaching the decoder.": a software defect in this app. Copy the report; nothing else in the procedure can work until this does.
   - Capture rate below 44 100 Hz: the quiet bands cannot be captured with this input. Follow "Samples arrive but nothing is decoded on this Windows computer" on the same screen.
2. Laptop (optional, 20 s, nothing audible): **4 · Self-test**, with the phone silent. It reports at which quiet frequencies the laptop captures its own tones. This is the only step that looks at the laptop alone. If it captures none, explanation B gains weight (though the laptop's own speaker could equally be the reason); the next part decides.

### Part 2: the phone transmits, the laptop measures (observations 2–6)

3. Laptop: **2 · Receive test** → Start receive test. From now on the laptop transmits nothing at all.
4. Phone: Nearby → Fix connection → **3 · Transmit test**. Every test frame and the test file are played twice, so a single lost frame does not change a conclusion. Tick **"Also play audible reference tones (3, 8, 12 kHz) and audible test frames"**: these are clearly audible and are what tells a frequency problem from everything else. Leave the 15–17 kHz option unticked for the first run. Press Start transmit test and wait for "Transmit test finished" (the screen states the duration, a little over a minute).
5. Phone: when it has finished, press **Find devices** once (Nearby). The laptop will not answer, on purpose; it records what happened to the announcement.
6. Laptop: **Stop and show the result**.

Read the result on the laptop from top to bottom:

| Observation | Where it appears | What it settles |
|---|---|---|
| **1. Ordinary microphone input** | "Microphone input is live and reaches the decoder (…)" | The capture chain up to the decoder works. |
| **2. The phone's audible test frame** | The row "Audible compatibility (2.25–3.75 kHz)" reaches "valid application frame", and the audible references in the "Tones sent with …" lines | If audible frames decode and quiet ones do not, the screen says "… audible test frame was received, but its quiet test frame was not": playback, capture, scheduling and decoding work; the high-frequency response of this pair fails (A or B). If neither decodes ("Neither the audible nor the quiet test frames were decoded"), frequency is not the cause (C, or capture and playback in general). |
| **3. Which quiet frequencies arrive** | "Tones sent with the phone's microphone released: quiet range captured at …, missed at …" and the same line for "microphone open" | The frequency response of the pair, twice. If the tones are present with the microphone released and weaker or missing with it open, the screen says "… weaker while its microphone is open": explanation A, measured. If they are missing both times while the audible references arrive: A is excluded, B (or the phone's speaker) remains. |
| **4. Which complete quiet frames decode** | The band table (furthest stage per band: no received energy / energy received, no preamble found / preamble found, header rejected / header decoded, payload not completed / payload received, CRC failed / complete valid frame / valid application frame) and "Test frames by condition" | Which combination of band, microphone state, wake-up length and player actually gets a frame through. "Quiet-band energy detected; modem synchronization failed." means the sound arrives and the modem does not lock: distortion or processing, not absence. |
| **5. A direct phone → laptop file** | "A real quiet file sent through the direct file sender was received and verified" or "The direct quiet test file … has not been received" | Whether the existing direct modem works in reverse, independently of discovery. |
| **6. Discovery frames** | "N discovery frame(s) were decoded and accepted; the device list was updated" or "Valid frame decoded but discovery message rejected. (…)" | Whether a valid frame reaches the discovery handler and is accepted. Accepted here, yet no device in the list in normal use, would be a protocol defect (C), with the rejection reason named. |

### Part 3: establish the return profile (observations 7 and 8)

7. If the result ends with **"Validated by decoding: …"**: make sure the phone is listening (Nearby shows Listening), then on the laptop press **Send the result to <phone>**.
   - "Both directions verified. <phone> confirmed with the new return profile.": the phone acknowledged *using the new profile*, so the reverse direction is proven by a decoded frame.
   - If the validated profile is a compatibility mode, the phone shows "… decodes this device only with …, which is not enabled here" with a button **Allow … and use it**. Nothing more perceptible is transmitted until you press it on the phone. Then send again from the laptop.
   - If the result ends with **"No return-link profile has been validated."**: repeat steps 3–6 once with the 15–17 kHz option ticked as well (not silent: many people and pets hear it). If that run validates a profile, continue with this step.
8. Close Fix connection on both. Laptop: **Find devices**. Then phone: **Find devices**. Each must list the other as **Connected**. Press Test connection on both. Note that when only a compatibility profile works, the laptop's first "Find devices" can say "no device answered" and the phone appears a few seconds later: the quiet profiles are always tried first.

### If it still fails: which observation is missing

| Result | What it means | What to send back |
|---|---|---|
| Step 1 fails | Laptop capture chain. Not an acoustic problem. | Laptop report |
| "Nothing of a transmit test was observed" | The laptop captured no tone, no energy and no preamble, even the audible ones | Both reports; check that the phone really played (its report lists every playback) and the phone's volume |
| Audible arrives, no quiet tone with either microphone state | A excluded. The quiet range is lost between the phone's speaker and the laptop's decoder (B, or the phone's speaker). One pair cannot tell which: run the laptop self-test (step 2), the phone self-test, and if possible step 3–6 with a different microphone on the laptop (Developer Mode → "Microphone used by this app") or a third device | Both reports and the self-test results |
| Quiet tones only with the phone's microphone released | A, measured. The validated profile releases the microphone; step 7 applies it | Both reports |
| Tones arrive, frames stop at "energy received, no preamble found" or "preamble found, header rejected" | Signal present but distorted: an audio effect, clipping (the result says so), or dropouts | Both reports; repeat at 1.5 m and with Windows audio enhancements off |
| Frames decode, direct file verified, discovery accepted, but step 8 fails | C: a protocol or scheduling defect that the measurements have now isolated | Both reports after step 8 (the event log shows every frame scheduled, played and decoded) |

After step 8 succeeds, retest what depends on the return link, a few trials each, and note k of n: a 50 B and a 1 KiB file each way (the success card on the sender shows whether the receiver's completion answer arrived), three quick messages each way, a public channel, a private conversation, one game, and distance calibration at 1.00 m. The steps are in the V9.3 procedure below.

**What this procedure is not.** The 687 automated tests and the browser checks exercise this software with simulated and recorded audio. They say nothing about what these two devices do. Only the observations above do.

## V9.3 procedure (after the V9.4 procedure has established both directions)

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

## 0. V9.2 connectivity procedure (superseded by the V9.4 procedure; kept for reference)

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
