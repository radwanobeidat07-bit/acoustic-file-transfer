## Baseline — V7.2 air time, overhead and payload rate by size (analytic, first pass, no loss)

Computed from the real V7.2 plans (the bursts that would be played), incompressible data, first pass only (repair rounds add to this when bursts are lost). "Payload rate" = file bits / first-pass air time. Overhead = air time that is not coded file data: lead-in, preamble, header, frame fields, CRC, gaps, the file description (META), the TRAILER and proactive recovery packets.

| Size | Preference | Data mode | Packets + recovery | Bursts | First-pass air time | Payload rate | Recovery share | Other overhead |
|---|---|---|---|---|---|---|---|---|
| 50 B | Speed | one burst (DBPSK r½) | 1 + 0 | 1 | 1.7 s | 234 bit/s | 0 % | 59 % |
| 50 B | Automatic | one burst (DBPSK r½) | 1 + 0 | 1 | 1.7 s | 234 bit/s | 0 % | 59 % |
| 50 B | Reliability | one burst (DBPSK r½) | 1 + 0 | 2 | 3.3 s | 121 bit/s | 0 % | 79 % |
| 100 B | Speed | one burst (DBPSK r½) | 1 + 0 | 1 | 2.4 s | 337 bit/s | 0 % | 43 % |
| 100 B | Automatic | one burst (DBPSK r½) | 1 + 0 | 1 | 2.4 s | 337 bit/s | 0 % | 43 % |
| 100 B | Reliability | one burst (DBPSK r½) | 1 + 0 | 2 | 4.6 s | 173 bit/s | 0 % | 71 % |
| 512 B | Speed | DQPSK, rate 3/4 | 3 + 1 | 6 | 5.8 s | 709 bit/s | 23 % | 37 % |
| 512 B | Automatic | DQPSK, rate 1/2 | 3 + 2 | 7 | 10.2 s | 401 bit/s | 37 % | 29 % |
| 512 B | Reliability | DBPSK, rate 1/2 | 4 + 2 | 8 | 15.4 s | 266 bit/s | 33 % | 23 % |
| 1 KiB | Speed | DQPSK, rate 3/4 | 5 + 1 | 8 | 8.6 s | 949 bit/s | 16 % | 32 % |
| 1 KiB | Automatic | DQPSK, rate 1/2 | 5 + 2 | 9 | 14.2 s | 575 bit/s | 27 % | 25 % |
| 1 KiB | Reliability | DBPSK, rate 1/2 | 7 + 3 | 12 | 25.8 s | 317 bit/s | 29 % | 18 % |
| 1.41 KiB | Speed | DQPSK, rate 3/4 | 7 + 1 | 10 | 11.1 s | 1044 bit/s | 12 % | 30 % |
| 1.41 KiB | Automatic | DQPSK, rate 1/2 | 7 + 2 | 11 | 17.7 s | 654 bit/s | 22 % | 24 % |
| 1.41 KiB | Reliability | DBPSK, rate 1/2 | 10 + 4 | 16 | 35.0 s | 330 bit/s | 29 % | 16 % |
| 2 KiB | Speed | DQPSK, rate 3/4 | 9 + 2 | 13 | 15.6 s | 1048 bit/s | 17 % | 24 % |
| 2 KiB | Automatic | DQPSK, rate 1/2 | 9 + 3 | 14 | 24.2 s | 677 bit/s | 24 % | 20 % |
| 2 KiB | Reliability | DBPSK, rate 1/2 | 13 + 5 | 20 | 46.7 s | 351 bit/s | 27 % | 14 % |
| 5 KiB | Speed | DQPSK, rate 3/4 | 22 + 3 | 28 | 34.9 s | 1174 bit/s | 12 % | 23 % |
| 5 KiB | Automatic | DQPSK, rate 1/2 | 22 + 6 | 31 | 55.4 s | 740 bit/s | 21 % | 18 % |
| 5 KiB | Reliability | DBPSK, rate 1/2 | 32 + 12 | 47 | 113.1 s | 362 bit/s | 27 % | 13 % |
| 10 KiB | Speed | DQPSK, rate 3/4 | 43 + 6 | 53 | 68.2 s | 1201 bit/s | 12 % | 21 % |
| 10 KiB | Automatic | DQPSK, rate 1/2 | 43 + 12 | 59 | 108.4 s | 756 bit/s | 21 % | 16 % |
| 10 KiB | Reliability | DBPSK, rate 1/2 | 64 + 24 | 94 | 3.8 min | 362 bit/s | 27 % | 13 % |
| 50 KiB | Speed | DQPSK, rate 3/4 | 214 + 28 | 258 | 5.6 min | 1220 bit/s | 11 % | 21 % |
| 50 KiB | Automatic | DQPSK, rate 1/2 | 214 + 56 | 288 | 8.9 min | 768 bit/s | 20 % | 16 % |
| 50 KiB | Reliability | DBPSK, rate 1/2 | 320 + 120 | 468 | 18.9 min | 362 bit/s | 27 % | 13 % |
| 100 KiB | Speed | DQPSK, rate 3/4 | 427 + 56 | 514 | 11.2 min | 1222 bit/s | 11 % | 21 % |
| 100 KiB | Automatic | DQPSK, rate 1/2 | 427 + 112 | 573 | 17.7 min | 770 bit/s | 20 % | 15 % |
| 100 KiB | Reliability | DBPSK, rate 1/2 | 640 + 240 | 935 | 37.7 min | 362 bit/s | 27 % | 13 % |
| 512 KiB | Speed | DQPSK, rate 3/4 | 2185 + 276 | 2616 | 56.9 min | 1228 bit/s | 11 % | 21 % |
| 512 KiB | Automatic | DQPSK, rate 1/2 | 2185 + 552 | 2909 | 90.0 min | 776 bit/s | 20 % | 16 % |
| 512 KiB | Reliability | DBPSK, rate 1/2 | 3277 + 1217 | 4776 | 192.5 min | 363 bit/s | 27 % | 13 % |
| 1024 KiB | Speed | DQPSK, rate 3/4 | 4370 + 548 | 5227 | 113.8 min | 1229 bit/s | 11 % | 21 % |
| 1024 KiB | Automatic | DQPSK, rate 1/2 | 4370 + 1096 | 5809 | 179.8 min | 778 bit/s | 20 % | 16 % |
| 1024 KiB | Reliability | DBPSK, rate 1/2 | 6554 + 2454 | 9572 | 385.8 min | 362 bit/s | 27 % | 13 % |

**Per-burst fixed cost** (every V6 burst, any mode): preamble 91 ms + header 107 ms (DBPSK r½, repeated twice) + edge and gap 30 ms = 227 ms; plus a 120 ms lead-in per transmission. A 240-byte packet body takes 1120 ms in DQPSK r¾, 1680 ms in DQPSK r½, 3333 ms in DBPSK r½.

**Modem ceiling:** 32 carriers × 37.5 symbols/s: DQPSK 2400 bit/s raw → 1800 bit/s after rate-¾ coding (Speed), 1200 bit/s at rate ½ (Automatic); DBPSK rate ½ 600 bit/s (Reliability). Quiet control message (NEED, one group): 601 ms per copy.
