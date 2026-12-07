# Acoustic platform protocol specification (V9.1, with the V9.2–V9.4 additions in §8)

Status: implemented and tested in simulation (see `tests/v9appframe.test.ts`, `tests/v18platform.test.ts` and the `tests/v91*.test.ts` files). Not yet validated on physical devices. This document specifies what the code in `src/platform/` and `src/modem/quiet6/` does; where the two disagree, the code is authoritative and this document is wrong.

All multi-byte integers are **big-endian**. "Short id" means a 32-bit device address (defined in §3.2).

## 1. Layers

| Layer | What | Where |
|---|---|---|
| Physical | V6 narrowband OFDM: 64-point FFT at 3 kHz complex baseband, 46.875 Hz carrier spacing, 5.33 ms cyclic prefix, 37.5 symbols/s, DBPSK or DQPSK, convolutional code rate 1/2 with 2/3 and 3/4 puncturing, preamble per burst. | `src/modem/quiet6/` |
| Channel | A physical band (§2). Files and APP frames share the band with listen-before-talk. | `src/platform/channels.ts` |
| Frame | V6 frame: `type u8 · body · CRC-32`. Types 1–6 are the V6/V7/V8 file-transfer frames, unchanged. **Type 7 = APP** (new in V9). | `src/modem/quiet6/frames.ts` |
| Application | APP header (§3) plus one payload kind (§4). | `src/platform/appFrame.ts`, `payloads.ts` |
| Session logic | Messaging, acknowledgements, presence, rooms, receipts, games, ranging, relay. | `src/platform/node.ts` |

A V8.2 or older receiver rejects type 7 as an unknown frame type. File reassembly ignores APP frames. The receiving engine emits them as a separate `app` event, so file transfers are not affected (tested with APP frames interleaved between file bursts).

## 2. Physical channels

| Index | Name | Band | Carriers | Raw DBPSK / DQPSK | Notes |
|---:|---|---|---:|---|---|
| 0 | Main | 18.48–19.98 kHz | 32 | 1200 / 2400 bit/s | File-transfer band. Overlaps A and B. |
| 1 | A | 17.48–18.98 kHz | 32 | 1200 / 2400 bit/s | More audible; better on weak tweeters. |
| 2 | B | 19.01–19.99 kHz | 21 | 788 / 1575 bit/s | Quieter. |
| 3 | C | 20.01–20.99 kHz | 21 | 788 / 1575 bit/s | Experimental. Needs 48 kHz and hardware that passes 20–21 kHz. |
| — | Speech (V21) | 2.25–3.75 kHz | 32 | 1200 / 2400 bit/s | Audible. Capsules and loudspeaker use only. Not used for live messaging. |

Channels A, B and C are mutually disjoint, and simultaneous decoding of A and B is tested. Main overlaps A and B, so two transmissions on Main and A collide. Raw rates are measured over the data-symbol interval only and exclude preamble, header, padding and gaps.

**Burst modes** (3-bit field in every V6 burst header, CRC-8 protected): 0 DBPSK r1/2, 1 DQPSK r1/2, 2 DQPSK r2/3, 3 DQPSK r3/4, and since V9.1 4 = DBPSK r1/2 with every coded bit sent 2×, 5 = the same 4×. Repeats are placed by the existing cyclic fill and interleaver on different carriers and symbols, and the receiver sums their soft values. The experimental long-range profile (`q6-range`, id 68) uses mode 5 for metadata and mode 4 for data; see docs/bench-v9/v12-range.md.

**Logical channels** (rooms) are 16-bit ids carried in the APP header. Each room is mapped to one physical channel when it is created. Several rooms can share a physical channel and take turns through listen-before-talk.

## 3. APP frame

### 3.1 Header

```
kind u8 · flags u8 · src u32 · [dst u32] · [chan u16] · id u32 · [ttl u8 · via u32] · payload
```

| Flag bit | Name | Meaning |
|---:|---|---|
| 0 | SECURE | Payload is `nonce(12) ‖ AES-256-GCM ciphertext ‖ tag(16)`. |
| 1 | DST | `dst` present. If absent, the frame is addressed to everyone in range (dst = 0). |
| 2 | CHAN | `chan` present. If absent, chan = 0 (direct / everyone). |
| 3 | RELAY | `ttl` and `via` present. These fields are mutable in transit and are therefore excluded from authentication. |
| 4–7 | reserved | Frames with any reserved bit set are **rejected**. Extension happens through new kinds, which older builds ignore. |

`id` is a random 32-bit message id per sender. The pair (src, id) identifies a message for acknowledgement and duplicate suppression.

Header size is 10 bytes for a plain broadcast and up to 20 bytes for an addressed, channelled, relayed frame. SECURE adds 28 bytes. The V6 frame adds 1 type byte and 4 CRC bytes. `MAX_APP_PAYLOAD` = 1500 bytes. Larger frames are rejected before allocation.

### 3.2 Short ids

A short id is the first 4 bytes of the V8 device id, where the device id is the first 8 bytes of SHA-256 over the device's P-256 public key. Without a stored identity, the device uses a random per-install value. Short ids **address** frames; they authenticate nothing. Displayed as `xxxx-xxxx` hex.

### 3.3 Security

- Key: `HKDF-SHA-256(IKM = pair controlKey, salt = "AFT9", info = "AFT9 app frame v1")` → AES-256-GCM key. The pair `controlKey` is the 32-byte per-pair key established by V8 pairing (SPAKE2 over a 6-digit code typed on one device; HKDF label "AFT8 pair control"; see SECURITY.md). APP frames derive their own key from it with a distinct salt and label, so APP keys and V8 file-control keys are separate.
- Nonce: 12 random bytes per frame.
- AAD: the header bytes exactly as transmitted, except that the relay fields (`ttl`, `via`) are removed and flag bit 3 is cleared. A relay can therefore forward a sealed frame without being able to read or modify it.
- A frame with SECURE set that fails authentication is dropped and counted (`authFailures`). Its content is never shown.
- If a device has a key for the sender and its encryption setting is on, it **ignores plain direct messages, game moves, configuration proposals, read receipts and acknowledgements claiming to come from that sender** (V9.1 extended the V9.0 rule from text to games, CONFIG and READ), so plain frames cannot downgrade an encrypted conversation. Unpaired devices exchange plain frames, and the UI marks them "Not encrypted".
- Delivery of an encrypted message is confirmed only by an authenticated ACK.
- Broadcast frames and ordinary room frames are plain; ordinary rooms are labelled "not private" in the UI.
- **Private rooms (V9.1, experimental):** room frames (DST absent, CHAN = room id) with SECURE set are sealed under the room key instead of a pair key, with the same HKDF derivation and AAD rule. The room key is 32 random bytes from Web Crypto, delivered by the host to each member in a ROOM Grant (§4.6) inside that member's pair-encrypted channel. Once a device holds a room's key it ignores plain TEXT on that room. A shared key authenticates membership only: members are not distinguished cryptographically.
- **Replay guard (V9.1):** a receiver remembers, per paired device, the first 8 bytes of the nonce of every frame that authenticated (a ring of 1024 per device, kept in local storage). A SECURE frame whose nonce was accepted in an earlier session is dropped before decryption (`replays`). Within one session a repeated nonce is an ordinary retransmission and follows the duplicate rules. Forged frames never enter the store.

### 3.4 Modulation choice

An APP body of 40 bytes or less, and every frame marked robust (acknowledgements, presence, ranging), uses DBPSK rate 1/2. Larger bodies use DQPSK rate 1/2. Each frame is preceded by an 80 ms quiet pilot (the receiver's wake-up), as file bursts are.

## 4. Payload kinds

| Kind | Name | Payload |
|---:|---|---|
| 1 | TEXT | `fi u8 · fc u8 · [sentAt u32 · replyTo u32 when fi = 0] · chunk` (UTF-8) |
| 2 | ACK | `acked u32 · bitmap u8` (bit i = fragment i received) |
| 3 | HELLO | `op u8 · caps u16 · nameLen u8 · name · [deviceId 8]` |
| 4 | RECEIPT | `tid u16 · status u8 · deficit u16 · tag 8 · [exclude u32 × k]` (exclude only in requests, V9.1, k ≤ 64) |
| 5 | GAME | `game u8 · op u8 · gameId u32 · turn u16 · hash u32 · len u8 · data` |
| 6 | RANGE | `op u8 · session u32 · interval f64 · quality u16 · [heardAt f64 when op = 5]` |
| 7 | ROOM | `op u8 · room u16 · band u8 · nameLen u8 · name · [epoch u8 · key 32 when op = 4]` |
| 8 | CONFIG | `schema u8 · len u16 · body` (UTF-8 JSON, ≤ 400 bytes; experimental) |
| 9 | READ | `n u8 · id u32 × n` (n ≤ 16) |
| 10 | PROBE | §8.2 (V9.2) |
| 11 | DIAG | §8.5 (V9.4) |
| 12 | LINK | §8.6 (V9.4) |

Unknown kinds are ignored. Malformed payloads are counted and dropped. Names have control characters stripped and are limited to 24 bytes (rooms to 32). All received text is rendered as text, never as HTML.

### 4.1 TEXT and ACK (V18)

- Messages are normalised to NFC and split into fragments of at most 160 bytes on code-point boundaries. At most 8 fragments are allowed (1280 bytes); `fc` is the fragment count.
- Every fragment of one message shares the message `id`.
- **Direct** (DST set): the receiver answers with an ACK whose bitmap marks the fragments it holds. It sends a partial ACK 1.6 s after the last fragment it heard if the set is incomplete, otherwise an ACK after 300 ms turnaround plus 0–200 ms jitter.
- The sender retransmits only the missing fragments, up to 2 retries. The ack timeout covers airtime and turnaround, and is longer for relayed frames.
- States: `queued → transmitting → sent → delivered`, or `unconfirmed` when retries run out (the message may still have arrived), or `failed` when it was not transmitted.
- **Broadcast or room** frames (DST absent): no ACK; the final state is `sent`.
- Duplicates (same src and id) are suppressed. The ACK is repeated, so a lost ACK still converges. V9.1: the same holds for every acknowledged kind (GAME, CONFIG, ROOM Grant): a repeated frame addressed to the receiver is acknowledged again with the protection of the original, and not processed twice.
- READ (optional, off by default) carries the ids the user has seen.

### 4.2 HELLO: presence (V9)

`op` 0 = announce, 1 = reply. Caps bits: messaging 1, secure 2, games 4, ranging 8, relay 16, receipts 32. An announce is sent **only when the user presses Announce**. A discoverable device replies once, after a random delay of 0–2 s. There is no periodic beaconing. A peer list contains only devices actually heard, with last-heard time and SNR.

### 4.3 RECEIPT: broadcast confirmation (V9)

After a broadcast file transfer, the sender may send a request (`status` 0, `tag` = first 8 bytes of the file's SHA-256, `tid` = 16-bit V6 transfer id). Each device whose receipts setting is on and that heard that transfer answers once, in a random slot of 900 ms. `status` 1 means verified (SHA-256 matched); 2 means incomplete, with `deficit` = packets still needed. The sender lists only devices that answered. Silence is reported as "no answer", never as failure.

V9.1 retry rounds: the sender may repeat the request up to 3 rounds in total. A later request lists, after the 13 fixed bytes, the short ids already heard (`exclude`, up to 64); those devices stay silent and only the others answer, in a window of max(3, ⌈slots/2⌉) slots. Rounds stop early when one brings no new answer, or after a first round with no answer at all. The first request is byte-identical to the V9.0 request; V9.0 receivers reject the longer requests and simply do not answer later rounds.

### 4.4 GAME (V22)

- `game` 1 = tic-tac-toe, 2 = Connect Four, 3 = chess (V9.1). Ops: Invite 1, Accept 2, Decline 3, Move 4, Resign 5, SyncRequest 6, State 7.
- Moves: 1 byte for tic-tac-toe (cell 0–8) and Connect Four (column 0–6). Chess moves are 2 bytes, big-endian: `from | to << 6 | promotion << 12`, squares a1 = 0 … h8 = 63 (rank × 8 + file), promotion 0 none, 1 queen, 2 rook, 3 bishop, 4 knight. Player 0 (the inviter) plays white. Chess rules: chess.js.
- `turn` = number of moves before this one. `hash` = FNV-1a over the game type, move count and moves after the move (chess mixes both bytes of each move).
- `data` is at most 255 bytes: a State frame carries at most 127 chess moves. A longer game cannot be resynchronised and the UI says so; data is never truncated.
- Moves are sent as direct reliable messages, so they are acknowledged and retried.
- Both devices check every move against the rules and the turn number. An illegal move, wrong turn or hash mismatch triggers SyncRequest, which is answered by State (the full move list), re-validated move by move.
- An encrypted game ignores plain frames.

### 4.5 RANGE: two-way acoustic ranging (V24)

1. The initiator arms a capture (4.5 s ahead, 0.2 s back) and sends a robust Request carrying a fresh `session`. The burst is followed by a 40 ms 18→20 kHz **up-chirp**.
2. The responder arms a capture on receipt (1.4 s ahead, 1.8 s back), plays a 40 ms 20→18 kHz **down-chirp** 450 ms later, then finds both chirps in its own recording.
3. The responder sends Report (`interval` = its own down-chirp time minus the up-chirp time, in seconds; `quality` = 10 × the weaker peak-to-median ratio) or Failed.
4. The initiator measures its own interval, the time from its up-chirp to the down-chirp.
5. d = c/2 · (Δ_initiator − Δ_responder) + selfOffset, with c = 343 m/s and a default selfOffset of 0.06 m (adjustable calibration).

**Clock estimation (V29, V9.1, experimental):** the initiator sends op 4 (ClockRequest) instead of Request; the responder answers op 5 (ClockReport) = Report plus `heardAt`, the time on its microphone sample clock (seconds since its capture started, by sample count) at which it heard the up-chirp. With t1, t4 = the initiator's own up-chirp and the responder's down-chirp on the initiator's sample clock, t2 = heardAt and t3 = t2 + interval: offset = ((t2 − t1) + (t3 − t4)) / 2, round trip = (t4 − t1) − (t3 − t2). Several exchanges give a drift (ppm) by least squares; exchanges whose round trip differs from the median by more than 0.5 ms are rejected. This synchronises microphone sample clocks only (see clockSync.ts and KNOWN_LIMITATIONS.md).

Playback and capture latencies cancel because each device measures only within its own recording. Estimates outside 0–30 m, or with chirp quality below 8, are rejected. Repeats are combined by median, and the spread is reported. Chirps are detected by an FFT matched filter, analytic envelope, first-arrival pick and parabolic interpolation. The device's own chirp is found first, and the other is searched for only in a window that excludes it.

### 4.6 ROOM (V17)

Ops: Announce 1, Join 2, Leave 3, Grant 4 (V9.1). `band` = physical channel index. Rooms are announced only on user action. Membership is local: a device shows room messages for rooms it has joined.

Grant (private rooms, experimental) is a direct, acknowledged, pair-encrypted frame from the room's host: room id, band, name, `epoch` and the 32-byte room key. A receiver accepts a Grant only when it is encrypted for it; for a room it already holds, only from the same host and with a different epoch. Removing a member makes the host draw a new key, increment the epoch and grant it to the remaining members. Private rooms are not announced, and announcements cannot change a private room's host or make it public. Room keys are kept in memory only.

### 4.7 Relay (V13, experimental, opt-in)

- A device with relay on forwards frames addressed to someone else, or broadcasts, that carry RELAY with ttl > 0.
- It waits a random 400–1300 ms hold-off and cancels if it hears the same (src, id) forwarded meanwhile.
- It decrements ttl, sets `via` to its own id, and forwards a given (src, id) again at most once per 4 s.
- Origin frames start with ttl 2.
- A relay cannot read SECURE payloads and cannot alter authenticated fields.

### 4.8 CONFIG: device configuration (V20, V9.1, experimental)

Schema 1 = preferences: a JSON object with only these keys: `name` (1–24 printable characters; control and format characters reject the proposal), `theme` (`"light"`, `"dark"`, `"system"`), `discoverable`, `receipts`, `readReceipts` (booleans). Any other key or an invalid value rejects the whole proposal. CONFIG is sent as a direct, acknowledged, pair-encrypted frame; plain proposals are dropped. A receiver never applies a proposal by itself: it queues at most 5 (one per sender, newest wins) for 10 minutes and applies one only when its user taps Apply. There is no field for code, files or URLs.

## 5. Scheduling

One transmit queue per device, ordered by priority: ACK 0 < game and range 1 < text and receipt 2 < room and hello 3 < relay 4. Before each frame the device checks whether the channel is busy: a V6 preamble was detected, or a frame was decoded, in the last 450 ms. It defers at most 8 times with random back-off, then transmits. Busy detection needs the microphone to be on. A device that is not listening cannot detect activity, and APP frames are not blocked while the same device plays a Home file transfer (see KNOWN_LIMITATIONS.md).

**V9.3 timing rules** (frame formats unchanged; a V9.2 device interoperates, without these improvements):

- **Response windows.** After the last frame of a directed, acknowledged message, the sender keeps the channel free for TURNAROUND (300 ms) + jitter (200 ms) + the acknowledgement's air time + a 400 ms guard. A multi-fragment message gets 1.3 s more, so a partial acknowledgement fits. After a Check, the window is the check turnaround (250 ms) + one HELLO air time + 400 ms. After an announcement, it is the reply spread (0.3–1.8 s) + one HELLO + 400 ms. Windows never exceed 4.5 s, and the awaited answer ends them early.
- **Retries.** At most 3 (V9.2: 2). Retry k waits the acknowledgement window plus a random 0…k × 1.5 s, so devices that collided do not retry in lockstep.
- **Transmit levels per peer.** Level 0 is the Main band in automatic mode, level 1 the Main band in robust mode, level 2 Channel A (17.5–19 kHz) in robust mode. Control frames (ACK, HELLO) use at least level 1.
  - Retry k of a message goes out at least at level k.
  - A device raises its level for a peer (one step, at most once per 3 s) on evidence that the peer did not hear it: the peer repeated a message this device acknowledged; no Confirm arrived for its Reply; or the peer checked again within 5 s of this device's answer.
  - The level at which a message was acknowledged becomes the starting level for that peer.
  - Levels are kept per session and are never audible bands.
- **Announcements.** The second announcement uses level 2. The announcement window is 6 s, which covers one repeated, more robust reply.

## 6. Data containers (carried as ordinary files)

| Magic | Container | Format |
|---|---|---|
| `AFTC` | Encrypted capsule (V23) | `magic 4 · version u8 (1) · iterations u32 · salt 16 · iv 12 · AES-256-GCM(inner) ‖ tag 16`. The first 9 bytes are the GCM additional data. `inner = nameLen u16 · name · mimeLen u8 · mime · bytes`. Key = PBKDF2-SHA-256(password, salt, iterations; default 600 000). |
| `AFTM` | Delta manifest (V19) | `magic 4 · version u8 (1) · blockSize u32 · baseSize u32 · baseSha256 32 · count u32 · count × (weak u32 · strong 8)`. weak = rolling checksum; strong = first 8 bytes of the block's SHA-256. |
| `AFTD` | Delta (V19) | `magic 4 · version u8 (1) · blockSize u32 · baseSha256 32 · targetSize u32 · targetSha256 32 · ops`, where each op is `1 · firstBlock u32 · run u16` (copy blocks) or `2 · len u32 · bytes` (literal). |

`applyDelta` refuses a delta whose base hash does not match the local file, and refuses any result whose SHA-256 differs from the target hash. See `src/platform/capsule.ts` and `src/platform/delta.ts` for exact field layouts.

## 7. Compatibility

- V9 → V8.2 receiver: file transfers are unchanged; APP frames are ignored as unknown types.
- V8.2 → V9 receiver: unchanged.
- Messaging, presence, games, ranging and receipts need V9 on both devices.
- V9.1 additions need V9.1 on both sides: chess, clock estimation (op 4/5), private rooms (Grant), CONFIG proposals, receipt retry rounds beyond the first, and the long-range burst modes 4 and 5 (DBPSK rate 1/2 with 2× / 4× repetition, signalled in the CRC-checked burst header; V8.2 and V9.0 receivers reject the unknown mode and never misdecode it).
- Future kinds can be added freely. New flag bits require a new header version, which would be a new frame type.

## 8. V9.2–V9.4 additions

Status: implemented; tested in protocol and waveform simulation (`tests/v92discovery.test.ts`, `tests/v93link.test.ts`, `tests/v94link.test.ts`, `tests/v94diag.test.ts`). **Not validated on physical devices.** All additions are ignored by older versions: unknown kinds are dropped, and unknown capability bits are not interpreted.

### 8.1 HELLO operations and capabilities (V9.2, V9.4)

`op` 2 = Confirm (answer to a Reply: "I heard your reply"), 3 = Check (directed connection test; answered with a Reply, which is answered with a Confirm). Capability bits: LinkCheck 64 (understands Confirm and Check, V9.2), LinkAdapt 128 (understands DIAG and LINK, V9.4).

A device shows a link as two-way only after a frame that proves the other device decoded one of its own frames (a Reply to its announcement or check, a Confirm, an acknowledgement, a LINK Report naming one of its offers).

### 8.2 PROBE (kind 10, V9.2)

`seq u16 · pattern 16` where the pattern is the ASCII text `AFT92-TESTFRAME!`. A receiver compares the pattern byte for byte and reports the frame as intact or altered. Never answered.

### 8.3 Physical channels 4–7 (V9.4)

| Index | Band | Tier | Use |
|---:|---|---|---|
| 4 | 16.5–18 kHz | high-frequency compatibility | APP frames, only through a validated profile and with the transmitting user's consent |
| 5 | 16–17.5 kHz | high-frequency compatibility | as 4 |
| 6 | 15.25–16.75 kHz | high-frequency compatibility | as 4 |
| 7 | 2.25–3.75 kHz (the V21 speech band) | audible compatibility | as 4; the receiver listens on it only when its user asked for that, or during a receive test |

Same modulation, carrier spacing and burst modes as channels 0–3; preamble chirp roots 9, 11, 13 (and 7 for the speech band). Channels 4–7 are never assigned to rooms and never chosen automatically. Tiers: channels 0–3 are "quiet"; a device transmits on another tier only if its user allowed that tier on that device.

### 8.4 Transmit profile byte (V9.4)

`channel` bits 0–2 · `robust` bit 3 · `microphone released while sending` bit 4 · `wake-up pilot` bits 5–6 (0 = 80 ms, 1 = 150 ms, 2 = 250 ms, 3 = 300 ms) · `direct file player` bit 7. It describes how the *sender* plays a frame. Bits 4–7 concern only the sender's hardware; a receiver needs only the channel.

The wake-up pilot is the low-level tone before every APP burst; 80 ms is the default and 300 ms the maximum.

### 8.5 DIAG (kind 11, V9.4): test frame

`version u8 (1) · run u16 · step u8 · index u8 · elapsedMs u32 · profile u8 · flags u8 · amplitude u8 · pattern 8`

- `step`: phase of the transmit test (microphone open, microphone released, self-test).
- `index`: copy number in bits 0–3, output sample-rate class in bits 4–7.
- `elapsedMs`: sender's time since the run started.
- `profile`: §8.4, how this frame was played.
- `flags`: MicOpen 1, DirectPlayer 2, FirstAfterMicStart 4, HfConsent 8, AudibleConsent 16 (the last two tell the receiver which tiers the run includes).
- `amplitude`: digital peak × 200.
- `pattern`: a fixed function of (run, step, index); the receiver recomputes it.

DIAG frames are broadcast, never acknowledged and never answered.

### 8.6 LINK (kind 12, V9.4): return-profile exchange

| op | Direction | Payload | Meaning |
|---:|---|---|---|
| 1 Offer | B → A | `seq u8 · k u8 · n u8 · remainingMs u16 · profile u8` | Try `k` of `n` of B's search, played with `profile`; `remainingMs` more of this train follows |
| 2 Report | A → B | `seq u8 · heardMask u16 · bestK u8 · snrDb i8 · rxMask u8` | Of train `seq`, A decoded the tries in `heardMask`; `bestK` was best. `rxMask`: bit i set = A listens on channel i |
| 3 Set | A → B | `profile u8 · snrDb i8 · rxMask u8` | A diagnostic on A decoded B's frames sent with `profile` |

Rules:

- **Train.** B sends one Offer per candidate, back to back, without carrier sense between them, at most 4.4 s in total. Candidates are ordered quiet tier first: main band automatic, main band robust, 17.5–19 kHz robust, the same with the microphone released (where the device can), then the high-frequency compatibility channels and the audible channel if B's user allowed them.
- **Silence.** A device that decodes an Offer transmits nothing for `remainingMs` + 300 ms, then sends one Report on its own working profile. A device that decoded no Offer sends nothing.
- **Result.** B applies `bestK`, stores it for A, and sends one HELLO Reply with it (name and capabilities). The Report itself is proof that A decodes B.
- **When B searches.** Its answers to A stayed unconfirmed; A announced again within 15 s; A repeated a connection check within 8 s; or the user pressed Test connection. At most one automatic search per device every 45 s.
- **Set.** Applied by B only if B's user has allowed the tier of `profile`; otherwise B records it as a suggestion, transmits nothing on that tier, and asks its user. When applied, B acknowledges *with the new profile*, so the acknowledgement proves the direction.
- **Receive-only mode.** A device running a receive test transmits no frame of any kind, including Reports and acknowledgements.

### 8.7 Response windows (V9.4)

Windows of §5 are computed with the longest answer the other device can send (24-byte name, device id, 300 ms wake-up pilot) plus 350 ms for its hardware turnaround, and remain capped at 4.5 s. A frame sent with the microphone released occupies its air time plus 0.7 s.

### 8.8 File-transfer control answers (V9.4)

A receiver's control answers (completion, repair requests) are V6 control bursts as before. A 9.4 receiver that holds a validated return profile sends them on that profile's band, with its wake-up pilot, and with the microphone released if the profile says so. A 9.4 sender listens for answers on the main quiet band and on the other listening bands. Without a validated profile nothing changes (main quiet band, 80 ms pilot), which is what a V8.2–V9.3 sender expects.
