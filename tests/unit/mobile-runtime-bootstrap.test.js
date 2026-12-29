import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
    createAsyncFileLogger,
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

function runAndroidBootstrap(runtimeRoot, { extraEnv = {}, serverSource } = {}) {
    const capturePath = path.join(runtimeRoot, 'captured-env.json');
    fs.copyFileSync(ANDROID_BOOTSTRAP, path.join(runtimeRoot, 'bootstrap.js'));
    fs.writeFileSync(
        path.join(runtimeRoot, 'server.js'),
        serverSource ?? [
            'import fs from \'node:fs\';',
            'import module from \'node:module\';',
            'import os from \'node:os\';',
            'console.log(\'boot-hello-1\');',
            'console.info(\'boot-hello-2\');',
            `fs.writeFileSync(${JSON.stringify(capturePath)}, JSON.stringify({`,
            '  prebuilt: process.env.LUKER_PREBUILT_BUNDLES_DIR ?? null,',
            '  compileCacheEnv: process.env.NODE_COMPILE_CACHE ?? null,',
            '  compileCacheDir: typeof module.getCompileCacheDir === \'function\' ? module.getCompileCacheDir() ?? null : null,',
            '  tmpDirEnv: process.env.TMPDIR ?? null,',
            '  osTmpDir: os.tmpdir(),',
            '}));',
        ].join('\n'),
    );
    const env = { ...process.env, ...extraEnv };
    delete env.LUKER_PREBUILT_BUNDLES_DIR;
    if (!Object.prototype.hasOwnProperty.call(extraEnv, 'NODE_COMPILE_CACHE')) {
        delete env.NODE_COMPILE_CACHE;
    }
    for (const key of ['TMPDIR', 'TMP', 'TEMP']) {
        if (!Object.prototype.hasOwnProperty.call(extraEnv, key)) {
            delete env[key];
        } else if (extraEnv[key] === undefined) {
            delete env[key];
        }
    }
    execFileSync(process.execPath, [path.join(runtimeRoot, 'bootstrap.js')], { env });
    return JSON.parse(fs.readFileSync(capturePath, 'utf8'));
}

describe('Android/iOS runtime bootstrap', () => {
    const tempDirs = [];

    afterEach(() => {
        while (tempDirs.length > 0) {
            fs.rmSync(tempDirs.pop(), { recursive: true, force: true });
        }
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

    test('Android/iOS bootstrap configures a writable TMPDIR fallback when unset and preserves host TMPDIR', () => {
        const unsetRuntime = makeTempDir('luker-android-boot-tmp-unset-');
        const configuredRuntime = makeTempDir('luker-android-boot-tmp-set-');
        const hostTmp = path.join(makeTempDir('luker-android-host-tmp-'), 'tmp');
        tempDirs.push(unsetRuntime, configuredRuntime, path.dirname(hostTmp));

        const unsetCaptured = runAndroidBootstrap(unsetRuntime);
        const expectedFallback = path.join(unsetRuntime, 'data', '.tmp');
        expect(fs.existsSync(expectedFallback)).toBe(true);
        expect(fs.realpathSync(unsetCaptured.tmpDirEnv)).toBe(fs.realpathSync(expectedFallback));
        expect(fs.realpathSync(unsetCaptured.osTmpDir)).toBe(fs.realpathSync(expectedFallback));

        const configuredCaptured = runAndroidBootstrap(configuredRuntime, {
            extraEnv: { TMPDIR: hostTmp },
        });
        expect(fs.existsSync(hostTmp)).toBe(true);
        expect(configuredCaptured.tmpDirEnv).toBe(hostTmp);
        expect(fs.realpathSync(configuredCaptured.osTmpDir)).toBe(fs.realpathSync(hostTmp));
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
    });
});
