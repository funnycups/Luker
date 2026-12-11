#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd -- "${SCRIPT_DIR}/../.." && pwd)"
ANDROID_DIR="${REPO_ROOT}/android-app"

MODE="debug"
FLAVOR="${ANDROID_BUILD_FLAVOR:-full}"
MODE_SET=0

usage() {
  cat >&2 <<'EOF'
Usage: bash android-app/scripts/build-android-apk.sh [debug|release] [--flavor full|lite|both]

Environment overrides:
  ANDROID_BUILD_FLAVOR   Default flavor when --flavor is omitted (full|lite|both)
  INSTALL_RUNTIME_DEPS   Set 0 to skip `npm ci --omit=dev` on full builds
  FETCH_NODEJS_MOBILE    Set 0 to skip fetching nodejs-mobile on full builds
  ANDROID_CLEAN_BUILD    Set 1 to run Gradle clean before building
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
  debug) MODE_CAP="Debug" ;;
  release) MODE_CAP="Release" ;;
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

cd "${REPO_ROOT}"

read_app_version() {
  if command -v node >/dev/null 2>&1; then
    node -e "import fs from 'node:fs'; console.log(JSON.parse(fs.readFileSync('./package.json', 'utf8')).version);"
  else
    python3 -c "import json; print(json.load(open('./package.json', encoding='utf-8'))['version'])"
  fi
}

APP_VERSION="$(read_app_version)"
DIST_DIR="${ANDROID_DIR}/dist"
rm -rf "${DIST_DIR}"
mkdir -p "${DIST_DIR}"

if [[ "${FLAVOR}" == "full" || "${FLAVOR}" == "both" ]]; then
  if [[ "${INSTALL_RUNTIME_DEPS:-1}" == "1" ]]; then
    npm ci --omit=dev
  fi

  if [[ "${FETCH_NODEJS_MOBILE:-1}" == "1" ]]; then
    node android-app/scripts/fetch-nodejs-mobile.mjs
  fi
fi

# Avoid relying on executable mode from git checkout (common on mixed Windows/Linux repos).
GRADLEW_CMD=(bash android-app/gradlew -p android-app)

if [[ "${ANDROID_CLEAN_BUILD:-0}" == "1" ]]; then
  "${GRADLEW_CMD[@]}" clean
fi

stage_full_apks() {
  local apk_dir="${ANDROID_DIR}/app/build/outputs/apk/full/${MODE}"
  if [[ ! -d "${apk_dir}" ]]; then
    echo "Expected Full APK output directory not found: ${apk_dir}" >&2
    exit 1
  fi

  local copied=0
  local apk base normalized
  shopt -s nullglob
  for apk in "${apk_dir}"/*.apk; do
    base="$(basename "${apk}")"
    if [[ "${base}" == *-unsigned.apk ]]; then
      continue
    fi
    # Strip the flavor token so Full release assets retain their legacy names.
    normalized="${base/app-full-/app-}"
    cp -f "${apk}" "${DIST_DIR}/${normalized}"
    echo "Packaged Full APK: ${DIST_DIR}/${normalized}"
    copied=$((copied + 1))
  done
  shopt -u nullglob

  if [[ "${copied}" -eq 0 ]]; then
    echo "No signed/usable Full APK found under ${apk_dir}" >&2
    exit 1
  fi
}

stage_lite_apk() {
  local apk_dir="${ANDROID_DIR}/app/build/outputs/apk/lite/${MODE}"
  if [[ ! -d "${apk_dir}" ]]; then
    echo "Expected Lite APK output directory not found: ${apk_dir}" >&2
    exit 1
  fi

  local target_name
  if [[ "${MODE}" == "release" ]]; then
    target_name="Luker-${APP_VERSION}-android-lite.apk"
  else
    target_name="Luker-${APP_VERSION}-android-lite-debug.apk"
  fi

  local selected=""
  local apk base
  shopt -s nullglob
  for apk in "${apk_dir}"/*.apk; do
    base="$(basename "${apk}")"
    if [[ "${base}" == *-unsigned.apk ]]; then
      continue
    fi
    if [[ "${base}" == *universal* ]]; then
      selected="${apk}"
      break
    fi
    if [[ -z "${selected}" ]]; then
      selected="${apk}"
    fi
  done
  shopt -u nullglob

  if [[ -z "${selected}" ]]; then
    echo "No signed/usable Lite APK found under ${apk_dir}" >&2
    exit 1
  fi

  cp -f "${selected}" "${DIST_DIR}/${target_name}"
  echo "Packaged Lite APK: ${DIST_DIR}/${target_name}"
}

if [[ "${FLAVOR}" == "full" || "${FLAVOR}" == "both" ]]; then
  "${GRADLEW_CMD[@]}" ":app:assembleFull${MODE_CAP}"
  stage_full_apks
fi

if [[ "${FLAVOR}" == "lite" || "${FLAVOR}" == "both" ]]; then
  "${GRADLEW_CMD[@]}" ":app:assembleLite${MODE_CAP}" -PlukerBuildLiteOnly=true
  stage_lite_apk
fi
