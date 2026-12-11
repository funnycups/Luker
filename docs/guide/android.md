# Android App

Luker provides Android APKs in two editions that use separate package identifiers and can be installed side by side:

- **Full** (`Luker`) — bundles the local Luker server and interface so the app runs standalone on your phone, and also supports connecting to a remote Luker server.
- **Lite** (`Luker Lite`) — omits the built-in server for a smaller download and connects exclusively to an existing remote Luker server.

## Download

Download the latest APK from the [GitHub Releases page](https://github.com/funnycups/Luker/releases/latest):

| Edition | File name | Notes |
| --- | --- | --- |
| Full (`Luker`) | `app-arm64-v8a-release.apk` | Recommended for most modern phones |
| Full (`Luker`) | `app-armeabi-v7a-release.apk` | 32-bit ARM devices |
| Full (`Luker`) | `app-x86_64-release.apk` | x86_64 devices and emulators |
| Full (`Luker`) | `app-universal-release.apk` | Universal package for all supported architectures |
| Lite (`Luker Lite`) | `Luker-<version>-android-lite.apk` | Single universal APK for connecting to a remote server |

Open the downloaded `.apk` file on your phone and follow the system prompts to install.

::: tip
On first install, Android may warn about "unknown sources." Allow installation from this source in your system settings.
:::

## Usage

- **Full**: automatically starts the built-in Luker server and loads the desktop-equivalent interface. Configure API connections, import character cards, and start chatting directly on the device.
- **Lite**: displays a welcome screen on first launch and prompts for your remote or LAN `http://` or `https://` Luker server URL. Subsequent launches connect directly to the saved server.

To switch servers or edit the saved address on either edition, open **User Settings** → **UI Theme** → **Server Address**, tap **Endpoint** in the top row of **User Settings**, or use the notification's **Endpoint** action.

Turn on **Background keep-alive on mobile** under **User Settings** → **UI Theme** to maintain active requests in the background for both local and remote server connections.

## Feature Differences from Desktop

The Android version is functionally equivalent to the desktop version. You can use all core features, including multiple API connections, character card management, world info, presets, and more.

Due to differences in screen size and interaction methods on mobile devices, some interface layouts are automatically adapted for mobile display.

## Mobile Optimizations

Luker includes several optimizations for mobile devices:

- **Virtual keyboard handling** — Prevents interface jumping when the keyboard appears
- **IME compatibility** — Properly handles CJK and other IME composition input
- **Dialog adaptation** — Dialogs and popups display correctly on small screens
- **Touch interaction improvements** — Reduces accidental swipe triggers and improves touch experience
- **Performance optimization** — Reduces resource loading pressure at startup, adapting to mobile device memory constraints

::: warning
Due to Android device performance and memory limitations, handling very large amounts of chat logs or character cards may be slightly slower than on desktop. It's recommended to periodically clean up unnecessary data.
:::

## Related Pages

- [Getting Started](/guide/getting-started) — Complete installation guide
- [Configuration](/guide/configuration) — Configuration reference
