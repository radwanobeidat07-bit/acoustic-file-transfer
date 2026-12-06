# Version status

| | |
|---|---|
| Application version | **9.2.0** (shown as `v9.2 · <build>` at the top of every screen, including phones) |
| APP frame protocol | version 1, feature level 9.2 |
| File transfer modem | V6 quiet modem with the V7.1–V8.2 transfer layer, **unchanged since V8.2** apart from the additive APP frame type |
| State | committed locally; **not pushed or deployed** |
| Physical validation | **pending**: no V9.0, V9.1 or V9.2 feature has been tested between a real laptop and phone |

## What each release is

| Release | Status | Notes |
|---|---|---|
| 8.2.0 | last physically validated release | direct quiet file transfer, laptop ↔ phone |
| 9.0.0 | deployed (a1e868e) | messaging, discovery, games, ranging over APP frames; simulation only |
| 9.1.0 | deployed (81f7428) | continuation sprint; simulation only |
| 9.2.0 | local | connectivity, discovery and receiver recovery; diagnostics; visible version; safe updates |

V10 (native apps) and V11 are **not** complete: only unbuilt Capacitor scaffolding exists (docs/NATIVE.md).

## How to check which build a device runs

1. The badge at the top of every screen shows `v9.2 · <build>`, where the build is the git commit.
2. Settings → About this version lists the version, build, date, protocol level, modems, whether the offline copy is active, and the latest deployed build.
3. Every copied diagnostic report (Lab → Diagnostics, Home → Receive reports) starts with the same build block.
4. Two devices are compatible for the two-way connection check when both show v9.2 or later. File transfer works with V8.2 and later.

If a newer build is deployed, a bar says so and offers "Reload to update". Reloading replaces only cached application files: settings, messages, trusted devices and keys stay.
