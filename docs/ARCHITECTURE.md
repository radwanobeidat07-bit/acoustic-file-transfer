# Architecture (V2 base; V3 session layer at the end)

```
SENDER (main thread)                                         RECEIVER (decoder Web Worker)
File ─► TransmissionPlan ─────────────────────► Transmitter        mic ─► AudioWorklet (capture-worklet.js, raw blocks)
        (SHA-256, optional DEFLATE,              ├ MFSK: 1 frame/unit          │ MessagePort
         packets, META/META2/DATA/END)           └ OFDM: N frames/burst        ▼
            │ FrameCodec (RS + CRC)                     │                 ReceiverEngine
            ▼                                           ▼                  ├ MfskDemodulator × (V1 profiles)  ── native rate
   renderTransmission (lazy, 1 unit at a time) ──► AcousticPlayer         ├ Resampler → OfdmDemodulator    ── 48 kHz
                                                   (48 kHz ctx for OFDM,  │      (config from burst header)
                                                    resampled fallback)   ├ FrameCodec per frame / per slot
                                                        │                 └ TransferReceiver (reassembly, inflate, SHA-256)
                                                     speaker ~~~ air ~~~► microphone
```

## Layers and modules

| Path | Responsibility | Browser APIs |
|---|---|---|
| `src/dsp/` | FFT/IFFT, Gray constellations (BPSK/QPSK/16-QAM), K=7 convolutional code + soft Viterbi, interleavers, scrambler, band-limited resampler | none |
| `src/modem/types.ts` | V1 modem interfaces (Modulator / Demodulator / FrameSink) | none |
| `src/modem/mfsk*.ts` | V1 tone-hopping MFSK (unchanged wire format) | none |
| `src/modem/ofdm/` | OFDM parameters & carrier plans, bootstrap, burst header, modulator, streaming demodulator | none |
| `src/modem/transmitter.ts` | `Transmitter` interface: groups protocol frames into physical units and renders them — the only place that picks a modem for sending | none |
| `src/modem/profiles.ts` | `LinkProfile = MfskLinkProfile \| OfdmLinkProfile`, built-in profiles, derived rates | none |
| `src/protocol/` | V1 frame header, META/META2/END, Reed–Solomon, frame codec | none |
| `src/transfer/` | sender plan (compression, packetisation), lazy renderer, receiver state machine, `ReceiverEngine` (multi-modem receive pipeline) | crypto.subtle, CompressionStream |
| `src/audio/` | playback, mic capture, WAV, environment checks | Web Audio, getUserMedia |
| `src/workers/` | decoder worker | Worker |
| `src/components/` | React UI only; no DSP | DOM |

Everything except `src/audio`, `src/workers` and `src/components` runs unchanged in Node
(the test-suite) and in workers.

### Separation of concerns

- **Transfer logic is shared**: both physical layers deliver V1 frame-codec frames to the
  same `TransferReceiver`. Packet tracking, duplicates, missing lists, repeat passes,
  decompression and SHA-256 verification exist once.
- **Modem selection is data-driven**: the sender asks `createTransmitter(profile)`; the
  receiver's `ReceiverEngine` instantiates one demodulator per MFSK profile and one OFDM
  demodulator for all OFDM configurations (the burst header describes each burst).
- **Future modulations** (64/256-QAM, adaptive bit loading, other FEC) slot in as new
  values in the burst header (bits per carrier, code-rate field, version byte) or a new
  `Transmitter` + demodulator pair, without touching the transfer layer.

## Automatic profile detection (no circular dependency)

The OFDM bootstrap (preamble, training symbol, header) always uses one fixed, conservative
configuration (FFT 512, CP 256, 1.5–6 kHz, BPSK, rate-½ code + RS). Every receiver can
therefore decode the header *before* it knows anything about the payload; the header
then announces the payload's FFT size, CP, band, pilots, modulation, code rate and FEC.
V1 MFSK frames are recognised by their own preambles. In auto mode the engine runs all
detectors in parallel on the same audio (V1 at the native rate, OFDM after resampling to
48 kHz). Verified by `tests/ofdm.test.ts` → "one auto receiver decodes V1 MFSK and both
OFDM profiles from a single mixed stream".

## OFDM demodulator states

`search` (Schmidl–Cox) → `acquire` (plateau + matched-filter fine timing) → `header`
(bootstrap channel estimate, coded header) → `payload` (training, data symbols) →
`search`. A failed timing or header check rewinds the search to just after the false
detection, so a genuine burst overlapping it is still found. Packets already received
are never discarded on sync loss.

## Design decisions backed by measurement (details: docs/BENCHMARKS.md)

| Decision | Evidence |
|---|---|
| FFT 1024 / CP 256 instead of 512 / 128 | Same raw rate; echoes up to 5.3 ms instead of 2.7 ms are ISI-free. A 4 ms echo gives EVM −10 dB at 512/128 vs −37 dB at 1024/256. |
| Fine-timing back-off of 8 samples (not 16) | A 16-sample back-off ate half the guard needed for a 2.5 ms echo (EVM −15 dB → −36 dB). |
| Scrambler before mapping | All-zero payload: PAPR 23 dB → 12 dB; clipped EVM −22 dB → −36 dB; 16-QAM errors disappeared. |
| K=7 convolutional code + soft decisions | Deep spectral notches from a desk reflection swamp some carriers; with SNR-weighted soft bits, QPSK went from ~20 % byte errors to 0 on the same channel. |
| Coded, decision-directed header | The 6-symbol RS-only BPSK header failed deterministically on a notched channel; rate-½ + per-carrier reliability fixed it. |
| Rate ½ for both OFDM profiles | Rate ⅔/¾ fail the harshest multipath channel in simulation; ½ survives every modelled channel for QPSK. |
| Default send profile stays V1 Standard | V1 is the only physically validated physical layer so far. |

## Performance

- FFT: cached twiddles/bit-reversal, in-place, no allocation per transform.
- Demodulators: ring buffers indexed by absolute sample, sub-chunked processing, no
  per-sample allocation; OFDM allocates only per symbol (small typed arrays).
- Decoding runs in a Web Worker fed directly by the AudioWorklet over a MessagePort; the
  main thread only renders 4 snapshots per second.
- Measured speeds: docs/benchmark-results.md §6. The receiver UI shows live
  "Decoder processing load" so real-time capability can be checked on each device.
- The DSP kernels (`MfskDemodulator.filter`, FFT, Viterbi) are self-contained typed-array
  loops and the natural first candidates for WASM if a device proves too slow.

## Memory bounds

- Sender: one physical unit of audio at a time (an OFDM burst of 8 × 512 B ≈ 1.5 s ≈ 0.3 MB).
- Receiver: MFSK history ≈ 1 s per profile; OFDM ring buffer 2.7 s; burst payload ≤ 64 KiB
  (validated in the header before allocation); file ≤ configured limit; decompression
  bounded by the advertised original size.

## Algorithmic references

- T. M. Schmidl, D. C. Cox, "Robust frequency and timing synchronization for OFDM",
  IEEE Trans. Communications, 1997 — preamble with identical halves.
- IEEE 802.11a-1999 — K=7 (133, 171) convolutional code, puncturing patterns, Gray
  QPSK/16-QAM mapping, pilot-aided common phase tracking.
- A. J. Viterbi (1967); max-log LLR demapping — soft-decision decoding.
- R. Bristow-Johnson, "Audio EQ Cookbook" — biquad filters (detection band-pass and the
  test channel models).
- Reed–Solomon over GF(2⁸) per the classic BM/Chien/Forney construction.

No external code was copied; all DSP is implemented in this repository and validated by
the tests. Existing acoustic modems (ggwave, Quiet, minimodem) were not consulted or
benchmarked in this development session; their published figures are not comparable to
these simulations.


---

## V3 additions

| Path | Responsibility |
|---|---|
| `src/protocol/session/control.ts` | control message codec, capabilities, channel reports, SACK bitmaps |
| `src/protocol/session/links.ts` | control-channel and probe configurations, burst → channel report |
| `src/protocol/session/air.ts` | `SessionIO` interface; rendering control messages, probes and data windows |
| `src/protocol/session/senderSession.ts` | sender state machine (driver): connect, calibrate, windows, ARQ, recovery, completion |
| `src/protocol/session/receiverSession.ts` | receiver state machine (responder) |
| `src/protocol/adaptive/linkController.ts` | deterministic link adaptation (thresholds, bit loading, code rate, fallback ladder) |
| `src/workers/decoder.worker.ts` | hosts the engine **and** the session; asks the main thread to play audio |
| `src/audio/waveformPlayer.ts` | plays session audio (48 kHz context or resampled) and reports completion |
| `src/components/V3SendPanel.tsx`, `V3ReceivePanel.tsx` | default user interface |
| `tests/sim.ts` | bidirectional acoustic simulator (rendered audio both ways, self-echo, faults) |
| `tools/v3-e2e.mjs` | real-time test of the two built worker bundles |

Data flow on each device:

```
mic → AudioWorklet → worker: ReceiverEngine ──control frames──► session ──► LinkController
                                    │                               │
                                    └─burst measurements────────────┘
                                                                   │ render (48 kHz)
main thread: WaveformPlayer ◄────────── 'transmit' / 'tx-done' ────┘ → speaker
```

The physical layers stay unaware of sessions; the session layer is unaware of React; the
same session code runs in the browser worker and in the test simulator.

---

## V3.1 additions

| Path | Responsibility |
|---|---|
| `src/protocol/adaptive/strategy.ts` | strategy selection (fast / light / full) from payload size, preference, cached link knowledge and estimated air time; starting configurations |
| `src/protocol/session/senderSession.ts` | handshake-free starts, escalation to the full handshake, POLL-outstanding tracking (answers accepted before the playback-ended callback), reply-start timeout extension, timing breakdown, link-cache candidate; `timing: 'v3.0'` reproduces the original protocol |
| `src/protocol/session/receiverSession.ts` | joins sessions from a POLL with statistics measured before joining, compact DONE, `timing: 'v3.0'` compatibility |
| `src/protocol/session/air.ts` | air-time-optimal burst packing (dynamic programme) and air-time estimation without rendering |
| `src/transfer/engine.ts` | `sync` event on every preamble detection; MFSK detectors can be disabled (sender, OFDM control link) |
| `src/components/PreferenceSlider.tsx` | three-position Speed / Automatic / Reliability control (native range input + label buttons) |
| `src/components/ComparisonPanel.tsx` | Advanced: simulated cross-version table (bundled `src/bench/compare-summary.json`) and this device's physical session records, CSV/JSON export |
| `src/utils/linkCache.ts` | last confirmed link configuration (localStorage, 15 min) |
| `tests/bench/harness.ts`, `tests/benchmark-compare.bench.ts` | permanent cross-version benchmark (implementations × channels × sizes × trials, three separate completion milestones) |

The preference and the strategy are separate inputs: the preference sets the controller's
margins/modulation limits and the strategy selector's risk weight; the selector then picks
whichever strategy it estimates finishes (receiver-confirmed) soonest under that weight.

## V4 additions (optional link layer)

| Path | Responsibility |
|---|---|
| `src/protocol/link/identity.ts` | name sanitising, temporary device ids, nonces |
| `src/protocol/link/messages.ts` | link message codec (version 4) |
| `src/protocol/link/registry.ts` | nearby-device registry and availability |
| `src/protocol/link/scheduler.ts` | per-device acoustic channel scheduler (transfer > control > discovery) |
| `src/protocol/link/node.ts` | `LinkNode`: discovery, connections, session lifecycle, offers, queue, recovery, diagnostics |
| `src/components/NearbyPanel.tsx` | *Nearby devices* UI |
| `tests/meshSim.ts` | N-device acoustic simulator |

The node wraps the V3 sessions without changing them. The hooks it uses
(`ReceiverEngine.setTransferFilter`, `ReceiverSession` `accept`, `renderControlPayload`,
`SenderStats.cacheUsed`) are no-ops in direct mode. In link mode the worker routes every
engine event to the node instead of a direct session. Details: [V4.md](V4.md) §3.

## V5 additions (quiet transmission)

| Path | Responsibility |
|---|---|
| `src/modem/quiet/profiles.ts` | quiet bands, presets, tone plan, validation against the real sample rate |
| `src/modem/quiet/spectrum.ts` | Welch spectrum, waveform analysis, test-tone measurement (digital levels) |
| `src/modem/quiet/testTones.ts` | bounded compatibility test signal |
| `src/components/Quiet*.tsx` | toggle, send and receive panels, advanced controls, spectrum chart |

The quiet modem is the V1 MFSK modem with optional shaping (`MfskParams.shaping`). It
renders at the device's own sample rate and is never resampled. The streaming resampler's
0.45 × rate cut-off would remove most of the band at 44.1 kHz. The decoder worker computes
an input spectrum only when `init.spectrum` is set (quiet receive).

## V6 additions (quiet modem V6)

| Path | Responsibility |
|---|---|
| `src/modem/quiet6/dsp.ts` | `QuietFrontEnd`: complex mixer → Kaiser FIR decimator → polyphase resampler to a fixed 3 kHz baseband; Butterworth cascade (V5 prefilter, filtered spectrum) |
| `src/modem/quiet6/params.ts` | baseband OFDM constants, bands, modes, profiles, header, preambles, rate validation |
| `src/modem/quiet6/modulator.ts` | burst synthesis directly at the device rate, crest-factor reduction |
| `src/modem/quiet6/demodulator.ts` | streaming acquisition, CFO, adaptive notches, impulse blanking, noise tracking, soft decoding |
| `src/modem/quiet6/frames.ts`, `plan.ts` | FILE / META / DATA frames, burst plans and rendering |
| `src/components/QuietSendV6.tsx` | V6 send panel; `QuietSendPanel` picks V6 or the unchanged V5 panel |

`ReceiverEngine` gains `quiet6` (one front end and demodulator per V6 band; bands the input
rate cannot carry are skipped), `mfskPrefilterHz` (a high-pass in front of the MFSK
demodulators only) and a `quiet6` diagnostics snapshot. The worker returns a second, filtered
input spectrum when `spectrum.filteredHz` is set. `AcousticPlayer.playStream` plays units
synthesised at the context's real rate (no resampler).

## V7 additions (integration around the V6 modem)

V7 adds components *around* the modems; the direct quiet path calls V6 directly.

| Component | File | Role |
|---|---|---|
| Strategy controller | `src/v7/strategy.ts` | Pure function: preference + file size (+ session evidence in connected mode) → V6 profile. No acoustic exchange, ~0.03 µs per decision. |
| Direct quiet sender | `src/components/QuietSendV6.tsx` | Workflow A: strategy decision → `Q6Plan` → `renderQ6` → playback. Same code path as V6; the waveform for the default decision is bit-identical. |
| Automatic receiver | `src/v7/receiver.ts`, `src/v7/audibleGate.ts`, `ReceiverEngine` option `audibleGate` | One mic stream, one engine. V6 + V5 quiet decoders always see every sample; the audible V1/V2 decoders are started by a cheap activity gate (energy below 12 kHz, 6 dB over the tracked floor) with a 1.5 s pre-roll, and stopped after 3 s of inactivity when no frame is in progress. |
| Quiet control channel | `src/modem/quiet6/control.ts`, V6 frame type 4 | One V6 DBPSK burst per link message; `ControlLink` `'q6'`. |
| Quiet sessions | `LinkNode` option `quiet`, `src/protocol/link/quietTransfer.ts` | V4 discovery/connection/offers unchanged but sent as quiet bursts; files sent with the V6 plan, then confirmed by QUIET_ACK (unsolicited on verification) or QUIET_POLL/ACK with selective repeat. |

Why the automatic receiver cannot reduce V6 sensitivity: the V6 front end and demodulators
receive exactly the same sample stream as in the V6-only receiver (they sit before any
gating, and the engine feeds them unconditionally); routing is by each decoder's own
preamble and frame CRC, and reassembly is keyed by transfer id. `tests/v7.test.ts` checks
that both receivers give identical verification sample times on the same audio, and the
benchmark repeats this over 13 environmental sounds.

The receiver of the audible mode (Quiet transmission off, V3 panel) additionally decodes V6
quiet transfers (the V6 receiver is cheap: 3 kHz complex baseband). It does not add the V5
MFSK detectors (CPU on phones).

## V9 additions (communication platform beside the protected direct path)

```
             ┌───────────────────────── UI (React) ─────────────────────────┐
             │ Home (V8.2 sender/receiver, unchanged)  Chats  Nearby  Lab  Settings │
             └──────────┬───────────────────────────────┬───────────────────┘
                        │ onApp / noteTransfers         │ usePlatform()
             ┌──────────▼──────────┐          ┌─────────▼─────────┐
             │ QuietReceivePanel   │──ingest─▶│ PlatformRuntime   │  one per page (src/platform/runtime.ts)
             │ (MicReceiver)       │          │  · identity/keys  │  · own MicReceiver only when Home is not listening
             └──────────┬──────────┘          │  · WaveformPlayer │  · inbox, games, settings, history
                        │                     └─────────┬─────────┘
             decoder worker: ReceiverEngine     PlatformNode (pure, clock-injected; src/platform/node.ts)
               · V6 frames 1–6 → file assembly    · queue + listen-before-talk · fragments/ACK/retry
               · V6 frame 7 → 'app' event ───────▶ · presence · rooms · receipts · games · ranging · relay
               · RangingRecorder (4 s ring)       · AES-GCM APP frames (src/platform/appFrame.ts)
```

- **Isolation of the direct path.** The only change to file reception is an early branch in `ReceiverEngine.onQ6Burst` that routes type-7 frames to an `app` event. On the sending side, the V8.2 sender calls `platform.noteSent()` for broadcast receipts and reads learned link evidence (V27) through the existing `ChannelObservation` interface. The decision rules themselves are unchanged. `tests/v9baseline.test.ts` pins the V8.2 small-file timings.
- **One microphone owner.** Home → Receive owns capture while it listens and forwards APP frames to the runtime (`setExternal`). Otherwise the runtime opens its own `MicReceiver` when the user presses Start listening. Starting Home's receiver first calls `platform.yieldMicrophone()`, so two capture streams never run at once.
- **Pure core, injected IO.** `PlatformNode` gets `now`, timers, randomness, `transmit`, `chirp`, `armRanging` and `channelBusy` from its host. The same code runs in the browser and in `tests/platformSim.ts`. That simulator models distance, propagation delay, loss, carrier sensing, collisions on overlapping channels and, optionally, a per-frame rendered waveform decoded by the real receiver.
- **Physical channels.** `src/platform/channels.ts` maps channel indices to V6 bands. Every band uses the same OFDM numerology, so one decoder worker listens on all of them.
- **Lazy Lab.** The Lab section (engineering panels, capsules, sync, games UI) is a separate chunk loaded on first use, so the Home path does not load it.
- **SDK.** `src/sdk/offline.ts` exposes the pure parts for Node and the CLI. `src/sdk/client.ts` wraps the runtime for other web apps. See docs/SDK.md.
- **Persistence.** localStorage keys: `aft9-platform` (settings), `aft9-history` (messages, when "keep" is chosen), `aft9-link-profiles` (V27), `aft9-theme`, `aft9-onboarded`, `aft9-short-id` (fallback id without a V8 identity). Identity keys and trusted devices stay in the V8 IndexedDB store.
