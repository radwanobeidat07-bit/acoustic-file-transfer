# Known limitations (V9.4)

## V9.4

- **The reported failure is not explained yet.** Phone → laptop discovery fails on the user's devices. 9.4 contains no fix that is known to apply to them. It contains the measurements that show where the direction stops, and the correction for each outcome. Until the V9.4 procedure in PHYSICAL_TESTING.md has been run, every explanation (the phone's output with its microphone open, the laptop's capture path, software) is a hypothesis.
- **Nothing in 9.4 was tested with real sound.** The unit tests use modelled channels; the browser checks use a recorded file as the microphone and a muted output. The development machine's own microphone and speaker were not used.
- **A pair of devices cannot tell which side loses a frequency.** If the phone's quiet tones do not arrive at the laptop, the phone's speaker and the laptop's capture path are both candidates. The self-test on each device, a different microphone, or a third device separates them. The app says so instead of blaming a device.
- **The self-test is a short-distance test.** A device hears its own speaker loudly and through its casing; clipping or the system's echo cancellation can make its own frames undecodable although its tones are captured. A third device playing a transmit test during a self-test would be counted as the device itself.
- **"Playback completed" is not proof of emission.** The browser reports that it scheduled the samples and that its output clock passed their end. Whether the speaker emitted them is visible only on another device (or in the self-test).
- **Rare corrupted bursts that no counter explains.** In the browser check (headless Chromium, a clean recording as the microphone) about 7 bursts in roughly 970 failed their CRC, in 6 of 27 runs. The browser's capture statistics and this app's gap counter both showed no loss, this app's capture code copies every block, and the same recording decodes offline without one failure at twelve different block alignments; so the break happens inside the browser, between the capture source and the audio graph. Whether real devices show the same is unknown. For this reason every test frame and the direct test file are sent twice, and a condition counts as reliable only when both copies decode. Fix connection shows "Capture dropouts" and reports stream gaps, which cover the two kinds of loss that can be counted.
- **Band meters overlap.** A frame on one band raises the level meter of neighbouring bands by about 20 dB. The diagnosis discounts energy on a band next to one that decoded frames, so "energy, no preamble" is reported for a band only when no neighbour explains it.
- **Microphone release costs reception time.** While a frame is sent with the microphone released, the device hears nothing for roughly 0.7 s longer than the frame. Distance measurement cannot use it (it must record its own signal) and reports that instead.
- **Microphone release is tried automatically only on Android.** That is where browsers are known to change the audio route while a page captures. On other systems it is a manual choice in Developer Mode, or applied when a receive test on the other device shows it is needed.
- **Compatibility modes are not quiet.** High-frequency compatibility (15.25–18 kHz) is audible to many people and to pets; Audible compatibility (2.25–3.75 kHz) is audible to everyone. Both need the user's permission on the transmitting device every time they are enabled, are experimental, and have never been used between physical devices. Short frames use them (answers, acknowledgements, messages, game moves); file data always keeps the quiet modem.
- **The search takes time when only a later candidate works.** Quiet candidates are always tried first. In simulation, with only a compatibility profile working, the first "Find devices" reports that no device answered after about 14 s, and the other device appears as connected after about 17–21 s.
- **The device-wide profile is one profile.** A device remembers one validated profile for transmissions to everyone, and one per known device. Two peers that need different profiles are handled per peer; announcements use the device-wide one.
- **An older version cannot take part.** Return-profile search, test frames and compatibility bands need 9.4 on both devices. With a 9.3 device the behaviour is that of 9.3.
- **Windows troubleshooting text is general.** It lists the usual places where speech processing is switched on (Windows audio enhancements, the manufacturer's audio application). It was not checked against the user's laptop model.
- **File answers on a compatibility band** are decoded only by a 9.4 sender, which listens on every control band while it sends.

## V9.3

- **Not verified on the laptop and phone:** the cause of the reported asymmetric discovery. The protocol defect that loses consecutive messages is confirmed and fixed in simulation. Whether the phone's speaker, the laptop's microphone, or iOS audio routing also weakens phone → laptop is not known: only the diagnostic ladder on the real devices can show it.
- **Escalation needs the frequencies to get through:** escalating to 17.5–19 kHz robust helps only if that band gets through better on the real hardware. It never raises the volume and never uses audible sound. If no quiet level works, the device shows One-way and explains it.
- **Simultaneous bursts:** two devices sending at the same instant still collide on the first attempt. Random back-off resolves this in most cases (simulation: 19/20 pairs arrive, 18/20 both confirmed), not always.
- **Transmit levels are per session:** they are relearned after a reload. *(9.4: a validated return profile is stored per device.)*
- **Distance calibration:** stores one offset for this device (the last pair calibrated), not one per device pair. It assumes the speaker and microphone positions do not change, and accuracy on real devices is unknown.
- **Interface:** Developer Mode shows everything; the consumer view hides it. No usability test with users has been done.

This list is deliberately blunt. "Simulation" means automated tests with modelled channels. No V9 or V9.1 feature has been tested on physical devices yet.

## V9.2 connectivity release

- **The phone's 0 / 0 symptom was not reproduced** on the development PC and is not confirmed fixed. 9.2 makes the failing stage visible (Lab → Diagnostics) instead of guessing.
- **iPhone audio session:** only the output-creation timing changed. Routing to the receiver speaker, the silent switch, and Safari's handling of a paused output were not tested.
- **Two-way verification** needs V9.2 on both devices. With a V9.0 or V9.1 device, the link can at best show "One-way" with an explanation.
- **The update check** needs network access to the deployed site. Offline, the app keeps running its installed build and says that the check failed.
- **The diagnostic waveform and spectrum** come from the receiver's analyser: they show what the browser delivers after any OS processing, not the raw transducer signal.
- **Half duplex is assumed:** a device cannot hear while it plays. Simultaneous transmissions are resolved by back-off, not avoided.

## Validation

- **No physical validation of any V9 or V9.1 feature.** Messaging, presence, rooms, receipts, games, ranging, capsules over loudspeakers, FDM channels and relay have run only in protocol simulation and per-frame waveform simulation. Hardware frequency response, automatic gain control, echo cancellation, OS audio routing and real rooms are not modelled.
- **Ranging accuracy on real devices is unknown.** The simulation is accurate to a few centimetres because it assumes ideal transducers and a known self-path. Real speakers and microphones add group delay and device-specific offsets. The calibration offset exists for that, but it has never been measured.
- The historical physical results (≈ 2 s for 50 B, quiet operation, reception during speech, V8.2 success at ≈ 10–13 s) were reported by the user for earlier versions. They were not re-measured in this session.

## Messaging and multi-device

- **Half duplex, shared medium.** Only one device should transmit at a time on a physical channel. Listen-before-talk needs the microphone to be on. A device that is not listening transmits blindly. APP frames are not blocked while the same device plays a Home file transfer, so a message and a file transfer from the same device can overlap. Don't chat while sending a file from the same device.
- **Throughput.** A short message takes about 0.5–0.8 s of air time; 1280 bytes (the maximum) takes several seconds. Long messages and large rooms do not scale.
- **Broadcast receipts** take up to 3 rounds (V9.1): in simulation, 8 receivers returned 8.0 receipts on average with no loss and 7.8 with 15 % loss, in about 20 s. Silence never counts as failure. A receiver with receipts turned off, or a V9.0 receiver in later rounds, stays silent.
- **Broadcast messages** have no acknowledgement. In simulation with 15 % frame loss, 8 receivers got 6.9 copies on average.
- **Unconfirmed ≠ not delivered.** A direct message can reach the recipient while its acknowledgement is lost.
- **Replay guard limits (V9.1):** encrypted frames are checked against the last 1024 accepted nonces per paired device, kept in local storage. A replay of a frame older than the last 1024 from that device, or a replay after the user cleared the site's storage, is not detected. Plain frames (broadcasts, ordinary rooms, unpaired devices) have no replay protection.
- **Ordinary rooms** are not private, have no access control, and anyone can announce a room with any name.
- **Private rooms (V9.1, experimental):** members share one key, so any member can read everything and can post under another member's name; only outsiders are excluded. The room key lives in memory only: after a reload the host must resend it (members who reloaded lose the room). Removing a member rotates the key, but the removed device keeps everything it already received. There is no forward secrecy within an epoch and no per-member acknowledgement of room messages. Grants are sent one by one, about 2 s each.
- **Presence names are self-declared.** Only paired devices (V8 pairing, key fingerprints) are authenticated.
- **Relay (V13)** is experimental and opt-in, with a TTL of 2 hops. Hidden-terminal collisions are only partly mitigated by hold-off and suppression. No routing tables, no multi-path, no physical test.

## Ranging (V24)

- Needs both devices to be listening, to support 18–20 kHz in both directions, and to play the response chirp within the capture window. Bluetooth speakers or headsets, and OS effects such as echo cancellation and noise suppression, can break it.
- No direction finding (V25): the app shows a distance only, never a position or bearing.
- **Clock estimation (V29, V9.1)** aligns **microphone sample clocks** (seconds since each device started capturing, by sample count), not wall clocks and not playback clocks. Its accuracy rests on the same chirp detection as ranging, so it is unknown on hardware (sub-millisecond in simulation). Drift needs several exchanges; a single exchange reports offset only. Restarting the microphone resets the clock it describes.
- **Position (V25, V9.1)** needs three or more anchors whose positions the user typed in, each with a measured distance. It is 2-D, assumes the anchors did not move, and inherits the unknown real ranging error. No direction finding: a single phone cannot tell where a sound came from.

## Data capsules (V23) and speaker broadcasting (V21)

- Quiet capsules need lossless audio (WAV) and playback equipment that reproduces 18.5–20 kHz. MP3, AAC, Opus, phone calls, video platforms and most PA systems remove that range.
- Speaker-compatible capsules are **clearly audible**. They survived a simulated 7 kHz low-pass, 44.1 kHz resampling, 8-bit quantisation and noise, but no real loudspeaker system or real lossy codec has been tested.
- Capsule playback is one-way: no repair, no confirmation. Heavy recovery coding (50 %) makes capsules slow, about 14 s for 600 B.
- There is no live speaker-band mode for messaging. The speech band is used only for capsules and the CLI.

## Delta sync (V19)

- Three manual steps across two devices (signature list → changes → rebuild). No automatic folder sync, no conflict handling, no multi-file manifests.
- Blocks are fixed-size with a weak rolling checksum and an 8-byte strong hash. Compressed or encrypted files change everywhere after an edit, so the delta will not be smaller.

## Games (V22)

- Turn-based two-player games only (tic-tac-toe, Connect Four, chess). Each move takes about 1–2 s including acknowledgement. No spectators, no real-time play, no clocks.
- Chess resynchronisation carries at most 127 moves (one 255-byte State frame). After a longer game a mismatch cannot be repaired; the app says so instead of truncating. Chess needs V9.1 on both devices; its rules module loads on first use (it is part of the offline build).

## Channels and throughput (V16, V17)

- Two-channel FDM (A + B at once) is an **experiment**. In simulation it raised goodput by about 1.6× at equal total power, but it lost one of three trials under fading (Main lost none). It is not wired into Home transfers. It needs hardware that passes 17.5–20 kHz, and channel A is more audible.
- Channel C (20–21 kHz) is experimental. Most phone speakers and microphones attenuate it strongly, and it needs a 48 kHz capture rate.
- The 24 kbit/s target from the roadmap is not reachable with the V6 PHY in a 1.5 kHz band. The highest raw rate here is 2400 bit/s per 32-carrier band.

## Long range (V12, V9.1)

- `q6-range` is experimental and manual (Lab → Engineering). In waveform simulation it decodes about 3 dB below the point where Reliability fails, at 2–3× the time; 600 B takes about 21 s. No physical range was measured: real long-range performance depends on speaker power, microphone sensitivity and the room.
- The limit is differential (DBPSK) detection. Pilot-aided coherent detection would gain more and is future work. Not automatically selected.

## Device configuration (V20, V9.1)

- Only five preferences can be proposed (name, theme, discoverability, broadcast receipts, read receipts). Proposals wait 10 minutes, at most 5 at a time. No transmission settings, no files, no code. Only paired devices; plain proposals are dropped.

## Full duplex and environments (V14, V28, V9.1)

- Full duplex is **not implemented**. The study (waveform simulation) shows adjacent-band reception fails once the device's own signal is ≥ 10 dB louder at its microphone than the remote one, unless the known waveform is subtracted; real phones add OS echo cancellation and gain control that may help or break this.
- The environment study is a set of models (seeded reverberation and synthetic noise), first pass only. It does not cover underwater, solid-borne or other media, which need different transducers and were not attempted.

## Learned link profiles (V27)

- The only learned decision is the existing one: whether Automatic starts in Reliability (and Speed's rate-1/2 fallback). Packet sizes, bands and amplitudes are not optimised.
- Unencrypted transfers are recorded under a single "any" profile, because a broadcast sender does not know its receivers. Profiles are per sending device.

## Not implemented in this sprint

- **V10 native apps:** Capacitor projects exist (`android/`, `ios/`), but **no native build was produced or run**: this machine has no JDK, Android SDK, Xcode or macOS. Native audio APIs, signing and store packaging are not done. No desktop wrapper (the PWA installs on desktop). The PWA remains the supported app.
- **V14 full duplex:** feasibility study only (above).
- **V26 machine learning:** not implemented beyond the V27 learned link profiles. No trained model, no dataset of real recordings.
- **V28 alternative media** (underwater, through solids): not attempted.
- **V30 (ecosystem items in the roadmap):** not implemented beyond the SDK and CLI.
- **Screenshots of live sessions** (an actual successful reception, messages between two devices, a game in progress): not captured. The headless browser has no second device or audio path, and fabricated screens are not allowed.

## Environment

- Browsers need HTTPS or localhost for the microphone, Web Crypto and IndexedDB. iOS Safari may suspend audio in the background. Keep both apps in the foreground.
- The main JavaScript bundle is about 647 kB minified (204 kB gzip). Lab is a separate 221 kB chunk and chess rules a separate 36 kB chunk.
