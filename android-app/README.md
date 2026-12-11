# Luker Android App

This directory contains the Android shell app (`minSdk = 26`, `targetSdk = 34`) built with two `edition` product flavors (`buildConfig = true`):

- **`full` (`com.luker.app`, `Luker`, `BuildConfig.IS_LITE = false`)** — Backend-in-App edition bundling Node.js Mobile (`libnode.so` + JNI bridge), `runtime-bundle.tar`, and `src/full/assets/nodejs-project/bootstrap.js`.
  - **WebView UI**: loads `http://127.0.0.1:8000` by default, with in-app switching to custom `http(s)://` endpoints.
  - **App boot flow**:
    1. copy runtime assets to app-private runtime storage
    2. start Node with `bootstrap.js`
    3. wait for local server
    4. open WebView
- **`lite` (`com.luker.app.lite`, `Luker Lite`, `BuildConfig.IS_LITE = true`)** — Lightweight remote-client edition packaged as a single universal APK with zero `.so` libraries (`LUKER_LITE_BUILD=ON`, `**/*.so` excluded), zero `runtime-bundle.tar`, and zero `bootstrap.js`. Shows a first-launch setup screen and endpoint prompt, skips all `127.0.0.1` probes and Node diagnostics, and can be installed alongside Full.

Both flavors expose `LukerAndroid.getEndpoint()` (`{ baseUrl, usesLocalRuntime, isLiteBuild }`) and `openEndpointSettings()` for **User Settings → UI Theme → Server Address** (and the top-row **Endpoint** button), plus `LukerEndpointStatusNotification` and `LukerRuntimeForegroundService` (supporting background keep-alive on both local and remote connections). Clearing a saved endpoint in Lite loads `about:blank`, clears WebView history, stops foreground keep-alive, and returns to the setup view.

## Local build

From repository root (`build-android-apk.sh` runs `npm ci --omit=dev` and `fetch-nodejs-mobile.mjs` automatically for `full`/`both`, and skips both for `lite`):

```bash
# Build Full (default)
bash android-app/scripts/build-android-apk.sh debug --flavor full

# Build Lite only (no Node.js / nodejs-mobile download required)
bash android-app/scripts/build-android-apk.sh debug --flavor lite

# Build both release flavors
bash android-app/scripts/build-android-apk.sh release --flavor both
```

Equivalent manual Gradle steps:

```bash
# Full (after node android-app/scripts/fetch-nodejs-mobile.mjs)
bash android-app/gradlew -p android-app :app:assembleFullDebug

# Lite only (skips externalNativeBuild and ABI splits)
bash android-app/gradlew -p android-app :app:assembleLiteDebug -PlukerBuildLiteOnly=true

# JVM unit tests across both flavors
bash android-app/gradlew -p android-app :app:testFullDebugUnitTest :app:testLiteDebugUnitTest
```

Staged outputs under `android-app/dist/`:

- Full: `app-{arm64-v8a,armeabi-v7a,x86_64,universal}-{debug,release}.apk` (raw Gradle outputs under `android-app/app/build/outputs/apk/full/<mode>/`)
- Lite: `Luker-<version>-android-lite.apk` for `release`, `Luker-<version>-android-lite-debug.apk` for `debug` (raw Gradle output under `android-app/app/build/outputs/apk/lite/<mode>/`)

Runtime fetch policy (Full builds only):

- Default runtime asset:
  - `https://github.com/funnycups/nodejs-mobile/releases/download/v1.0.1/nodejs-mobile-android.zip`
- By default the script enforces `Node major >= 24`.
- Override knobs:
  - `NODEJS_MOBILE_ASSET_URL` (direct runtime zip URL)
  - `NODEJS_MOBILE_ASSET_NAME` (optional display/name hint)
  - `NODEJS_MOBILE_ASSET_FILE` (local runtime zip path; if omitted, `./nodejs-mobile-android.zip` is auto-detected when present)
  - `NODEJS_MOBILE_RUNTIME_MAJOR` (manual major version hint when URL/name does not include version)
  - `NODEJS_MOBILE_TAG` (`latest` or concrete tag, used when no direct asset URL is provided)
  - `NODEJS_MOBILE_OWNER` / `NODEJS_MOBILE_REPO` (used when no direct asset URL is provided)
  - `NODEJS_MOBILE_MIN_MAJOR` (default `24`)
  - `NODEJS_MOBILE_ENFORCE_MIN_MAJOR` (`1` by default; set `0` to bypass)

## Release build (signed)

Set environment variables before Gradle release build:

- `ANDROID_KEYSTORE_FILE`
- `ANDROID_KEYSTORE_PASSWORD`
- `ANDROID_KEY_ALIAS`
- `ANDROID_KEY_PASSWORD`

Then run:

```bash
bash android-app/scripts/build-android-apk.sh release --flavor both
```

## CI model

- `push` on any branch: builds debug APKs (`both` flavors).
- `push` on any tag: builds signed release APKs (`both` flavors) and publishes Full APKs before the Lite APK to the GitHub Release for that tag so legacy Full clients continue resolving `app-universal-release.apk`.
- `workflow_dispatch`: supports manual `build_type` (`debug` / `release`) and `flavor` (`both` / `full` / `lite`), skipping Node/npm/`nodejs-mobile` when `flavor == lite`.

## Update model

- Local-backend Android Full clients check updates through Update Center (`detectUpdateClient()` reports `android.flavor` and `POST /api/users/update/apk-latest` / `selectApkAsset` matches only Full or Lite APKs by `flavor`), then download and hand off the APK via `DownloadManager` to the system installer.
- Remote-connected Android clients manage the remote server's update path through Update Center and update the Android APK manually via overlay install from GitHub Releases.
- App data stays in app-specific storage and survives overlay install.
- Preferred persistent root (Full) is `Android/data/com.luker.app/files/luker-data`.
- Server plugins and global third-party extensions live directly under that root:
  - `plugins/`
  - `extensions/third-party/`
