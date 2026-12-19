import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { resolveWarmupBundlesDir } from '../harness/server.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const ANDROID_BOOTSTRAP = path.join(
    REPO_ROOT,
    'android-app',
    'app',
    'src',
    'full',
    'assets',
    'nodejs-project',
    'bootstrap.js',
);

function makeTempDir(prefix) {
    return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeValidBundleOutput(bundleDir) {
    fs.mkdirSync(bundleDir, { recursive: true });
    const legacyFiles = ['lib.core.bundle.js', 'lib.optional.bundle.js', 'codemirror.bundle.js'];
    const hashedFiles = {
        libCore: 'lib.core.111111111111.js',
        libOptional: 'lib.optional.222222222222.js',
        codemirror: 'codemirror.333333333333.js',
        appInit: 'app.init.444444444444.js',
        appCore: 'app.core.555555555555.js',
        faviconTheme: 'favicon-theme.666666666666.js',
    };
    const fileNames = Object.values(hashedFiles).sort();
    for (const fileName of [...legacyFiles, ...fileNames]) {
        fs.writeFileSync(path.join(bundleDir, fileName), `// ${fileName}\n`);
    }
    fs.writeFileSync(path.join(bundleDir, 'asset-manifest.json'), JSON.stringify({
        schemaVersion: 1,
        staticTreeHash: '0123456789ab',
        bundles: {
            libCore: `/_assets/${hashedFiles.libCore}`,
            libOptional: `/_assets/${hashedFiles.libOptional}`,
            codemirror: `/_assets/${hashedFiles.codemirror}`,
            appInit: `/_assets/${hashedFiles.appInit}`,
            appCore: `/_assets/${hashedFiles.appCore}`,
            faviconTheme: `/_assets/${hashedFiles.faviconTheme}`,
            extensions: {},
        },
        facades: {},
        files: fileNames,
    }, null, 2));
}

function runAndroidBootstrap(runtimeRoot) {
    const capturePath = path.join(runtimeRoot, 'captured-env.json');
    fs.copyFileSync(ANDROID_BOOTSTRAP, path.join(runtimeRoot, 'bootstrap.js'));
    fs.writeFileSync(
        path.join(runtimeRoot, 'server.js'),
        `import fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(capturePath)}, JSON.stringify({ prebuilt: process.env.LUKER_PREBUILT_BUNDLES_DIR ?? null }));\n`,
    );
    const env = { ...process.env };
    delete env.LUKER_PREBUILT_BUNDLES_DIR;
    execFileSync(process.execPath, [path.join(runtimeRoot, 'bootstrap.js')], { env });
    return JSON.parse(fs.readFileSync(capturePath, 'utf8'));
}

describe('prebuilt warmup and Android bootstrap validation', () => {
    const tempDirs = [];

    afterEach(() => {
        while (tempDirs.length > 0) {
            fs.rmSync(tempDirs.pop(), { recursive: true, force: true });
        }
    });

    test('resolveWarmupBundlesDir requires asset-manifest.json and all manifest files before reusing cache', () => {
        const dataRoot = makeTempDir('luker-warmup-');
        tempDirs.push(dataRoot);

        const legacyOnly = path.join(dataRoot, '_webpack', '01-legacy-only', 'output');
        fs.mkdirSync(legacyOnly, { recursive: true });
        for (const legacy of ['lib.core.bundle.js', 'lib.optional.bundle.js', 'codemirror.bundle.js']) {
            fs.writeFileSync(path.join(legacyOnly, legacy), `// ${legacy}\n`);
        }
        expect(resolveWarmupBundlesDir(dataRoot)).toBeNull();

        const incompleteManifest = path.join(dataRoot, '_webpack', '02-incomplete', 'output');
        writeValidBundleOutput(incompleteManifest);
        fs.unlinkSync(path.join(incompleteManifest, 'app.core.555555555555.js'));
        expect(resolveWarmupBundlesDir(dataRoot)).toBeNull();

        const completeOutput = path.join(dataRoot, '_webpack', '03-complete', 'output');
        writeValidBundleOutput(completeOutput);
        expect(resolveWarmupBundlesDir(dataRoot)).toBe(completeOutput);
    });

    test('resolveWarmupBundlesDir selects the valid cache dir with the newest asset-manifest.json mtimeMs', () => {
        const dataRoot = makeTempDir('luker-warmup-mtime-');
        tempDirs.push(dataRoot);

        const olderHashDir = path.join(dataRoot, '_webpack', '01-earlier-hash', 'output');
        const newerHashDir = path.join(dataRoot, '_webpack', 'ff-later-hash', 'output');
        writeValidBundleOutput(olderHashDir);
        writeValidBundleOutput(newerHashDir);

        const olderTime = new Date('2026-01-01T00:00:00.000Z');
        const newerTime = new Date('2026-01-02T00:00:00.000Z');
        fs.utimesSync(path.join(olderHashDir, 'asset-manifest.json'), olderTime, olderTime);
        fs.utimesSync(path.join(newerHashDir, 'asset-manifest.json'), newerTime, newerTime);
        expect(resolveWarmupBundlesDir(dataRoot)).toBe(newerHashDir);

        // Flip mtimes so the lexicographically earlier hash is now newer.
        const newestTime = new Date('2026-01-03T00:00:00.000Z');
        fs.utimesSync(path.join(olderHashDir, 'asset-manifest.json'), newestTime, newestTime);
        expect(resolveWarmupBundlesDir(dataRoot)).toBe(olderHashDir);

        // Equal mtimes break ties deterministically by directory name descending.
        fs.utimesSync(path.join(olderHashDir, 'asset-manifest.json'), newerTime, newerTime);
        fs.utimesSync(path.join(newerHashDir, 'asset-manifest.json'), newerTime, newerTime);
        expect(resolveWarmupBundlesDir(dataRoot)).toBe(newerHashDir);
    });

    test('Android bootstrap sets LUKER_PREBUILT_BUNDLES_DIR only when asset-manifest.json and legacy wrappers exist', () => {
        const incompleteRuntime = makeTempDir('luker-android-boot-incomplete-');
        const completeRuntime = makeTempDir('luker-android-boot-complete-');
        tempDirs.push(incompleteRuntime, completeRuntime);

        const incompletePrebuilt = path.join(incompleteRuntime, '_prebuilt-bundles');
        fs.mkdirSync(incompletePrebuilt, { recursive: true });
        for (const legacy of ['lib.core.bundle.js', 'lib.optional.bundle.js', 'codemirror.bundle.js']) {
            fs.writeFileSync(path.join(incompletePrebuilt, legacy), `// ${legacy}\n`);
        }
        expect(runAndroidBootstrap(incompleteRuntime).prebuilt).toBeNull();

        const completePrebuilt = path.join(completeRuntime, '_prebuilt-bundles');
        fs.mkdirSync(completePrebuilt, { recursive: true });
        fs.writeFileSync(path.join(completePrebuilt, 'asset-manifest.json'), '{}\n');
        for (const legacy of ['lib.core.bundle.js', 'lib.optional.bundle.js', 'codemirror.bundle.js']) {
            fs.writeFileSync(path.join(completePrebuilt, legacy), `// ${legacy}\n`);
        }
        expect(runAndroidBootstrap(completeRuntime).prebuilt).toBe(fs.realpathSync(completePrebuilt));
    });
});
