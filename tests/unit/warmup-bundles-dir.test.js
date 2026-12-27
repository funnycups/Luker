import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { resolveWarmupBundlesDir } from '../harness/server.js';
import {
    createAsyncFileLogger,
    enableBootstrapCompileCache,
    resolveCompileCacheDir,
} from '../../android-app/app/src/full/assets/nodejs-project/bootstrap.js';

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

function runAndroidBootstrap(runtimeRoot, { extraEnv = {}, serverSource } = {}) {
    const capturePath = path.join(runtimeRoot, 'captured-env.json');
    fs.copyFileSync(ANDROID_BOOTSTRAP, path.join(runtimeRoot, 'bootstrap.js'));
    fs.writeFileSync(
        path.join(runtimeRoot, 'server.js'),
        serverSource ?? [
            'import fs from \'node:fs\';',
            'import module from \'node:module\';',
            'console.log(\'boot-hello-1\');',
            'console.info(\'boot-hello-2\');',
            `fs.writeFileSync(${JSON.stringify(capturePath)}, JSON.stringify({`,
            '  prebuilt: process.env.LUKER_PREBUILT_BUNDLES_DIR ?? null,',
            '  compileCacheEnv: process.env.NODE_COMPILE_CACHE ?? null,',
            '  compileCacheDir: typeof module.getCompileCacheDir === \'function\' ? module.getCompileCacheDir() ?? null : null,',
            '}));',
        ].join('\n'),
    );
    const env = { ...process.env, ...extraEnv };
    delete env.LUKER_PREBUILT_BUNDLES_DIR;
    if (!Object.prototype.hasOwnProperty.call(extraEnv, 'NODE_COMPILE_CACHE')) {
        delete env.NODE_COMPILE_CACHE;
    }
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

    test('Android bootstrap passes through _prebuilt-bundles whenever the directory exists and defers validation to the server', () => {
        const missingRuntime = makeTempDir('luker-android-boot-missing-');
        const presentRuntime = makeTempDir('luker-android-boot-present-');
        tempDirs.push(missingRuntime, presentRuntime);

        expect(runAndroidBootstrap(missingRuntime).prebuilt).toBeNull();

        const prebuiltDir = path.join(presentRuntime, '_prebuilt-bundles');
        fs.mkdirSync(prebuiltDir, { recursive: true });
        expect(runAndroidBootstrap(presentRuntime).prebuilt).toBe(fs.realpathSync(prebuiltDir));
    });

    test('Android/iOS bootstrap enables NODE_COMPILE_CACHE and flushes buffered logs synchronously on exit', () => {
        const runtimeRoot = makeTempDir('luker-android-boot-cc-');
        const cacheRoot = makeTempDir('luker-android-cc-dir-');
        tempDirs.push(runtimeRoot, cacheRoot);

        const configuredCache = path.join(cacheRoot, 'node-compile-cache', 'v1.0.0');
        const captured = runAndroidBootstrap(runtimeRoot, {
            extraEnv: { NODE_COMPILE_CACHE: configuredCache },
        });

        expect(captured.compileCacheEnv).toBe(configuredCache);
        expect(fs.existsSync(configuredCache)).toBe(true);
        expect(typeof captured.compileCacheDir).toBe('string');
        expect(fs.realpathSync(captured.compileCacheDir).startsWith(fs.realpathSync(configuredCache))).toBe(true);

        const logText = fs.readFileSync(path.join(runtimeRoot, 'bootstrap.log'), 'utf8');
        expect(logText).toContain('[LOG] boot-hello-1');
        expect(logText).toContain('[INFO] boot-hello-2');
        expect(logText).toContain('[BOOT] server.js import resolved');
        expect(logText).toContain('[EXIT] code=0');
    });

    test('Android/iOS bootstrap runs when imported via symlink shim as on iOS', () => {
        const root = makeTempDir('luker-ios-symlink-boot-');
        tempDirs.push(root);
        const bundleDir = path.join(root, 'bundle');
        const runtimeDir = path.join(root, 'runtime');
        fs.mkdirSync(bundleDir, { recursive: true });
        fs.mkdirSync(runtimeDir, { recursive: true });

        const capturePath = path.join(runtimeDir, 'symlink-capture.json');
        fs.copyFileSync(ANDROID_BOOTSTRAP, path.join(bundleDir, 'bootstrap.js'));
        fs.writeFileSync(
            path.join(bundleDir, 'server.js'),
            `import fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(capturePath)}, JSON.stringify({ cwd: process.cwd() }));\n`,
        );
        fs.symlinkSync(path.join(bundleDir, 'bootstrap.js'), path.join(runtimeDir, 'bootstrap.js'));
        fs.symlinkSync(path.join(bundleDir, 'server.js'), path.join(runtimeDir, 'server.js'));

        const shim = [
            'const { pathToFileURL } = require(\'node:url\');',
            'import(pathToFileURL(process.argv[1]).href).catch((err) => { console.error(err); process.exit(1); });',
        ].join('\n');
        execFileSync(
            process.execPath,
            ['--preserve-symlinks', '--preserve-symlinks-main', '-e', shim, path.join(runtimeDir, 'bootstrap.js')],
            { env: { ...process.env } },
        );

        const captured = JSON.parse(fs.readFileSync(capturePath, 'utf8'));
        expect(fs.realpathSync(captured.cwd)).toBe(fs.realpathSync(runtimeDir));
    });

    test('Android/iOS bootstrap logger coalesces async appends and flushes queued entries synchronously on fatal error', async () => {
        const root = makeTempDir('luker-android-logger-');
        tempDirs.push(root);
        const logFile = path.join(root, 'bootstrap.log');
        const logger = createAsyncFileLogger(logFile);

        logger.log('LOG', 'first');
        logger.log('INFO', 'second');
        await logger.flush();

        const asyncOutput = fs.readFileSync(logFile, 'utf8');
        expect(asyncOutput).toContain('[LOG] first\n');
        expect(asyncOutput).toContain('[INFO] second\n');

        logger.log('WARN', 'buffered-before-fatal');
        logger.logSync('UNCAUGHT_EXCEPTION', new Error('crash-detail'));
        const fatalOutput = fs.readFileSync(logFile, 'utf8');
        expect(fatalOutput.indexOf('[WARN] buffered-before-fatal')).toBeGreaterThan(-1);
        expect(fatalOutput.indexOf('[UNCAUGHT_EXCEPTION] Error: crash-detail')).toBeGreaterThan(
            fatalOutput.indexOf('[WARN] buffered-before-fatal'),
        );

        const cacheTarget = path.join(root, 'cc-fallback');
        expect(resolveCompileCacheDir({ env: {}, fallbackDir: cacheTarget })).toBe(cacheTarget);
        const ccResult = enableBootstrapCompileCache({
            env: { NODE_DISABLE_COMPILE_CACHE: '1' },
            fallbackDir: cacheTarget,
        });
        expect(ccResult.status).toBe('disabled');
    });
});
