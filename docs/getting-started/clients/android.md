# Android App

::: tip What the Android App Provides
Runs Luker natively on Android in either **Full** edition (built-in local server plus remote server support) or **Lite** edition (compact remote-only client), with background keep-alive and selectable local storage.
:::

## Full vs Lite Editions

Luker provides Android APKs in two editions that use separate package identifiers and can be installed side by side on the same device:

| Edition | App Name | File Name | Built-in Local Server | Best For |
| --- | --- | --- | --- | --- |
| **Full** | `Luker` | `app-arm64-v8a-release.apk` (recommended for most modern phones; also `armeabi-v7a`, `x86_64`, and `universal`) | Included (runs standalone on your phone and can also connect to a remote server) | Standalone local use directly on Android |
| **Lite** | `Luker Lite` | `Luker-<version>-android-lite.apk` | Omitted (smaller universal APK; connects exclusively to an existing LAN or remote server) | Connecting to a Luker server running on your PC, NAS, or VPS |

## Step 1: Download the APK

On your Android phone, open [GitHub Releases](https://github.com/funnycups/Luker/releases/latest) in a browser, expand **Assets**, and download one APK:

| Edition | File Name | Target Devices |
| --- | --- | --- |
| Full (`Luker`) | `app-arm64-v8a-release.apk` | Most modern 64-bit Android phones |
| Full (`Luker`) | `app-armeabi-v7a-release.apk` | Older 32-bit ARM devices |
| Full (`Luker`) | `app-x86_64-release.apk` | x86_64 tablets and emulators |
| Full (`Luker`) | `app-universal-release.apk` | Universal package covering all architectures |
| Lite (`Luker Lite`) | `Luker-<version>-android-lite.apk` | Universal remote-only client |

## Step 2: Allow Unknown Sources and Install

1. Open your phone's **Files** app or browser **Downloads** list and tap the downloaded `.apk`.
2. If Android displays an "unknown sources" security prompt, tap **Settings**, turn on **Allow from this source** for your browser or file manager, then navigate back.
3. Tap **Install** and wait until installation completes.

## Step 3: Complete First-Launch Setup

- **Full**: tap **Open**. Choose **App private storage** (ready immediately with no file permissions) or **Custom folder** (tap **Choose folder…**, grant file access permission when prompted, pick a subfolder such as `Documents/Luker`, then tap **Start Luker**). The built-in server starts and opens the full interface; configure your model in [API Connections](/core/connections#saving-connection-profiles).
- **Lite**: tap **Open**, enter your LAN or remote `http://` or `https://` Luker server URL (such as `http://192.168.1.23:8000`) on the welcome screen, and save. Subsequent launches connect directly to the saved server.

## Step 4: Enable Background Keep-Alive and Switch Endpoints

- **Background keep-alive**: open **User Settings → Notifications & Runtime → App & Background Execution** and turn on **Background keep-alive on mobile** so active replies stay alive while switching apps for both local and remote connections.
- **Switch server address**: open **User Settings → Notifications & Runtime → App & Background Execution → Server Address**, tap **Endpoint** in the top row of **User Settings**, or use the notification's **Endpoint** action.

## Data Directory

When running **Full** with the built-in local server, Luker stores chats, backups, `config.yaml`, plugins, and extensions inside your selected storage location. When running **Lite** or connected to a custom remote server address, local data directory options stay hidden.

- **App private storage** — ready immediately; Android clears this data when the app is uninstalled.
- **Custom folder** — stores data in a subfolder on internal shared storage (such as `Documents/Luker`) so files remain visible in file managers and survive app uninstallation. Custom folders must reside on internal shared storage and cannot be the storage root, top-level shared folders (`Documents`, `Download`, `DCIM`, `Pictures`), removable SD cards, or external drives. Luker excludes the folder from the system gallery automatically.

### Changing the Data Directory

Open **User Settings → Account → Storage**, find **Data directory**, and tap **Change** (when using a custom folder, choose **Choose another folder…** or **Move back to app private storage**):

- Selecting an **empty folder** prompts **Move and Restart**: Luker verifies free space, moves chats, backups, `config.yaml`, plugins, and extensions to the destination, restarts, and removes the old folder. Sign in again if user accounts are enabled.
- Selecting an **existing Luker data folder** prompts **Use and Restart**: Luker switches directly to that folder and restarts, leaving the previous folder intact.

If a custom folder loses permission or becomes unavailable at startup, Luker opens a recovery screen with **Grant permission**, **Retry**, **Choose another folder**, and **Quit**. After reinstalling Luker while keeping a custom folder on disk, pick **Custom folder** on first launch and select the same folder to resume.

## Mobile Optimizations and Desktop Parity

The Android app provides full feature parity with desktop Luker (multiple API connections, character cards, world info, presets, and extensions) with touch-adapted dialogs, virtual keyboard stabilization, CJK IME composition support, swipe refinement, and startup memory optimizations.

::: warning
Very large chat archives or character libraries load slower on constrained mobile memory than on desktop. Clean up unused media and archives periodically via [Storage Inspector](/operations/sync/storage-inspector).
:::

## Related Pages

- [Quick Start](/getting-started/quick-start) — Complete installation and first-chat guide
- [Configuration](/getting-started/deployment/configuration) — Configuration reference
