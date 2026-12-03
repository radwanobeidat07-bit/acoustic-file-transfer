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
