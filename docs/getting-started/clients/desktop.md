---
description: Luker provides a desktop app that runs the complete Luker server and interface as a standalone application on macOS, Windows, and Linux. This guide covers downloading, installing, the first-launch security prompts, where the app stores its data, and uninstalling.
---

# Desktop App

::: tip What the Desktop App Provides
Runs the complete Luker server and interface as a standalone application on macOS, Windows, and Linux with built-in data directory management and in-app updates.
:::

## Step 1: Download the Package for Your Computer

Open [GitHub Releases](https://github.com/funnycups/Luker/releases/latest), expand **Assets**, and download one package matching your OS and processor (installer or portable archive—only one is needed):

| Operating System | Installer (Recommended) | Portable / No-Install | Processor Check |
| --- | --- | --- | --- |
| **macOS (Apple Silicon M1–M4)** | `Luker-<version>-mac-arm64.dmg` | `Luker-<version>-mac-arm64.zip` | Apple menu → **About This Mac** shows **Apple M…** |
| **macOS (Intel)** | `Luker-<version>-mac-x64.dmg` | `Luker-<version>-mac-x64.zip` | Apple menu → **About This Mac** shows **Intel** |
| **Windows (64-bit Intel / AMD)** | `Luker-<version>-win-x64.exe` | `Luker-<version>-win-x64.zip` | Standard Windows PC |
| **Windows (ARM)** | `Luker-<version>-win-arm64.exe` | `Luker-<version>-win-arm64.zip` | Snapdragon / ARM Windows PC |
| **Linux (Any distro)** | `Luker-<version>-linux-x86_64.AppImage` | — | Use `arm64.AppImage` on ARM64 Linux |
| **Debian / Ubuntu** | `Luker-<version>-linux-amd64.deb` | — | Use `arm64.deb` on ARM64 Linux |
| **Fedora / openSUSE** | `Luker-<version>-linux-x86_64.rpm` | — | Use `aarch64.rpm` on ARM64 Linux |

## Step 2: Install and Approve First-Launch Prompts

The desktop app is distributed without a paid code-signing certificate, so macOS and Windows show a one-time security warning on first launch.

### macOS

1. Open the `.dmg` file and drag **Luker** into **Applications** (or unpack the `.zip` and move `Luker.app` into **Applications**).
2. Open **Applications** and double-click **Luker**.
3. If macOS displays an unverified developer prompt, close it, open **System Settings → Privacy & Security**, scroll to the notice about **Luker**, click **Open Anyway**, and confirm.

### Windows

1. Double-click the `.exe` installer and complete the wizard (or unpack the `.zip` and double-click `Luker.exe`).
2. If Windows SmartScreen displays **Windows protected your PC**, click **More info**, then **Run anyway**. (Allow the file in antivirus software if flagged.)

### Linux

Open a terminal in your download folder and run the command matching your package format:

**AppImage:**

```bash
chmod +x Luker-*-linux-*.AppImage
./Luker-*-linux-*.AppImage
```

On Ubuntu 24.04 or newer, pass `--no-sandbox` if the sandbox check blocks startup (`.deb` and `.rpm` packages start directly):

```bash
./Luker-*-linux-*.AppImage --no-sandbox
```

**Debian / Ubuntu (`.deb`):**

```bash
sudo apt install ./Luker-*-linux-*.deb
luker
```

**Fedora / openSUSE (`.rpm`):**

```bash
sudo dnf install ./Luker-*-linux-*.rpm
luker
```

## Step 3: Complete First-Launch Setup and Verify

1. On the first-launch data directory screen, keep the default location or pick an empty folder or an existing Luker data folder (cannot reside inside the Luker installation folder).
2. Confirm to start the built-in local server. The full Luker interface loads directly inside the desktop window.
3. Open [API Connections](/core/connections#saving-connection-profiles) to save your first API profile and start chatting.

## Data Directory

Default locations:

| Platform | Location |
| --- | --- |
| macOS | `~/Library/Application Support/Luker` |
| Windows | `%APPDATA%\Luker` |
| Linux | `~/.config/Luker` |

Contents include `config.yaml`, `data/` (per-user chats, characters, presets, worlds, and `backups/`), server-level `backups/`, `plugins/`, and `extensions/third-party/`.

### Changing the Data Directory

Open **User Settings → Account → Storage**, find **Data directory**, and click **Change**. Pick an empty folder or an existing Luker data folder with enough free space. Luker moves chats, backups, plugins, extensions, and `config.yaml`, restarts, and removes the old copy. If user accounts are enabled, sign in again after the move. If the configured folder is unavailable on startup, Luker offers **Retry**, **Choose another folder**, or **Quit**.

## Background Window Behavior, Updates, and Uninstalling

- **Closing the window**: on Windows and macOS, closing the window keeps the server and active replies running in the background. On Windows, open the system tray icon menu (check the Windows 11 overflow panel) to reopen, open the data directory, or quit; on macOS, click the Dock icon to reopen, use **Luker → Open data directory**, or press `Cmd + Q` to quit. On Linux, closing the window quits the app and server.
- **Updates**: when a new release arrives, click **Download Update** in the in-app prompt to hand the update to your system installer (or replace the Linux AppImage in place and restart).
- **Storage backend**: supports `fs`, `mysql`, and `postgres` (use `fs` for local storage; `sqlite` is unavailable in the desktop binary).
- **Running from source**: running `npm run start:electron` from a checkout shares the same desktop data directory.
- **Uninstalling**: removing the desktop app leaves your data directory intact so a later install picks up your chats and settings. Delete the data directory above manually to remove all stored data.

## Related Pages

- [Quick Start](/getting-started/quick-start) — Install Luker and configure your first API connection
- [Configuration](/getting-started/deployment/configuration) — Configuration reference
- [Storage Backend](/getting-started/deployment/configuration#storage-backend) — Supported server storage engines
