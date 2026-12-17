# iOS

Luker runs on iPhone and iPad through an app signed with your own Apple ID. Two editions are available: **Full** (`Luker`) bundles the local backend inside the app and can also connect to a remote server, while **Lite** (`Luker Lite`) is a compact remote client that connects exclusively to an existing remote Luker server.

## Why the app is not on the App Store

Luker is licensed AGPL-3.0. The App Store terms conflict with the license's requirement that users can freely copy, modify, and redistribute the software ([legal barrier to application stores](https://en.wikipedia.org/wiki/GNU_General_Public_License#Legal_barrier_to_application_stores)), so Luker is distributed outside the App Store as an unsigned IPA that you sign with your own Apple ID.

## Requirements

- iPhone or iPad with iOS 16.2 or later.
- A computer for the initial AltStore or SideStore setup.
- An Apple ID. A free account works. A paid Apple Developer account extends the signing period from 7 days to 1 year.
- An unsigned IPA from GitHub Releases.

## Download

Download the latest iOS package from the [GitHub Releases page](https://github.com/funnycups/Luker/releases/latest):

| Edition | File name | Behavior |
| --- | --- | --- |
| Full (`Luker`) | `Luker-<version>-ios-unsigned.ipa` | Bundles the local server to run standalone on the device and supports switching to a remote server |
| Lite (`Luker Lite`) | `Luker-<version>-ios-lite-unsigned.ipa` | Omits the local server for a smaller download and connects exclusively to an existing remote Luker server |

Lite uses a separate app identifier and can be installed alongside Full on the same device.

## Install

1. Install AltStore or SideStore on the iPhone or iPad. Follow the setup guide on [altstore.io](https://altstore.io/) or [sidestore.io](https://sidestore.io/). AltStore Classic uses AltServer on a computer. SideStore creates a pairing file during setup.
2. Save the IPA to the device.
3. Open the IPA in AltStore or SideStore, sign in with your Apple ID, and start signing.
4. Open Settings > General > VPN & Device Management and trust the developer certificate.
5. If iOS asks, open Settings > Privacy & Security > Developer Mode and turn it on, then restart the device.
6. Open **Luker** or **Luker Lite**.

::: warning
A free Apple ID signature expires after 7 days and allows up to 3 self-signed apps on a device. Keeping the widget extension during installation enables Live Activities and uses 2 App IDs; removing the extension installs only the main app and uses 1 App ID. Re-sign the app before it expires. A paid Apple Developer account keeps signatures for 1 year.
:::

## First launch and server address

- **Full**: starts the local Luker server and opens the interface. The first launch takes longer while local files are prepared. Configure API connections and import character cards as on desktop.
- **Lite**: opens a setup screen and prompts for your remote or LAN `http://` or `https://` Luker server URL on first launch. Subsequent launches connect directly to the saved server.

To switch servers or edit the saved server address at any time, open **User Settings** → **Notifications & Runtime** → **App & Background Execution** → **Server Address**, tap **Endpoint** in the top row of **User Settings**, long-press the app icon on the Home Screen, or press `Cmd+Shift+E` or `Cmd+,` on a hardware keyboard.

## Data directory

When running the **Full** edition with the built-in local server, Luker stores its local data — including chats, backups, server configuration, plugins, and extensions — in a folder exposed in the system **Files** app:

- **iPhone**: **Files** → **On My iPhone** → **Luker**
- **iPad**: **Files** → **On My iPad** → **Luker**

Open **User Settings** → **Account** → **Storage** to view **Data directory** and tap **Open in Files** to jump directly to this folder in the **Files** app.

You can browse, copy, back up, or edit files inside **Luker** directly in **Files**, or connect your iPhone or iPad to a computer with a cable to access the same **Luker** folder through USB file sharing in **Finder** on macOS or **Apple Devices** on Windows.

When running **Lite** or connected to a custom remote server address, the local data directory row is hidden. Updating by installing over the existing app with the same Apple ID preserves your data; deleting the app removes its **Luker** folder from the device, so back up your data beforehand.

## iPad and multi-size displays

Luker supports both iPhone and iPad across all four orientations and iPad multitasking windows such as Split View and Slide Over. Floating panels automatically adjust to stay inside the active window when resizing or rotating.

## Background generation, Live Activities, and notifications

Turn on **Background keep-alive on mobile** under **User Settings** → **Notifications & Runtime** → **App & Background Execution** to keep AI requests running while Luker is in the background:

- Silent audio mixes alongside other audio playback to keep active requests running in the background, subject to iOS resource scheduling.
- A Live Activity on the Lock Screen and Dynamic Island displays the character name, elapsed time, character count, and a live reply preview.
- When generation finishes, stops, or fails, the Live Activity shows the final status briefly before closing automatically.

Turn on **Generation Complete Notification** under **User Settings** → **Notifications & Runtime** → **Notifications & Sounds** to receive a local notification when a reply finishes while Luker is in the background, and use **Notification Detail** to choose **Status only** or **Include message content**. Enabling the setting requests notification permission, and notifications are delivered while the app remains running.

If startup fails or the app exits unexpectedly, Luker offers to export a diagnostics bundle containing native logs, crash reports, performance metrics, the web console trail, and, for Full, the local service log.

## Limitations

- Background execution remains subject to iOS system resource scheduling.
- Updates come from GitHub Releases and are signed again. Use the same Apple ID and install over the existing app.
- To change the Apple ID used for signing, [back up your data](/features/user-settings-additions#backup-migration-and-storage) first, remove the old app, and install the new one.

The Apple ID mentioned here is the account used to sign the app; the iCloud or App Store account signed in on the device is independent of updates.

## Use Luker in the browser

You can also use Luker without installing the app. Run Luker on a computer and open it in Safari:

1. Turn on network access on the computer:
   - On the same network — see [LAN Access](/guide/lan-access).
   - From outside your network — see [Remote Access](/guide/remote-access).
2. On the iPhone or iPad, open Safari and enter the host address. On a local network this looks like `http://192.168.1.23:8000`; through a proxy or tunnel, enter your domain.
3. Log in if authentication is enabled.

## Add to Home Screen

Luker installs as a home screen icon, so it opens in its own window instead of a browser tab.

1. Open Luker in Safari.
2. Tap the **Share** button.
3. Tap **Add to Home Screen**.
4. Name it, then tap **Add**.

The icon opens Luker in a standalone window, without Safari's address bar, and uses the Luker icon.

## Related pages

- [LAN Access](/guide/lan-access) — reach Luker from devices on the same network
- [Remote Access](/guide/remote-access) — reach Luker from outside your network
- [Android App](/guide/android) — the app for Android
- [HarmonyOS App](/guide/harmonyos) — the app for HarmonyOS
- [Desktop App](/guide/desktop) — the app for desktop
