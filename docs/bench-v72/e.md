## E — Packet-size study (Speed profile, DQPSK r¾ data)

Same Speed configuration with the packet size overridden. One-way: first-attempt success and timing; two-way: V7.2 eventual time. Larger packets cut the fixed per-burst cost (preamble, header, frame overhead, gap ≈ 0.3 s) but lose more data per lost burst.

| Size | Channel | Packet | Packets + recovery | Air time (first pass) | One-way success | One-way median verified | Two-way verified | Two-way median verified | Two-way p90 |
|---|---|---|---|---|---|---|---|---|---|
| 1444 B | steady 20 dB | 128 B | 12 + 2 | 12.7 s | 8/8 (100 %, 95 % CI 68–100 %) | 10.4 s | 8/8 (100 %, 95 % CI 68–100 %) | 10.4 s | 10.4 s |
| 1444 B | steady 20 dB | 240 B | 7 + 1 | 11.1 s | 8/8 (100 %, 95 % CI 68–100 %) | 9.2 s | 8/8 (100 %, 95 % CI 68–100 %) | 9.1 s | 9.1 s |
| 1444 B | steady 20 dB | 256 B | 6 + 1 | 10.9 s | 8/8 (100 %, 95 % CI 68–100 %) | 8.9 s | 8/8 (100 %, 95 % CI 68–100 %) | 8.9 s | 8.9 s |
| 1444 B | steady 20 dB | 384 B | 4 + 1 | 10.9 s | 8/8 (100 %, 95 % CI 68–100 %) | 8.3 s | 8/8 (100 %, 95 % CI 68–100 %) | 8.3 s | 8.3 s |
| 1444 B | steady 20 dB | 512 B | 3 + 1 | 11.1 s | 8/8 (100 %, 95 % CI 68–100 %) | 8.0 s | 8/8 (100 %, 95 % CI 68–100 %) | 8.0 s | 8.0 s |
| 1444 B | fading ±3 dB around 12 dB | 128 B | 12 + 2 | 12.7 s | 5/8 (63 %, 95 % CI 31–86 %) | 11.3 s | 8/8 (100 %, 95 % CI 68–100 %) | 12.1 s | 19.3 s |
| 1444 B | fading ±3 dB around 12 dB | 240 B | 7 + 1 | 11.1 s | 5/8 (63 %, 95 % CI 31–86 %) | 9.2 s | 8/8 (100 %, 95 % CI 68–100 %) | 10.5 s | 18.7 s |
| 1444 B | fading ±3 dB around 12 dB | 256 B | 6 + 1 | 10.9 s | 5/8 (63 %, 95 % CI 31–86 %) | 10.4 s | 8/8 (100 %, 95 % CI 68–100 %) | 10.3 s | 18.1 s |
| 1444 B | fading ±3 dB around 12 dB | 384 B | 4 + 1 | 10.9 s | 6/8 (75 %, 95 % CI 41–93 %) | 8.3 s | 8/8 (100 %, 95 % CI 68–100 %) | 10.3 s | 15.7 s |
| 1444 B | fading ±3 dB around 12 dB | 512 B | 3 + 1 | 11.1 s | 6/8 (75 %, 95 % CI 41–93 %) | 9.3 s | 8/8 (100 %, 95 % CI 68–100 %) | 10.5 s | 20.5 s |
| 1444 B | fading ±3 dB around 10 dB | 128 B | 12 + 2 | 12.7 s | 1/8 (13 %, 95 % CI 2–47 %) | 12.2 s | 8/8 (100 %, 95 % CI 68–100 %) | 19.3 s | 27.2 s |
| 1444 B | fading ±3 dB around 10 dB | 240 B | 7 + 1 | 11.1 s | 0/8 (0 %, 95 % CI 0–32 %) | — s | 8/8 (100 %, 95 % CI 68–100 %) | 18.4 s | 22.5 s |
| 1444 B | fading ±3 dB around 10 dB | 256 B | 6 + 1 | 10.9 s | 1/8 (13 %, 95 % CI 2–47 %) | 10.4 s | 8/8 (100 %, 95 % CI 68–100 %) | 16.9 s | 26.1 s |
| 1444 B | fading ±3 dB around 10 dB | 384 B | 4 + 1 | 10.9 s | 2/8 (25 %, 95 % CI 7–59 %) | 9.3 s | 8/8 (100 %, 95 % CI 68–100 %) | 18.6 s | 24.3 s |
| 1444 B | fading ±3 dB around 10 dB | 512 B | 3 + 1 | 11.1 s | 5/8 (63 %, 95 % CI 31–86 %) | 10.6 s | 8/8 (100 %, 95 % CI 68–100 %) | 16.8 s | 24.3 s |
| 5120 B | steady 20 dB | 128 B | 40 + 6 | 41.4 s | 8/8 (100 %, 95 % CI 68–100 %) | 35.6 s | 8/8 (100 %, 95 % CI 68–100 %) | 35.5 s | 35.5 s |
| 5120 B | steady 20 dB | 240 B | 22 + 3 | 34.9 s | 8/8 (100 %, 95 % CI 68–100 %) | 30.3 s | 8/8 (100 %, 95 % CI 68–100 %) | 30.3 s | 30.3 s |
| 5120 B | steady 20 dB | 256 B | 20 + 3 | 34.8 s | 8/8 (100 %, 95 % CI 68–100 %) | 29.9 s | 8/8 (100 %, 95 % CI 68–100 %) | 29.8 s | 29.9 s |
| 5120 B | steady 20 dB | 384 B | 14 + 2 | 32.0 s | 8/8 (100 %, 95 % CI 68–100 %) | 27.4 s | 8/8 (100 %, 95 % CI 68–100 %) | 27.4 s | 27.4 s |
| 5120 B | steady 20 dB | 512 B | 10 + 2 | 31.9 s | 8/8 (100 %, 95 % CI 68–100 %) | 26.2 s | 8/8 (100 %, 95 % CI 68–100 %) | 26.2 s | 26.2 s |
| 5120 B | fading ±3 dB around 12 dB | 128 B | 40 + 6 | 41.4 s | 0/8 (0 %, 95 % CI 0–32 %) | — s | 8/8 (100 %, 95 % CI 68–100 %) | 47.9 s | 54.9 s |
| 5120 B | fading ±3 dB around 12 dB | 240 B | 22 + 3 | 34.9 s | 2/8 (25 %, 95 % CI 7–59 %) | 33.0 s | 8/8 (100 %, 95 % CI 68–100 %) | 40.7 s | 44.5 s |
| 5120 B | fading ±3 dB around 12 dB | 256 B | 20 + 3 | 34.8 s | 3/8 (38 %, 95 % CI 14–69 %) | 34.2 s | 8/8 (100 %, 95 % CI 68–100 %) | 40.7 s | 48.8 s |
| 5120 B | fading ±3 dB around 12 dB | 384 B | 14 + 2 | 32.0 s | 4/8 (50 %, 95 % CI 22–78 %) | 30.4 s | 8/8 (100 %, 95 % CI 68–100 %) | 38.3 s | 48.3 s |
| 5120 B | fading ±3 dB around 12 dB | 512 B | 10 + 2 | 31.9 s | 4/8 (50 %, 95 % CI 22–78 %) | 28.8 s | 8/8 (100 %, 95 % CI 68–100 %) | 34.5 s | 45.1 s |
| 5120 B | fading ±3 dB around 10 dB | 128 B | 40 + 6 | 41.4 s | 0/8 (0 %, 95 % CI 0–32 %) | — s | 8/8 (100 %, 95 % CI 68–100 %) | 70.0 s | 75.7 s |
| 5120 B | fading ±3 dB around 10 dB | 240 B | 22 + 3 | 34.9 s | 0/8 (0 %, 95 % CI 0–32 %) | — s | 8/8 (100 %, 95 % CI 68–100 %) | 62.6 s | 72.8 s |
| 5120 B | fading ±3 dB around 10 dB | 256 B | 20 + 3 | 34.8 s | 0/8 (0 %, 95 % CI 0–32 %) | — s | 8/8 (100 %, 95 % CI 68–100 %) | 57.9 s | 79.0 s |
| 5120 B | fading ±3 dB around 10 dB | 384 B | 14 + 2 | 32.0 s | 0/8 (0 %, 95 % CI 0–32 %) | — s | 8/8 (100 %, 95 % CI 68–100 %) | 58.3 s | 74.4 s |
| 5120 B | fading ±3 dB around 10 dB | 512 B | 10 + 2 | 31.9 s | 1/8 (13 %, 95 % CI 2–47 %) | 31.4 s | 8/8 (100 %, 95 % CI 68–100 %) | 52.5 s | 80.6 s |
