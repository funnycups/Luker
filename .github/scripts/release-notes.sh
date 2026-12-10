#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (C) 2026 FunnyCups (https://github.com/funnycups)

# Print the changelog section for a release tag, without its heading, followed by a Download Guide.
# Usage: release-notes.sh <tag> [changelog-path]

set -euo pipefail

if [[ $# -lt 1 ]]; then
  echo "usage: $0 <tag> [changelog-path]" >&2
  exit 2
fi

tag="$1"
changelog="${2:-docs/changelog.md}"
version="${tag#v}"
target="## v${version} ("

if [[ ! -f "$changelog" ]]; then
  echo "Changelog not found: ${changelog}" >&2
  exit 1
fi

body="$(awk -v target="$target" '
  index($0, target) == 1 { found = 1; next }
  found && /^## / { exit }
  found { lines[++count] = $0 }
  END {
    if (!found) exit 1
    while (count > 0 && lines[count] ~ /^[[:space:]]*$/) count--
    start = 1
    while (start <= count && lines[start] ~ /^[[:space:]]*$/) start++
    for (i = start; i <= count; i++) {
      line = lines[i]
      if (line ~ /^###+ /) sub(/^#/, "", line)
      print line
    }
  }
' "$changelog")" || {
  echo "No '## v${version}' section in ${changelog}. Add the release section before tagging." >&2
  exit 1
}

if [[ -z "$body" ]]; then
  echo "Section '## v${version}' in ${changelog} is empty." >&2
  exit 1
fi

printf '%s\n' "$body"

cat <<EOF

## Download Guide

### Mobile — Full vs Lite

- **Full** (\`app-*-release.apk\` for Android, \`Luker-${version}-ios-unsigned.ipa\` for iOS): bundles the local Node.js backend so the app runs standalone on your device and can also connect to a remote Luker server.
- **Lite** (\`Luker-${version}-android-lite.apk\` for Android, \`Luker-${version}-ios-lite-unsigned.ipa\` for iOS): strips the local backend for a much smaller package and connects **only** to an existing remote Luker server; uses a separate app ID so it can be installed alongside Full.

### Android ABI Selection

Choose \`app-arm64-v8a-release.apk\` for most modern phones, \`app-universal-release.apk\` if unsure, or \`Luker-${version}-android-lite.apk\` if you only connect to a remote server.

### Desktop & HarmonyOS

Pick the installer matching your OS and architecture for Desktop. HarmonyOS HAPs are built from source (see [HarmonyOS Guide](https://luker.cups.moe/guide/harmonyos), supporting both \`--flavor full\` and \`--flavor lite\`) because of toolchain distribution licensing.
EOF
