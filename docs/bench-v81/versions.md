## Cross-version comparison, 50 B … 50 KiB (two-way where the transfer uses feedback)

V6 = one-way V6/V7 Automatic, no recovery packets, no feedback. "V7.2 / V8" = the V8 direct quiet transfer (an unencrypted V8 transfer is the V7.2 transmission). V8.1 = this version. Files that fit one burst (50 B, 100 B) are sent one-way in every version (no feedback; identical in V8 and V8.1). Delivered = the receiver verified the SHA-256 (a wrong file never occurred unless the "wrong" column says otherwise). Confirmed = the sender heard DONE. Times are medians over the delivered / confirmed trials; "after verify" = sender transmission time after the receiver had verified.

| Size | Channel | Version | Delivered | Confirmed | Verified at (median) | Sender stopped (median) | Sent after verify (median / max) | Wrong |
|---|---|---|---|---|---|---|---|---|
| 50 B | steady 20 dB | V6 (one-way) | 6/6 (100 %, 95 % CI 61–100 %) | — | 1.8 s | — | — | 0 |
| 50 B | steady 20 dB | V7.2 / V8 Speed (one burst) | 6/6 (100 %, 95 % CI 61–100 %) | — | 1.8 s | — | — | 0 |
| 50 B | steady 20 dB | V7.2 / V8 Automatic (one burst) | 6/6 (100 %, 95 % CI 61–100 %) | — | 1.8 s | — | — | 0 |
| 50 B | steady 20 dB | V7.2 / V8 Reliability (one burst) | 6/6 (100 %, 95 % CI 61–100 %) | — | 1.8 s | — | — | 0 |
| 50 B | steady 20 dB | V8.1 Speed (one burst) | 6/6 (100 %, 95 % CI 61–100 %) | — | 1.8 s | — | — | 0 |
| 50 B | steady 20 dB | V8.1 Automatic (one burst) | 6/6 (100 %, 95 % CI 61–100 %) | — | 1.8 s | — | — | 0 |
| 50 B | steady 20 dB | V8.1 Reliability (one burst) | 6/6 (100 %, 95 % CI 61–100 %) | — | 1.8 s | — | — | 0 |
| 50 B | fading ±3 dB around 8 dB | V6 (one-way) | 6/6 (100 %, 95 % CI 61–100 %) | — | 1.8 s | — | — | 0 |
| 50 B | fading ±3 dB around 8 dB | V7.2 / V8 Speed (one burst) | 6/6 (100 %, 95 % CI 61–100 %) | — | 1.8 s | — | — | 0 |
| 50 B | fading ±3 dB around 8 dB | V7.2 / V8 Automatic (one burst) | 6/6 (100 %, 95 % CI 61–100 %) | — | 1.8 s | — | — | 0 |
| 50 B | fading ±3 dB around 8 dB | V7.2 / V8 Reliability (one burst) | 6/6 (100 %, 95 % CI 61–100 %) | — | 1.8 s | — | — | 0 |
| 50 B | fading ±3 dB around 8 dB | V8.1 Speed (one burst) | 6/6 (100 %, 95 % CI 61–100 %) | — | 1.8 s | — | — | 0 |
| 50 B | fading ±3 dB around 8 dB | V8.1 Automatic (one burst) | 6/6 (100 %, 95 % CI 61–100 %) | — | 1.8 s | — | — | 0 |
| 50 B | fading ±3 dB around 8 dB | V8.1 Reliability (one burst) | 6/6 (100 %, 95 % CI 61–100 %) | — | 1.8 s | — | — | 0 |
| 100 B | steady 20 dB | V6 (one-way) | 6/6 (100 %, 95 % CI 61–100 %) | — | 2.4 s | — | — | 0 |
| 100 B | steady 20 dB | V7.2 / V8 Speed (one burst) | 6/6 (100 %, 95 % CI 61–100 %) | — | 2.4 s | — | — | 0 |
| 100 B | steady 20 dB | V7.2 / V8 Automatic (one burst) | 6/6 (100 %, 95 % CI 61–100 %) | — | 2.4 s | — | — | 0 |
| 100 B | steady 20 dB | V7.2 / V8 Reliability (one burst) | 6/6 (100 %, 95 % CI 61–100 %) | — | 2.4 s | — | — | 0 |
| 100 B | steady 20 dB | V8.1 Speed (one burst) | 6/6 (100 %, 95 % CI 61–100 %) | — | 2.4 s | — | — | 0 |
| 100 B | steady 20 dB | V8.1 Automatic (one burst) | 6/6 (100 %, 95 % CI 61–100 %) | — | 2.4 s | — | — | 0 |
| 100 B | steady 20 dB | V8.1 Reliability (one burst) | 6/6 (100 %, 95 % CI 61–100 %) | — | 2.4 s | — | — | 0 |
| 100 B | fading ±3 dB around 8 dB | V6 (one-way) | 6/6 (100 %, 95 % CI 61–100 %) | — | 2.4 s | — | — | 0 |
| 100 B | fading ±3 dB around 8 dB | V7.2 / V8 Speed (one burst) | 6/6 (100 %, 95 % CI 61–100 %) | — | 2.4 s | — | — | 0 |
| 100 B | fading ±3 dB around 8 dB | V7.2 / V8 Automatic (one burst) | 6/6 (100 %, 95 % CI 61–100 %) | — | 2.4 s | — | — | 0 |
| 100 B | fading ±3 dB around 8 dB | V7.2 / V8 Reliability (one burst) | 6/6 (100 %, 95 % CI 61–100 %) | — | 2.4 s | — | — | 0 |
| 100 B | fading ±3 dB around 8 dB | V8.1 Speed (one burst) | 6/6 (100 %, 95 % CI 61–100 %) | — | 2.4 s | — | — | 0 |
| 100 B | fading ±3 dB around 8 dB | V8.1 Automatic (one burst) | 6/6 (100 %, 95 % CI 61–100 %) | — | 2.4 s | — | — | 0 |
| 100 B | fading ±3 dB around 8 dB | V8.1 Reliability (one burst) | 6/6 (100 %, 95 % CI 61–100 %) | — | 2.4 s | — | — | 0 |
| 512 B | steady 20 dB | V6 (one-way) | 6/6 (100 %, 95 % CI 61–100 %) | — | 5.5 s | — | — | 0 |
| 512 B | steady 20 dB | V7.2 / V8 Speed | 6/6 (100 %, 95 % CI 61–100 %) | 6/6 (100 %, 95 % CI 61–100 %) | 3.8 s | 7.0 s | 2.3 / 2.3 s | 0 |
| 512 B | steady 20 dB | V7.2 / V8 Automatic | 6/6 (100 %, 95 % CI 61–100 %) | 6/6 (100 %, 95 % CI 61–100 %) | 5.4 s | 11.3 s | 5.1 / 5.1 s | 0 |
| 512 B | steady 20 dB | V7.2 / V8 Reliability | 6/6 (100 %, 95 % CI 61–100 %) | 6/6 (100 %, 95 % CI 61–100 %) | 9.4 s | 16.5 s | 6.3 / 6.3 s | 0 |
| 512 B | steady 20 dB | V8.1 Speed | 6/6 (100 %, 95 % CI 61–100 %) | 6/6 (100 %, 95 % CI 61–100 %) | 4.1 s | 7.4 s | 2.5 / 2.5 s | 0 |
| 512 B | steady 20 dB | V8.1 Automatic | 6/6 (100 %, 95 % CI 61–100 %) | 6/6 (100 %, 95 % CI 61–100 %) | 5.4 s | 11.3 s | 5.1 / 5.1 s | 0 |
| 512 B | steady 20 dB | V8.1 Reliability | 6/6 (100 %, 95 % CI 61–100 %) | 6/6 (100 %, 95 % CI 61–100 %) | 9.4 s | 11.5 s | 1.3 / 1.3 s | 0 |
| 512 B | fading ±3 dB around 8 dB | V6 (one-way) | 4/6 (67 %, 95 % CI 30–90 %) | — | 5.5 s | — | — | 0 |
| 512 B | fading ±3 dB around 8 dB | V7.2 / V8 Speed | 6/6 (100 %, 95 % CI 61–100 %) | 6/6 (100 %, 95 % CI 61–100 %) | 13.5 s | 19.0 s | 4.7 / 4.9 s | 0 |
| 512 B | fading ±3 dB around 8 dB | V7.2 / V8 Automatic | 6/6 (100 %, 95 % CI 61–100 %) | 6/6 (100 %, 95 % CI 61–100 %) | 7.3 s | 11.3 s | 3.2 / 3.7 s | 0 |
| 512 B | fading ±3 dB around 8 dB | V7.2 / V8 Reliability | 6/6 (100 %, 95 % CI 61–100 %) | 6/6 (100 %, 95 % CI 61–100 %) | 9.3 s | 16.5 s | 6.3 / 6.9 s | 0 |
| 512 B | fading ±3 dB around 8 dB | V8.1 Speed | 6/6 (100 %, 95 % CI 61–100 %) | 6/6 (100 %, 95 % CI 61–100 %) | 13.9 s | 17.5 s | 3.7 / 4.9 s | 0 |
| 512 B | fading ±3 dB around 8 dB | V8.1 Automatic | 6/6 (100 %, 95 % CI 61–100 %) | 6/6 (100 %, 95 % CI 61–100 %) | 7.3 s | 11.3 s | 3.2 / 3.7 s | 0 |
| 512 B | fading ±3 dB around 8 dB | V8.1 Reliability | 6/6 (100 %, 95 % CI 61–100 %) | 6/6 (100 %, 95 % CI 61–100 %) | 9.3 s | 11.5 s | 1.3 / 1.3 s | 0 |
| 1 KiB | steady 20 dB | V6 (one-way) | 6/6 (100 %, 95 % CI 61–100 %) | — | 9.5 s | — | — | 0 |
| 1 KiB | steady 20 dB | V7.2 / V8 Speed | 6/6 (100 %, 95 % CI 61–100 %) | 6/6 (100 %, 95 % CI 61–100 %) | 6.7 s | 9.8 s | 2.3 / 2.3 s | 0 |
| 1 KiB | steady 20 dB | V7.2 / V8 Automatic | 6/6 (100 %, 95 % CI 61–100 %) | 6/6 (100 %, 95 % CI 61–100 %) | 9.5 s | 15.4 s | 5.1 / 5.1 s | 0 |
| 1 KiB | steady 20 dB | V7.2 / V8 Reliability | 6/6 (100 %, 95 % CI 61–100 %) | 6/6 (100 %, 95 % CI 61–100 %) | 17.3 s | 26.9 s | 8.8 / 8.9 s | 0 |
| 1 KiB | steady 20 dB | V8.1 Speed | 6/6 (100 %, 95 % CI 61–100 %) | 6/6 (100 %, 95 % CI 61–100 %) | 7.3 s | 10.5 s | 2.4 / 2.5 s | 0 |
| 1 KiB | steady 20 dB | V8.1 Automatic | 6/6 (100 %, 95 % CI 61–100 %) | 6/6 (100 %, 95 % CI 61–100 %) | 9.5 s | 15.4 s | 5.1 / 5.1 s | 0 |
| 1 KiB | steady 20 dB | V8.1 Reliability | 6/6 (100 %, 95 % CI 61–100 %) | 6/6 (100 %, 95 % CI 61–100 %) | 17.3 s | 19.4 s | 1.3 / 1.3 s | 0 |
| 1 KiB | fading ±3 dB around 8 dB | V6 (one-way) | 2/6 (33 %, 95 % CI 10–70 %) | — | 9.5 s | — | — | 0 |
| 1 KiB | fading ±3 dB around 8 dB | V7.2 / V8 Speed | 6/6 (100 %, 95 % CI 61–100 %) | 6/6 (100 %, 95 % CI 61–100 %) | 24.3 s | 30.0 s | 4.9 / 8.5 s | 0 |
| 1 KiB | fading ±3 dB around 8 dB | V7.2 / V8 Automatic | 6/6 (100 %, 95 % CI 61–100 %) | 6/6 (100 %, 95 % CI 61–100 %) | 16.5 s | 20.4 s | 4.0 / 4.9 s | 0 |
| 1 KiB | fading ±3 dB around 8 dB | V7.2 / V8 Reliability | 6/6 (100 %, 95 % CI 61–100 %) | 6/6 (100 %, 95 % CI 61–100 %) | 17.3 s | 26.9 s | 8.9 / 9.4 s | 0 |
| 1 KiB | fading ±3 dB around 8 dB | V8.1 Speed | 6/6 (100 %, 95 % CI 61–100 %) | 6/6 (100 %, 95 % CI 61–100 %) | 19.5 s | 24.4 s | 3.8 / 4.9 s | 0 |
| 1 KiB | fading ±3 dB around 8 dB | V8.1 Automatic | 6/6 (100 %, 95 % CI 61–100 %) | 6/6 (100 %, 95 % CI 61–100 %) | 16.5 s | 20.4 s | 4.0 / 4.9 s | 0 |
| 1 KiB | fading ±3 dB around 8 dB | V8.1 Reliability | 6/6 (100 %, 95 % CI 61–100 %) | 6/6 (100 %, 95 % CI 61–100 %) | 17.3 s | 19.4 s | 1.3 / 10.3 s | 0 |
| 5 KiB | steady 20 dB | V6 (one-way) | 6/6 (100 %, 95 % CI 61–100 %) | — | 43.0 s | — | — | 0 |
| 5 KiB | steady 20 dB | V7.2 / V8 Speed | 6/6 (100 %, 95 % CI 61–100 %) | 6/6 (100 %, 95 % CI 61–100 %) | 30.2 s | 36.0 s | 5.0 / 5.0 s | 0 |
| 5 KiB | steady 20 dB | V7.2 / V8 Automatic | 6/6 (100 %, 95 % CI 61–100 %) | 6/6 (100 %, 95 % CI 61–100 %) | 42.9 s | 56.4 s | 12.7 / 12.7 s | 0 |
| 5 KiB | steady 20 dB | V7.2 / V8 Reliability | 6/6 (100 %, 95 % CI 61–100 %) | 6/6 (100 %, 95 % CI 61–100 %) | 81.8 s | 114.2 s | 31.5 / 31.6 s | 0 |
| 5 KiB | steady 20 dB | V8.1 Speed | 6/6 (100 %, 95 % CI 61–100 %) | 6/6 (100 %, 95 % CI 61–100 %) | 33.1 s | 39.4 s | 5.5 / 5.5 s | 0 |
| 5 KiB | steady 20 dB | V8.1 Automatic | 6/6 (100 %, 95 % CI 61–100 %) | 6/6 (100 %, 95 % CI 61–100 %) | 42.9 s | 45.0 s | 1.3 / 1.3 s | 0 |
| 5 KiB | steady 20 dB | V8.1 Reliability | 6/6 (100 %, 95 % CI 61–100 %) | 6/6 (100 %, 95 % CI 61–100 %) | 81.8 s | 83.9 s | 1.3 / 1.3 s | 0 |
| 5 KiB | fading ±3 dB around 8 dB | V6 (one-way) | 0/6 (0 %, 95 % CI 0–39 %) | — | — s | — | — | 0 |
| 5 KiB | fading ±3 dB around 8 dB | V7.2 / V8 Speed | 6/6 (100 %, 95 % CI 61–100 %) | 6/6 (100 %, 95 % CI 61–100 %) | 87.2 s | 93.8 s | 5.2 / 12.3 s | 0 |
| 5 KiB | fading ±3 dB around 8 dB | V7.2 / V8 Automatic | 6/6 (100 %, 95 % CI 61–100 %) | 6/6 (100 %, 95 % CI 61–100 %) | 82.2 s | 91.9 s | 6.7 / 9.0 s | 0 |
| 5 KiB | fading ±3 dB around 8 dB | V7.2 / V8 Reliability | 6/6 (100 %, 95 % CI 61–100 %) | 6/6 (100 %, 95 % CI 61–100 %) | 81.8 s | 114.2 s | 31.5 / 32.6 s | 0 |
| 5 KiB | fading ±3 dB around 8 dB | V8.1 Speed | 6/6 (100 %, 95 % CI 61–100 %) | 6/6 (100 %, 95 % CI 61–100 %) | 80.1 s | 85.8 s | 4.9 / 8.5 s | 0 |
| 5 KiB | fading ±3 dB around 8 dB | V8.1 Automatic | 6/6 (100 %, 95 % CI 61–100 %) | 6/6 (100 %, 95 % CI 61–100 %) | 71.9 s | 83.5 s | 4.9 / 17.1 s | 0 |
| 5 KiB | fading ±3 dB around 8 dB | V8.1 Reliability | 6/6 (100 %, 95 % CI 61–100 %) | 6/6 (100 %, 95 % CI 61–100 %) | 81.8 s | 89.2 s | 2.6 / 33.5 s | 0 |
| 10 KiB | steady 20 dB | V6 (one-way) | 6/6 (100 %, 95 % CI 61–100 %) | — | 84.6 s | — | — | 0 |
| 10 KiB | steady 20 dB | V7.2 / V8 Speed | 6/6 (100 %, 95 % CI 61–100 %) | 6/6 (100 %, 95 % CI 61–100 %) | 59.5 s | 69.3 s | 9.0 / 9.0 s | 0 |
| 10 KiB | steady 20 dB | V7.2 / V8 Automatic | 6/6 (100 %, 95 % CI 61–100 %) | 6/6 (100 %, 95 % CI 61–100 %) | 84.4 s | 109.4 s | 24.2 / 24.2 s | 0 |
| 10 KiB | steady 20 dB | V7.2 / V8 Reliability | 6/6 (100 %, 95 % CI 61–100 %) | 6/6 (100 %, 95 % CI 61–100 %) | 163.5 s | 227.0 s | 62.7 / 62.7 s | 0 |
| 10 KiB | steady 20 dB | V8.1 Speed | 6/6 (100 %, 95 % CI 61–100 %) | 6/6 (100 %, 95 % CI 61–100 %) | 65.2 s | 66.9 s | 0.9 / 1.0 s | 0 |
| 10 KiB | steady 20 dB | V8.1 Automatic | 6/6 (100 %, 95 % CI 61–100 %) | 6/6 (100 %, 95 % CI 61–100 %) | 84.4 s | 86.5 s | 1.3 / 1.3 s | 0 |
| 10 KiB | steady 20 dB | V8.1 Reliability | 6/6 (100 %, 95 % CI 61–100 %) | 6/6 (100 %, 95 % CI 61–100 %) | 163.5 s | 165.6 s | 1.3 / 1.3 s | 0 |
| 10 KiB | fading ±3 dB around 8 dB | V6 (one-way) | 0/6 (0 %, 95 % CI 0–39 %) | — | — s | — | — | 0 |
| 10 KiB | fading ±3 dB around 8 dB | V7.2 / V8 Speed | 6/6 (100 %, 95 % CI 61–100 %) | 6/6 (100 %, 95 % CI 61–100 %) | 170.2 s | 177.7 s | 8.5 / 12.1 s | 0 |
| 10 KiB | fading ±3 dB around 8 dB | V7.2 / V8 Automatic | 6/6 (100 %, 95 % CI 61–100 %) | 6/6 (100 %, 95 % CI 61–100 %) | 155.2 s | 168.0 s | 8.5 / 19.2 s | 0 |
| 10 KiB | fading ±3 dB around 8 dB | V7.2 / V8 Reliability | 6/6 (100 %, 95 % CI 61–100 %) | 6/6 (100 %, 95 % CI 61–100 %) | 167.2 s | 227.0 s | 58.9 / 62.7 s | 0 |
| 10 KiB | fading ±3 dB around 8 dB | V8.1 Speed | 6/6 (100 %, 95 % CI 61–100 %) | 6/6 (100 %, 95 % CI 61–100 %) | 173.1 s | 180.6 s | 4.9 / 8.5 s | 0 |
| 10 KiB | fading ±3 dB around 8 dB | V8.1 Automatic | 6/6 (100 %, 95 % CI 61–100 %) | 6/6 (100 %, 95 % CI 61–100 %) | 152.2 s | 159.8 s | 6.3 / 10.8 s | 0 |
| 10 KiB | fading ±3 dB around 8 dB | V8.1 Reliability | 6/6 (100 %, 95 % CI 61–100 %) | 6/6 (100 %, 95 % CI 61–100 %) | 170.2 s | 176.0 s | 3.8 / 6.4 s | 0 |
| 50 KiB | steady 20 dB | V6 (one-way) | 2/2 (100 %, 95 % CI 34–100 %) | — | 421.3 s | — | — | 0 |
| 50 KiB | steady 20 dB | V7.2 / V8 Speed | 2/2 (100 %, 95 % CI 34–100 %) | 2/2 (100 %, 95 % CI 34–100 %) | 296.2 s | 337.0 s | 40.1 / 40.1 s | 0 |
| 50 KiB | steady 20 dB | V7.2 / V8 Automatic | 2/2 (100 %, 95 % CI 34–100 %) | 2/2 (100 %, 95 % CI 34–100 %) | 420.5 s | 533.8 s | 112.5 / 112.5 s | 0 |
| 50 KiB | steady 20 dB | V7.2 / V8 Reliability | 2/2 (100 %, 95 % CI 34–100 %) | 2/2 (100 %, 95 % CI 34–100 %) | 817.2 s | 1131.6 s | 313.6 / 313.6 s | 0 |
| 50 KiB | steady 20 dB | V8.1 Speed | 2/2 (100 %, 95 % CI 34–100 %) | 2/2 (100 %, 95 % CI 34–100 %) | 324.7 s | 326.4 s | 1.0 / 1.0 s | 0 |
| 50 KiB | steady 20 dB | V8.1 Automatic | 2/2 (100 %, 95 % CI 34–100 %) | 2/2 (100 %, 95 % CI 34–100 %) | 420.5 s | 422.7 s | 1.3 / 1.3 s | 0 |
| 50 KiB | steady 20 dB | V8.1 Reliability | 2/2 (100 %, 95 % CI 34–100 %) | 2/2 (100 %, 95 % CI 34–100 %) | 817.2 s | 819.3 s | 1.3 / 1.3 s | 0 |
| 50 KiB | fading ±3 dB around 8 dB | V6 (one-way) | 0/2 (0 %, 95 % CI 0–66 %) | — | — s | — | — | 0 |
| 50 KiB | fading ±3 dB around 8 dB | V7.2 / V8 Speed | 2/2 (100 %, 95 % CI 34–100 %) | 2/2 (100 %, 95 % CI 34–100 %) | 812.7 s | 825.7 s | 12.2 / 19.4 s | 0 |
| 50 KiB | fading ±3 dB around 8 dB | V7.2 / V8 Automatic | 2/2 (100 %, 95 % CI 34–100 %) | 2/2 (100 %, 95 % CI 34–100 %) | 726.5 s | 741.2 s | 14.0 / 15.8 s | 0 |
| 50 KiB | fading ±3 dB around 8 dB | V7.2 / V8 Reliability | 2/2 (100 %, 95 % CI 34–100 %) | 2/2 (100 %, 95 % CI 34–100 %) | 852.8 s | 1135.3 s | 278.5 / 279.0 s | 0 |
| 50 KiB | fading ±3 dB around 8 dB | V8.1 Speed | 2/2 (100 %, 95 % CI 34–100 %) | 2/2 (100 %, 95 % CI 34–100 %) | 749.3 s | 762.3 s | 12.2 / 12.2 s | 0 |
| 50 KiB | fading ±3 dB around 8 dB | V8.1 Automatic | 2/2 (100 %, 95 % CI 34–100 %) | 2/2 (100 %, 95 % CI 34–100 %) | 726.0 s | 739.0 s | 12.2 / 19.4 s | 0 |
| 50 KiB | fading ±3 dB around 8 dB | V8.1 Reliability | 2/2 (100 %, 95 % CI 34–100 %) | 2/2 (100 %, 95 % CI 34–100 %) | 847.8 s | 987.5 s | 138.9 / 271.3 s | 0 |
