# Security (V8)

V8 adds optional end-to-end encryption and authentication between **paired** devices.
Unpaired transfers work exactly as before: fast, but **not encrypted** (anyone within earshot
can decode them), and the UI says so. Encryption is never switched on or off silently: the
sender chooses "Not encrypted" or "Encrypt for <device>" and the result shows which one was
used.

**Status:** no independent security audit has been made. The protocols are standard ones
(SPAKE2, HPKE, HMAC, HKDF) from maintained libraries and are checked against published test
vectors, but their composition here is the project's own and has been reviewed only by its
authors. Treat it as a reasonable protection against nearby listeners and imitators, not as
certified security.

## 1. Threat model

| Adversary | Can | V8 protects against it? |
|---|---|---|
| Passive listener within earshot (or a recording) | record every transmission | **Encrypted transfers: yes.** Contents, file name, file type and the original's hash are hidden. Visible: that two device ids talk, the envelope length (≈ compressed file size + 123 B), timing. **Unencrypted transfers: no.** |
| Active attacker with a speaker | inject, replay, jam, imitate a device | **Encrypted transfers:** injected or modified data fails authentication (nothing is released); replays are rejected; a forged "delivered" confirmation is ignored by the sender. Jamming is **not** preventable (it is sound). **Unencrypted transfers: no** — an attacker can send a different file with a matching description (the SHA-256 travels in the description it controls) or forge a DONE; the SHA-256 protects against channel errors, not attackers. |
| Attacker during pairing (man in the middle) | relay and modify pairing messages | Yes, unless it knows the 6-digit code: SPAKE2 key confirmation fails and the pairing aborts. It gets **one guess per code** (success probability 10⁻⁶); every failure requires a new code. |
| Someone who uses the unlocked device / browser profile | use the app | **No.** The identity key is non-extractable but usable by anyone who can run the page in that profile; trusted devices and per-pair keys are in the same storage. |
| Malware or a malicious browser extension on a device | read memory, the page, the DOM | **No.** |
| Someone who later obtains the recipient's identity key | decrypt recordings | **No forward secrecy against that:** HPKE Auth mode uses a fresh ephemeral key per file, but the recipient's long-term key decrypts all past envelopes sent to it. (Mitigation: "Create a new key" deletes the old key; recordings made before remain at risk if the old key was copied, which the browser does not allow the page itself to do.) |

Out of scope: denial of service by noise (always possible acoustically), traffic analysis,
side channels of the browser, physical coercion.

## 2. Pairing (once per pair of devices)

One device **shows** a random 6-digit code (rejection-sampled from the Web Crypto CSPRNG);
the user **types** it on the other device. The code is never transmitted. Four messages travel
as V6 quiet control bursts (18.5–20 kHz, DBPSK rate ½, CRC-32), about 6.2 s of air time:

| Message | Contents |
|---|---|
| P1 joiner → shower | SPAKE2 share pA (33 B) |
| P2 shower → joiner | pB (33 B) ‖ key confirmation cB (32 B) ‖ AES-128-GCM(shower identity public key ‖ name) |
| P3 joiner → shower | cA (32 B) ‖ AES-128-GCM(joiner identity public key ‖ name) |
| P4 shower → joiner | HMAC acknowledgement |

- **SPAKE2** exactly as RFC 9382, ciphersuite SPAKE2-P256-SHA256-HKDF-HMAC, on
  `@noble/curves`. Verified against the RFC 9382 test vector (shares, transcript, Ke, Ka,
  KcA, KcB, confirmations). The password scalar is w = HKDF-SHA256(code, salt "AFT8 pairing
  v1", info "SPAKE2 w", 48 bytes) mod n (RFC 9382 leaves the derivation to the application;
  with a 6-digit code an MHF adds nothing, as the online guess limit is what protects it).
- Identities: A = "AFT8 joiner", B = "AFT8 shower". Elements are validated (on-curve, not the
  identity); malformed messages abort.
- The identity keys travel encrypted under sub-keys of Ke (HKDF-SHA256, salt = Hash(TT)),
  each AES-GCM key used for exactly one message with nonce 0, AAD = Hash(TT). A successful
  pairing therefore authenticates exactly the two identity keys that took part.
- A per-pair **control key** (HKDF label "AFT8 pair control", 32 B) is derived for
  authenticated repair messages (§4).
- The result is **not trusted automatically**: both screens show the peer's name and key
  fingerprint (first 80 bits of SHA-256 of its public key) and the device is stored only after
  the user presses **Trust this device**. Devices are identified by key, never by name.
- Retransmission: the joiner repeats P1/P3 up to 4 times; the shower answers duplicates with
  identical bytes. If P4 is lost, the joiner still verified the shower (cB) and says the other
  device did not acknowledge.
- Known weakness: the shower locks onto the first P1 it hears; a nearby attacker can send a
  bogus P1 and make that attempt fail (denial of service, never a wrong pairing). Start again
  with a new code.

## 3. Encrypted file envelope

Pipeline: **compress → encrypt → acoustic (FEC, recovery packets, transport SHA-256) →
authenticate → decrypt → decompress → SHA-256 → release.**

- **HPKE** (RFC 9180) in **Auth mode**: DHKEM(P-256, HKDF-SHA256), HKDF-SHA256,
  AES-128-GCM, via `@hpke/core` on Web Crypto. Verified against RFC 9180 test vector A.3.3
  (Auth mode, this exact suite: ciphertext and exporter). Auth mode means only the recipient
  can decrypt *and* the recipient knows which trusted device sealed it.
- A fresh ephemeral key per file ⇒ fresh key and nonce schedule per file; nonce reuse cannot
  occur. No per-file handshake: a paired device can receive encrypted files one-way, so the
  50-byte fast path keeps its shape (one burst).
- `header = "AFT8S" ‖ version 1 ‖ suite 1 ‖ senderId (8) ‖ recipientId (8) ‖ enc (33)` —
  56 bytes, the whole header is the AEAD's associated data; `info = "AFT8 file v1" ‖ senderId
  ‖ recipientId`. `enc` is sent as a compressed SEC1 point and expanded (and validated) to the
  65-byte encoding RFC 9180 specifies before opening.
- Inner plaintext: flags (DEFLATE), creation time (ms), name, MIME type (empty = the default
  `application/octet-stream`), SHA-256 of the original, data. Compression happens **before**
  encryption, only when it saves bytes (> 64 B originals, ≥ 8 B saved).
- Overhead for incompressible data: 56 (header) + 16 (tag) + 51 + name length bytes,
  e.g. **123 B** for "file.bin". Measured costs: [benchmark-v8-results.md](benchmark-v8-results.md).
- The modem carries the envelope as a file named `aft8-<senderId>.sealed`, type
  `application/x-aft-sealed`: the real name and type are inside the ciphertext.

**Receiving.** After the transport SHA-256 of the envelope matches, the receiver checks, in
order: format and version; recipient id = this device; sender id = a trusted device;
not a replay; HPKE open (authentication); inner format; age (≤ 30 days old, ≤ 1 day in the
future); bounded decompression (never beyond the size limit); SHA-256 of the result
(constant-time compare). **Any failure releases nothing** and says "Security verification
failed" with the reason. Only then is the file shown with "🔒 Encrypted · from <device>".

**Replay protection.** The receiver remembers the hash of each accepted envelope's ephemeral
key (IndexedDB, at most 2000 entries, kept 31 days); envelopes older than 30 days are refused,
so the memory bound is sufficient for one device's history at acoustic speeds.

## 4. Authenticated repair and delivery confirmation

V7.1/V7.2 NEED/DONE answers are unauthenticated: anyone could forge "delivered". For an
encrypted transfer the receiver sends the same body with version byte 0x81 plus a tag:

`HMAC-SHA-256(controlKey, "AFT8 ctl v1" ‖ transferId ‖ SHA-256(envelope) ‖ body)[:16]`

(the HMAC-SHA-256-128 length of RFC 4868). The sender of an encrypted transfer **ignores an
unauthenticated DONE** and shows "Delivered successfully to <device>" only for an
authenticated one. An unauthenticated NEED is accepted only when the receiver lacks the
description (it then cannot know the sender), because the worst a forged NEED can do is cause
extra repair packets. Binding to the transfer id and envelope hash means a recorded tag cannot
confirm another transfer.

What an authenticated DONE proves: the holder of this pair's control key rebuilt the exact
envelope (SHA-256 match). It does not separately prove the decryption succeeded (it will,
unless the recipient's identity key was replaced after pairing, in which case the receiver
shows a security failure).

## 5. Keys and storage

- Identity: one ECDH P-256 key pair per browser profile, generated by Web Crypto with
  `extractable: false`, stored as a CryptoKey in IndexedDB (`aft8-security`). The page can use
  it but cannot read or export it.
- Trusted devices (public key, name, fingerprint, control key, date) in the same database.
  **Remove** deletes an entry (revocation is local: the other device must remove you too).
  **Create a new key** replaces the identity and deletes every pairing.
- Clearing site data deletes everything. Safari may evict storage of a site not used for
  weeks, and a Home Screen app has storage separate from Safari: pair again in that case.
- If IndexedDB is unavailable, a memory store is used for the page's lifetime.

## 6. Libraries

`@noble/curves` 2.4.0, `@noble/hashes` 2.4.0 (MIT, no dependencies; earlier versions were independently audited — this exact version was not),
`@hpke/core` 1.10.1 with `@hpke/common` (MIT; uses Web Crypto). All bundled; no network.

## 7. Tests

`tests/v8security.test.ts` (21): RFC 9382 vector; RFC 9180 A.3.3 vector; envelope round
trip and overhead; tampering, truncation, appending, wrong recipient, unknown / revoked /
impersonated sender, invalid ephemeral key, replay, stale and future envelopes,
decompression bomb; control tags; pairing success, wrong code, man in the middle, lost
messages, no answer; acoustic pairing through rendered quiet bursts; an encrypted 1.41 KiB
Speed transfer through the simulated acoustic channel with lost packets and authenticated
repair; a forged plain DONE cannot confirm.

---

# V9 additions: messages, presence, games, ranging, capsules

No independent audit has been done. The V8 status statement above applies unchanged.

## Encrypted APP frames

- **Key separation:** `HKDF-SHA-256(controlKey, salt "AFT9", info "AFT9 app frame v1")` → AES-256-GCM. The APP key is distinct from the V8 control-HMAC key, although both come from the same pairing.
- **Per frame:** 12-byte random nonce. AAD = the transmitted header with the mutable relay fields removed and the relay flag cleared. A tampered header, payload, source or destination fails authentication, and the frame is dropped and counted.
- **No downgrade:** when encryption is on and a pair key exists for the claimed sender, a plain direct message, plain acknowledgement, plain game move, plain configuration proposal or plain read receipt (the last three since V9.1) claiming to come from that device is dropped. An attacker in range cannot inject unencrypted text into an encrypted conversation or fake a "delivered" tick. Tested in `tests/v18platform.test.ts`.
- **Visible to a listener:** source and destination short ids, kind, message id, channel, length and timing. Message contents, game moves and ranging reports are hidden.
- **Replay guard (V9.1):** after a frame authenticates, the first 8 bytes of its random nonce are stored per paired device (ring of 1024, localStorage `aft9-replay:`). A SECURE frame whose nonce was accepted in an earlier session is dropped before decryption and counted (`replays`). Within a session, repeats are ordinary retransmissions and follow duplicate suppression (and are re-acknowledged). Only authenticated frames are stored, so forged frames cannot poison the store. Limits: older than the last 1024 frames, or after the user clears site storage, a replay is not detected. Tested in `tests/v91replay.test.ts`.

## Private rooms (V9.1, experimental)

- The host draws a 32-byte room key from `crypto.getRandomValues` and sends it to each chosen paired device in a ROOM Grant, a direct, acknowledged frame sealed under that pair's APP key. Room frames are then sealed with AES-256-GCM under a key derived from the room key by the same HKDF as pair frames.
- A Grant is accepted only if it authenticated for this device; for a room already held, only from the same host and with a new epoch. Plain grants and grants from other devices are dropped. Plain text on a private room is dropped. Public announcements cannot change a private room.
- **Membership authentication only:** every member holds the same key, so a member can impersonate another member inside the room. Outsiders, including devices in range that are not members, cannot read or inject.
- Removing a member draws a new key and epoch and re-grants it to the rest; the removed device keeps what it already received.
- The room key is kept in memory only, never stored. Tested in `tests/v91rooms.test.ts`.

## Device configuration proposals (V9.1, experimental)

- CONFIG frames are sent only to paired devices, always encrypted (the sender refuses otherwise); the receiver drops plain ones.
- The receiver validates the body against a fixed whitelist (name, theme, discoverability, receipts, read receipts). Any unknown key or invalid value rejects the whole proposal; names with control or bidirectional-override characters are rejected.
- **Nothing is applied automatically.** Valid proposals wait (at most 5, for 10 minutes) until the user taps Apply or Reject in Settings, which shows every change. There is no field for code, URLs, files or commands. Tested in `tests/v91config.test.ts`.

## Unencrypted features (by design, labelled in the UI)

- Broadcasts ("Everyone nearby"), rooms and presence announcements are plain. Anyone in range can read them, and anyone can forge a name. Short ids and names identify nothing.
- Broadcast receipts are plain. A receipt shows only that some device claims to have heard the file.
- Ranging requests and reports are encrypted only between paired devices. An attacker can disturb a measurement (and the V9.1 clock estimate and position) by playing chirps. Results are labelled experimental.

## Privacy

- No continuous discovery: a device emits a presence frame only when the user presses Announce, and replies to an announcement only if "Answer announcements" is on.
- The microphone is used only while the user has started listening. The state is always shown, and stopping releases the capture.
- Message history is stored locally (localStorage) or kept only for the session, as the user chooses, and can be cleared. No conversation audio is recorded. While listening, the decoder worker keeps a 4 s rolling buffer in memory for ranging. A measurement copies at most about 5 s around the exchange, finds the two chirps and discards it. Nothing is stored or transmitted.
- Relay is off by default. When on, it forwards only frames marked relayable and cannot read encrypted ones.
- Received text is rendered as text, never as HTML. Received files are offered only as downloads under the sender-supplied name (browsers strip path components from download names; the CLI also strips path and control characters). They are never opened automatically.
- Learned link profiles (V27) store only mode ids, loss figures, counts and timestamps per paired-device id. "Reset learned link settings" deletes them.

## Data capsules

- PBKDF2-SHA-256 with 600 000 iterations (OWASP 2023 guidance for PBKDF2-SHA-256), a 16-byte random salt, and AES-256-GCM with a 12-byte random IV. The capsule header (magic, version, iteration count) is authenticated as additional data.
- A wrong password and tampering are indistinguishable by design: both report "wrong password or damaged capsule".
- A capsule's strength is the password's strength. Anyone holding the WAV can mount an offline guessing attack. Use a long passphrase.
- An unencrypted capsule is readable by anyone who plays it near a listening device, and the UI says so.

## Delta synchronisation

The delta binds the SHA-256 of the base file it was computed against and the SHA-256 of the target. The result is accepted only if both match. A delta is not authenticated by itself. Over an unpaired link an attacker can send a different valid delta, exactly as they could send a different unencrypted file. Use the encrypted file path, Home with "Encrypt for …", for sensitive files.
