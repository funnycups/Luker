// Build the installable desktop artifacts for one platform (optionally pinned
// to a single target architecture and prebuilt native-core `.node` addon).
//
// The app version comes from the repository root manifest, so a desktop
// build never drifts from the server version it embeds. electron-builder
// receives it through `extraMetadata`, which is also what `artifactName`
// expands against.
//
// Usage: node scripts/build-desktop.mjs <mac|win|linux> [--arch <x64|arm64>] [--native-addon <path>]

import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { prepareBackend } from './prepare-backend.mjs';

export const PLATFORMS = ['mac', 'win', 'linux'];
export const ARCHES = ['x64', 'arm64'];
export const PLATFORM_TARGETS = Object.freeze({
    mac: ['dmg', 'zip'],
    win: ['nsis', 'zip'],
    linux: ['AppImage', 'deb', 'rpm'],
});

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP_DIR = path.resolve(SCRIPT_DIR, '..');
export const GRACEFUL_FS_PRELOAD = path.join(SCRIPT_DIR, 'graceful-fs-preload.cjs');

export function buildElectronBuilderArgs({
    platform,
    version,
    cliPath,
    preloadPath = GRACEFUL_FS_PRELOAD,
    arch = null,
}) {
    const platformArgs = arch
        ? [`--${platform}`, ...PLATFORM_TARGETS[platform], `--${arch}`]
        : [`--${platform}`];

    return [
        '--require',
        preloadPath,
        cliPath,
        ...platformArgs,
        '--publish',
        'never',
        `-c.extraMetadata.version=${version}`,
    ];
}

export function parseDesktopBuildArgs(argv) {
    let platform = '';
    let arch = null;
    let nativeAddonPath = process.env.LUKER_DESKTOP_NATIVE_ADDON || null;

    for (let i = 0; i < argv.length; i += 1) {
        const arg = argv[i];
        if (arg === '--arch' && argv[i + 1]) {
            arch = argv[++i];
        } else if (arg.startsWith('--arch=')) {
            arch = arg.slice('--arch='.length);
        } else if (arg === '--native-addon' && argv[i + 1]) {
            nativeAddonPath = argv[++i];
        } else if (arg.startsWith('--native-addon=')) {
            nativeAddonPath = arg.slice('--native-addon='.length);
        } else if (!arg.startsWith('-') && !platform) {
            platform = arg;
        } else {
            throw new Error(`Unknown argument: ${arg}`);
        }
    }

    return { platform, arch, nativeAddonPath };
}

export async function buildDesktop(cliInput = process.argv.slice(2)) {
    const { platform, arch, nativeAddonPath } = Array.isArray(cliInput)
        ? parseDesktopBuildArgs(cliInput)
        : { platform: cliInput, arch: null, nativeAddonPath: process.env.LUKER_DESKTOP_NATIVE_ADDON || null };

    if (!PLATFORMS.includes(platform)) {
        console.error(`usage: node scripts/build-desktop.mjs <${PLATFORMS.join('|')}> [--arch <${ARCHES.join('|')}>] [--native-addon <path>]`);
        process.exit(1);
    }
    if (arch !== null && !ARCHES.includes(arch)) {
        console.error(`invalid --arch "${arch}"; expected one of: ${ARCHES.join(', ')}`);
        process.exit(1);
    }

    const require = createRequire(import.meta.url);
    const { version } = require('../../package.json');
    const cliPath = require.resolve('electron-builder/cli');

    await prepareBackend({ nativeAddonPath });

    // Preload graceful-fs before electron-builder loads its signing modules so
    // unbounded concurrent fs.open calls queue on EMFILE instead of aborting
    // macOS builds on hosts with low per-process file descriptor limits.
    // `--publish never` keeps the packaging run from resolving a publisher at
    // the end. The manifest carries a repository URL so the deb and rpm targets
    // write their install flavour marker, and on a CI machine that URL is
    // enough for electron-builder to construct a GitHub publisher, which aborts
    // the whole build when no token is present. Releases are published from the
    // workflow.
    const result = spawnSync(
        process.execPath,
        buildElectronBuilderArgs({ platform, version, cliPath, arch }),
        {
            cwd: DESKTOP_DIR,
            stdio: 'inherit',
        },
    );

    if (result.error) {
        throw result.error;
    }
    if (result.status !== 0) {
        process.exit(result.status ?? 1);
    }
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
    await buildDesktop();
}
