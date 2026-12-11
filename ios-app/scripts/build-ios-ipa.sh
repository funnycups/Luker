#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (C) 2026 FunnyCups (https://github.com/funnycups)
#
# iOS counterpart of android-app/scripts/build-android-apk.sh. Builds unsigned
# Luker IPAs in two flavors:
#   - full: Backend-in-App shell with NodeMobile.xcframework + nodejs-project
#           -> ios-app/dist/Luker-<version>-ios-unsigned.ipa
#   - lite: Lightweight remote-client shell (zero Node.js download or bundle)
#           -> ios-app/dist/Luker-<version>-ios-lite-unsigned.ipa
#   - both: Builds both full and lite unsigned IPAs into ios-app/dist/

set -euo pipefail

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd -- "${SCRIPT_DIR}/../.." && pwd)"
IOS_APP_DIR="${REPO_ROOT}/ios-app"

MODE="debug"
FLAVOR="${IOS_BUILD_FLAVOR:-full}"
MODE_SET=0

usage() {
  cat >&2 <<'EOF'
Usage: bash ios-app/scripts/build-ios-ipa.sh [debug|release] [--flavor full|lite|both]

Environment overrides:
  XCODE_VERSION              Optional exact/dot-prefix Xcode version (e.g. 27.1)
  IOS_BUILD_FLAVOR           Default flavor when --flavor is omitted (full|lite|both)
  INSTALL_RUNTIME_DEPS       Set 0 to skip `npm ci --omit=dev` on full builds
  FETCH_NODEJS_MOBILE        Set 0 to skip fetching nodejs-mobile on full builds
  PREBUILD_FRONTEND_BUNDLES  Set 0 to skip webpack bundle prebuild on full builds
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    debug|release|DEBUG|RELEASE)
      if [[ "${MODE_SET}" == "1" ]]; then
        usage
        exit 1
      fi
      MODE="$(printf '%s' "$1" | tr '[:upper:]' '[:lower:]')"
      MODE_SET=1
      shift
      ;;
    --flavor)
      if [[ $# -lt 2 ]]; then
        usage
        exit 1
      fi
      FLAVOR="$(printf '%s' "$2" | tr '[:upper:]' '[:lower:]')"
      shift 2
      ;;
    --flavor=*)
      FLAVOR="$(printf '%s' "${1#--flavor=}" | tr '[:upper:]' '[:lower:]')"
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "Unknown argument: $1" >&2
      usage
      exit 1
      ;;
  esac
done

case "${MODE}" in
  debug) XC_CONFIG="Debug" ;;
  release) XC_CONFIG="Release" ;;
  *)
    usage
    exit 1
    ;;
esac

case "${FLAVOR}" in
  full|lite|both) ;;
  *)
    echo "Invalid flavor '${FLAVOR}'. Expected full, lite, or both." >&2
    usage
    exit 1
    ;;
esac

matches_xcode_version() {
  local candidate="$1"
  local requested="$2"
  [[ -n "${candidate}" && ( "${candidate}" == "${requested}" || "${candidate}" == "${requested}."* ) ]]
}

select_xcode_developer_dir() {
  local requested="${XCODE_VERSION:-}"
  if [[ -z "${requested}" ]]; then
    return 0
  fi

  local current_ver=""
  if command -v xcodebuild >/dev/null 2>&1; then
    current_ver="$(xcodebuild -version 2>/dev/null | awk '/^Xcode / { print $2; exit }' || true)"
  fi
  if matches_xcode_version "${current_ver}" "${requested}"; then
    return 0
  fi

  if [[ -n "${DEVELOPER_DIR:-}" ]]; then
    echo "Requested XCODE_VERSION=${requested}, but DEVELOPER_DIR=${DEVELOPER_DIR} resolves to Xcode ${current_ver:-unknown}." >&2
    exit 1
  fi

  if [[ -x /usr/libexec/PlistBuddy ]]; then
    local app plist_ver
    for app in /Applications/Xcode*.app; do
      [[ -f "${app}/Contents/Info.plist" && -d "${app}/Contents/Developer" ]] || continue
      plist_ver="$(/usr/libexec/PlistBuddy -c "Print :CFBundleShortVersionString" "${app}/Contents/Info.plist" 2>/dev/null || true)"
      if matches_xcode_version "${plist_ver}" "${requested}"; then
        export DEVELOPER_DIR="${app}/Contents/Developer"
        return 0
      fi
    done
  fi

  local candidates=(
    "/Applications/Xcode-${requested}.app"
    "/Applications/Xcode_${requested}.app"
    "/Applications/Xcode_${requested}.0.app"
    "/Applications/Xcode ${requested}.app"
  )
  local app app_ver
  for app in "${candidates[@]}"; do
    [[ -d "${app}/Contents/Developer" ]] || continue
    app_ver="$(DEVELOPER_DIR="${app}/Contents/Developer" xcodebuild -version 2>/dev/null | awk '/^Xcode / { print $2; exit }' || true)"
    if matches_xcode_version "${app_ver}" "${requested}"; then
      export DEVELOPER_DIR="${app}/Contents/Developer"
      return 0
    fi
  done

  echo "Requested XCODE_VERSION=${requested} was not found under /Applications/Xcode*.app (active: ${current_ver:-unknown})." >&2
  exit 1
}

select_xcode_developer_dir

ACTIVE_XCODE_VER="$(xcodebuild -version 2>/dev/null | awk '/^Xcode / { print $2; exit }' || echo "unknown")"
ACTIVE_IOS_SDK_VER="$(xcrun --sdk iphoneos --show-sdk-version 2>/dev/null || echo "unknown")"
if [[ -n "${XCODE_VERSION:-}" ]] && ! matches_xcode_version "${ACTIVE_XCODE_VER}" "${XCODE_VERSION}"; then
  echo "Requested XCODE_VERSION=${XCODE_VERSION}, but active Xcode is ${ACTIVE_XCODE_VER}." >&2
  exit 1
fi
echo "Flavor=${FLAVOR} | Config=${XC_CONFIG} | Active Xcode=${ACTIVE_XCODE_VER} | iOS SDK=${ACTIVE_IOS_SDK_VER}"

cd "${REPO_ROOT}"

read_app_version() {
  if command -v node >/dev/null 2>&1; then
    node -e "import fs from 'node:fs'; console.log(JSON.parse(fs.readFileSync('./package.json', 'utf8')).version);"
  else
    python3 -c "import json; print(json.load(open('./package.json', encoding='utf-8'))['version'])"
  fi
}

compute_build_code() {
  local ver="$1"
  if [[ "${ver}" =~ ^([0-9]+)\.([0-9]+)\.([0-9]+) ]]; then
    echo "$(( BASH_REMATCH[1] * 1000000 + BASH_REMATCH[2] * 1000 + BASH_REMATCH[3] ))"
  else
    echo "Version is not in semver format: ${ver}" >&2
    exit 1
  fi
}

APP_VERSION="$(read_app_version)"
APP_BUILD_CODE="$(compute_build_code "${APP_VERSION}")"
export APP_MARKETING_VERSION="${APP_VERSION}"
export APP_BUILD_VERSION="${APP_BUILD_CODE}"

prepare_full_runtime() {
  if [[ "${INSTALL_RUNTIME_DEPS:-1}" == "1" ]]; then
    npm ci --omit=dev
  fi

  if [[ "${FETCH_NODEJS_MOBILE:-1}" == "1" ]]; then
    node ios-app/scripts/fetch-nodejs-mobile.mjs
  fi

  if [[ ! -d "${IOS_APP_DIR}/vendor/NodeMobile.xcframework" ]]; then
    echo "NodeMobile.xcframework is missing under ios-app/vendor/. Run fetch-nodejs-mobile.mjs first." >&2
    exit 1
  fi

  if [[ "${PREBUILD_FRONTEND_BUNDLES:-1}" == "1" ]]; then
    # Pre-compile the three frontend Webpack bundles so the app skips the slow
    # in-process compile on first launch (mirrors the Android gradle task).
    node docker/build-lib.js
  fi

  # Stage the server tree with the shared mobile runtime stager:
  # bootstrap.js + git-shippable server tree + pruned production node_modules +
  # _prebuilt-bundles/ + .runtime-tree-version.
  local staging_dir="${IOS_APP_DIR}/Luker/Resources/nodejs-project"
  node "${REPO_ROOT}/scripts/stage-mobile-runtime.mjs" \
    --repo-root "${REPO_ROOT}" \
    --output-dir "${staging_dir}" \
    --bootstrap "${REPO_ROOT}/android-app/app/src/main/assets/nodejs-project/bootstrap.js"

  if [[ ! -d "${staging_dir}" ]]; then
    echo "Staged runtime tree not found at ${staging_dir}" >&2
    exit 1
  fi
}

if [[ "${FLAVOR}" == "full" || "${FLAVOR}" == "both" ]]; then
  prepare_full_runtime
fi

xcodegen generate --spec "${IOS_APP_DIR}/project.yml"

DIST_DIR="${IOS_APP_DIR}/dist"
rm -rf "${DIST_DIR}"
mkdir -p "${DIST_DIR}"

build_single_flavor() {
  local target_flavor="$1"
  local scheme app_bundle_name derived_dir ipa_name

  if [[ "${target_flavor}" == "lite" ]]; then
    scheme="LukerLite"
    app_bundle_name="LukerLite.app"
    derived_dir="${IOS_APP_DIR}/build-lite"
    ipa_name="Luker-${APP_VERSION}-ios-lite-unsigned.ipa"
  else
    scheme="Luker"
    app_bundle_name="Luker.app"
    derived_dir="${IOS_APP_DIR}/build"
    ipa_name="Luker-${APP_VERSION}-ios-unsigned.ipa"
  fi

  xcodebuild \
    -project "${IOS_APP_DIR}/Luker.xcodeproj" \
    -scheme "${scheme}" \
    -configuration "${XC_CONFIG}" \
    -sdk iphoneos \
    -arch arm64 \
    -derivedDataPath "${derived_dir}" \
    MARKETING_VERSION="${APP_MARKETING_VERSION}" \
    CURRENT_PROJECT_VERSION="${APP_BUILD_VERSION}" \
    CODE_SIGNING_ALLOWED=NO \
    CODE_SIGNING_REQUIRED=NO \
    CODE_SIGN_IDENTITY="" \
    build

  local built_app="${derived_dir}/Build/Products/${XC_CONFIG}-iphoneos/${app_bundle_name}"
  if [[ ! -d "${built_app}" ]]; then
    echo "Built app bundle not found at ${built_app}" >&2
    exit 1
  fi

  local stage_root="${DIST_DIR}/.stage-${target_flavor}"
  local ipa_path="${DIST_DIR}/${ipa_name}"
  rm -rf "${stage_root}" "${ipa_path}"
  mkdir -p "${stage_root}/Payload"
  cp -R "${built_app}" "${stage_root}/Payload/${app_bundle_name}"
  (
    cd "${stage_root}"
    zip -qry "${ipa_path}" Payload
  )
  rm -rf "${stage_root}"

  echo "Unsigned IPA (${target_flavor}): ${ipa_path}"
}

if [[ "${FLAVOR}" == "full" ]]; then
  build_single_flavor full
elif [[ "${FLAVOR}" == "lite" ]]; then
  build_single_flavor lite
else
  build_single_flavor full
  build_single_flavor lite
fi
