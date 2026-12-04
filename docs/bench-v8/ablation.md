## Ablation — Speed data coding rate × packet size (one-way first attempt and two-way delivery, V7.2 repair)

Each variant changes one or two parameters of V7.2 Speed (DQPSK r¾, 240-byte packets, ≈ 12.5 % recovery, at least 1) and nothing else. One-way: 12 trials (first-attempt success, no feedback). Two-way: 10 trials (V7.2 adaptive repair; median / p90 time to SHA-256 verification). Channels: steady 20 dB, fading ±3 dB around 12 and 10 dB (both ways), reverberant forward channel (RT60 0.5 s, 30 dB; good reverse). 1.41 KiB and 5 KiB random data.

| Size | Channel | Variant | Bursts | First-pass air | One-way first attempt | Two-way verified | Two-way median | Two-way p90 | Repair air (mean) |
|---|---|---|---|---|---|---|---|---|---|
| 1.41 KiB | steady 20 dB | r¾ · 240 B (V7.2 Speed) | 10 | 11.1 s | 12/12 (100 %, 95 % CI 76–100 %) | 2/2 (100 %, 95 % CI 34–100 %) | 9.1 s | 9.1 s | 0.0 s |
| 1.41 KiB | steady 20 dB | r⅔ · 240 B | 10 | 12.0 s | 12/12 (100 %, 95 % CI 76–100 %) | 2/2 (100 %, 95 % CI 34–100 %) | 9.9 s | 9.9 s | 0.0 s |
| 1.41 KiB | steady 20 dB | r¾ · 512 B | 6 | 11.1 s | 12/12 (100 %, 95 % CI 76–100 %) | 2/2 (100 %, 95 % CI 34–100 %) | 8.0 s | 8.0 s | 0.0 s |
| 1.41 KiB | steady 20 dB | r⅔ · 512 B | 6 | 12.3 s | 12/12 (100 %, 95 % CI 76–100 %) | 2/2 (100 %, 95 % CI 34–100 %) | 8.8 s | 8.8 s | 0.0 s |
| 1.41 KiB | fading ±3 dB around 12 dB | r¾ · 240 B (V7.2 Speed) | 10 | 11.1 s | 10/12 (83 %, 95 % CI 55–95 %) | 10/10 (100 %, 95 % CI 72–100 %) | 10.5 s | 14.9 s | 1.0 s |
| 1.41 KiB | fading ±3 dB around 12 dB | r⅔ · 240 B | 10 | 12.0 s | 11/12 (92 %, 95 % CI 65–99 %) | 10/10 (100 %, 95 % CI 72–100 %) | 9.9 s | 11.4 s | 0.0 s |
| 1.41 KiB | fading ±3 dB around 12 dB | r¾ · 512 B | 6 | 11.1 s | 10/12 (83 %, 95 % CI 55–95 %) | 10/10 (100 %, 95 % CI 72–100 %) | 8.0 s | 10.5 s | 0.0 s |
| 1.41 KiB | fading ±3 dB around 12 dB | r⅔ · 512 B | 6 | 12.3 s | 12/12 (100 %, 95 % CI 76–100 %) | 10/10 (100 %, 95 % CI 72–100 %) | 8.8 s | 11.7 s | 0.0 s |
| 1.41 KiB | fading ±3 dB around 10 dB | r¾ · 240 B (V7.2 Speed) | 10 | 11.1 s | 3/12 (25 %, 95 % CI 9–53 %) | 10/10 (100 %, 95 % CI 72–100 %) | 16.8 s | 18.8 s | 5.5 s |
| 1.41 KiB | fading ±3 dB around 10 dB | r⅔ · 240 B | 10 | 12.0 s | 5/12 (42 %, 95 % CI 19–68 %) | 10/10 (100 %, 95 % CI 72–100 %) | 11.7 s | 21.6 s | 3.1 s |
| 1.41 KiB | fading ±3 dB around 10 dB | r¾ · 512 B | 6 | 11.1 s | 5/12 (42 %, 95 % CI 19–68 %) | 10/10 (100 %, 95 % CI 72–100 %) | 16.8 s | 20.5 s | 6.7 s |
| 1.41 KiB | fading ±3 dB around 10 dB | r⅔ · 512 B | 6 | 12.3 s | 8/12 (67 %, 95 % CI 39–86 %) | 10/10 (100 %, 95 % CI 72–100 %) | 11.7 s | 21.3 s | 2.9 s |
| 1.41 KiB | reverberant forward (RT60 0.5 s) | r¾ · 240 B (V7.2 Speed) | 10 | 11.0 s | — (two-way only) | 10/10 (100 %, 95 % CI 72–100 %) | 25.4 s | 36.2 s | 16.2 s |
| 1.41 KiB | reverberant forward (RT60 0.5 s) | r⅔ · 240 B | 10 | 11.9 s | — (two-way only) | 10/10 (100 %, 95 % CI 72–100 %) | 17.8 s | 31.2 s | 11.5 s |
| 1.41 KiB | reverberant forward (RT60 0.5 s) | r¾ · 512 B | 6 | 11.0 s | — (two-way only) | 10/10 (100 %, 95 % CI 72–100 %) | 27.7 s | 33.9 s | 18.4 s |
| 1.41 KiB | reverberant forward (RT60 0.5 s) | r⅔ · 512 B | 6 | 12.2 s | — (two-way only) | 10/10 (100 %, 95 % CI 72–100 %) | 14.8 s | 25.4 s | 8.5 s |
| 5 KiB | steady 20 dB | r¾ · 240 B (V7.2 Speed) | 28 | 34.9 s | 12/12 (100 %, 95 % CI 76–100 %) | 2/2 (100 %, 95 % CI 34–100 %) | 30.2 s | 30.3 s | 0.0 s |
| 5 KiB | steady 20 dB | r⅔ · 240 B | 28 | 38.2 s | 12/12 (100 %, 95 % CI 76–100 %) | 2/2 (100 %, 95 % CI 34–100 %) | 33.1 s | 33.1 s | 0.0 s |
| 5 KiB | steady 20 dB | r¾ · 512 B | 14 | 31.9 s | 12/12 (100 %, 95 % CI 76–100 %) | 2/2 (100 %, 95 % CI 34–100 %) | 26.2 s | 26.2 s | 0.0 s |
| 5 KiB | steady 20 dB | r⅔ · 512 B | 14 | 35.5 s | 12/12 (100 %, 95 % CI 76–100 %) | 2/2 (100 %, 95 % CI 34–100 %) | 29.1 s | 29.1 s | 0.0 s |
| 5 KiB | fading ±3 dB around 12 dB | r¾ · 240 B (V7.2 Speed) | 28 | 34.9 s | 7/12 (58 %, 95 % CI 32–81 %) | 10/10 (100 %, 95 % CI 72–100 %) | 41.6 s | 46.4 s | 7.1 s |
| 5 KiB | fading ±3 dB around 12 dB | r⅔ · 240 B | 28 | 38.2 s | 9/12 (75 %, 95 % CI 47–91 %) | 10/10 (100 %, 95 % CI 72–100 %) | 35.3 s | 44.0 s | 2.7 s |
| 5 KiB | fading ±3 dB around 12 dB | r¾ · 512 B | 14 | 31.9 s | 8/12 (67 %, 95 % CI 39–86 %) | 10/10 (100 %, 95 % CI 72–100 %) | 37.6 s | 41.3 s | 6.9 s |
| 5 KiB | fading ±3 dB around 12 dB | r⅔ · 512 B | 14 | 35.5 s | 10/12 (83 %, 95 % CI 55–95 %) | 10/10 (100 %, 95 % CI 72–100 %) | 32.0 s | 41.2 s | 2.1 s |
| 5 KiB | fading ±3 dB around 10 dB | r¾ · 240 B (V7.2 Speed) | 28 | 34.9 s | 0/12 (0 %, 95 % CI 0–24 %) | 10/10 (100 %, 95 % CI 72–100 %) | 55.9 s | 63.6 s | 23.4 s |
| 5 KiB | fading ±3 dB around 10 dB | r⅔ · 240 B | 28 | 38.2 s | 0/12 (0 %, 95 % CI 0–24 %) | 10/10 (100 %, 95 % CI 72–100 %) | 52.7 s | 57.3 s | 15.1 s |
| 5 KiB | fading ±3 dB around 10 dB | r¾ · 512 B | 14 | 31.9 s | 3/12 (25 %, 95 % CI 9–53 %) | 10/10 (100 %, 95 % CI 72–100 %) | 54.4 s | 63.7 s | 27.1 s |
| 5 KiB | fading ±3 dB around 10 dB | r⅔ · 512 B | 14 | 35.5 s | 3/12 (25 %, 95 % CI 9–53 %) | 10/10 (100 %, 95 % CI 72–100 %) | 52.3 s | 65.7 s | 19.5 s |
| 5 KiB | reverberant forward (RT60 0.5 s) | r¾ · 240 B (V7.2 Speed) | 28 | 34.7 s | — (two-way only) | 10/10 (100 %, 95 % CI 72–100 %) | 80.7 s | 94.0 s | 59.9 s |
| 5 KiB | reverberant forward (RT60 0.5 s) | r⅔ · 240 B | 28 | 38.1 s | — (two-way only) | 10/10 (100 %, 95 % CI 72–100 %) | 58.9 s | 80.2 s | 26.1 s |
| 5 KiB | reverberant forward (RT60 0.5 s) | r¾ · 512 B | 14 | 31.8 s | — (two-way only) | 10/10 (100 %, 95 % CI 72–100 %) | 71.1 s | 101.8 s | 56.5 s |
| 5 KiB | reverberant forward (RT60 0.5 s) | r⅔ · 512 B | 14 | 35.4 s | — (two-way only) | 10/10 (100 %, 95 % CI 72–100 %) | 65.1 s | 98.7 s | 34.2 s |
