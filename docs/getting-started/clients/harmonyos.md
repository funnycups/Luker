---
description: Luker provides a HarmonyOS app in Full (standalone with local server) and Lite (remote client) editions. This guide covers Full vs Lite differences, building the HAP from source, setting the package name, signing, and installing it.
---

# HarmonyOS App

::: tip What the HarmonyOS App Provides
Builds a native HarmonyOS **Full** standalone app or **Lite** remote client from source using DevEco Studio and the HarmonyOS SDK, with background keep-alive and remote endpoint switching.
:::

> **Why must I build it myself?** HarmonyOS developer tools require signing in with a Huawei account to download, and their license forbids redistribution. Public CI services therefore cannot ship prebuilt HAP packages; you build, sign, and install the app locally using Huawei's tools.

## Full vs Lite Editions

Luker provides two HarmonyOS editions that use separate bundle names and can be installed side by side on the same device:

| Edition | App Name | Built-in Local Server | Build Requirements | Best For |
| --- | --- | --- | --- | --- |
| **Full** | `Luker` | Included (runs standalone on device and can also connect to remote servers) | Node.js 24+, Git, DevEco Studio | Standalone use directly on your HarmonyOS phone or tablet |
| **Lite** | `Luker Lite` | Omitted (smaller package; skips Node.js dependency installation and runtime staging during build) | Git, DevEco Studio | Connecting exclusively to an existing LAN or remote Luker server |

## Step 1: Install Required Tools

1. Install **Node.js 24 or newer** from [nodejs.org](https://nodejs.org/) (download the **LTS** installer for your OS and accept the default options; required for building **Full** or **both**).
2. Install **Git** from [git-scm.com/downloads](https://git-scm.com/downloads) (on macOS, running `git` in Terminal also prompts to install Apple's Command Line Tools).
3. Install **DevEco Studio** from [Huawei Developer — DevEco Studio](https://developer.huawei.com/consumer/en/deveco-studio/), launch it once, complete the initial SDK setup, and sign in with your Huawei Developer account.
4. Open a terminal to verify Node.js and Git:
   - **Windows**: press `Win + R`, type `powershell`, and press Enter.
   - **macOS**: press `Cmd + Space`, type `Terminal`, and press Enter.
   - **Linux**: open your system terminal (`Ctrl + Alt + T`).

```bash
node -v
git --version
```

Confirm `node -v` prints `v24.x.x` or higher and `git --version` prints a version number.

## Step 2: Download the Luker Source Code

In the same PowerShell or Terminal window, clone the repository and enter the folder:

```bash
git clone https://github.com/funnycups/Luker.git
cd Luker
```

Confirm the `Luker` folder was created and your prompt is inside `Luker`.

## Step 3: Set a Unique Package Name

AppGallery Connect requires every HarmonyOS app to use a globally unique bundle name (across both HarmonyOS and Android apps). A valid bundle name has at least three dot-separated segments using only letters, digits, and underscores. Standalone segments named `oh`, `ohos`, `harmony`, `harmonyos`, `openharmony`, or `system` are rejected—for example, `com.yourname.luker` is valid, while `com.yourname.harmony` is rejected.

The package name cannot be changed after creating the App ID in AppGallery Connect, so choose your own identifier before building:

- **For Full edition**: open `harmony-app/AppScope/app.json5` in a text editor and change the `"bundleName"` line (default `com.luker.hmos`):

```json5
// Before
"bundleName": "com.luker.hmos",

// After (replace yourname with your own identifier)
"bundleName": "com.yourname.luker",
```

- **For Lite edition**: open `harmony-app/build-profile.json5`, locate the `"name": "lite"` product entry, and change its `"bundleName"` line (default `com.luker.hmos.lite`):

```json5
// Before
"bundleName": "com.luker.hmos.lite",

// After (replace yourname with your own identifier)
"bundleName": "com.yourname.luker.lite",
```

Save the file.

## Step 4: Build the Unsigned HAP

From inside the `Luker` folder, run the build command for your OS (replace `full` with `lite` to build Lite, or `both` to build both):

**macOS and Linux (Terminal):**

```bash
bash harmony-app/scripts/build.sh --flavor full
# Or build Lite or both:
# bash harmony-app/scripts/build.sh --flavor lite
# bash harmony-app/scripts/build.sh --flavor both
```

**Windows (PowerShell):**

```powershell
powershell -ExecutionPolicy Bypass -File harmony-app\scripts\build.ps1 -Flavor full
# Or build Lite or both:
# powershell -ExecutionPolicy Bypass -File harmony-app\scripts\build.ps1 -Flavor lite
# powershell -ExecutionPolicy Bypass -File harmony-app\scripts\build.ps1 -Flavor both
```

Wait for the script to finish. The unsigned HAP outputs appear inside `harmony-app/dist/`:

- Full: `harmony-app/dist/Luker-<version>-harmonyos-full-unsigned.hap`
- Lite: `harmony-app/dist/Luker-<version>-harmonyos-lite-unsigned.hap`

## Step 5: Connect Your Device and Read Its UDID

1. On your HarmonyOS device, open **Settings → About device** and tap the software version 7 times to enable **Developer options**.
2. Open **Settings → System → Developer options** and turn on **USB debugging**.
3. Connect the device to your computer with a USB data cable and tap **Allow** on the USB debugging authorization prompt on the phone.
4. Confirm the device is recognized and print its UDID in PowerShell or Terminal:

```bash
hdc list targets
hdc shell bm get --udid
```

Copy the UDID printed by the second command (needed if signing manually through AppGallery Connect).

## Step 6: Sign and Install onto Your Device

### Option A: Automatic Signing in DevEco Studio (Fastest)

1. Open DevEco Studio, click **Open**, and select the `Luker/harmony-app` folder.
2. In the top toolbar, select product `default` for **Full** or `lite` for **Lite**, and verify your connected HarmonyOS device is selected as the target.
3. Click **File → Project Structure → Signing Configs**, check **Automatically generate signature**, and click **Sign In** if prompted with your Huawei Developer account.
4. Click **Apply** and **OK**, then click the green **Run** (`▶`) button in the toolbar to sign and install the app onto your device.

### Option B: Manual Signing via AppGallery Connect

1. Sign in to [AppGallery Connect](https://developer.huawei.com/consumer/en/service/josp/agc/index.html) → **Certificates, App ID and Profile**, select **HarmonyOS**, and create an app using the exact `bundleName` you set in Step 3.
2. In DevEco Studio, choose **Build → Generate Key and CSR** to save a keystore (`.p12`) and certificate signing request (`.csr`); record the keystore password, key alias, and key password.
3. Back in AppGallery Connect:
   - Under **Certificates**, create a **debug** certificate, upload your `.csr`, and download the `.cer` file.
   - Under **Devices**, register your device using the UDID from Step 5.
   - Under **Profile**, create a **debug** profile for your `bundleName`, select the certificate and device, and download the `.p7b` file.
4. Sign the built HAP from the `Luker` folder using `hap-sign-tool.jar` from the HarmonyOS SDK (replace all `<...>` placeholders with your actual files and passwords):

```bash
java -jar hap-sign-tool.jar sign-app \
  -keyAlias <key-alias> \
  -signAlg SHA256withECDSA \
  -mode localSign \
  -appCertFile <certificate>.cer \
  -profileFile <profile>.p7b \
  -inFile harmony-app/dist/Luker-<version>-harmonyos-full-unsigned.hap \
  -keystoreFile <keystore>.p12 \
  -outFile luker-signed.hap \
  -keyPwd <key-password> \
  -keystorePwd <keystore-password>
```

5. Install the signed HAP onto your connected device:

```bash
hdc install -r luker-signed.hap
```

Confirm the terminal prints `install bundle successfully`.

::: warning
A debug provisioning profile installs only on devices whose UDID is registered in it. To install on another device, add that device to the profile in AppGallery Connect and download the updated `.p7b` file.
:::

## Step 7: Launch, Switch Endpoints, and Keep Alive

- **Full**: automatically starts the built-in Luker server and loads the full interface. Open [API Connections](/core/connections#saving-connection-profiles) to configure a model and start chatting directly on the device.
- **Lite**: shows a welcome screen on first launch and opens the configuration dialog for your LAN or remote `http://` or `https://` Luker server URL (for example `http://192.168.1.23:8000`). Subsequent launches connect directly to the saved server.

To switch servers or edit the saved address on either edition, open **User Settings → Notifications & Runtime → App & Background Execution → Server Address**, tap **Endpoint** in the top row of **User Settings**, or use the notification's **Endpoint** action.

Turn on **Background keep-alive on mobile** under **User Settings → Notifications & Runtime → App & Background Execution** so active requests continue running in the background for both local and remote server connections.

## Feature Differences from Desktop

The HarmonyOS app provides full feature parity with desktop Luker, including multiple API connections, character card management, world info, presets, and extensions, with touch-adapted layouts for mobile screens.

## Related Pages

- [Quick Start](/getting-started/quick-start) — Complete installation and first-chat guide
- [Configuration](/getting-started/deployment/configuration) — Server configuration reference
