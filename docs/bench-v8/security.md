## Security — encryption overhead, air time and CPU; pairing cost

Incompressible data, file name "file.bin". Air time = first pass of the V7.2 plan for the plain file vs for the encrypted envelope (same preference). CPU = Node.js Web Crypto on the development PC (median of 5); phones are slower.

| Size | Preference | Plain air time | Encrypted air time | Added | Envelope overhead | Seal CPU | Open CPU |
|---|---|---|---|---|---|---|---|
| 50 B | Speed | 1.71 s | 3.97 s | +2.27 s (133 %) | 123 B | 1.7 ms | 1.6 ms |
| 50 B | Automatic | 1.71 s | 3.97 s | +2.27 s (133 %) | 123 B | 1.7 ms | 1.6 ms |
| 50 B | Reliability | 3.29 s | 7.83 s | +4.53 s (138 %) | 123 B | 1.7 ms | 1.6 ms |
| 1 KiB | Speed | 8.63 s | 9.75 s | +1.12 s (13 %) | 123 B | 2.3 ms | 1.2 ms |
| 1 KiB | Automatic | 14.25 s | 16.22 s | +1.97 s (14 %) | 123 B | 2.3 ms | 1.2 ms |
| 1 KiB | Reliability | 25.81 s | 28.97 s | +3.16 s (12 %) | 123 B | 2.3 ms | 1.2 ms |
| 1.41 KiB | Speed | 11.06 s | 12.18 s | +1.12 s (10 %) | 123 B | 2.1 ms | 1.1 ms |
| 1.41 KiB | Automatic | 17.66 s | 19.63 s | +1.97 s (11 %) | 123 B | 2.1 ms | 1.1 ms |
| 1.41 KiB | Reliability | 35.01 s | 37.81 s | +2.80 s (8 %) | 123 B | 2.1 ms | 1.1 ms |
| 5 KiB | Speed | 34.89 s | 36.33 s | +1.44 s (4 %) | 123 B | 1.5 ms | 1.1 ms |
| 5 KiB | Automatic | 55.38 s | 57.94 s | +2.56 s (5 %) | 123 B | 1.5 ms | 1.1 ms |
| 5 KiB | Reliability | 113.10 s | 118.41 s | +5.31 s (5 %) | 123 B | 1.5 ms | 1.1 ms |
| 10 KiB | Speed | 68.20 s | 70.18 s | +1.99 s (3 %) | 123 B | 1.8 ms | 1.1 ms |
| 10 KiB | Automatic | 108.39 s | 111.84 s | +3.45 s (3 %) | 123 B | 1.8 ms | 1.1 ms |
| 10 KiB | Reliability | 226.08 s | 233.14 s | +7.07 s (3 %) | 123 B | 1.8 ms | 1.1 ms |

**Pairing:** four quiet control messages, 6.2 s of air time with 24-byte device names (P1 974 ms, P2 2387 ms, P3 1934 ms, P4 947 ms), plus turnarounds; measured in the acoustic pairing test (tests/v8security.test.ts). Done once per device pair: encrypted transfers afterwards need no handshake.

**Authenticated repair messages:** +16 bytes per NEED/DONE: NEED (one group) 601 → 814 ms per copy, DONE 547 → 761 ms per copy (two copies per answer).
