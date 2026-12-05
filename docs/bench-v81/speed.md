## Speed first attempt — DQPSK r¾ (V7.2/V8) vs DQPSK r⅔ (V8.1), one-way

One pass as the sender plays it (META, data, proactive recovery packets, TRAILER), decoded by the real receiver; no reverse channel. "First attempt" = the receiver verified the SHA-256 from this pass alone. Automatic (DQPSK r½) shown for reference. Same packet size (240 B) and recovery ratio for both Speed codings.

| Size | Channel | V8 Speed r¾: first attempt | V8.1 Speed r⅔: first attempt | Automatic r½: first attempt | Air time r¾ / r⅔ / r½ |
|---|---|---|---|---|---|
| 1 KiB | steady 6 dB | 0/20 (0 %, 95 % CI 0–16 %) | 0/20 (0 %, 95 % CI 0–16 %) | 0/20 (0 %, 95 % CI 0–16 %) | 8.6 / 9.4 / 14.2 s |
| 1 KiB | steady 8 dB | 0/20 (0 %, 95 % CI 0–16 %) | 9/20 (45 %, 95 % CI 26–66 %) | 20/20 (100 %, 95 % CI 84–100 %) | 8.6 / 9.4 / 14.2 s |
| 1 KiB | steady 10 dB | 20/20 (100 %, 95 % CI 84–100 %) | 20/20 (100 %, 95 % CI 84–100 %) | 20/20 (100 %, 95 % CI 84–100 %) | 8.6 / 9.4 / 14.2 s |
| 1 KiB | fading ±3 dB around 8 dB | 0/20 (0 %, 95 % CI 0–16 %) | 2/20 (10 %, 95 % CI 3–30 %) | 13/20 (65 %, 95 % CI 43–82 %) | 8.6 / 9.4 / 14.2 s |
| 1 KiB | fading ±3 dB around 10 dB | 5/20 (25 %, 95 % CI 11–47 %) | 10/20 (50 %, 95 % CI 30–70 %) | 19/20 (95 %, 95 % CI 76–99 %) | 8.6 / 9.4 / 14.2 s |
| 1 KiB | fading ±3 dB around 12 dB | 17/20 (85 %, 95 % CI 64–95 %) | 18/20 (90 %, 95 % CI 70–97 %) | 20/20 (100 %, 95 % CI 84–100 %) | 8.6 / 9.4 / 14.2 s |
| 5 KiB | steady 6 dB | 0/20 (0 %, 95 % CI 0–16 %) | 0/20 (0 %, 95 % CI 0–16 %) | 0/20 (0 %, 95 % CI 0–16 %) | 34.9 / 38.2 / 55.4 s |
| 5 KiB | steady 8 dB | 0/20 (0 %, 95 % CI 0–16 %) | 3/20 (15 %, 95 % CI 5–36 %) | 20/20 (100 %, 95 % CI 84–100 %) | 34.9 / 38.2 / 55.4 s |
| 5 KiB | steady 10 dB | 20/20 (100 %, 95 % CI 84–100 %) | 20/20 (100 %, 95 % CI 84–100 %) | 20/20 (100 %, 95 % CI 84–100 %) | 34.9 / 38.2 / 55.4 s |
| 5 KiB | fading ±3 dB around 8 dB | 0/20 (0 %, 95 % CI 0–16 %) | 0/20 (0 %, 95 % CI 0–16 %) | 5/20 (25 %, 95 % CI 11–47 %) | 34.9 / 38.2 / 55.4 s |
| 5 KiB | fading ±3 dB around 10 dB | 0/20 (0 %, 95 % CI 0–16 %) | 2/20 (10 %, 95 % CI 3–30 %) | 19/20 (95 %, 95 % CI 76–99 %) | 34.9 / 38.2 / 55.4 s |
| 5 KiB | fading ±3 dB around 12 dB | 7/20 (35 %, 95 % CI 18–57 %) | 18/20 (90 %, 95 % CI 70–97 %) | 20/20 (100 %, 95 % CI 84–100 %) | 34.9 / 38.2 / 55.4 s |
