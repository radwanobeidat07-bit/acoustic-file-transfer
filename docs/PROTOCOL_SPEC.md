# Acoustic platform protocol specification (V9.0)

Status: implemented and tested in simulation (see `tests/v9appframe.test.ts`, `tests/v18platform.test.ts`). Not yet validated on physical devices. This document specifies what the code in `src/platform/` and `src/modem/quiet6/` does; where the two disagree, the code is authoritative and this document is wrong.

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
- If a device has a key for the sender and its encryption setting is on, it **ignores plain direct messages, game moves and acknowledgements claiming to come from that sender**, so plain frames cannot downgrade an encrypted conversation. Unpaired devices exchange plain frames, and the UI marks them "Not encrypted".
- Delivery of an encrypted message is confirmed only by an authenticated ACK.
- Broadcast and room frames are plain. Rooms are labelled "not private" in the UI.

### 3.4 Modulation choice

An APP body of 40 bytes or less, and every frame marked robust (acknowledgements, presence, ranging), uses DBPSK rate 1/2. Larger bodies use DQPSK rate 1/2. Each frame is preceded by an 80 ms quiet pilot (the receiver's wake-up), as file bursts are.

## 4. Payload kinds

| Kind | Name | Payload |
|---:|---|---|
| 1 | TEXT | `fi u8 · fc u8 · [sentAt u32 · replyTo u32 when fi = 0] · chunk` (UTF-8) |
| 2 | ACK | `acked u32 · bitmap u8` (bit i = fragment i received) |
| 3 | HELLO | `op u8 · caps u16 · nameLen u8 · name · [deviceId 8]` |
| 4 | RECEIPT | `tid u16 · status u8 · deficit u16 · tag 8` |
| 5 | GAME | `game u8 · op u8 · gameId u32 · turn u16 · hash u32 · len u8 · data` |
| 6 | RANGE | `op u8 · session u32 · interval f64 · quality u16` |
| 7 | ROOM | `op u8 · room u16 · band u8 · nameLen u8 · name` |
| 8 | CONFIG | `schema u8 · len u16 · body` (UTF-8 JSON, ≤ 400 bytes; experimental) |
| 9 | READ | `n u8 · id u32 × n` (n ≤ 16) |

Unknown kinds are ignored. Malformed payloads are counted and dropped. Names have control characters stripped and are limited to 24 bytes (rooms to 32). All received text is rendered as text, never as HTML.

### 4.1 TEXT and ACK (V18)

- Messages are normalised to NFC and split into fragments of at most 160 bytes on code-point boundaries. At most 8 fragments are allowed (1280 bytes); `fc` is the fragment count.
- Every fragment of one message shares the message `id`.
- **Direct** (DST set): the receiver answers with an ACK whose bitmap marks the fragments it holds. It sends a partial ACK 1.6 s after the last fragment it heard if the set is incomplete, otherwise an ACK after 300 ms turnaround plus 0–200 ms jitter.
- The sender retransmits only the missing fragments, up to 2 retries. The ack timeout covers airtime and turnaround, and is longer for relayed frames.
- States: `queued → transmitting → sent → delivered`, or `unconfirmed` when retries run out (the message may still have arrived), or `failed` when it was not transmitted.
- **Broadcast or room** frames (DST absent): no ACK; the final state is `sent`.
- Duplicates (same src and id) are suppressed. The ACK is repeated, so a lost ACK still converges.
- READ (optional, off by default) carries the ids the user has seen.

### 4.2 HELLO: presence (V9)

`op` 0 = announce, 1 = reply. Caps bits: messaging 1, secure 2, games 4, ranging 8, relay 16, receipts 32. An announce is sent **only when the user presses Announce**. A discoverable device replies once, after a random delay of 0–2 s. There is no periodic beaconing. A peer list contains only devices actually heard, with last-heard time and SNR.

### 4.3 RECEIPT: broadcast confirmation (V9)

After a broadcast file transfer, the sender may send a request (`status` 0, `tag` = first 8 bytes of the file's SHA-256, `tid` = 16-bit V6 transfer id). Each device whose receipts setting is on and that heard that transfer answers once, in a random slot of 900 ms. `status` 1 means verified (SHA-256 matched); 2 means incomplete, with `deficit` = packets still needed. The sender lists only devices that answered. Silence is reported as "no answer", never as failure.

### 4.4 GAME (V22)

- `game` 1 = tic-tac-toe, 2 = Connect Four. Ops: Invite 1, Accept 2, Decline 3, Move 4, Resign 5, SyncRequest 6, State 7.
- `turn` = number of moves before this one. `hash` = FNV-1a over the game type and move list after the move.
- Moves are sent as direct reliable messages, so they are acknowledged and retried.
- Both devices check every move against the rules and the turn number. An illegal move, wrong turn or hash mismatch triggers SyncRequest, which is answered by State (the full move list), re-validated move by move.
- An encrypted game ignores plain frames.

### 4.5 RANGE: two-way acoustic ranging (V24)

1. The initiator arms a capture (4.5 s ahead, 0.2 s back) and sends a robust Request carrying a fresh `session`. The burst is followed by a 40 ms 18→20 kHz **up-chirp**.
2. The responder arms a capture on receipt (1.4 s ahead, 1.8 s back), plays a 40 ms 20→18 kHz **down-chirp** 450 ms later, then finds both chirps in its own recording.
3. The responder sends Report (`interval` = its own down-chirp time minus the up-chirp time, in seconds; `quality` = 10 × the weaker peak-to-median ratio) or Failed.
4. The initiator measures its own interval, the time from its up-chirp to the down-chirp.
5. d = c/2 · (Δ_initiator − Δ_responder) + selfOffset, with c = 343 m/s and a default selfOffset of 0.06 m (adjustable calibration).

Playback and capture latencies cancel because each device measures only within its own recording. Estimates outside 0–30 m, or with chirp quality below 8, are rejected. Repeats are combined by median, and the spread is reported. Chirps are detected by an FFT matched filter, analytic envelope, first-arrival pick and parabolic interpolation. The device's own chirp is found first, and the other is searched for only in a window that excludes it.

### 4.6 ROOM (V17)

Ops: Announce 1, Join 2, Leave 3. `band` = physical channel index. Rooms are announced only on user action. Membership is local: a device shows room messages for rooms it has joined.

### 4.7 Relay (V13, experimental, opt-in)

- A device with relay on forwards frames addressed to someone else, or broadcasts, that carry RELAY with ttl > 0.
- It waits a random 400–1300 ms hold-off and cancels if it hears the same (src, id) forwarded meanwhile.
- It decrements ttl, sets `via` to its own id, and forwards a given (src, id) again at most once per 4 s.
- Origin frames start with ttl 2.
- A relay cannot read SECURE payloads and cannot alter authenticated fields.

## 5. Scheduling

One transmit queue per device, ordered by priority: ACK 0 < game and range 1 < text and receipt 2 < room and hello 3 < relay 4. Before each frame the device checks whether the channel is busy: a V6 preamble was detected, or a frame was decoded, in the last 450 ms. It defers at most 8 times with random back-off, then transmits. Busy detection needs the microphone to be on. A device that is not listening cannot detect activity, and APP frames are not blocked while the same device plays a Home file transfer (see KNOWN_LIMITATIONS.md).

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
- Future kinds can be added freely. New flag bits require a new header version, which would be a new frame type.
