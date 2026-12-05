## Reverse channel dead (the sender never hears the receiver): stopping and transmission after verification

Forward channel steady 20 dB with one data packet destroyed in the first pass; the receiver's replies never reach the sender. The receiver can still rebuild the file (recovery packets); the sender can never confirm it and must end with "delivery unconfirmed".

| Size | Preference | Version | Delivered | Sender stopped (median) | Sent after verify (median) | Final state |
|---|---|---|---|---|---|---|
| 1 KiB | Speed | V7.2 / V8 | 4/4 (100 %, 95 % CI 51–100 %) | 40.3 s | 16.2 s | unconfirmed |
| 1 KiB | Speed | V8.1 | 4/4 (100 %, 95 % CI 51–100 %) | 37.8 s | 15.7 s | unconfirmed |
| 1 KiB | Automatic | V7.2 / V8 | 4/4 (100 %, 95 % CI 51–100 %) | 49.4 s | 22.1 s | unconfirmed |
| 1 KiB | Automatic | V8.1 | 4/4 (100 %, 95 % CI 51–100 %) | 46.2 s | 21.5 s | unconfirmed |
| 1 KiB | Reliability | V7.2 / V8 | 4/4 (100 %, 95 % CI 51–100 %) | 59.2 s | 23.4 s | unconfirmed |
| 1 KiB | Reliability | V8.1 | 4/4 (100 %, 95 % CI 51–100 %) | 60.2 s | 22.9 s | unconfirmed |
| 5 KiB | Speed | V7.2 / V8 | 4/4 (100 %, 95 % CI 51–100 %) | 88.0 s | 40.4 s | unconfirmed |
| 5 KiB | Speed | V8.1 | 4/4 (100 %, 95 % CI 51–100 %) | 88.1 s | 40.2 s | unconfirmed |
| 5 KiB | Automatic | V7.2 / V8 | 4/4 (100 %, 95 % CI 51–100 %) | 119.2 s | 58.4 s | unconfirmed |
| 5 KiB | Automatic | V8.1 | 4/4 (100 %, 95 % CI 51–100 %) | 120.1 s | 57.9 s | unconfirmed |
| 5 KiB | Reliability | V7.2 / V8 | 4/4 (100 %, 95 % CI 51–100 %) | 184.3 s | 83.9 s | unconfirmed |
| 5 KiB | Reliability | V8.1 | 4/4 (100 %, 95 % CI 51–100 %) | 185.2 s | 83.4 s | unconfirmed |
