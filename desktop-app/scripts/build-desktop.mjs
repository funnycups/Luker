// Build the installable desktop artifacts for one platform.
//
// The app version comes from the repository root manifest, so a desktop
// build never drifts from the server version it embeds. electron-builder
// receives it through `extraMetadata`, which is also what `artifactName`
// expands against.
//
// Usage: node scripts/build-desktop.mjs <mac|win|linux>

import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { prepareBackend } from './prepare-backend.mjs';

export const PLATFORMS = ['mac', 'win', 'linux'];

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP_DIR = path.resolve(SCRIPT_DIR, '..');
export const GRACEFUL_FS_PRELOAD = path.join(SCRIPT_DIR, 'graceful-fs-preload.cjs');

export function buildElectronBuilderArgs({
    platform,
    version,
    cliPath,
    preloadPath = GRACEFUL_FS_PRELOAD,
}) {
    return [
        '--require',
        preloadPath,
        cliPath,
        `--${platform}`,
        '--publish',
        'never',
        `-c.extraMetadata.version=${version}`,
    ];
}

export async function buildDesktop(platform = process.argv[2]) {
    if (!PLATFORMS.includes(platform)) {
        console.error(`usage: node scripts/build-desktop.mjs <${PLATFORMS.join('|')}>`);
        process.exit(1);
    }

    const require = createRequire(import.meta.url);
    const { version } = require('../../package.json');
    const cliPath = require.resolve('electron-builder/cli');

    await prepareBackend();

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
        buildElectronBuilderArgs({ platform, version, cliPath }),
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
