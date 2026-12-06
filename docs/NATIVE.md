# Native apps (V10): status and build instructions

**Status: project scaffolding only. No native build has been produced or tested.** This machine has no JDK, Android SDK, Gradle, Xcode or macOS, so neither an APK nor an iOS app could be built. Nothing in this document has run on a phone as a native app.

The ordinary product remains the installable web app (PWA): load it once over HTTPS, then it works offline (service worker, manifest).

## What exists

| Target | State | Location |
|---|---|---|
| Android | Capacitor 9 project generated; microphone permissions set; **INTERNET permission removed** (the app is bundled; all device-to-device communication is acoustic) | `android/` |
| iOS | Capacitor 9 project generated (Swift Package Manager); `NSMicrophoneUsageDescription` set | `ios/` |
| Windows / macOS / Linux desktop | not scaffolded; the PWA installs from Chrome or Edge as a desktop app | — |

Both native projects wrap the same web build (`dist/`), so the modem, protocol and tests are shared: there is no second modem implementation to keep in sync.

## Build an Android development APK

Prerequisites: Android Studio (it brings a JDK and the Android SDK), Node 20+.

```
npm install
npm run native:android      # builds the web app, copies it into android/, opens Android Studio
```

In Android Studio: Build → Build Bundle(s) / APK(s) → Build APK(s). Install the debug APK on a phone with USB debugging enabled. On first use the app asks for microphone permission when you start listening.

Notes:
- Live reload during development needs network access: add `<uses-permission android:name="android.permission.INTERNET" />` back to `android/app/src/main/AndroidManifest.xml` temporarily. Do not ship it.
- Capacitor's WebView forwards the page's microphone request to the Android runtime permission. This has **not** been verified on a device. Check it first (Home → Receive must reach "Ready").

## Build for iOS

Prerequisites: a Mac with Xcode 16+, an Apple developer account for signing, an iPhone for testing.

```
npm install
npm run native:ios          # builds, syncs into ios/, opens Xcode
```

In Xcode: select the App target → Signing & Capabilities → choose your team, then run on a connected iPhone.

Things to verify on the device (not done):
- WKWebView microphone capture (iOS 14.3+). The microphone permission text comes from `ios/App/App/Info.plist`.
- The web app's audio-session handling (`src/audio/`) was written for Safari. In WKWebView, check the play-and-record behaviour (no "AudioSession category is not compatible with audio capture" error) and that playback is not routed to the earpiece.
- Background behaviour: like Safari, a backgrounded app stops capturing. Keep both apps in the foreground.

## Keeping the native projects current

After changing the web app: `npm run native:sync` (builds and copies `dist/` into both projects). The copied web files (`android/app/src/main/assets/public`, `ios/App/App/public`) are not committed.

## Known gaps

- No signed builds, store listings or release configuration (by design: publishing needs the owner's accounts and decisions).
- The generated projects still use Capacitor's default launcher icons and splash screens. Replace them with the app icon (for example with `@capacitor/assets` from `public/` icons) before any release.
- No native audio code: everything runs in the WebView's Web Audio. Native audio APIs (lower latency, exact timestamps for ranging and clock estimation) are future work.
- `npm audit` reports a high-severity advisory in `tar`, a dependency of the **development-only** Capacitor CLI used to generate these projects. It is not part of the app. Upgrade `@capacitor/cli` when a release depends on a fixed `tar`.
