## Long transfers decoded end to end (one-way, steady 20 dB): sample-rate conversion and clock drift

One trial per row (each row is minutes of audio). The receiver either runs at 48 kHz with the sender's clock offset by +200 ppm (drift accumulates over the transfer), or at 44.1 kHz (browser-like rate conversion of the whole signal). Verified = SHA-256 match at the receiver.

| Size | Preference | Receiver | Air time | Verified | Verified after | Bursts CRC-failed / header-rejected | Decoder CPU / audio time |
|---|---|---|---|---|---|---|---|
| 50 KiB | Speed | 48 kHz, +200 ppm clock | 5.6 min | yes | 300.1 s | 0 / 0 | 1.2 % |
| 50 KiB | Speed | 44.1 kHz | 5.6 min | yes | 296.9 s | 0 / 0 | 1.2 % |
| 50 KiB | Automatic | 48 kHz, +200 ppm clock | 8.9 min | yes | 425.7 s | 0 / 0 | 1.1 % |
| 50 KiB | Automatic | 44.1 kHz | 8.9 min | yes | 421.7 s | 0 / 0 | 1.2 % |
| 100 KiB | Speed | 48 kHz, +200 ppm clock | 11.2 min | yes | 595.0 s | 0 / 0 | 1.1 % |
| 100 KiB | Speed | 44.1 kHz | 11.2 min | yes | 594.1 s | 0 / 0 | 1.1 % |
