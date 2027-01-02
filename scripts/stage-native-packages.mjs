#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later

import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export const NATIVE_PACKAGE_SPECS = Object.freeze({
    'darwin-arm64': {
        name: '@funnycups/luker-native-darwin-arm64',
        os: ['darwin'],
        cpu: ['arm64'],
    },
    'darwin-x64': {
        name: '@funnycups/luker-native-darwin-x64',
        os: ['darwin'],
        cpu: ['x64'],
    },
    'linux-x64-gnu': {
        name: '@funnycups/luker-native-linux-x64-gnu',
        os: ['linux'],
        cpu: ['x64'],
        libc: ['glibc'],
    },
    'linux-arm64-gnu': {
        name: '@funnycups/luker-native-linux-arm64-gnu',
        os: ['linux'],
        cpu: ['arm64'],
        libc: ['glibc'],
    },
    'linux-x64-musl': {
        name: '@funnycups/luker-native-linux-x64-musl',
        os: ['linux'],
        cpu: ['x64'],
        libc: ['musl'],
    },
    'linux-arm64-musl': {
        name: '@funnycups/luker-native-linux-arm64-musl',
        os: ['linux'],
        cpu: ['arm64'],
        libc: ['musl'],
    },
    'win32-x64': {
        name: '@funnycups/luker-native-win32-x64',
        os: ['win32'],
        cpu: ['x64'],
    },
    'win32-arm64': {
        name: '@funnycups/luker-native-win32-arm64',
        os: ['win32'],
        cpu: ['arm64'],
    },
    'android-arm64': {
        name: '@funnycups/luker-native-android-arm64',
        os: ['android'],
        cpu: ['arm64'],
    },
    'android-arm': {
        name: '@funnycups/luker-native-android-arm',
        os: ['android'],
        cpu: ['arm'],
    },
    'android-x64': {
        name: '@funnycups/luker-native-android-x64',
        os: ['android'],
        cpu: ['x64'],
    },
});

export function readNativePackageVersion(repoRoot = ROOT_DIR) {
    const metaPath = path.join(repoRoot, 'native-core', 'package-version.json');
    const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
    if (!meta || typeof meta.version !== 'string' || !meta.version.trim()) {
        throw new Error(`Invalid native-core package version metadata at ${metaPath}`);
    }
    return meta.version.trim();
}

export function stageNativePackage({
    target,
    addonPath,
    outputDir,
    version = null,
    repoRoot = ROOT_DIR,
}) {
    const spec = NATIVE_PACKAGE_SPECS[target];
    if (!spec) {
        throw new Error(
            `Unknown native package target "${target}". Expected one of: ${Object.keys(NATIVE_PACKAGE_SPECS).join(', ')}`,
        );
    }
    if (!addonPath || !fs.existsSync(addonPath) || !fs.statSync(addonPath).isFile()) {
        throw new Error(`Compiled native addon file not found: ${addonPath}`);
    }
    if (!outputDir) {
        throw new Error('stageNativePackage requires outputDir');
    }

    const rootPkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
    const resolvedVersion = (version && String(version).trim()) || readNativePackageVersion(repoRoot);
    const resolvedOut = path.resolve(outputDir);

    fs.rmSync(resolvedOut, { recursive: true, force: true });
    fs.mkdirSync(resolvedOut, { recursive: true });

    const pkgJson = {
        name: spec.name,
        version: resolvedVersion,
        description: `Prebuilt Luker C++20 native core addon for ${target}`,
        license: rootPkg.license || 'AGPL-3.0',
        homepage: rootPkg.homepage || 'https://luker.cups.moe',
        repository: rootPkg.repository || {
            type: 'git',
            url: 'git+https://github.com/funnycups/Luker.git',
        },
        bugs: rootPkg.bugs || {
            url: 'https://github.com/funnycups/Luker/issues',
        },
        os: spec.os,
        cpu: spec.cpu,
        ...(spec.libc ? { libc: spec.libc } : {}),
        main: 'index.cjs',
        files: [
            'index.cjs',
            'luker_native.node',
            'LICENSE',
        ],
        publishConfig: {
            access: 'public',
        },
        engines: rootPkg.engines || { node: '>= 24' },
    };

    fs.writeFileSync(path.join(resolvedOut, 'package.json'), `${JSON.stringify(pkgJson, null, 4)}\n`, 'utf8');
    fs.writeFileSync(
        path.join(resolvedOut, 'index.cjs'),
        '\'use strict\';\nmodule.exports = require(\'./luker_native.node\');\n',
        'utf8',
    );
    fs.copyFileSync(path.resolve(addonPath), path.join(resolvedOut, 'luker_native.node'));

    const licensePath = path.join(repoRoot, 'LICENSE');
    if (fs.existsSync(licensePath)) {
        fs.copyFileSync(licensePath, path.join(resolvedOut, 'LICENSE'));
    }

    return {
        name: spec.name,
        version: resolvedVersion,
        target,
        outputDir: resolvedOut,
    };
}

function parseCliArgs(argv) {
    const out = { target: '', addonPath: '', outputDir: '', version: '' };
    for (let i = 0; i < argv.length; i += 1) {
        const arg = argv[i];
        if (arg === '--target' && argv[i + 1]) out.target = argv[++i];
        else if (arg === '--addon' && argv[i + 1]) out.addonPath = argv[++i];
        else if (arg === '--output-dir' && argv[i + 1]) out.outputDir = argv[++i];
        else if (arg === '--version' && argv[i + 1]) out.version = argv[++i];
        else throw new Error(`Unknown argument: ${arg}`);
    }
    return out;
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
    const cli = parseCliArgs(process.argv.slice(2));
    const result = stageNativePackage({
        target: cli.target,
        addonPath: cli.addonPath,
        outputDir: cli.outputDir,
        version: cli.version || null,
    });
    process.stdout.write(`Staged ${result.name}@${result.version} in ${result.outputDir}\n`);
}
