# Acoustic SDK and CLI (V9.0)

The communication engine can be used without the app's interface. There are two parts:

| Part | Runs in | Import | Needs |
|---|---|---|---|
| Offline helpers | Node ≥ 20 and browsers | `src/sdk/offline.ts` (bundled to `dist-sdk/acoustic-offline.mjs`) | Nothing: bytes and sample buffers only |
| Live client | Browsers | `src/sdk/index.ts` (`AcousticClient`) | Secure context (HTTPS or localhost), microphone permission, a user gesture before audio |

Not published to any package registry. Use it from this repository.

## Offline helpers

```ts
import { encodeFile, decodeWavFile, decodeSamples } from './src/sdk/offline';

// File → recording. 'quiet' = 18.5–20 kHz (needs lossless audio);
// 'speaker' = audible 2.25–3.75 kHz (survives loudspeakers and lossy codecs better).
const enc = await encodeFile({ name: 'a.txt', mime: 'text/plain', bytes }, { profile: 'quiet', password: 'optional' });
enc.wav;       // Uint8Array, 16-bit PCM WAV
enc.seconds;   // audio duration
enc.encrypted; // true when a password was given

// Recording → files. Only files whose SHA-256 matched are returned.
const dec = await decodeWavFile(wavBytes);
dec.files;     // [{ name, mime, bytes, sha256 }]
dec.appFrames; // raw APP frames (messages, presence …) heard in the recording; encrypted ones stay encrypted
```

| Function | Purpose |
|---|---|
| `encodeFile(file, { profile?, password?, amplitude?, sampleRate?, maxFileSize?, iterations? })` | Render a file with recovery packets (a few lost bursts are tolerated). Default amplitude 0.35. |
| `decodeSamples(samples, sampleRate, { maxFileSize? })` | Decode mono Float32 samples. Listens on all quiet bands and the speech band. |
| `decodeWavFile(wav, { maxFileSize? })` | Same, from WAV bytes. |
| `sealCapsule(file, password, iterations?)` / `openCapsule(bytes, password)` / `isCapsule(bytes)` | Password encryption (PBKDF2-SHA-256 600 000 iterations, AES-256-GCM). `openCapsule` throws `CapsuleError` on a wrong password or tampering. |
| `buildManifest(base)`, `encodeManifest`, `decodeManifest`, `buildDelta(manifest, target)`, `applyDelta(base, delta)` | rsync-style delta synchronisation. `applyDelta` throws `DeltaError` on a wrong base or a corrupted delta. |
| `encodeApp`, `decodeApp`, `sealApp`, `openApp`, `appKey` | APP frame codec (docs/PROTOCOL_SPEC.md). |
| `PHYSICAL_CHANNELS`, `channelInfo`, `usableChannels` | Physical channel table. |
| `estimateDistance`, `combineEstimates`, `formatDistance` | Ranging maths. |
| `encodeWav`, `decodeWav` | PCM WAV helpers. |

## Live client (browser)

```ts
import { AcousticClient } from './src/sdk';

const client = new AcousticClient({ name: 'Kiosk' });
button.onclick = () => client.startListening();     // must follow a user gesture
client.on('message', (m) => show(m.from, m.text));  // render as text, never as HTML
client.on('peer', (p) => list(p.name, p.snrDb));
client.on('file', (f) => offerDownload(f.url, f.name)); // SHA-256 verified

const peers = await client.discover(3000);           // one announcement; only devices that answer
const m = await client.sendMessage(peers[0].id, 'Hello');
m.state;   // 'delivered' (acknowledged), 'unconfirmed' (no ACK after retries), 'failed'
m.secure;  // true when the devices are paired (V8 pairing in the app)

await client.sendMessage('all', 'To everyone in range');  // broadcast: final state 'sent'
const { tid, seconds } = await client.sendFile({ name, mime, bytes }); // quiet one-way with recovery packets
const run = await client.measureDistance(peerId, 3);  // experimental; run.result.m may be null
```

The client wraps the same runtime the app uses, so delivery states, encryption rules (no downgrade, authenticated acknowledgements) and microphone ownership are identical. Only one runtime exists per page. Nothing is transmitted unless a method is called, and nothing is recorded unless `startListening()` is called.

## CLI

```
npm run build:sdk                                    # once
node tools/acoustic-cli.mjs encode report.pdf -o report.wav [--speaker] [--password pw] [--rate 44100]
node tools/acoustic-cli.mjs decode recording.wav -o received/ [--password pw]
node tools/acoustic-cli.mjs manifest old.docx -o old.aftm
node tools/acoustic-cli.mjs delta old.aftm new.docx -o new.aftd
node tools/acoustic-cli.mjs apply old.docx new.aftd -o rebuilt.docx
node tools/acoustic-cli.mjs inspect "07 01 00 a0 00 00 01 …"
node tools/acoustic-cli.mjs channels
```

Exit codes: 0 = success; 1 = nothing verified, wrong password or another error; 2 = usage. The CLI reads and writes local files only. It opens no network connection and no audio device: play the WAV with any player.

Verified on the development machine: a 600-byte JSON file round-tripped byte-exact through a quiet 48 kHz WAV (14.4 s) and through an encrypted speaker-band 44.1 kHz WAV (21.3 s; refused without the password). A 219-byte delta rebuilt a 23.9 kB text file exactly.

## Tests

`tests/v15sdk.test.ts` (offline SDK), `tests/v19v23.test.ts` (delta and capsules, including a lossy-codec chain), `tests/v18platform.test.ts` (messaging semantics behind the client).
