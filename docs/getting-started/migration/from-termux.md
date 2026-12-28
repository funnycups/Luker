# Migrating from Termux SillyTavern to the Luker APK

::: tip Import Termux Data into the Luker APK
Package your Termux SillyTavern data as a ZIP archive and import it through the Luker APK first-launch wizard or **Account → Restore**, avoiding `Android/data` directory restrictions.
:::

::: info Scope
This guide covers **Termux SillyTavern → Luker APK** on Android. For PC, Linux, Docker, or Termux-to-Termux migrations, follow [Migrating from SillyTavern](/getting-started/migration/from-sillytavern).
:::

## First-Launch Import Wizard

This path imports user data through the system file picker without entering `Android/data/`. To paste a command in Termux, long-press anywhere in the Termux terminal screen and tap **Paste**.

### 1. Package Your Data in Termux

1. Open **Termux**, install `zip`, and grant shared storage permission (tap **Allow** on the Android prompt):

   ```bash
   pkg install zip
   termux-setup-storage
   ```

2. Archive SillyTavern's user data directory into shared `Download/`:

   ```bash
   cd ~/SillyTavern/data
   zip -r ~/storage/shared/Download/sillytavern-data.zip default-user
   ```

   In multi-user mode, archive every account folder instead:

   ```bash
   cd ~/SillyTavern/data
   zip -r ~/storage/shared/Download/sillytavern-data.zip *
   ```

3. Optional: package global third-party extensions into a separate ZIP:

   ```bash
   cd ~/SillyTavern/public/scripts/extensions
   zip -r ~/storage/shared/Download/sillytavern-extensions.zip third-party
   ```

4. Optional: copy your custom server `config.yaml` into `Download/`:

   ```bash
   cp ~/SillyTavern/config.yaml ~/storage/shared/Download/sillytavern-config.yaml
   ```

5. Verify that the files exist in `Download/`:

   ```bash
   ls -lh ~/storage/shared/Download/sillytavern-*
   ```

::: tip Forgiving ZIP Path Prefixes
Luker's importer locates `characters/`, `chats/`, `worlds/`, and other user subdirectories whether they sit under `data/default-user/...`, `default-user/...`, or directly at the ZIP root.
:::

### 2. Install the Luker APK and Import

1. Download the latest Android `Full` `.apk` from [Luker GitHub Releases](https://github.com/funnycups/Luker/releases/latest).
2. Tap the `.apk` to install (grant **Install unknown apps** permission when prompted), then open **Luker**.
3. On first launch, the **Welcome to Luker!** dialog opens with a language selector at the top and a **Migrate from SillyTavern** section in the middle:

| Button | Purpose | File to Select in `Download/` |
| --- | --- | --- |
| **Import Data ZIP** | Imports characters, chats, world info, presets, personas, and API secrets | `sillytavern-data.zip` |
| **Import config.yaml** | Imports custom server configuration | `sillytavern-config.yaml` |
| **Import Global Extensions ZIP** | Imports global third-party extensions | `sillytavern-extensions.zip` |

4. Tap each needed button, pick the matching file from **Downloads**, and wait for the completion toast. Buttons run independently in any order.

### 3. Complete the Wizard

Enter a username for your default persona and confirm to enter the main interface with your migrated characters, chats, world info, presets, and API keys loaded.

## Importing After First Launch

If the welcome dialog was dismissed or Luker is already in use, run the same import from the **Account** window:

1. Open **User Settings → Account → Restore**.
2. Click **Choose a backup ZIP, or drop it here** and select `Download/sillytavern-data.zip`.
3. Select **Incremental** to overlay files by path while preserving untouched files, or **Replace** to clear selected categories before restoring.
4. Click **Select all**, or enable only the desired categories.
5. Click **Start restore** (or **Replace and restore**).

## LAN Migration Between Luker Installations

When the source side already runs Luker (another Luker APK or Luker server in Termux), transfer directly over your local network:

1. On the source device, open **User Settings → Account → Migrate → Migrate out of this device**, select categories, and click **Generate migration link**.
2. On the target device, open **User Settings → Account → Migrate → Migrate into this device**, paste the single-use link, and click **Start migration**.

Original SillyTavern lacks this transfer endpoint, so an initial SillyTavern-to-APK migration uses the ZIP workflow above; subsequent moves between Luker installations can use LAN Migration.

## Manual Copy to the App Data Directory

Use manual copying when the ZIP picker is unavailable, when preserving files outside Luker's standard categories, or when replacing individual files.

Luker APK stores data at `/storage/emulated/0/Android/data/com.luker.app/files/luker-data/` using the same internal layout as SillyTavern's `data/` directory.

1. Export data to shared storage from Termux:

   ```bash
   mkdir -p ~/storage/shared/Luker-migration
   cp -r ~/SillyTavern/data ~/storage/shared/Luker-migration/
   cp -r ~/SillyTavern/public/scripts/extensions/third-party ~/storage/shared/Luker-migration/
   ```

2. Open the Luker APK once so Android creates `luker-data/`.
3. Open Android **Settings → Apps → Luker → Force stop**.
4. In a file manager, navigate to `/storage/emulated/0/Android/data/com.luker.app/files/luker-data/` and copy the **contents inside** `data/` directly into `luker-data/` so `default-user/` (or each multi-user directory) sits directly under `luker-data/`. Place global third-party extensions inside `luker-data/extensions/third-party/`.

::: warning Keep `_runtime-persist` Intact
Luker APK stores runtime persistence files in `luker-data/_runtime-persist/`. Do not overwrite or delete this directory.
:::

5. Reopen the Luker APK and verify your character cards, chats, world info, presets, and API connections.

### Accessing `Android/data` on Android 11+

Android 11 and later (especially Android 13, Android 14, and newer releases) enforce strict Scoped Storage restrictions on `Android/data` that block most built-in file managers from direct read/write access. Prefer the **First-Launch Import Wizard** or **Account → Restore** ZIP import above.

When manual copying is necessary, use one of the following methods:

- Connect the device to a computer over USB and transfer files via MTP (where exposed by the device) or ADB:

  ```bash
  adb push ./data/. /sdcard/Android/data/com.luker.app/files/luker-data/
  ```

- Use a third-party file manager that supports Android's native DocumentsUI picker or Shizuku authorization to access `Android/data`.

## Path Reference

| Content | Termux Source | Luker APK Target |
| --- | --- | --- |
| Data root | `~/SillyTavern/data/` | `…/com.luker.app/files/luker-data/` |
| Characters | `data/<user>/characters/` | `luker-data/<user>/characters/` |
| Chats | `data/<user>/chats/` | `luker-data/<user>/chats/` |
| World Info | `data/<user>/worlds/` | `luker-data/<user>/worlds/` |
| Presets | `data/<user>/OpenAI Settings/` etc. | Same subdirectories |
| API keys | `data/<user>/secrets.json` | Same filename |
| Third-party extensions | `public/scripts/extensions/third-party/` | `luker-data/extensions/third-party/` |
| Server plugins | `plugins/` | `luker-data/plugins/` |

In single-user mode `<user>` is `default-user`; in multi-user mode each account has its own subdirectory.

## Troubleshooting

**Welcome dialog did not appear**

The welcome wizard appears only on the first launch of a fresh data directory. Use **User Settings → Account → Restore**, pick `Download/sillytavern-data.zip`, choose **Incremental**, click **Select all**, and click **Start restore**.

**Restore reports that the archive lacks matching categories**

The archive contains none of `characters/`, `chats/`, `worlds/`, or related subdirectories at recognizable depths. Run `zip -r ... default-user` from inside `~/SillyTavern/data` or `zip -r ... data` from inside `~/SillyTavern` rather than zipping the full `~/SillyTavern` source directory.

**Empty character list after manual copy**

Confirm `default-user/` sits directly under `luker-data/`, instead of nested as `luker-data/data/default-user/`. Move the nested contents up one level if an extra `data/` folder exists.

**Blank screen or startup errors after manual copy**

`_runtime-persist/` may be damaged. Delete `luker-data/_runtime-persist/` and relaunch Luker so it regenerates; if errors persist, clear app storage in Android settings and repeat migration.

**Third-party extension fails to load**

Verify each extension resides at `luker-data/extensions/third-party/<extension-name>/` with a `manifest.json` inside.

## Compatibility with SillyTavern

Luker leaves original SillyTavern data formats untouched and writes its own state files such as `.luker-state.<chat_id>.json` alongside them. To move back to Termux SillyTavern, copy the contents of `luker-data/` back; SillyTavern ignores unrecognized state files.

See [Data Compatibility](/getting-started/migration/from-sillytavern#data-compatibility) for the full compatibility matrix.

## Related Pages

- [Android App](/getting-started/clients/android)
- [Quick Start](/getting-started/quick-start)
- [Migrating from SillyTavern](/getting-started/migration/from-sillytavern)
