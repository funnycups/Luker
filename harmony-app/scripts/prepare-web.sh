#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
REPO_ROOT="$(cd "${PROJECT_ROOT}/.." && pwd)"

RESFILE_DIR="${PROJECT_ROOT}/entry/src/full/resources/resfile/luker"
LEGACY_RESFILE_DIR="${PROJECT_ROOT}/entry/src/main/resources/resfile/luker"

if [ -e "${LEGACY_RESFILE_DIR}" ]; then
  rm -rf "${LEGACY_RESFILE_DIR}"
fi

echo "==> Building frontend bundles"
cd "${REPO_ROOT}"
node docker/build-lib.js

echo "==> Staging Luker project into resfile"
node "${REPO_ROOT}/scripts/stage-mobile-runtime.mjs" \
  --repo-root "${REPO_ROOT}" \
  --output-dir "${RESFILE_DIR}" \
  --target harmony \
  --bootstrap "${PROJECT_ROOT}/resfile-src/bootstrap.js" \
  --version-file "${RESFILE_DIR}/runtime-tree-version.txt"

echo "==> resfile ready: ${RESFILE_DIR} ($(du -sh "${RESFILE_DIR}" | cut -f1))"
