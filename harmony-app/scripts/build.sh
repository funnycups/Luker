#!/usr/bin/env bash
# build.sh — build the unsigned Luker HAP(s) for HarmonyOS from source.
#
# For macOS and Linux. On Windows use build.ps1.
#
# Prerequisites:
#   - Node.js 24 or newer (required for full flavor)
#   - DevEco Studio installed (it provides the HarmonyOS toolchain and hvigorw)
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
REPO_ROOT="$(cd "${PROJECT_ROOT}/.." && pwd)"

FLAVOR="full"

usage() {
  cat <<'EOF'
Usage: bash harmony-app/scripts/build.sh [--flavor full|lite|both]

Options:
  --flavor <full|lite|both>  Product flavor to build (default: full)
  -h, --help                 Show this help message
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --flavor)
      if [[ $# -lt 2 ]]; then
        usage >&2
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
      echo "ERROR: Unknown argument: $1" >&2
      usage >&2
      exit 1
      ;;
  esac
done

case "${FLAVOR}" in
  full|lite|both) ;;
  *)
    echo "ERROR: Invalid flavor '${FLAVOR}'. Expected full, lite, or both." >&2
    usage >&2
    exit 1
    ;;
esac

read_app_version() {
  if command -v node >/dev/null 2>&1; then
    node -e "const fs = require('fs'); process.stdout.write(JSON.parse(fs.readFileSync(process.argv[1], 'utf8')).version);" "${REPO_ROOT}/package.json"
  elif command -v python3 >/dev/null 2>&1; then
    python3 -c "import json, sys; print(json.load(open(sys.argv[1], encoding='utf-8'))['version'])" "${REPO_ROOT}/package.json"
  else
    echo "ERROR: Neither node nor python3 is available to read package.json version." >&2
    return 1
  fi
}

APP_VERSION="$(read_app_version)"

LEGACY_RESFILE_DIR="${PROJECT_ROOT}/entry/src/main/resources/resfile/luker"
if [[ -e "${LEGACY_RESFILE_DIR}" ]]; then
  rm -rf "${LEGACY_RESFILE_DIR}"
fi

if [[ "${FLAVOR}" == "full" || "${FLAVOR}" == "both" ]]; then
  echo "==> Installing Node dependencies"
  cd "${REPO_ROOT}"
  npm install

  echo "==> Preparing the Node runtime"
  bash "${SCRIPT_DIR}/prepare-node.sh"

  echo "==> Preparing the web assets"
  bash "${SCRIPT_DIR}/prepare-web.sh"
fi

find_hvigorw() {
  if [ -n "${HVIGORW:-}" ] && [ -x "${HVIGORW}" ]; then
    echo "${HVIGORW}"; return 0
  fi
  if command -v hvigorw >/dev/null 2>&1; then
    command -v hvigorw; return 0
  fi
  for candidate in \
    "/Applications/DevEco-Studio.app/Contents/tools/hvigor/bin/hvigorw" \
    "${HOME}/Applications/DevEco-Studio.app/Contents/tools/hvigor/bin/hvigorw"; do
    if [ -x "${candidate}" ]; then echo "${candidate}"; return 0; fi
  done
  return 1
}

HVIGORW_BIN="$(find_hvigorw || true)"
if [ -z "${HVIGORW_BIN}" ]; then
  echo "ERROR: hvigorw not found." >&2
  echo "  Install DevEco Studio, add its tools/hvigor/bin to PATH, or set HVIGORW." >&2
  exit 1
fi

# DevEco ships the SDK and a Node.js that hvigor is compatible with. The system
# Node may be too new (hvigor calls fs.rmdirSync with recursive, removed in Node 26).
DEVECO_HOME="$(cd "$(dirname "${HVIGORW_BIN}")/../../.." 2>/dev/null && pwd || true)"
if [ -n "${DEVECO_HOME}" ] && [ -d "${DEVECO_HOME}/sdk" ]; then
  export DEVECO_SDK_HOME="${DEVECO_SDK_HOME:-${DEVECO_HOME}/sdk}"
  export DEVECO_NODE_HOME="${DEVECO_NODE_HOME:-${DEVECO_HOME}/tools/node}"
  export NODE_HOME="${NODE_HOME:-${DEVECO_HOME}/tools/node}"
  export PATH="${DEVECO_NODE_HOME}/bin:${DEVECO_HOME}/tools/ohpm/bin:${DEVECO_HOME}/tools/hvigor/bin:${PATH}"
fi

DIST_DIR="${PROJECT_ROOT}/dist"
rm -rf "${DIST_DIR}"
mkdir -p "${DIST_DIR}"

build_and_stage_product() {
  local product="$1"
  local target_dir="$2"
  local flavor_label="$3"

  echo "==> Building ${flavor_label} HAP (product=${product})"
  cd "${PROJECT_ROOT}"
  "${HVIGORW_BIN}" assembleHap -p "product=${product}" -p buildMode=release --no-daemon

  local src_hap="${PROJECT_ROOT}/entry/build/${product}/outputs/${target_dir}/entry-${target_dir}-unsigned.hap"
  if [[ ! -f "${src_hap}" ]]; then
    echo "ERROR: Expected HAP output not found: ${src_hap}" >&2
    exit 1
  fi

  local out_hap="${DIST_DIR}/Luker-${APP_VERSION}-harmonyos-${flavor_label}-unsigned.hap"
  cp -f "${src_hap}" "${out_hap}"
  echo "==> Done. HAP: ${out_hap}"
}

if [[ "${FLAVOR}" == "full" || "${FLAVOR}" == "both" ]]; then
  build_and_stage_product "default" "default" "full"
fi

if [[ "${FLAVOR}" == "lite" || "${FLAVOR}" == "both" ]]; then
  build_and_stage_product "lite" "lite" "lite"
fi
