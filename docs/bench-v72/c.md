## C — First-attempt success and timing (one-way, no feedback), across sizes

The first pass of V7.2 is identical to V7.1 (same plan, same bursts); V7.2 changes only what happens after it. So the V7.1 rows below are also the V7.2 first attempt. "Burst loss" = bursts not decoded ÷ bursts sent. Goodput = size ÷ verified time (median over verified runs).

| Size | Channel | Configuration | First-attempt success | Median verified | p90 verified | Air time | Burst loss | Goodput (bit/s) |
|---|---|---|---|---|---|---|---|---|
| 512 B | steady 20 dB | V6 / V7 Automatic | 10/10 (100 %, 95 % CI 72–100 %) | 5.5 s | 5.5 s | 6.4 s | 0 % | 746 |
| 512 B | steady 20 dB | V7 Speed | 10/10 (100 %, 95 % CI 72–100 %) | 3.9 s | 3.9 s | 4.4 s | 0 % | 1059 |
| 512 B | steady 20 dB | V7 Reliability | 10/10 (100 %, 95 % CI 72–100 %) | 9.4 s | 9.4 s | 10.3 s | 0 % | 435 |
| 512 B | steady 20 dB | V7.1 Speed = V7.2 first pass | 10/10 (100 %, 95 % CI 72–100 %) | 3.9 s | 3.9 s | 5.8 s | 0 % | 1059 |
| 512 B | steady 20 dB | V7.1 Automatic = V7.2 first pass | 10/10 (100 %, 95 % CI 72–100 %) | 5.5 s | 5.5 s | 10.2 s | 0 % | 746 |
| 512 B | steady 20 dB | V7.1 Reliability = V7.2 first pass | 10/10 (100 %, 95 % CI 72–100 %) | 9.4 s | 9.4 s | 15.4 s | 0 % | 435 |
| 512 B | fading ±3 dB around 12 dB | V6 / V7 Automatic | 10/10 (100 %, 95 % CI 72–100 %) | 5.5 s | 5.5 s | 6.4 s | 0 % | 746 |
| 512 B | fading ±3 dB around 12 dB | V7 Speed | 5/10 (50 %, 95 % CI 24–76 %) | 3.9 s | 3.9 s | 4.4 s | 12 % | 1059 |
| 512 B | fading ±3 dB around 12 dB | V7 Reliability | 10/10 (100 %, 95 % CI 72–100 %) | 9.4 s | 9.4 s | 10.3 s | 0 % | 435 |
| 512 B | fading ±3 dB around 12 dB | V7.1 Speed = V7.2 first pass | 9/10 (90 %, 95 % CI 60–98 %) | 3.9 s | 5.2 s | 5.8 s | 10 % | 1059 |
| 512 B | fading ±3 dB around 12 dB | V7.1 Automatic = V7.2 first pass | 10/10 (100 %, 95 % CI 72–100 %) | 5.5 s | 5.5 s | 10.2 s | 0 % | 746 |
| 512 B | fading ±3 dB around 12 dB | V7.1 Reliability = V7.2 first pass | 10/10 (100 %, 95 % CI 72–100 %) | 9.4 s | 9.4 s | 15.4 s | 0 % | 435 |
| 512 B | fading ±3 dB around 9 dB | V6 / V7 Automatic | 6/10 (60 %, 95 % CI 31–83 %) | 5.5 s | 5.5 s | 6.4 s | 8 % | 746 |
| 512 B | fading ±3 dB around 9 dB | V7 Speed | 1/10 (10 %, 95 % CI 2–40 %) | 3.9 s | 3.9 s | 4.4 s | 46 % | 1059 |
| 512 B | fading ±3 dB around 9 dB | V7 Reliability | 10/10 (100 %, 95 % CI 72–100 %) | 9.4 s | 9.4 s | 10.3 s | 0 % | 435 |
| 512 B | fading ±3 dB around 9 dB | V7.1 Speed = V7.2 first pass | 1/10 (10 %, 95 % CI 2–40 %) | 3.9 s | 3.9 s | 5.8 s | 43 % | 1059 |
| 512 B | fading ±3 dB around 9 dB | V7.1 Automatic = V7.2 first pass | 10/10 (100 %, 95 % CI 72–100 %) | 5.5 s | 7.4 s | 10.2 s | 10 % | 746 |
| 512 B | fading ±3 dB around 9 dB | V7.1 Reliability = V7.2 first pass | 10/10 (100 %, 95 % CI 72–100 %) | 9.4 s | 9.4 s | 15.4 s | 0 % | 435 |
| 1024 B | steady 20 dB | V6 / V7 Automatic | 10/10 (100 %, 95 % CI 72–100 %) | 9.5 s | 9.5 s | 10.4 s | 0 % | 862 |
| 1024 B | steady 20 dB | V7 Speed | 10/10 (100 %, 95 % CI 72–100 %) | 6.8 s | 6.8 s | 7.3 s | 0 % | 1210 |
| 1024 B | steady 20 dB | V7 Reliability | 10/10 (100 %, 95 % CI 72–100 %) | 17.3 s | 17.3 s | 18.2 s | 0 % | 472 |
| 1024 B | steady 20 dB | V7.1 Speed = V7.2 first pass | 10/10 (100 %, 95 % CI 72–100 %) | 6.8 s | 6.8 s | 8.6 s | 0 % | 1210 |
| 1024 B | steady 20 dB | V7.1 Automatic = V7.2 first pass | 10/10 (100 %, 95 % CI 72–100 %) | 9.5 s | 9.5 s | 14.2 s | 0 % | 862 |
| 1024 B | steady 20 dB | V7.1 Reliability = V7.2 first pass | 10/10 (100 %, 95 % CI 72–100 %) | 17.3 s | 17.3 s | 25.8 s | 0 % | 472 |
| 1024 B | fading ±3 dB around 12 dB | V6 / V7 Automatic | 10/10 (100 %, 95 % CI 72–100 %) | 9.5 s | 9.5 s | 10.4 s | 0 % | 862 |
| 1024 B | fading ±3 dB around 12 dB | V7 Speed | 3/10 (30 %, 95 % CI 11–60 %) | 6.8 s | 6.8 s | 7.3 s | 13 % | 1210 |
| 1024 B | fading ±3 dB around 12 dB | V7 Reliability | 10/10 (100 %, 95 % CI 72–100 %) | 17.3 s | 17.3 s | 18.2 s | 0 % | 472 |
| 1024 B | fading ±3 dB around 12 dB | V7.1 Speed = V7.2 first pass | 8/10 (80 %, 95 % CI 49–94 %) | 8.0 s | 8.0 s | 8.6 s | 14 % | 1018 |
| 1024 B | fading ±3 dB around 12 dB | V7.1 Automatic = V7.2 first pass | 10/10 (100 %, 95 % CI 72–100 %) | 9.5 s | 9.5 s | 14.2 s | 0 % | 862 |
| 1024 B | fading ±3 dB around 12 dB | V7.1 Reliability = V7.2 first pass | 10/10 (100 %, 95 % CI 72–100 %) | 17.3 s | 17.3 s | 25.8 s | 0 % | 472 |
| 1024 B | fading ±3 dB around 9 dB | V6 / V7 Automatic | 6/10 (60 %, 95 % CI 31–83 %) | 9.5 s | 9.5 s | 10.4 s | 7 % | 862 |
| 1024 B | fading ±3 dB around 9 dB | V7 Speed | 0/10 (0 %, 95 % CI 0–28 %) | — s | — s | 7.3 s | 36 % | — |
| 1024 B | fading ±3 dB around 9 dB | V7 Reliability | 10/10 (100 %, 95 % CI 72–100 %) | 17.3 s | 17.3 s | 18.2 s | 0 % | 472 |
| 1024 B | fading ±3 dB around 9 dB | V7.1 Speed = V7.2 first pass | 1/10 (10 %, 95 % CI 2–40 %) | 8.0 s | 8.0 s | 8.6 s | 39 % | 1018 |
| 1024 B | fading ±3 dB around 9 dB | V7.1 Automatic = V7.2 first pass | 9/10 (90 %, 95 % CI 60–98 %) | 9.5 s | 11.4 s | 14.2 s | 6 % | 862 |
| 1024 B | fading ±3 dB around 9 dB | V7.1 Reliability = V7.2 first pass | 10/10 (100 %, 95 % CI 72–100 %) | 17.3 s | 17.3 s | 25.8 s | 1 % | 472 |
| 1444 B | steady 20 dB | V6 / V7 Automatic | 10/10 (100 %, 95 % CI 72–100 %) | 12.9 s | 12.9 s | 13.8 s | 0 % | 895 |
| 1444 B | steady 20 dB | V7 Speed | 10/10 (100 %, 95 % CI 72–100 %) | 9.2 s | 9.2 s | 9.7 s | 0 % | 1262 |
| 1444 B | steady 20 dB | V7 Reliability | 10/10 (100 %, 95 % CI 72–100 %) | 24.0 s | 24.0 s | 24.9 s | 0 % | 481 |
| 1444 B | steady 20 dB | V7.1 Speed = V7.2 first pass | 10/10 (100 %, 95 % CI 72–100 %) | 9.2 s | 9.2 s | 11.1 s | 0 % | 1262 |
| 1444 B | steady 20 dB | V7.1 Automatic = V7.2 first pass | 10/10 (100 %, 95 % CI 72–100 %) | 12.9 s | 12.9 s | 17.7 s | 0 % | 895 |
| 1444 B | steady 20 dB | V7.1 Reliability = V7.2 first pass | 10/10 (100 %, 95 % CI 72–100 %) | 24.0 s | 24.0 s | 35.0 s | 0 % | 481 |
| 1444 B | fading ±3 dB around 12 dB | V6 / V7 Automatic | 7/10 (70 %, 95 % CI 40–89 %) | 12.9 s | 12.9 s | 13.8 s | 4 % | 895 |
| 1444 B | fading ±3 dB around 12 dB | V7 Speed | 4/10 (40 %, 95 % CI 17–69 %) | 9.2 s | 9.8 s | 9.7 s | 12 % | 1262 |
| 1444 B | fading ±3 dB around 12 dB | V7 Reliability | 10/10 (100 %, 95 % CI 72–100 %) | 24.0 s | 24.0 s | 24.9 s | 0 % | 481 |
| 1444 B | fading ±3 dB around 12 dB | V7.1 Speed = V7.2 first pass | 6/10 (60 %, 95 % CI 31–83 %) | 9.8 s | 11.1 s | 11.1 s | 12 % | 1174 |
| 1444 B | fading ±3 dB around 12 dB | V7.1 Automatic = V7.2 first pass | 10/10 (100 %, 95 % CI 72–100 %) | 12.9 s | 14.8 s | 17.7 s | 5 % | 895 |
| 1444 B | fading ±3 dB around 12 dB | V7.1 Reliability = V7.2 first pass | 10/10 (100 %, 95 % CI 72–100 %) | 24.0 s | 24.0 s | 35.0 s | 0 % | 481 |
| 1444 B | fading ±3 dB around 9 dB | V6 / V7 Automatic | 3/10 (30 %, 95 % CI 11–60 %) | 12.9 s | 12.9 s | 13.8 s | 13 % | 895 |
| 1444 B | fading ±3 dB around 9 dB | V7 Speed | 0/10 (0 %, 95 % CI 0–28 %) | — s | — s | 9.7 s | 39 % | — |
| 1444 B | fading ±3 dB around 9 dB | V7 Reliability | 9/10 (90 %, 95 % CI 60–98 %) | 24.0 s | 24.9 s | 24.9 s | 2 % | 481 |
| 1444 B | fading ±3 dB around 9 dB | V7.1 Speed = V7.2 first pass | 0/10 (0 %, 95 % CI 0–28 %) | — s | — s | 11.1 s | 42 % | — |
| 1444 B | fading ±3 dB around 9 dB | V7.1 Automatic = V7.2 first pass | 8/10 (80 %, 95 % CI 49–94 %) | 14.8 s | 17.7 s | 17.7 s | 15 % | 781 |
| 1444 B | fading ±3 dB around 9 dB | V7.1 Reliability = V7.2 first pass | 10/10 (100 %, 95 % CI 72–100 %) | 24.0 s | 26.5 s | 35.0 s | 1 % | 481 |
| 2048 B | steady 20 dB | V6 / V7 Automatic | 10/10 (100 %, 95 % CI 72–100 %) | 17.5 s | 17.5 s | 18.5 s | 0 % | 935 |
| 2048 B | steady 20 dB | V7 Speed | 10/10 (100 %, 95 % CI 72–100 %) | 12.4 s | 12.4 s | 12.9 s | 0 % | 1321 |
| 2048 B | steady 20 dB | V7 Reliability | 10/10 (100 %, 95 % CI 72–100 %) | 33.1 s | 33.1 s | 34.1 s | 0 % | 494 |
| 2048 B | steady 20 dB | V7.1 Speed = V7.2 first pass | 10/10 (100 %, 95 % CI 72–100 %) | 12.4 s | 12.4 s | 15.6 s | 0 % | 1321 |
| 2048 B | steady 20 dB | V7.1 Automatic = V7.2 first pass | 10/10 (100 %, 95 % CI 72–100 %) | 17.5 s | 17.5 s | 24.2 s | 0 % | 935 |
| 2048 B | steady 20 dB | V7.1 Reliability = V7.2 first pass | 10/10 (100 %, 95 % CI 72–100 %) | 33.1 s | 33.1 s | 46.7 s | 0 % | 494 |
| 2048 B | fading ±3 dB around 12 dB | V6 / V7 Automatic | 8/10 (80 %, 95 % CI 49–94 %) | 17.5 s | 17.5 s | 18.5 s | 2 % | 935 |
| 2048 B | fading ±3 dB around 12 dB | V7 Speed | 3/10 (30 %, 95 % CI 11–60 %) | 12.4 s | 12.4 s | 12.9 s | 15 % | 1321 |
| 2048 B | fading ±3 dB around 12 dB | V7 Reliability | 10/10 (100 %, 95 % CI 72–100 %) | 33.1 s | 33.1 s | 34.1 s | 0 % | 494 |
| 2048 B | fading ±3 dB around 12 dB | V7.1 Speed = V7.2 first pass | 8/10 (80 %, 95 % CI 49–94 %) | 13.8 s | 15.0 s | 15.6 s | 12 % | 1190 |
| 2048 B | fading ±3 dB around 12 dB | V7.1 Automatic = V7.2 first pass | 10/10 (100 %, 95 % CI 72–100 %) | 17.5 s | 19.5 s | 24.2 s | 2 % | 935 |
| 2048 B | fading ±3 dB around 12 dB | V7.1 Reliability = V7.2 first pass | 10/10 (100 %, 95 % CI 72–100 %) | 33.1 s | 33.1 s | 46.7 s | 0 % | 494 |
| 2048 B | fading ±3 dB around 9 dB | V6 / V7 Automatic | 0/10 (0 %, 95 % CI 0–28 %) | — s | — s | 18.5 s | 23 % | — |
| 2048 B | fading ±3 dB around 9 dB | V7 Speed | 0/10 (0 %, 95 % CI 0–28 %) | — s | — s | 12.9 s | 47 % | — |
| 2048 B | fading ±3 dB around 9 dB | V7 Reliability | 10/10 (100 %, 95 % CI 72–100 %) | 33.1 s | 33.1 s | 34.1 s | 1 % | 494 |
| 2048 B | fading ±3 dB around 9 dB | V7.1 Speed = V7.2 first pass | 0/10 (0 %, 95 % CI 0–28 %) | — s | — s | 15.6 s | 53 % | — |
| 2048 B | fading ±3 dB around 9 dB | V7.1 Automatic = V7.2 first pass | 7/10 (70 %, 95 % CI 40–89 %) | 21.4 s | 23.3 s | 24.2 s | 23 % | 767 |
| 2048 B | fading ±3 dB around 9 dB | V7.1 Reliability = V7.2 first pass | 10/10 (100 %, 95 % CI 72–100 %) | 33.1 s | 33.1 s | 46.7 s | 0 % | 494 |
| 5120 B | steady 20 dB | V6 / V7 Automatic | 6/6 (100 %, 95 % CI 61–100 %) | 43.0 s | 43.0 s | 43.9 s | 0 % | 952 |
| 5120 B | steady 20 dB | V7 Speed | 6/6 (100 %, 95 % CI 61–100 %) | 30.3 s | 30.3 s | 30.8 s | 0 % | 1351 |
| 5120 B | steady 20 dB | V7 Reliability | 6/6 (100 %, 95 % CI 61–100 %) | 81.9 s | 81.9 s | 82.8 s | 0 % | 500 |
| 5120 B | steady 20 dB | V7.1 Speed = V7.2 first pass | 6/6 (100 %, 95 % CI 61–100 %) | 30.3 s | 30.3 s | 34.9 s | 0 % | 1351 |
| 5120 B | steady 20 dB | V7.1 Automatic = V7.2 first pass | 6/6 (100 %, 95 % CI 61–100 %) | 43.0 s | 43.0 s | 55.4 s | 0 % | 952 |
| 5120 B | steady 20 dB | V7.1 Reliability = V7.2 first pass | 6/6 (100 %, 95 % CI 61–100 %) | 81.9 s | 81.9 s | 113.1 s | 0 % | 500 |
| 5120 B | fading ±3 dB around 12 dB | V6 / V7 Automatic | 0/6 (0 %, 95 % CI 0–39 %) | — s | — s | 43.9 s | 5 % | — |
| 5120 B | fading ±3 dB around 12 dB | V7 Speed | 0/6 (0 %, 95 % CI 0–39 %) | — s | — s | 30.8 s | 19 % | — |
| 5120 B | fading ±3 dB around 12 dB | V7 Reliability | 6/6 (100 %, 95 % CI 61–100 %) | 81.9 s | 81.9 s | 82.8 s | 0 % | 500 |
| 5120 B | fading ±3 dB around 12 dB | V7.1 Speed = V7.2 first pass | 1/6 (17 %, 95 % CI 3–56 %) | 31.6 s | 31.6 s | 34.9 s | 21 % | 1296 |
| 5120 B | fading ±3 dB around 12 dB | V7.1 Automatic = V7.2 first pass | 6/6 (100 %, 95 % CI 61–100 %) | 44.9 s | 46.8 s | 55.4 s | 4 % | 912 |
| 5120 B | fading ±3 dB around 12 dB | V7.1 Reliability = V7.2 first pass | 6/6 (100 %, 95 % CI 61–100 %) | 81.9 s | 81.9 s | 113.1 s | 0 % | 500 |
| 5120 B | fading ±3 dB around 9 dB | V6 / V7 Automatic | 0/6 (0 %, 95 % CI 0–39 %) | — s | — s | 43.9 s | 23 % | — |
| 5120 B | fading ±3 dB around 9 dB | V7 Speed | 0/6 (0 %, 95 % CI 0–39 %) | — s | — s | 30.8 s | 49 % | — |
| 5120 B | fading ±3 dB around 9 dB | V7 Reliability | 4/6 (67 %, 95 % CI 30–90 %) | 81.9 s | 81.9 s | 82.8 s | 1 % | 500 |
| 5120 B | fading ±3 dB around 9 dB | V7.1 Speed = V7.2 first pass | 0/6 (0 %, 95 % CI 0–39 %) | — s | — s | 34.9 s | 51 % | — |
| 5120 B | fading ±3 dB around 9 dB | V7.1 Automatic = V7.2 first pass | 3/6 (50 %, 95 % CI 19–81 %) | 52.5 s | 54.5 s | 55.4 s | 22 % | 780 |
| 5120 B | fading ±3 dB around 9 dB | V7.1 Reliability = V7.2 first pass | 6/6 (100 %, 95 % CI 61–100 %) | 81.9 s | 84.4 s | 113.1 s | 1 % | 500 |
| 10240 B | steady 20 dB | V6 / V7 Automatic | 4/4 (100 %, 95 % CI 51–100 %) | 84.6 s | 84.6 s | 85.5 s | 0 % | 968 |
| 10240 B | steady 20 dB | V7 Speed | 4/4 (100 %, 95 % CI 51–100 %) | 59.6 s | 59.6 s | 60.1 s | 0 % | 1375 |
| 10240 B | steady 20 dB | V7 Reliability | 4/4 (100 %, 95 % CI 51–100 %) | 163.7 s | 163.7 s | 164.6 s | 0 % | 500 |
| 10240 B | steady 20 dB | V7.1 Speed = V7.2 first pass | 4/4 (100 %, 95 % CI 51–100 %) | 59.6 s | 59.6 s | 68.2 s | 0 % | 1375 |
| 10240 B | steady 20 dB | V7.1 Automatic = V7.2 first pass | 4/4 (100 %, 95 % CI 51–100 %) | 84.6 s | 84.6 s | 108.4 s | 0 % | 968 |
| 10240 B | steady 20 dB | V7.1 Reliability = V7.2 first pass | 4/4 (100 %, 95 % CI 51–100 %) | 163.7 s | 163.7 s | 226.1 s | 0 % | 500 |
| 10240 B | fading ±3 dB around 12 dB | V6 / V7 Automatic | 0/4 (0 %, 95 % CI 0–49 %) | — s | — s | 85.5 s | 6 % | — |
| 10240 B | fading ±3 dB around 12 dB | V7 Speed | 0/4 (0 %, 95 % CI 0–49 %) | — s | — s | 60.1 s | 20 % | — |
| 10240 B | fading ±3 dB around 12 dB | V7 Reliability | 4/4 (100 %, 95 % CI 51–100 %) | 163.7 s | 163.7 s | 164.6 s | 0 % | 500 |
| 10240 B | fading ±3 dB around 12 dB | V7.1 Speed = V7.2 first pass | 0/4 (0 %, 95 % CI 0–49 %) | — s | — s | 68.2 s | 20 % | — |
| 10240 B | fading ±3 dB around 12 dB | V7.1 Automatic = V7.2 first pass | 4/4 (100 %, 95 % CI 51–100 %) | 91.2 s | 96.0 s | 108.4 s | 6 % | 898 |
| 10240 B | fading ±3 dB around 12 dB | V7.1 Reliability = V7.2 first pass | 4/4 (100 %, 95 % CI 51–100 %) | 163.7 s | 163.7 s | 226.1 s | 0 % | 500 |
| 10240 B | fading ±3 dB around 9 dB | V6 / V7 Automatic | 0/4 (0 %, 95 % CI 0–49 %) | — s | — s | 85.5 s | 22 % | — |
| 10240 B | fading ±3 dB around 9 dB | V7 Speed | 0/4 (0 %, 95 % CI 0–49 %) | — s | — s | 60.1 s | 56 % | — |
| 10240 B | fading ±3 dB around 9 dB | V7 Reliability | 3/4 (75 %, 95 % CI 30–95 %) | 163.7 s | 163.7 s | 164.6 s | 0 % | 500 |
| 10240 B | fading ±3 dB around 9 dB | V7.1 Speed = V7.2 first pass | 0/4 (0 %, 95 % CI 0–49 %) | — s | — s | 68.2 s | 54 % | — |
| 10240 B | fading ±3 dB around 9 dB | V7.1 Automatic = V7.2 first pass | 1/4 (25 %, 95 % CI 5–70 %) | 101.7 s | 101.7 s | 108.4 s | 24 % | 805 |
| 10240 B | fading ±3 dB around 9 dB | V7.1 Reliability = V7.2 first pass | 4/4 (100 %, 95 % CI 51–100 %) | 163.7 s | 163.7 s | 226.1 s | 0 % | 500 |
