#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Synchronizes root `package.json` `optionalDependencies` with the version in
// `native-core/package-version.json` after the `@funnycups/luker-native-*`
// platform packages have been published to npm.

import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

import { NATIVE_PACKAGE_SPECS, readNativePackageVersion } from './stage-native-packages.mjs';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PKG_PATH = path.join(ROOT_DIR, 'package.json');

const versionArgIdx = process.argv.indexOf('--version');
const version = (versionArgIdx !== -1 && process.argv[versionArgIdx + 1])
    ? String(process.argv[versionArgIdx + 1]).trim()
    : readNativePackageVersion(ROOT_DIR);

const pkg = JSON.parse(fs.readFileSync(PKG_PATH, 'utf8'));
const existing = (pkg.optionalDependencies && typeof pkg.optionalDependencies === 'object')
    ? { ...pkg.optionalDependencies }
    : {};

for (const spec of Object.values(NATIVE_PACKAGE_SPECS)) {
    existing[spec.name] = version;
}

const sortedOptional = Object.fromEntries(
    Object.entries(existing).sort(([a], [b]) => a.localeCompare(b)),
);

pkg.optionalDependencies = sortedOptional;
fs.writeFileSync(PKG_PATH, `${JSON.stringify(pkg, null, 4)}\n`, 'utf8');
process.stdout.write(
    `Updated optionalDependencies in package.json to native-core v${version}. `
    + 'Run `npm install --package-lock-only` to lock registry integrity hashes.\n',
);
