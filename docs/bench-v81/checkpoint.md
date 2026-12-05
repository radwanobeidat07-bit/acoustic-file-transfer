## Checkpoint threshold — when to hold the proactive recovery packets back (working reverse channel, random loss)

Each data or recovery burst is destroyed independently with the given probability (all passes); the reverse channel works. Every column uses the V8.1 profiles (Speed r⅔), so only the coordination differs: "V8" = the V7.2/V8 sender; "Never" = V8.1 without a checkpoint (the V8 first pass); 1 / 2 = checkpoint when the proactive recovery packets take at least that many listen windows. Times are medians (s): receiver verified · sender confirmed · sender transmission after verification.

| Preference | Size | Loss | V8 | V8.1 never | V8.1 ≥ 1 window | V8.1 ≥ 2 windows (default) |
|---|---|---|---|---|---|---|
| Speed | 1 KiB | 0 % | 8/8 · 7.3 · 10.5 · 2.4 | 8/8 · 7.3 · 10.5 · 2.5 | 8/8 · 7.3 · 10.5 · 2.5 | 8/8 · 7.3 · 10.5 · 2.5 |
| Speed | 1 KiB | 5 % | 8/8 · 7.3 · 10.5 · 2.5 | 8/8 · 7.3 · 10.5 · 2.5 | 8/8 · 7.3 · 10.5 · 2.4 | 8/8 · 7.3 · 10.5 · 2.5 |
| Speed | 1 KiB | 15 % | 8/8 · 8.7 · 10.5 · 1.7 | 8/8 · 8.7 · 10.5 · 1.7 | 8/8 · 8.8 · 10.5 · 1.7 | 8/8 · 8.8 · 10.5 · 1.7 |
| Speed | 5 KiB | 0 % | 8/8 · 33.1 · 39.3 · 5.5 | 8/8 · 33.1 · 39.3 · 5.5 | 8/8 · 33.1 · 34.8 · 0.9 | 8/8 · 33.1 · 39.3 · 5.5 |
| Speed | 5 KiB | 5 % | 8/8 · 33.8 · 39.3 · 4.7 | 8/8 · 33.8 · 39.3 · 4.7 | 8/8 · 35.1 · 37.6 · 0.9 | 8/8 · 33.8 · 39.3 · 4.7 |
| Speed | 5 KiB | 15 % | 8/8 · 43.0 · 46.6 · 2.8 | 8/8 · 43.0 · 46.6 · 2.8 | 8/8 · 42.4 · 44.8 · 2.4 | 8/8 · 43.0 · 46.6 · 2.8 |
| Automatic | 1 KiB | 0 % | 8/8 · 9.5 · 15.3 · 5.1 | 8/8 · 9.5 · 15.3 · 5.1 | 8/8 · 9.5 · 11.5 · 1.3 | 8/8 · 9.5 · 15.3 · 5.1 |
| Automatic | 1 KiB | 5 % | 8/8 · 9.5 · 15.3 · 5.1 | 8/8 · 9.5 · 15.3 · 5.1 | 8/8 · 9.4 · 11.5 · 1.3 | 8/8 · 9.5 · 15.3 · 5.1 |
| Automatic | 1 KiB | 15 % | 8/8 · 11.3 · 15.3 · 3.2 | 8/8 · 11.3 · 15.3 · 3.2 | 8/8 · 14.3 · 18.3 · 3.2 | 8/8 · 11.3 · 15.3 · 3.2 |
| Automatic | 5 KiB | 0 % | 8/8 · 42.9 · 56.4 · 12.7 | 8/8 · 42.9 · 56.4 · 12.7 | 8/8 · 42.9 · 45.0 · 1.3 | 8/8 · 42.9 · 45.0 · 1.3 |
| Automatic | 5 KiB | 5 % | 8/8 · 43.9 · 56.4 · 11.8 | 8/8 · 43.9 · 56.4 · 11.8 | 8/8 · 45.3 · 48.4 · 1.3 | 8/8 · 45.3 · 48.4 · 1.3 |
| Automatic | 5 KiB | 15 % | 8/8 · 51.5 · 56.4 · 4.2 | 8/8 · 51.5 · 56.4 · 4.2 | 8/8 · 54.4 · 57.4 · 3.2 | 8/8 · 54.4 · 57.4 · 3.2 |
| Reliability | 1 KiB | 0 % | 8/8 · 17.3 · 26.9 · 8.8 | 8/8 · 17.3 · 26.9 · 8.8 | 8/8 · 17.3 · 19.3 · 1.3 | 8/8 · 17.3 · 19.3 · 1.3 |
| Reliability | 1 KiB | 5 % | 8/8 · 17.3 · 26.9 · 8.9 | 8/8 · 17.3 · 26.9 · 8.8 | 8/8 · 17.3 · 19.3 · 1.3 | 8/8 · 17.3 · 19.3 · 1.3 |
| Reliability | 1 KiB | 15 % | 8/8 · 19.8 · 26.9 · 6.3 | 8/8 · 19.8 · 26.9 · 6.3 | 8/8 · 22.7 · 27.3 · 3.8 | 8/8 · 22.7 · 27.3 · 3.8 |
| Reliability | 5 KiB | 0 % | 8/8 · 81.8 · 114.2 · 31.5 | 8/8 · 81.8 · 114.2 · 31.5 | 8/8 · 81.8 · 83.9 · 1.3 | 8/8 · 81.8 · 83.9 · 1.3 |
| Reliability | 5 KiB | 5 % | 8/8 · 84.3 · 114.2 · 29.0 | 8/8 · 84.3 · 114.2 · 29.0 | 8/8 · 87.2 · 91.9 · 3.8 | 8/8 · 87.2 · 91.9 · 3.8 |
| Reliability | 5 KiB | 15 % | 8/8 · 95.7 · 114.2 · 17.7 | 8/8 · 95.7 · 114.2 · 17.7 | 8/8 · 98.6 · 101.9 · 3.8 | 8/8 · 98.6 · 101.9 · 3.8 |
