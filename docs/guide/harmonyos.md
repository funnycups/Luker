---
description: Luker provides a HarmonyOS app in Full (standalone with local server) and Lite (remote client) editions. This guide covers building the HAP from source, setting the package name, signing, and installing it.
---

# HarmonyOS App

> **Why must I build it myself?** HarmonyOS's developer tools can only be downloaded after signing in with a Huawei account, and their license forbids redistribution. That rules out building the app on any public CI service, so no ready-to-install HAP is available; you build it from source. The same tools are required to sign and install the app on your device. Luker would ship a prebuilt HAP if the HarmonyOS ecosystem allowed it.

Luker provides a HarmonyOS app built from source in two editions that use separate bundle names and can be installed side by side:

- **Full** (`Luker`) — bundles the local Luker server and interface so the app runs standalone on your device and can also connect to a remote Luker server.
- **Lite** (`Luker Lite`) — omits the built-in server and frontend bundle for a smaller package, skips Node.js dependency installation and runtime staging during build, and connects exclusively to an existing remote Luker server.

## Build from Source

### Prerequisites

- Node.js 24 or newer (required for building Full or both)
- DevEco Studio, installed and signed in once (it provides the HarmonyOS toolchain and `hvigorw`)

### Set the package name

Each edition has its own bundle name:

- **Full** defaults to `com.luker.hmos` in `harmony-app/AppScope/app.json5`.
- **Lite** defaults to `com.luker.hmos.lite` in the `lite` product entry of `harmony-app/build-profile.json5`.

AppGallery requires every HarmonyOS app to use a package name that is unique across all apps, including Android apps, so choose your own before building. If AppGallery reports that the name is already taken, choose another one and update the matching configuration file.

A package name has at least three segments separated by dots, each using only letters, digits, and underscores. These words cannot be a segment on their own: `oh`, `ohos`, `harmony`, `harmonyos`, `openharmony`, `system`. For example, `com.yourname.luker` works and `com.yourname.harmony` does not.

The package name cannot be changed after the APP ID is created, and the value entered there must match this one.

### macOS and Linux

```bash
git clone https://github.com/funnycups/Luker.git
cd Luker
bash harmony-app/scripts/build.sh --flavor full
# Or build Lite or both:
# bash harmony-app/scripts/build.sh --flavor lite
# bash harmony-app/scripts/build.sh --flavor both
```

### Windows

```powershell
git clone https://github.com/funnycups/Luker.git
cd Luker
powershell -ExecutionPolicy Bypass -File harmony-app\scripts\build.ps1 -Flavor full
# Or build Lite or both:
# powershell -ExecutionPolicy Bypass -File harmony-app\scripts\build.ps1 -Flavor lite
# powershell -ExecutionPolicy Bypass -File harmony-app\scripts\build.ps1 -Flavor both
```

The build writes the unsigned HAP files under `harmony-app/dist/`:

- Full: `harmony-app/dist/Luker-<version>-harmonyos-full-unsigned.hap`
- Lite: `harmony-app/dist/Luker-<version>-harmonyos-lite-unsigned.hap`

## Sign and Install

### 1. Create the app

Sign in to [AppGallery Connect](https://developer.huawei.com/consumer/en/service/josp/agc/index.html) and open **Certificates, App ID and Profile**. Select **HarmonyOS** and create an app. Enter the app name, the package name you set in `harmony-app/AppScope/app.json5` for Full or `harmony-app/build-profile.json5` for Lite, and the remaining app information.

### 2. Create a signing certificate

Generate a key and a certificate signing request in DevEco Studio: choose **Build** → **Generate Key and CSR**, then set the keystore name and path, the keystore password, the key alias, and the key password.

Then create the certificate and the provisioning profile:

1. Under **Certificates**, create a **debug** certificate and upload the `.csr` file. Download the resulting `.cer` file.
2. Connect your device and run `hdc shell bm get --udid` to read its UDID. Under **Devices**, add the device with that UDID.
3. Under **Profile**, create a **debug** profile for the package name you set, select the certificate and the device, then download the `.p7b` file.

### 3. Sign the HAP

Sign the built HAP with `hap-sign-tool.jar` from the HarmonyOS SDK:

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

### 4. Install the HAP

Enable **Developer options** and **USB debugging** on the device, connect it, then install:

```bash
hdc install -r luker-signed.hap
```

::: tip
DevEco Studio can also sign and install the app for you: open the project, choose the `default` product for Full or `lite` for Lite, configure automatic signing under **File** → **Project Structure** → **Signing Configs**, then run the app on the connected device.
:::

::: warning
A debug profile installs only on devices whose UDID is registered in it. To install on another device, add that device to the profile in AppGallery Connect and download the profile again.
:::

## Usage

- **Full**: automatically starts the built-in Luker server and loads the desktop-equivalent interface. Configure API connections, import character cards, and start chatting directly on the device.
- **Lite**: displays a welcome screen on first launch and opens the configuration dialog for your remote or LAN `http://` or `https://` Luker server URL. Subsequent launches connect directly to the saved server.

To switch servers or edit the saved address on either edition, open **User Settings** → **Notifications & Runtime** → **App & Background Execution** → **Server Address**, tap **Endpoint** in the top row of **User Settings**, or use the notification's **Endpoint** action.

Turn on **Background keep-alive on mobile** under **User Settings** → **Notifications & Runtime** → **App & Background Execution** to maintain active requests in the background for both local and remote server connections.

## Feature Differences from Desktop

The HarmonyOS version is functionally equivalent to the desktop version, with multiple API connections, character card management, world info, presets, and the rest.

Because mobile screen sizes and interaction methods differ, some interface layouts adapt to the mobile display.

## Related Pages

- [Getting Started](/guide/getting-started) — Complete installation guide
- [Configuration](/guide/configuration) — Configuration reference
