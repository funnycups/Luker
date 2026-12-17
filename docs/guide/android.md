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

To switch servers or edit the saved address on either edition, open **User Settings** → **Notifications & Runtime** → **App & Background Execution** → **Server Address**, tap **Endpoint** in the top row of **User Settings**, or use the notification's **Endpoint** action.

Turn on **Background keep-alive on mobile** under **User Settings** → **Notifications & Runtime** → **App & Background Execution** to maintain active requests in the background for both local and remote server connections.

## Data Directory

When running the **Full** edition with the built-in local server, Luker lets you choose where to store its local data, including chats, backups, server configuration, plugins, and extensions. When using **Lite** or connected to a custom remote server address, local data directory options are hidden.

On the first launch of **Full**, Luker displays a storage setup screen with two choices:

- **App private storage** — ready to use immediately with no extra file permission; Android clears this data when the app is uninstalled.
- **Custom folder** — stores data in a folder on your device's internal shared storage so files are visible in file managers and remain on disk after uninstalling the app. Tap **Choose folder…**, grant file access permission when prompted, select a subfolder such as `Documents/Luker`, and tap **Start Luker**.

Custom folders must reside on internal shared storage and cannot be the storage root, top-level shared folders such as `Documents`, `Download`, `DCIM`, or `Pictures`, removable SD cards, or external drives. Luker manages the selected folder exclusively, accepts either an empty folder or an existing Luker data folder, and automatically excludes it from the system gallery.

### Changing the Data Directory

Open **User Settings** → **Account** → **Storage**, find **Data directory**, and tap **Change**. When currently using a custom folder, choose either **Choose another folder…** or **Move back to app private storage**.

- Selecting an empty folder prompts **Move and Restart**: Luker verifies free space, copies chats, backups, server configuration, plugins, and extensions to the destination, restarts, and cleans up the previous folder after the move completes. Browser sign-in state and cache stay in place; if user accounts are enabled, sign in again after moving.
- Selecting an existing Luker data folder prompts **Use and Restart**: Luker switches to that folder directly and restarts, leaving the previous folder untouched.

If the configured custom folder lacks permission or is unavailable at startup, Luker opens a recovery screen with **Grant permission**, **Retry**, **Choose another folder**, or **Quit**, waiting until the directory is accessible again.

When uninstalling Luker while using a custom folder, your data remains on disk; after reinstalling, choose **Custom folder** during first launch and select the same folder to continue using it.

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
