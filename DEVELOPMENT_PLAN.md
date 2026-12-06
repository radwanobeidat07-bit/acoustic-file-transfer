# V9–V11 sprint plan

Protected baseline: **V8.2** at commit `f4a8749` (480 tests passing, typecheck and build clean on 2026-12-06).

## Design principle

The direct quiet transfer (V6 modem, V8.2 coordination) stays as it is. New capabilities are
added *beside* it:

* A new V6 frame type **7 (APP)** carries compact, versioned application frames (text,
  acknowledgements, presence, receipts, games, ranging, relay, configuration). Older
  receivers reject type 7 as an unknown frame type, as they already do for unknown types.
* The decoder engine routes APP frames to an `app` event, outside file reassembly. File
  bursts are handled exactly as before.
* A pure, clock-injected `PlatformNode` (`src/platform/`) implements messaging, presence,
  rooms (logical channels), receipts, games, relay and ranging coordination. It runs
  unchanged in Node tests (protocol simulation and rendered-waveform simulation) and in
  the browser.
* The browser runtime connects the node to one microphone receiver and one player.

## Order of work (priority, not version number)

| # | Milestone | Versions |
|---|---|---|
| M0 | Baseline, tracking files, checkpoint | — |
| M1 | V8.3 review of completion / timer handling | V8.3 |
| M2 | APP frame, engine routing, burst renderer, waveform tests | V9/V17/V30 foundation |
| M3 | PlatformNode: messaging, presence, rooms, secure messages, relay; tests | V18, V17, V13 |
| M4 | Browser runtime, new app shell (Home, Chats, Nearby, Lab, Settings), styles | V11 |
| M5 | Broadcast receipts and group summary | V9 |
| M6 | Two-way acoustic ranging (sample-level, self-recorded reference) | V24, V25, V29 |
| M7 | Games: tic-tac-toe, Connect Four | V22 |
| M8 | Encrypted data capsules, delta synchronisation | V23, V19 |
| M9 | Persistent directional link profiles | V27 |
| M10 | Physical channels (frequency division) test and inspector, long-range profile | V17, V12 |
| M11 | SDK and CLI | V15 |
| M12 | Docs, protocol spec, benchmarks, handoff | V30 |

Experimental items (full duplex, ML, alternative environments, device configuration,
native wrappers) follow if time permits; they are not dependencies of the ordinary app.
