# Architecture

```
            SENDER (main thread)                               RECEIVER
 File ─► TransmissionPlan ─► FrameCodec ─► MfskModulator      mic ─► AudioWorklet (capture-worklet.js)
          (src/transfer)     (RS+CRC)      (src/modem)                    │ MessagePort (raw Float32 blocks)
                                 │                                         ▼
                      renderTransmission (lazy, 1 frame)          Decoder Web Worker
                                 │                                 ReceiverEngine (src/transfer/engine.ts)
                  AcousticPlayer: AudioBufferSourceNodes             MfskDemodulator ─► FrameCodec ─► TransferReceiver
                  scheduled back-to-back, 6 s lookahead                                                   │ SHA-256
                                 │                                                                         ▼
                              speaker  ~~~~~~~~ air ~~~~~~~~►                          verified bytes ─► main thread ─► Download
```

## Modules

| Path | Depends on | Notes |
|---|---|---|
| `src/utils/` | — | CRC-32/16, byte reader/writer, SHA-256 (Web Crypto), PRNG |
| `src/protocol/` | utils | header, META/END, Reed–Solomon, frame codec. Pure functions, no I/O |
| `src/modem/` | — | `types.ts` (Modulator/Demodulator/FrameSink interfaces), profiles, MFSK modulator & demodulator. Knows nothing about the protocol except `FrameSink.frameLength()` |
| `src/transfer/` | protocol, modem | sender plan, lazy renderer, receiver state machine, `ReceiverEngine` (the whole RX pipeline) |
| `src/audio/` | transfer, modem | browser-only: playback, mic capture, WAV, environment checks |
| `src/workers/` | transfer | decoder worker + message types |
| `src/components/` | everything | React UI only; no DSP or protocol logic |

`src/modem`, `src/protocol` and `src/transfer` use no browser APIs except
`crypto.subtle`; they run unchanged in Node (the test-suite) and in workers.

## Demodulator design (src/modem/mfskDemodulator.ts)

1. **Sliding single-bin DFT per tone** (complex mixer + moving sum of W samples) gives
   every tone's energy for the window ending at every sample. Results go into a ring
   buffer indexed by absolute sample number, so decisions are independent of how the
   browser chunks audio and symbol length may be fractional (any sample rate works).
2. **Preamble search**: at every sample, the mean over 32 preamble symbols of the expected
   tone's share of its set's energy (amplitude-invariant). Threshold 0.5 (noise ≈ 0.25 for
   4-FSK) plus an all-tone gate (≥ 2/K) that rejects steady interfering tones.
3. **Timing**: the correlation has a plateau as wide as `L − W`; its centre gives symbol
   timing. Decisions use the window aligned to the *end* of each symbol, skipping the
   start where the previous symbol's echo is strongest.
4. **Channel equalisation**: per-tone gains measured on the preamble; decisions compare
   `E_k / g_k^0.5`. Compensates speaker/mic response and reflection notches.
5. **Timing tracking**: early/late gate on the winning tone (unambiguous because adjacent
   symbols use different tone sets). Benchmarked to ±5000 ppm clock offset.
6. **Rewind on false lock**: if the header block fails RS/CRC the search resumes just after
   the false preamble over buffered history, so a real preamble overlapping it is not lost.

Why three rotating tone sets: echoes arriving one or two symbols late fall on tones that are
not candidates for the current decision. The ablation in `docs/benchmark-results.md`
shows 2 sets → 5–11 % symbol errors in a reverberant room vs 0 % with 3 sets.

## Replaceability

- A new modulation implements `Modulator`/`Demodulator` from `src/modem/types.ts` and
  gets a profile id. `ReceiverEngine` and `AcousticPlayer` are the only places that
  construct the MFSK classes.
- The demodulator's hot loop (`filter()`) is a self-contained typed-array kernel and the
  obvious first candidate for a WASM/Rust port; it runs ~340× real time in JS already.

## Memory bounds

- Sender: one frame of audio at a time (~0.7 MB at 48 kHz) plus the file itself.
  WAV export streams PCM chunks into Blob parts.
- Receiver: demodulator history ≈ 200 symbols (≈ 1 s at 200 baud) per tone; packets are
  bounded by the file-size limit (default 1 MiB) which is checked before buffering.
- Service worker caches only the app's static build output.
