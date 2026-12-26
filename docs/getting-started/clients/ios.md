# iOS

::: tip What Luker on iOS Provides
Runs Luker on iPhone and iPad (iOS 16.2+) as a self-signed **Full** standalone app or **Lite** remote client with Files app storage, Live Activities, and background keep-alive—or directly in Safari as a Home Screen web app.
:::

## Full vs Lite Editions

Luker ships two unsigned iOS packages that use separate bundle identifiers and can be installed side by side on the same iPhone or iPad:

| Edition | App Name | File Name | Built-in Local Server | Best For |
| --- | --- | --- | --- | --- |
| **Full** | `Luker` | `Luker-<version>-ios-unsigned.ipa` | Included (runs standalone on device and also supports switching to a remote server) | Standalone offline/local use on iPhone or iPad |
| **Lite** | `Luker Lite` | `Luker-<version>-ios-lite-unsigned.ipa` | Omitted (smaller package; connects exclusively to an existing remote or LAN Luker server) | Connecting to a Luker server running on your PC, NAS, or VPS |

> **Why is Luker not on the App Store?** Luker is licensed under AGPL-3.0, whose copy/modify/redistribute freedoms conflict with App Store distribution terms ([legal barrier to application stores](https://en.wikipedia.org/wiki/GNU_General_Public_License#Legal_barrier_to_application_stores)). Luker is therefore distributed on GitHub Releases as an unsigned `.ipa` that you sign with your own Apple ID.

## Option A: Install the Self-Signed App (iOS 16.2+)

### Requirements

- An iPhone or iPad running iOS 16.2 or later.
- A Windows PC or Mac for the initial AltStore or SideStore installation.
- An Apple ID (a free account works for 7-day signing; a paid Apple Developer account signs for 1 year).

### Step 1: Set Up AltStore or SideStore Using a Computer

1. On your Windows PC or Mac, install **AltStore Classic** from [altstore.io](https://altstore.io/) or **SideStore** from [sidestore.io](https://sidestore.io/) by following its desktop setup instructions.
2. Connect your iPhone or iPad with a USB cable, tap **Trust** on the device, and install **AltStore** or **SideStore** onto your device using your Apple ID.

### Step 2: Download the Luker IPA on Your iPhone or iPad

1. Open [GitHub Releases](https://github.com/funnycups/Luker/releases/latest) in Safari on your iPhone or iPad and expand **Assets**.
2. Tap to download `Luker-<version>-ios-unsigned.ipa` (**Full**) or `Luker-<version>-ios-lite-unsigned.ipa` (**Lite**) into your **Files** app.

### Step 3: Sign and Install the IPA

1. Open **AltStore** (with AltServer running on the same Wi-Fi or over USB) or **SideStore** (with its VPN enabled).
2. Switch to **My Apps**, tap the `+` button in the top-left corner, and pick the downloaded `.ipa` file from **Files**.
3. Sign in with your Apple ID if prompted. When prompted about app extensions, choose **Keep App Extensions** to enable Lock Screen Live Activities (uses 2 App IDs) or **Remove App Extensions** (uses 1 App ID).
4. Wait until **Luker** or **Luker Lite** appears under **My Apps**.

::: warning
A free Apple ID signature expires after 7 days and permits up to 3 self-signed apps per device. Open AltStore or SideStore and tap **Refresh All** before expiry (a paid Apple Developer account keeps signatures valid for 1 year).
:::

### Step 4: Trust the Certificate and Enable Developer Mode

1. Open iOS **Settings → General → VPN & Device Management**, tap your Apple ID under **Developer App**, tap **Trust**, and confirm.
2. If iOS prompts for Developer Mode, open **Settings → Privacy & Security → Developer Mode**, turn it on, restart the device, and tap **Turn On** after reboot.

### Step 5: Launch and Configure Server Address

- **Full**: open **Luker** on your Home Screen. The local server starts automatically (first launch prepares local files) and loads the full interface. Open [API Connections](/core/connections#saving-connection-profiles) to save your first API profile.
- **Lite**: open **Luker Lite**, enter your LAN or remote `http://` or `https://` Luker server URL (for example `http://192.168.1.23:8000`) on the first-launch screen, and save. Subsequent launches connect directly to the saved server.

To switch servers or edit the saved address on either edition at any time, open **User Settings → Notifications & Runtime → App & Background Execution → Server Address**, tap **Endpoint** in the top row of **User Settings**, long-press the app icon on the Home Screen, or press `Cmd+Shift+E` or `Cmd+,` on a hardware keyboard.

## Option B: Use Safari Without Signing (Add to Home Screen)

1. Run Luker on a computer or server with [LAN Access](/getting-started/deployment/lan-access) or [Remote Access](/getting-started/deployment/remote-access) enabled.
2. Open Safari on your iPhone or iPad and enter the host address (such as `http://192.168.1.23:8000` on LAN, or your `https://` domain remotely).
3. Tap the **Share** button, tap **Add to Home Screen**, confirm the name, and tap **Add**.
4. Launch **Luker** from the Home Screen icon to run it in a standalone window without Safari's address bar.

## Data Directory

When running **Full** with the built-in local server, Luker stores chats, backups, `config.yaml`, plugins, and extensions directly inside the system **Files** app:

- **iPhone**: **Files → On My iPhone → Luker**
- **iPad**: **Files → On My iPad → Luker**

Open **User Settings → Account → Storage** to inspect **Data directory** and tap **Open in Files** to jump straight to that folder. You can copy, back up, or edit files inside **Files**, or connect via USB cable and access the **Luker** folder through **Finder** on macOS or **Apple Devices** on Windows.

When running **Lite** or connected to a custom remote server address, local data directory controls stay hidden. Updating over an existing install with the same Apple ID preserves your data; deleting the app removes its local **Luker** folder, so [back up your data](/core/settings/user-settings#backup-migration-and-storage) beforehand if changing signing Apple IDs.

## Background Generation, Live Activities, and iPad Support

- **Background keep-alive & Live Activities**: enable **User Settings → Notifications & Runtime → App & Background Execution → Background keep-alive on mobile**. Silent audio mixes alongside other audio to keep active requests alive (subject to iOS scheduling), and a Live Activity on the Lock Screen and Dynamic Island displays character name, elapsed time, character count, and a live preview.
- **Completion notifications**: enable **Generation Complete Notification** under **User Settings → Notifications & Runtime → Notifications & Sounds**, and pick **Status only** or **Include message content** under **Notification Detail**.
- **iPad multitasking**: supports all four orientations as well as Split View and Slide Over, automatically resizing floating panels to stay inside the active window.
- **Crash diagnostics**: if startup fails or exits unexpectedly, Luker offers to export a diagnostics bundle containing native logs, crash reports, performance metrics, web console logs, and local server logs (**Full**).

## Related Pages

- [LAN Access](/getting-started/deployment/lan-access) — reach Luker from devices on the same network
- [Remote Access](/getting-started/deployment/remote-access) — reach Luker from outside your network
- [Android App](/getting-started/clients/android) — the app for Android
- [HarmonyOS App](/getting-started/clients/harmonyos) — the app for HarmonyOS
- [Desktop App](/getting-started/clients/desktop) — the app for desktop
