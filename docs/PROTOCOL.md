# Acoustic transfer protocol — version 1

This document specifies everything needed to build an interoperable sender or receiver.
All multi-byte integers are **big-endian**. "Byte" means octet.

## 1. Layers

```
file ──► packets ──► frames (header + payload + CRC-32) ──► RS FEC blocks ──► MFSK symbols ──► audio
```

| Layer | Code | Responsibility |
|---|---|---|
| Transfer | `src/transfer/` | packetisation, frame order, reassembly, SHA-256 verification |
| Frame | `src/protocol/frame.ts`, `metadata.ts` | header, META/DATA/END payloads, validation |
| FEC/codec | `src/protocol/frameCodec.ts`, `reedSolomon.ts` | Reed–Solomon blocks, CRC-32 |
| Modem | `src/modem/` | preamble, tone-hopping MFSK, synchronisation |

## 2. Modulation (link profiles)

Tone-hopping M-ary FSK. Each link profile defines a symbol rate (baud), bits per symbol
`b` (M = 2^b tones per set), **S = 3 disjoint tone sets**, and a detection window fraction.
Symbol `i` of a frame (counting from the first preamble symbol) is transmitted on
`toneSets[i mod S][value]`. Phase is continuous across symbols; a 1.5 ms raised-cosine
ramp is applied at the start and end of each frame. Symbol `i` occupies samples
`[round(i·L), round((i+1)·L))` with `L = sampleRate / baud`.

| ID | Name | Baud | b | Set 0 (Hz) | Set 1 (Hz) | Set 2 (Hz) | Window |
|---|---|---|---|---|---|---|---|
| 1 | Robust | 100 | 2 | 1000 1600 2200 2800 | 1200 1800 2400 3000 | 1400 2000 2600 3200 | 0.75 |
| 2 | Standard (default) | 200 | 2 | 1200 2100 3000 3900 | 1500 2400 3300 4200 | 1800 2700 3600 4500 | 0.80 |
| 3 | Fast | 200 | 3 | 1000 1750 … 6250 (step 750) | 1250 2000 … 6500 | 1500 2250 … 6750 | 0.80 |
| 255 | Custom | user-defined (sender and receiver must enter identical values) |||||

Bytes are packed into symbols **MSB first**; the final symbol is zero-padded.
Example (b = 2): byte `0b11011000` → symbols `3, 1, 2, 0`.

### Acquisition preamble

Every frame starts with a 32-symbol preamble (tone index within the active set):

- b = 2: `1 2 2 0 3 1 2 0 0 3 1 1 3 2 0 3 0 3 2 2 2 1 3 0 1 3 3 0 0 1 1 2`
- b = 3: `5 0 3 4 4 6 5 2 2 5 1 1 6 5 4 7 7 0 1 1 0 3 3 2 4 3 6 7 7 6 2 0`

The sequences were chosen by search so that a copy shifted by a multiple of S matches
at no more than 5 of 32 positions; shifts that are not multiples of S land on the wrong
tone sets and do not correlate at all. The frame's byte stream begins with the symbol
immediately after the preamble (symbol index 32, i.e. tone set `32 mod 3 = 2`).

There is no separate sync word: the preamble provides both detection and symbol timing,
and the RS-protected header (with CRC-16) rejects false locks.

## 3. Frame byte layout

```
+----------------------+--------------------------------------------------+
| header block         | body block(s)                                    |
| RS(14+8) = 22 bytes  | (payload || CRC-32) in chunks of ≤ 239 bytes,    |
|                      | each followed by 16 RS parity bytes              |
+----------------------+--------------------------------------------------+
```

### 3.1 Header (14 bytes before FEC)

| Offset | Type | Field |
|---|---|---|
| 0 | u8 | version = 1 |
| 1 | u8 | frame type: 1 = META, 2 = DATA, 3 = END |
| 2 | u32 | transfer id (random, non-zero; constant across repeat passes) |
| 6 | u32 | seq — DATA: packet index; META: repeat counter; END: 0 |
| 10 | u16 | payload length, 0..1024 |
| 12 | u16 | CRC-16/CCITT-FALSE over bytes 0..11 |

A receiver MUST reject a header whose CRC-16 fails, whose version ≠ 1, whose type is
unknown, or whose payload length exceeds 1024. Length is known as soon as the 22-byte
header block is decoded, so the demodulator never reads more than the advertised frame.

### 3.2 Body

`body = payload || CRC-32(header[0..13] || payload)` (CRC-32/IEEE, the zlib/Ethernet CRC).
The CRC covers the header too, so a body cannot be spliced onto a different header.

### 3.3 Reed–Solomon

GF(2^8), primitive polynomial `0x11D`, generator α = 2, first consecutive root α^0,
systematic (`message || parity`), shortened codes. Header block: 8 parity bytes (corrects
4 byte errors). Body: split into chunks of at most `255 − 16 = 239` bytes, each followed by
16 parity bytes (corrects 8 byte errors per chunk). CRCs are always checked *after*
correction; RS miscorrection is therefore caught.

A 128-byte DATA payload is 22 + 132 + 16 = **170 bytes on air** = 680 symbols + 32
preamble symbols = 3.56 s at 200 baud.

## 4. Payloads

### META (type 1)

| Type | Field | Validation by receiver |
|---|---|---|
| u8 | link profile id | warn if different from receiver's |
| u32 | file size (bytes) | ≤ receiver's configured limit |
| u32 | packet count | must equal ⌈file size / packet size⌉ |
| u16 | packet size | 16..1024 |
| 32 B | SHA-256 of the file | |
| u8 + n | filename, UTF-8 | n ≤ 200; strict UTF-8; path components, control and reserved characters stripped |
| u8 + n | MIME type, ASCII | n ≤ 100; must match `type/subtype` token grammar, else `application/octet-stream` |

No trailing bytes allowed.

### DATA (type 2)

Payload = file bytes `[seq·packetSize, min(fileSize, (seq+1)·packetSize))`. Every packet
except the last is exactly `packetSize` bytes. Packets received before META are buffered
(bounded by the size limit) and re-validated when META arrives.

### END (type 3)

`u32 packet count || 32-byte SHA-256`. Informational: tells the receiver a pass ended so
it can report missing packets.

## 5. Transmission sequence

```
[lead-in 400 ms: 300 ms quiet 500 Hz pilot (wakes power-saving amplifiers) + silence]
META(0)  DATA 0..7  META(1)  DATA 8..15  META(2) …  DATA n-1  END
```

Each frame is followed by a 30 ms gap. META is repeated every 8 DATA frames (configurable)
so a receiver that starts late or misses the first META still learns the metadata.
A repeat pass sends the identical sequence with the **same transfer id**; the receiver
keeps every valid packet from earlier passes. A selective pass sends META, the chosen
DATA frames, and END.

## 6. Receiver acceptance rules

A file is reported successful only if **all** hold:

1. META was received and validated.
2. Every packet index `0..packetCount−1` is present, each having passed RS decoding and CRC-32.
3. Each packet has the exact expected length.
4. The assembled length equals the advertised file size.
5. SHA-256 of the assembled bytes equals the SHA-256 in META.

If (5) fails, all packets of that transfer are discarded and the transfer returns to
"receiving" so a clean repeat can refill it. Duplicates are ignored (a conflicting
duplicate is counted as rejected; the first copy is kept). Up to 4 transfer ids are tracked
at once; the least recently active is evicted.

## 7. Test vectors

CRC-32("123456789") = `cbf43926`; CRC-16/CCITT-FALSE("123456789") = `29b1`.

DATA frame, transfer id `0x12345678`, seq 1, payload ASCII `hello`, FEC 8/16:

```
header      01 02 12345678 00000001 0005 3e38
hdr parity  e5efd746bff978ac
payload     68656c6c6f
crc-32      dc4ad0d7
body parity 7d434b752d0bd19e4db326dccf78e2cb
```

Full hex: `0102123456780000000100053e38e5efd746bff978ac68656c6c6fdc4ad0d77d434b752d0bd19e4db326dccf78e2cb`
(asserted by `tests/protocol.test.ts`).

## 8. Security properties

CRC and SHA-256 provide integrity against channel errors only. There is no
authentication or encryption: anyone in earshot can receive, and anyone with a speaker
can inject frames (a forged frame with a valid CRC is caught at the SHA-256 step only if
it changes data without also forging META). Received files are never executed or rendered;
they are offered for download as `application/octet-stream`.

## 9. Extensibility

- New modulations get new profile ids; the frame/codec layers are modulation-agnostic.
- New frame types (e.g. acoustic ACK/NACK for selective retransmission) can use type
  values ≥ 4; v1 receivers reject unknown types at the header.
- The transfer id allows several concurrent transfers / multiple receivers already.

---

# Version 2 additions (OFDM physical layer, compression)

V2 keeps the V1 **frame** layer unchanged (header, RS, CRC-32, META/DATA/END, transfer
ids, packet numbering). It adds a second physical layer (OFDM bursts) and one optional
frame type. A V2 receiver decodes V1 transmissions exactly as before; uncompressed V1-profile
transmissions from V2 senders are bit-identical to V1.

## 10. Profiles

| ID | Family | Physical layer | Modulation / coding | Raw | After inner code |
|---|---|---|---|---|---|
| 1, 2, 3 | Reliable | V1 MFSK (unchanged) | 4/8-FSK, RS | 200 / 400 / 600 bit/s | same |
| 16 | Balanced | OFDM | QPSK, K=7 conv. rate ½, RS | 14.70 kbit/s | 7.35 kbit/s |
| 17 | High Speed | OFDM | 16-QAM, K=7 conv. rate ½, RS | 29.40 kbit/s | 14.70 kbit/s |
| 254 | Custom OFDM | OFDM | any valid combination below | derived | derived |

OFDM profile parameters: FFT 1024 at 48 kHz (46.875 Hz bins), cyclic prefix 256 samples
(5.33 ms), band 1.5–12 kHz (bins 32–256), pilot on every 8th active bin and on the top
bin → 196 data + 29 pilot carriers, 37.5 OFDM symbols/s.

## 11. OFDM burst structure (48 kHz internal rate)

```
| bootstrap (fixed configuration, known to every receiver)          | payload (configuration from header)        |
| preamble | boot training | header × 12                             | training × 2 | data symbols …  | postfix |
  N=512, CP=256, bins 16–64 (1.5–6 kHz)                                N, CP, band, modulation from header
```

- **Preamble**: BPSK on even bootstrap bins only → its time signal repeats every 256
  samples (Schmidl–Cox). With CP = 256 the whole symbol is 3 identical halves.
- **Bootstrap training**: known unit-magnitude QPSK on all 49 bootstrap bins (channel
  estimate for the header; also the matched-filter template for fine timing).
- **Header**: 26 bytes (18 + 8 RS parity) → scrambled → K=7 rate-½ convolutional code →
  pseudo-random bit interleaver → BPSK on the 36 bootstrap data bins (pilots on bins
  16, 20, …, 64) → 12 symbols.
- **Payload training**: two identical symbols of known QPSK on every active payload bin
  (LS channel estimate; their difference gives per-carrier noise / SNR).
- **Data symbols**: pilots (deterministic ±1) on pilot bins; data bins carry the coded,
  interleaved, scrambled payload, Gray-mapped (see §13).
- **Postfix**: 64 samples cyclic continuation of the last symbol, raised-cosine tapered.

Spectra are Hermitian-symmetric (X[N−k] = X*[k], DC and Nyquist zero) so every symbol
is a real waveform. The whole burst is scaled by one gain (never per symbol) to a
peak-to-RMS of 3.2 (≈10 dB) and samples beyond the peak are clipped (≈0.3 % of samples).

## 12. Burst header (18 bytes before RS)

| Offset | Type | Field |
|---|---|---|
| 0 | u8 | magic/version `0xA2` |
| 1 | u8 | bits per carrier: 1, 2, 4 |
| 2 | u8 | log2(FFT size): 8–11 |
| 3 | u16 | cyclic prefix (samples), 16 … N/2 |
| 5 | u16 | lowest active bin |
| 7 | u16 | highest active bin (≤ 20 kHz, < N/2, ≥ lo + 8) |
| 9 | u8 | pilot spacing 2–32 |
| 10 | u8 | frame-codec header RS parity |
| 11 | u8 | frame-codec body RS parity |
| 12 | u8 | frame count 1–64 |
| 13 | u16 | slot size (bytes); frameCount × slotSize ≤ 64 KiB |
| 15 | u8 | flags: bit0 byte-interleaved, bits 1–2 code rate (0 none, 1 = ½, 2 = ⅔, 3 = ¾), others 0 |
| 16 | u16 | CRC-16/CCITT-FALSE over bytes 0–15 |

Followed by 8 RS parity bytes (same RS code as V1). Every field is range-checked before
any allocation; unknown flags or versions are rejected.

## 13. Payload encoding

```
frames (V1 frame-codec bytes, each zero-padded to slotSize)
  → concatenate slots → pseudo-random byte interleaver (permutation keyed by length)
  → [code rate > 0] K=7 (133,171) convolutional encoder, 6 tail bits, punctured
        ½: 11   ⅔: 11 10   ¾: 11 10 01  (802.11 patterns)
     → pseudo-random bit interleaver over the coded bits
  → pad to a whole number of OFDM symbols → XOR scrambler (mulberry32 stream, seed 0x0FDB5EED)
  → Gray mapping, MSB first: BPSK 0→+1; QPSK b0→sign I, b1→sign Q (0 = +), ×1/√2;
    16-QAM b0b1→I, b2b3→Q with 00→−3, 01→−1, 11→+1, 10→+3, ×1/√10
```

Slots let every frame inside a burst be decoded independently: a burst whose payload is
partly corrupted still yields its good frames. The scrambler is essential: without it a
run of identical bytes puts every carrier on the same point and the burst's PAPR rose
from ~12 dB to 23 dB in measurement.

## 14. Receiver algorithm (summary)

Schmidl–Cox correlation on a 1.3–6.3 kHz band-passed copy → plateau end → normalised
cross-correlation with the bootstrap training symbol (±160 samples) for sample-exact
timing → bootstrap LS channel → header symbols (|H|²-weighted pilots for common phase
and timing slope; decision-directed per-carrier reliability) → soft Viterbi → RS → header
validation → payload: 2-symbol LS channel estimate → per symbol: ZF equalisation, timing
slope + common phase + gain from pilots, FFT-window re-alignment when drift exceeds 2
samples, slow pilot-interpolated channel tracking → soft max-log LLRs weighted by an
adaptive per-carrier noise estimate → descramble/deinterleave → Viterbi → byte
deinterleave → per-slot V1 frame decoding.

## 15. META2 (frame type 4) and compression

Sent instead of META only when the payload is compressed:

| Type | Field |
|---|---|
| u8 | profile id |
| u32 | payload size (compressed bytes; packets cover this) |
| u32 | packet count = ⌈payload / packet size⌉ |
| u16 | packet size |
| u8 | compression: 1 = DEFLATE (raw, RFC 1951) |
| u32 | original size (≤ receiver limit) |
| 32 B | SHA-256 of the **original** file |
| u8 + n | filename (UTF-8) |
| u8 + n | MIME type |

The sender compresses only if the result is ≥ 3 % and ≥ 64 bytes smaller. The receiver
assembles the payload, decompresses with a hard output bound of `original size` (aborts
otherwise), checks the length, then verifies SHA-256 against the original file hash. V1
receivers reject type 4 at the header (unknown type) and therefore cannot receive
compressed transfers; uncompressed transfers on V1 profiles remain V1-compatible.

## 16. V2 test vectors

- Burst header round trip and malformed-field rejection: `tests/ofdm.test.ts`.
- Carrier plan for the Balanced profile: lo bin 32, hi bin 256, 196 data + 29 pilots,
  raw 14 700 bit/s (asserted).
- V1 frame test vector unchanged (§7).

---

# Version 3 additions (bidirectional sessions)

Full specification, state machines and rationale: [V3.md](V3.md). Summary of wire-level
changes — all additive; V1/V2 encodings are unchanged:

| Element | Identifier | Purpose |
|---|---|---|
| CONTROL frame | frame type **5** | session messages HELLO, HELLO_ACK, POLL, ACK, CANCEL, PROBE (V3.md §3) |
| V3 burst header | magic **0xA3**, 26 B + 8 RS, 16 boot header symbols | code rate up to 5/6, configuration epoch, 16-group bit-loading map |
| Modulations | bits per carrier **6, 8** | 64-QAM, 256-QAM (experimental), square Gray mapping |
| Code rate | **4** = 5/6 | 802.11n puncturing pattern `11 10 01 10 01` |
| Profile id | **18** in META/META2 | file packetised by a V3 session |

Receivers try the V2 header length first, then V3; V1/V2 receivers reject CONTROL frames
and 0xA3 headers as unknown, safely.

# Version 4 additions (link layer: discovery, connections, sessions)

Full specification: [V4.md](V4.md) §5–§13. Wire-level summary (additive; V1–V3 encodings
unchanged):

| Element | Identifier | Purpose |
|---|---|---|
| Link message | CONTROL frame (type 5), payload version byte **4** | discovery, connection, session, offer messages |
| Prefix | `u8 version=4, u8 type, u32 from` | `from` = sender's temporary device id |
| Frame `transferId` | discovery request id or session id | `seq` = per-device message counter |
| Types | 1–3, 5 discovery · 10–15 connection · 20–21 session check · 30–32 offers | table in V4.md §5 |

V3 builds reject version-4 control payloads as unknown. V4 sends each file as a normal V3
session (version-3 control messages, V3 bursts), and only transfer ids accepted in an
OFFER_REPLY are reassembled.

# Version 5 additions (quiet transmission)

There are no new frame types. V5 sends V1 frames (META/META2, DATA, END; RS + CRC-32) over
**quiet MFSK profiles**: link profile ids **40–43** for the built-in presets and **253** for a
custom configuration, carried in META like any profile id. The physical layer is the V1
tone-hopping MFSK with tones in 17.5–21 kHz, with an optional *glide* (raised-cosine
frequency transition in the ignored first part of each symbol) and long frame fades. The
lead-in pilot is inside the quiet band. Details: [V5.md](V5.md) §4–§6. Audible receivers do
not listen for quiet profiles, and quiet receivers listen only for quiet profiles.

# Version 6 additions (V6 quiet modem)

V6 bursts are separate from the V1 frame format:

- **Burst:** preamble (16 + 4 × 64 baseband samples at 3 kHz; chirp root per band) ·
  header · body.
- **Header:** 24 bits, rate-1/2 coded and repeated twice: mode (3 bits) · body length
  (11 bits, 1–2047) · reserved (2 bits, 0) · CRC-8 (poly 0x07).
- **Body:** one link-layer frame, scrambled, convolutionally coded (K=7) and interleaved.

Frames are `[type<<4 | version 1] … [CRC-32]`:

- **FILE (1):** tid u16 · flags (bit 0 = DEFLATE) · original size varint ·
  [payload size varint] · SHA-256 (32 bytes) · name length u8 + UTF-8 · MIME (index into
  `COMMON_MIME`, or 0 + length + ASCII) · payload. A whole small file in one burst.
- **META (2):** the same metadata fields plus packet size u16, without the payload.
- **DATA (3):** tid u16 · seq varint · payload.

The receiver maps V6 frames onto V1 frames, with transfer id `0x5160_0000 | tid`, and reuses
the V1 receiver, including mandatory SHA-256 verification. Details: [V6.md](V6.md) §3.

# Version 7 additions (quiet control channel, quiet sessions)

V7 adds no frame to direct transfers: a direct quiet transfer is the unchanged V6 burst
sequence (FILE, or META · DATA… · META), bit-identical to V6 6.0.0 for the same input
(`tests/fixtures/v6-golden-waveforms.json`).

**V6 frame type 4 — CONTROL** (connected workflow only). One burst per message, 18.5–20 kHz,
DBPSK rate ½, preceded by an 80 ms in-band wake-up pilot and followed by 25 ms of silence:

```
[0x41] transferId u32 · seq u32 · payload (2–512 bytes) · CRC-32
```

The payload is an ordinary CONTROL payload — in practice a V4 link message (first byte 4).
V6 receivers reject type 4 as an unknown frame type; V7 receivers route it exactly like a
CONTROL frame from the audible control band (origin `q6`).

**Link messages 40/41** (V4 link version 4, after the 6-byte common prefix):

| Type | Name | Fields |
|---|---|---|
| 40 | QUIET_POLL | to u32 · sessionId u32 · transferId u32 · round u8 (1–255) |
| 41 | QUIET_ACK | to u32 · sessionId u32 · transferId u32 · round u8 · status u8 · n u8 (≤ 12) · n × (start u16, count u16) |

QUIET_ACK status: 0 verified (SHA-256 matched) · 1 missing (ranges listed) · 2 no metadata ·
3 verification failed · 4 not accepted. Round 0 is reserved for the receiver's unsolicited
"verified" confirmation sent right after verification; the sender accepts round 0 only with
status 0. Everything is validated on decode (bounded range count, non-empty ranges, known
status, no trailing bytes).

Quiet session exchange per file (after OFFER / OFFER_REPLY as in V4):

```
sender    V6 data bursts (unchanged V6 frames, transfer id 0x5160xxxx)
receiver                       … SHA-256 verified → QUIET_ACK(round 0, verified)
sender    (no ACK within the confirm window) QUIET_POLL(r) → QUIET_ACK(r, missing ranges)
sender    missing packets only → QUIET_POLL(r+1) …   (≤ 8 rounds, ≤ 3 POLLs per round)
```

# Version 7.1 additions (packet-level recovery, repair on request)

A V7.1 direct quiet transfer of **one burst** (FILE) is unchanged: bit-identical to V6/V7.
Reliability sends the same FILE burst twice. A transfer of **several packets** keeps the V6 META
and DATA frames unchanged and adds two frame types and two CONTROL payloads.

## Erasure code

Systematic Cauchy Reed–Solomon over GF(2⁸) (polynomial 0x11D). The source packets of a
transfer (the DATA payloads, the last one zero-padded to `packetSize`) are split into `G`
interleaved groups: packet `p` belongs to group `p mod G`, and group `g` holds packets
`g, g+G, g+2G, …` (`K_g = ⌈(n − g) / G⌉` packets). Repair packet `r` of group `g` is

```
R[g][r] = Σ_j  C[r][j] · S[g][j]        C[r][j] = 1 / ((128 + r) ⊕ j)   in GF(2⁸)
```

where `j` is the packet's index inside the group (0 ≤ j < K_g ≤ 128) and 0 ≤ r < 128. Every square
submatrix of a Cauchy matrix is invertible, so **any K_g of the K_g + R_g packets of a group
rebuild the group** (MDS). The receiver solves by Gauss–Jordan elimination. The layout is
`G = ⌈n / groupMax⌉` (groupMax = 32 by default, so K_g ≤ 32), valid if `G ≤ n`, `G ≤ 255` and every
`K_g ≤ 128`. Interleaving spreads consecutive losses (a fade, an impulse burst) over several groups.
A rebuilt last packet must have zero padding; otherwise the rebuild is rejected. As always,
nothing is accepted before the whole file matches its SHA-256.

## Frames

```
REPAIR  (type 5)  [0x51] tid u16 · n varint · G u8 · g u8 · r u8 · payload (packetSize bytes) · CRC-32
TRAILER (type 6)  [0x61] tid u16 · flags u8 · pass u8 · listen u8 (×100 ms) · G u8 · CRC-32
```

- REPAIR is self-describing: `n` (source packets) and `G` let the receiver place it before META
  has arrived. Repairs received before META are buffered with a memory bound. When META
  arrives they are checked against it (`n` = META packet count, length = packetSize) and
  dropped on any conflict. REPAIR bursts use the data mode of the profile.
- TRAILER ends a pass (metadata mode). flags bit 0 = *the sender now listens* for a repair
  request for `listen` × 100 ms. Other flag bits are reserved and must be 0. `G` repeats the
  layout (0 = none). A TRAILER without bit 0 asks for nothing.
- V6 and V7 receivers reject types 5 and 6 as unknown frame types, and still decode the
  unchanged META and DATA bursts of a V7.1 transmission. This is by construction; it was not
  run against the 7.0.0 build.

## Pass structure

```
pass 1        META · DATA 0…n−1 · REPAIR (round-robin over groups; META every 16) · META · [TRAILER(1)]
repair pass   [META if asked] · REPAIR (new rows only, round-robin) · META · TRAILER(k)
poll          TRAILER(k) again
```

Each group gets `max(min, ⌈K_g · ratio⌉)` repair packets in pass 1 (at most 128). The ratio and
minimum come from the preference (see docs/V7.1.md). Repair passes never repeat a repair row,
so every new row is useful to a receiver missing any packets of that group.

## Repair messages (CONTROL payloads, version byte 0x71)

Carried in V7 quiet CONTROL frames (type 4, DBPSK r½, 80 ms pilot) whose transferId is the
transfer's `0x5160xxxx` id:

```
NEED   [0x71][0x01] pass u8 · flags u8 (bit0 = no META yet) · count u8 (≤ 64) · count × (g u8, need u8)
DONE   [0x71][0x02] pass u8
```

`need` is how many more packets group `g` needs. The receiver has already used every packet
it holds, so this is exactly the shortfall. Groups needing nothing are omitted; at most 64
groups per NEED (G > 64 only for transfers of more than 2048 packets, whose remaining groups
are requested in the next round). A receiver holding enough packets but unverified asks for 1
per group. Decoding is strict: unknown flag bits, a count over 64, or a wrong length → rejected.
The version byte 0x71 cannot be confused with V3 CONTROL (3) or V4 link (4) payloads.

## Exchange

```
sender    pass 1 … TRAILER(1, listening 4 s)
receiver            (250 ms turnaround, after any pending SHA-256 check)
                    DONE(1) ×2 back to back      — file verified
                    NEED(1, per-group shortfall) — otherwise
sender    DONE → "delivered" (receiver-confirmed)
          NEED → repair pass 2 with Σ (need_g + max(1, ⌈need_g/4⌉)) NEW repair rows … TRAILER(2)
          silence for the listen window → TRAILER(k) again (poll), ≤ 2 polls per pass
```

Bounds: at most 4 repair passes, 2 polls per pass, 128 repair rows per group. The sender
reports **delivered** only on DONE. When it hears nothing it reports **not confirmed**, never
delivered; the receiver may still have verified the file from the proactive repair packets.
An answer whose `pass` differs from the current pass is ignored, so stale or duplicate answers
cannot trigger a pass. The receiver transmits only in answer to a TRAILER with bit 0 set, and
only if the user has not turned answering off. A plain V6/V7 transmission never gets a reply.
DONE is sent twice because the sender is silent after it, so the copy cannot collide. NEED is
sent once: the sender starts its repair pass as soon as it hears it.

# Version 7.2 additions (adaptive repair, robust answers)

No new frame type and no new message format. A V7.2 transfer is made of the same FILE, META,
DATA, REPAIR, TRAILER and CONTROL bursts as V7.1. One-burst files are unchanged (bit-identical
to V6 with Speed and Automatic). What changes is *which modulation* some bursts use, how many
times an answer is sent, and the sender's timing. Every V6 burst header already carries its
mode id, so a receiver needs no announcement to decode a burst in a different mode.

## Repair modulation ladder

Repair bursts may use any V6 mode in the same band, at the same amplitude:

```
q6-fast (Speed)       DQPSK r¾  →  DQPSK r½  →  DBPSK r½
q6-auto (Automatic)   DQPSK r½  →  DBPSK r½
q6-robust (Reliab.)   DBPSK r½
```

For each NEED the sender estimates the loss of the pass it answers:

- first pass: `lost = first-pass repairs + Σ need`, `sent = n + first-pass repairs`;
- repair round: `lost = sent − (previous Σ need − Σ need)` (packets of the round that did not
  reduce the need);
- smoothed `p = (lost + ½) / (sent + 1)`.

The ladder level moves up one step if `p > 0.15` and stays the same otherwise (never two
steps at once: where DQPSK r¾ loses most bursts, DQPSK r½ usually still works at half the air
time of DBPSK r½). A round with no progress at all (Σ need not reduced) moves at least one step. The
level never goes down within a transfer. Count per group: `min(need, K) + max(1, ⌈min(need, K) · p̂ / (1 − p̂)⌉)`,
where `p̂` is the loss expected at the chosen level (`p`, divided by 3 per step up; kept within
0.1–0.5). The new rows always continue from the last row index used (`from[g]`), so data that
was valid is never retransmitted, and every row is a new equation of the same transfer id.

In a repair pass with an explicit mode, META and TRAILER use the more robust of that mode and
the profile's metadata mode.

## TRAILER protection

V7.2 senders send every TRAILER in DBPSK r½: the first pass, repair passes and polls. A
TRAILER is about 20 bytes, so in Speed (whose metadata mode is DQPSK r½) this costs about
0.1 s per TRAILER. A lost TRAILER costs a whole listen-and-poll cycle.

## Answers: two copies, parity of the CONTROL sequence number

The receiver sends **NEED twice, back to back** (as DONE already was), in one transmission.
The first copy has an even CONTROL `seq`, the second an odd one; the payload is identical. A
V7.2 sender:

- on an odd `seq` (the last copy), responds at once;
- on an even `seq`, waits up to one reply air time (≈ 0.6 s) + 150 ms for the second copy, so
  it does not transmit over it. It responds as soon as the second copy arrives, or when the
  guard expires.

Duplicates are harmless: after the first response the pass number advances, and answers for
another pass are ignored and logged. V7.1 senders ignore `seq` and respond to the first copy
they decode. V7.1 receivers send one NEED copy with an arbitrary `seq`. Both mixed pairs
interoperate (tested); a V7.2 sender facing a V7.1 receiver may wait up to one guard (≈ 0.75 s)
needlessly.

## Timing

```
listen window = 250 ms turnaround + 2 × NEED air time (largest NEED) + 2 × 450 ms latency + 300 ms
              ≈ 2.65 s for one group (V7.1: fixed 4 s)
```

- A burst acquired but not decoded while the sender listens (header CRC-8 or frame CRC-32
  failure, at least 700 ms after its own playback ended, so its own echo is excluded) is taken
  as an unreadable answer. The sender polls once a possible second copy had time to arrive,
  instead of waiting for the window to expire.
- **Blind pass.** If a pass and all its polls get no answer at all (neither decoded nor
  detected), the sender sends one repair pass without being asked:
  - for every group, `first-pass repairs + max(1, ⌈K/4⌉)` NEW rows in the most robust mode of
    the ladder, with META, bounded to 1.5 × the first pass's air time;
  - then a TRAILER and polls as usual.

  At most one blind pass per transfer. The sender still reports "not confirmed" unless it
  hears DONE.

Bounds are unchanged: at most 4 requested repair rounds (+ 1 blind pass), 2 polls per pass,
128 rows per group.

# Version 8 additions (pairing, encrypted envelope, authenticated repair)

Full design and threat model: [SECURITY.md](SECURITY.md). Nothing below changes the V6 modem,
the V7.1/V7.2 frames or the unencrypted path: an encrypted transfer is an ordinary V6/V7.2
transfer whose "file" is an envelope.

## Pairing messages (CONTROL payloads, first byte 0xA8)

Carried as V6 quiet control bursts (`renderQ6Control`, band 18.5–20 kHz, DBPSK r½) with the
pairing session id as the transfer id. Byte 2 is the message type.

| Type | Direction | Body after `A8 tt` |
|---|---|---|
| 01 | joiner → shower | pA: SPAKE2 share, compressed P-256 point (33) |
| 02 | shower → joiner | pB (33) ‖ cB (32) ‖ AES-128-GCM_{K_s2j, nonce 0, AAD Hash(TT)}(idKey (33, compressed) ‖ nameLen u8 ‖ name ≤ 24 B) |
| 03 | joiner → shower | cA (32) ‖ AES-128-GCM_{K_j2s, nonce 0, AAD Hash(TT)}(idKey ‖ nameLen ‖ name) |
| 04 | shower → joiner | HMAC-SHA-256(K_ack, "AFT8 pair done") (32) |

SPAKE2 per RFC 9382 (P256-SHA256-HKDF-HMAC), A = "AFT8 joiner", B = "AFT8 shower", no AAD.
K_s2j, K_j2s (16 B), K_ack, K_control (32 B) = HKDF-SHA256(IKM Ke, salt Hash(TT), info
"AFT8 pair s2j" / "AFT8 pair j2s" / "AFT8 pair ack" / "AFT8 pair control").

## Envelope (the bytes the modem carries)

`"AFT8S" ‖ 01 ‖ 01 ‖ senderId (8) ‖ recipientId (8) ‖ enc (33, compressed) ‖ HPKE ciphertext`

HPKE Auth mode, suite DHKEM(P-256, HKDF-SHA256) / HKDF-SHA256 / AES-128-GCM, info = "AFT8 file
v1" ‖ senderId ‖ recipientId, AAD = the 56-byte header. Plaintext: flags u8 (bit 0 = DEFLATE
raw) ‖ createdAt u64 BE ms ‖ nameLen u8 ‖ name ‖ mimeLen u8 ‖ mime (empty = application/
octet-stream) ‖ SHA-256 of the original (32) ‖ data. Device id = first 8 bytes of SHA-256 of
the uncompressed identity public key.

On the V6 layer the envelope is sent with name `aft8-<senderId hex>.sealed` and type
`application/x-aft-sealed` (the name survives `sanitizeFilename`; the receiver uses the id to
choose the control key before decryption).

## Authenticated repair messages (CONTROL payloads, version byte 0x81)

`81 ‖ <V7.1 NEED/DONE body after its version byte> ‖ tag (16)`, tag =
HMAC-SHA-256(K_control, "AFT8 ctl v1" ‖ transferId u32 BE ‖ SHA-256(envelope) ‖ body)[0..16).
Sent by a receiver whenever the META names a sender it holds a control key for; the sender of
an encrypted transfer accepts DONE only in this form (NEED also in the plain 0x71 form when
the receiver reports it lacks the description).

# Version 8.1 additions (transfer coordination)

No frame format changes: V8.1 changes what each side does with the V7.1/V7.2/V8 frames.
Mixed V8/V8.1 pairs interoperate (V8.1 frames and messages are V8's). Rationale and
measurements: [V8.1.md](V8.1.md).

## Completion is absorbing (sender)

- A valid DONE (plain 0x71, or 0x81 for an encrypted transfer) for the sender's transfer id
  confirms the transfer **whatever its pass number and whatever the sender is doing**. V7.2/V8
  accepted DONE only for the current pass and only while listening, so a late DONE (for an
  earlier pass, or heard while a poll or repair pass was playing) was ignored.
- On DONE: every timer, the second-copy guard and any queued pass are cancelled; playback still
  in progress is stopped (`io.abort`). Nothing more is transmitted for that transfer.
- After confirmation, NEED and duplicate DONE are ignored (logged).
- NEED stays pass-gated (§ "Answers"): a NEED for an earlier pass is stale and is ignored.

## First-pass checkpoint (sender)

When the first pass's proactive recovery packets would take at least **2 listen windows** of air
time (`checkpointRatio`, default 2; e.g. Reliability and Automatic files of several KiB,
Reliability 1 KiB), the first pass is:

```
META · DATA × n · META · TRAILER(listening, pass 1)          ← checkpoint
```

- DONE → delivered; the proactive recovery packets are never played.
- NEED → a targeted repair round (pass 2) in the **data mode** (it replaces the proactive
  packets, which V8 also sent in the data mode); measured loss = need / n. Later rounds use the
  V7.2 ladder unchanged.
- No answer or an unreadable one at the end of the window → the proactive recovery packets
  follow at once (still pass 1, ending with a TRAILER), then V7.2 behaviour (polls, blind pass).

Otherwise the first pass is V8's (`META · DATA · REPAIR · META · TRAILER`).

## Listening

- A V6 preamble acquired on the sender's microphone while it listens (at least the reply
  turnaround after its own playback) extends the window so that one reply can be received and
  decoded, at most 3 times per window. The sender no longer polls over an answer that is
  arriving.
- Bounded silence: when the sender has heard nothing at all during the whole transfer (no
  answer decoded, no preamble detected), it sends **one** poll after the blind pass instead of
  two, then ends with "Transmission finished — delivery unconfirmed".

## Copy combining (sender's decoder)

The two copies of a reply differ only in bit 0 of the CONTROL sequence number (even, then odd)
and in the CRC-32. Scrambling, the convolutional code and CRC-32 are linear over GF(2), so the
coded-bit difference Δ is known for each body length. When two consecutive bursts of the same
length (≤ 64 bytes) and mode, at most 300 ms apart, both fail the frame CRC, the decoder adds
their soft bits (copy 2 sign-flipped where Δ = 1), Viterbi-decodes the sum and accepts it only
if it passes the normal frame CRC-32 and parser — and, for an encrypted transfer, the 0x81 tag.

## Receiver: completed transfers

A receiver keeps the transfer ids it has verified (with their META) for 30 minutes, at most
64. A TRAILER or poll for one of them is answered DONE even after the transfer has left the
live table (4 entries); its bursts count as duplicates and never reopen it. A META with a
different SHA-256 under a completed id starts a new transfer.

## Decoder worker

The worker forwards to a direct quiet sender every CONTROL payload whose version byte is 0x71
**or 0x81**. (V8 forwarded only 0x71, so the authenticated answers of encrypted transfers never
reached the sender in the browser: encrypted transfers could not be confirmed or repaired.) It
also forwards V6 preamble locks on a sender's microphone (`q6sync`).

## Speed profile

Speed sends files of several packets with profile 67 `q6-speed`: META DQPSK r½, data DQPSK
**r⅔**, 240-byte packets, recovery ≈ 12.5 % (V7.1–V8: `q6-fast`, data r¾). One-burst files are
unchanged. Settings → Advanced → "Transfer coordination: V8" restores r¾ and the V7.2/V8 sender.
