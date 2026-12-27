import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
    createAsyncFileLogger,
    enableBootstrapCompileCache,
    prepareHarmonyRuntime,
    resolveCompileCacheDir,
} from '../../harmony-app/resfile-src/bootstrap.js';

function makeTempDir(prefix) {
    return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeFile(filePath, content) {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, content);
}

function writeValidPrebuiltBundles(dir) {
    const hashedFiles = [
        'app.core.0123456789ab.js',
        'app.init.0123456789ab.js',
        'favicon-theme.0123456789ab.js',
    ];
    writeFile(path.join(dir, 'lib.core.bundle.js'), '// core\n');
    writeFile(path.join(dir, 'lib.optional.bundle.js'), '// optional\n');
    writeFile(path.join(dir, 'codemirror.bundle.js'), '// codemirror\n');
    for (const fileName of hashedFiles) {
        writeFile(path.join(dir, fileName), `// ${fileName}\n`);
    }
    writeFile(path.join(dir, 'asset-manifest.json'), JSON.stringify({
        schemaVersion: 1,
        staticTreeHash: '0123456789ab',
        bundles: {
            libCore: '/_assets/lib.core.bundle.js',
            libOptional: '/_assets/lib.optional.bundle.js',
            codemirror: '/_assets/codemirror.bundle.js',
            appInit: '/_assets/app.init.0123456789ab.js',
            appCore: '/_assets/app.core.0123456789ab.js',
            faviconTheme: '/_assets/favicon-theme.0123456789ab.js',
        },
        facades: {},
        files: [
            'lib.core.bundle.js',
            'lib.optional.bundle.js',
            'codemirror.bundle.js',
            ...hashedFiles,
        ],
    }));
}

describe('HarmonyOS copy-based runtime bootstrap', () => {
    const tempDirs = [];

    afterEach(() => {
        while (tempDirs.length > 0) {
            fs.rmSync(tempDirs.pop(), { recursive: true, force: true });
        }
    });

    test('copies top-level bundle entries into a real runtime and points plugin and extension paths at it', async () => {
        const root = makeTempDir('luker-harmony-boot-');
        tempDirs.push(root);

        const sourceRoot = path.join(root, 'resfile', 'luker');
        const dataRoot = path.join(root, 'el2', 'luker-data');
        const runtimeRoot = path.join(root, 'el2', 'luker-runtime');

        fs.mkdirSync(path.join(sourceRoot, 'src'), { recursive: true });
        fs.mkdirSync(path.join(sourceRoot, 'public', 'scripts', 'extensions', 'third-party'), { recursive: true });
        fs.mkdirSync(path.join(sourceRoot, 'default'), { recursive: true });
        fs.mkdirSync(path.join(sourceRoot, 'plugins'), { recursive: true });
        fs.mkdirSync(path.join(sourceRoot, 'node_modules', 'demo'), { recursive: true });
        fs.mkdirSync(path.join(sourceRoot, '_prebuilt-bundles'), { recursive: true });

        writeFile(path.join(sourceRoot, 'server.js'), 'export default {};\n');
        writeFile(path.join(sourceRoot, 'package.json'), '{"name":"luker","type":"module"}\n');
        writeFile(path.join(sourceRoot, 'config.yaml'), 'port: 8000\n');
        writeFile(path.join(sourceRoot, 'whitelist.txt'), '127.0.0.1\n');
        writeFile(path.join(sourceRoot, 'plugins', 'builtin-plugin.js'), 'module.exports = 1;\n');
        writeFile(path.join(sourceRoot, 'runtime-tree-version.txt'), 'sha256-123456\n');
        writeValidPrebuiltBundles(path.join(sourceRoot, '_prebuilt-bundles'));

        const result = await prepareHarmonyRuntime({
            sourceRoot,
            runtimeRoot,
            dataRoot,
            port: '8000',
        });

        expect(fs.lstatSync(path.join(runtimeRoot, 'server.js')).isSymbolicLink()).toBe(false);
        expect(fs.lstatSync(path.join(runtimeRoot, 'src')).isSymbolicLink()).toBe(false);
        expect(fs.lstatSync(path.join(runtimeRoot, 'node_modules')).isSymbolicLink()).toBe(false);
        expect(fs.lstatSync(path.join(runtimeRoot, 'plugins')).isSymbolicLink()).toBe(false);
        expect(fs.lstatSync(path.join(runtimeRoot, 'public')).isSymbolicLink()).toBe(false);
        expect(fs.existsSync(path.join(runtimeRoot, '_server-plugins'))).toBe(false);

        expect(fs.readFileSync(path.join(runtimeRoot, 'server.js'), 'utf8')).toBe('export default {};\n');
        expect(fs.readFileSync(path.join(runtimeRoot, 'plugins', 'builtin-plugin.js'), 'utf8')).toBe(
            'module.exports = 1;\n',
        );
        expect(fs.readFileSync(path.join(runtimeRoot, 'whitelist.txt'), 'utf8')).toBe('127.0.0.1\n');
        expect(
            fs.existsSync(path.join(runtimeRoot, '_prebuilt-bundles', 'asset-manifest.json')),
        ).toBe(true);
        expect(
            fs.readFileSync(path.join(runtimeRoot, '_prebuilt-bundles', 'lib.core.bundle.js'), 'utf8'),
        ).toBe('// core\n');
        expect(fs.readFileSync(path.join(runtimeRoot, '.bundle-tree-version'), 'utf8').trim()).toBe(
            'sha256-123456',
        );

        expect(result.cliArgs).toEqual([
            '--port', '8000',
            '--dataRoot', dataRoot,
            '--serverPluginsPath', path.join(runtimeRoot, 'plugins'),
            '--globalExtensionsPath', path.join(runtimeRoot, 'public', 'scripts', 'extensions', 'third-party'),
            '--configPath', path.join(dataRoot, 'config.yaml'),
            '--backupsPath', path.join(dataRoot, 'backups'),
        ]);
        expect(result.serverPluginsRoot).toBe(path.join(runtimeRoot, 'plugins'));
        expect(result.globalExtensionsRoot).toBe(
            path.join(runtimeRoot, 'public', 'scripts', 'extensions', 'third-party'),
        );
        expect(result.prebuiltBundlesDir).toBe(path.join(runtimeRoot, '_prebuilt-bundles'));
    });

    test('merges a new bundle without deleting user plugins, extensions, whitelist, or migrated config', async () => {
        const root = makeTempDir('luker-harmony-update-');
        tempDirs.push(root);

        const sourceRoot = path.join(root, 'resfile', 'luker');
        const dataRoot = path.join(root, 'el2', 'luker-data');
        const runtimeRoot = path.join(root, 'el2', 'luker-runtime');

        fs.mkdirSync(path.join(sourceRoot, 'src'), { recursive: true });
        fs.mkdirSync(path.join(sourceRoot, 'plugins'), { recursive: true });
        fs.mkdirSync(path.join(sourceRoot, 'public', 'scripts', 'extensions', 'third-party', 'builtin-ext'), {
            recursive: true,
        });
        writeFile(path.join(sourceRoot, 'server.js'), '// new bundle\n');
        writeFile(path.join(sourceRoot, 'config.yaml'), 'port: 8000\n');
        writeFile(path.join(sourceRoot, 'whitelist.txt'), '127.0.0.1\n');
        writeFile(path.join(sourceRoot, 'plugins', 'builtin-plugin.js'), 'module.exports = "builtin";\n');
        writeFile(
            path.join(sourceRoot, 'public', 'scripts', 'extensions', 'third-party', 'builtin-ext', 'manifest.json'),
            '{"display_name":"Builtin Ext"}',
        );
        writeFile(path.join(sourceRoot, 'runtime-tree-version.txt'), 'sha256-two\n');

        // Runtime tree left by the previous copy-based release.
        writeFile(path.join(runtimeRoot, 'server.js'), '// old bundle\n');
        writeFile(path.join(runtimeRoot, 'plugins', 'user-plugin', 'index.js'), 'module.exports = 1;\n');
        writeFile(
            path.join(runtimeRoot, 'public', 'scripts', 'extensions', 'third-party', 'user-ext', 'manifest.json'),
            '{"display_name":"User Ext"}',
        );
        writeFile(path.join(runtimeRoot, 'whitelist.txt'), '127.0.0.1\n192.168.1.5\n');
        writeFile(path.join(runtimeRoot, 'config.yaml'), 'port: 8123 # customized\n');
        writeFile(path.join(runtimeRoot, '.bundle-marker'), 'legacy-signature');

        // Runtime data root written by the zero-copy build before it failed.
        writeFile(path.join(dataRoot, 'plugins', 'data-plugin', 'index.js'), 'module.exports = 2;\n');
        writeFile(
            path.join(dataRoot, 'extensions', 'third-party', 'data-ext', 'manifest.json'),
            '{"display_name":"Data Ext"}',
        );
        writeFile(path.join(runtimeRoot, '_prebuilt-bundles', 'app.core.staleoldhash.js'), '// stale\n');
        writeValidPrebuiltBundles(path.join(sourceRoot, '_prebuilt-bundles'));

        const result = await prepareHarmonyRuntime({
            sourceRoot,
            runtimeRoot,
            dataRoot,
            port: '8000',
        });

        expect(fs.readFileSync(path.join(dataRoot, 'config.yaml'), 'utf8')).toContain('8123');
        expect(fs.readFileSync(path.join(runtimeRoot, 'server.js'), 'utf8')).toBe('// new bundle\n');
        expect(fs.readFileSync(path.join(runtimeRoot, 'plugins', 'user-plugin', 'index.js'), 'utf8')).toBe(
            'module.exports = 1;\n',
        );
        expect(fs.readFileSync(path.join(runtimeRoot, 'plugins', 'data-plugin', 'index.js'), 'utf8')).toBe(
            'module.exports = 2;\n',
        );
        expect(fs.readFileSync(path.join(runtimeRoot, 'plugins', 'builtin-plugin.js'), 'utf8')).toBe(
            'module.exports = "builtin";\n',
        );
        expect(
            fs.readFileSync(
                path.join(runtimeRoot, 'public', 'scripts', 'extensions', 'third-party', 'user-ext', 'manifest.json'),
                'utf8',
            ),
        ).toContain('User Ext');
        expect(
            fs.readFileSync(
                path.join(runtimeRoot, 'public', 'scripts', 'extensions', 'third-party', 'data-ext', 'manifest.json'),
                'utf8',
            ),
        ).toContain('Data Ext');
        expect(
            fs.readFileSync(
                path.join(runtimeRoot, 'public', 'scripts', 'extensions', 'third-party', 'builtin-ext', 'manifest.json'),
                'utf8',
            ),
        ).toContain('Builtin Ext');
        expect(fs.readFileSync(path.join(runtimeRoot, 'whitelist.txt'), 'utf8')).toContain('192.168.1.5');
        expect(fs.existsSync(path.join(runtimeRoot, '_prebuilt-bundles', 'app.core.staleoldhash.js'))).toBe(false);
        expect(fs.existsSync(path.join(runtimeRoot, '_prebuilt-bundles', 'app.core.0123456789ab.js'))).toBe(true);
        expect(fs.existsSync(path.join(runtimeRoot, '_server-plugins'))).toBe(false);
        expect(fs.readFileSync(path.join(runtimeRoot, '.bundle-tree-version'), 'utf8').trim()).toBe('sha256-two');
        expect(result.cliArgs).toContain(path.join(runtimeRoot, 'plugins'));

        // A second launch with the same bundle version does not touch the runtime tree.
        writeFile(path.join(sourceRoot, 'server.js'), '// newer bundle without a version bump\n');
        writeFile(path.join(runtimeRoot, 'plugins', 'after-first.js'), 'module.exports = 3;\n');
        await prepareHarmonyRuntime({
            sourceRoot,
            runtimeRoot,
            dataRoot,
            port: '8000',
        });
        expect(fs.readFileSync(path.join(runtimeRoot, 'server.js'), 'utf8')).toBe('// new bundle\n');
        expect(fs.readFileSync(path.join(runtimeRoot, 'plugins', 'after-first.js'), 'utf8')).toBe(
            'module.exports = 3;\n',
        );
    });

    test('detaches a partially created zero-copy runtime instead of writing through its symlinks', async () => {
        const root = makeTempDir('luker-harmony-detach-');
        tempDirs.push(root);

        const sourceRoot = path.join(root, 'resfile', 'luker');
        const dataRoot = path.join(root, 'el2', 'luker-data');
        const runtimeRoot = path.join(root, 'el2', 'luker-runtime');

        fs.mkdirSync(path.join(sourceRoot, 'src'), { recursive: true });
        fs.mkdirSync(path.join(sourceRoot, 'public', 'scripts', 'extensions', 'third-party'), { recursive: true });
        writeFile(path.join(sourceRoot, 'server.js'), '// source server\n');
        writeFile(path.join(sourceRoot, 'src', 'app.js'), '// source app\n');
        writeFile(path.join(sourceRoot, '.runtime-tree-version'), 'sha256-three\n');

        fs.mkdirSync(runtimeRoot, { recursive: true });
        fs.symlinkSync(path.join(sourceRoot, 'server.js'), path.join(runtimeRoot, 'server.js'));
        fs.symlinkSync(path.join(sourceRoot, 'src'), path.join(runtimeRoot, 'src'), 'dir');
        fs.symlinkSync(path.join(sourceRoot, 'public'), path.join(runtimeRoot, 'public'), 'dir');
        fs.symlinkSync(path.join(dataRoot, 'plugins'), path.join(runtimeRoot, '_server-plugins'), 'dir');
        fs.mkdirSync(path.join(dataRoot, 'plugins'), { recursive: true });
        writeFile(path.join(dataRoot, 'plugins', 'migrated.js'), 'module.exports = 4;\n');

        await prepareHarmonyRuntime({
            sourceRoot,
            runtimeRoot,
            dataRoot,
            port: '8000',
        });

        expect(fs.lstatSync(path.join(runtimeRoot, 'server.js')).isSymbolicLink()).toBe(false);
        expect(fs.lstatSync(path.join(runtimeRoot, 'src')).isSymbolicLink()).toBe(false);
        expect(fs.lstatSync(path.join(runtimeRoot, 'public')).isSymbolicLink()).toBe(false);
        expect(fs.existsSync(path.join(runtimeRoot, '_server-plugins'))).toBe(false);
        expect(fs.readFileSync(path.join(runtimeRoot, 'server.js'), 'utf8')).toBe('// source server\n');
        expect(fs.readFileSync(path.join(runtimeRoot, 'src', 'app.js'), 'utf8')).toBe('// source app\n');
        expect(fs.readFileSync(path.join(runtimeRoot, 'plugins', 'migrated.js'), 'utf8')).toBe(
            'module.exports = 4;\n',
        );
        expect(fs.readFileSync(path.join(sourceRoot, 'server.js'), 'utf8')).toBe('// source server\n');
    });

    test('passes through _prebuilt-bundles when present and returns null when absent so the server owns validation', async () => {
        const root = makeTempDir('luker-harmony-prebuilt-passthrough-');
        tempDirs.push(root);

        const sourceRoot = path.join(root, 'resfile', 'luker');
        const dataRoot = path.join(root, 'el2', 'luker-data');
        const runtimeRoot = path.join(root, 'el2', 'luker-runtime');
        const logs = [];

        writeFile(path.join(sourceRoot, 'server.js'), 'export default {};\n');
        writeFile(path.join(sourceRoot, 'runtime-tree-version.txt'), 'sha256-no-prebuilt\n');

        const withoutPrebuilt = await prepareHarmonyRuntime({
            sourceRoot,
            runtimeRoot,
            dataRoot,
            log: (level, message) => logs.push({ level, message }),
        });
        expect(withoutPrebuilt.prebuiltBundlesDir).toBeNull();

        writeFile(path.join(sourceRoot, 'runtime-tree-version.txt'), 'sha256-with-prebuilt\n');
        fs.mkdirSync(path.join(sourceRoot, '_prebuilt-bundles'), { recursive: true });
        const withPrebuilt = await prepareHarmonyRuntime({
            sourceRoot,
            runtimeRoot,
            dataRoot,
            log: (level, message) => logs.push({ level, message }),
        });
        expect(withPrebuilt.prebuiltBundlesDir).toBe(path.join(runtimeRoot, '_prebuilt-bundles'));
        expect(logs.some(entry => entry.level === 'WARN')).toBe(false);
    });

    test('createAsyncFileLogger batches asynchronous appends and flushes synchronously on fatal logs', async () => {
        const root = makeTempDir('luker-harmony-logger-');
        tempDirs.push(root);
        const logFile = path.join(root, 'bootstrap.log');
        const errors = [];
        const logger = createAsyncFileLogger(logFile, { onError: error => errors.push(error) });

        logger.log('BOOT', 'line-one');
        logger.log('BOOT', 'line-two', 42);
        await logger.flush();

        const afterAsync = fs.readFileSync(logFile, 'utf8');
        expect(afterAsync).toContain('[BOOT] line-one\n');
        expect(afterAsync).toContain('[BOOT] line-two 42\n');

        logger.log('BOOT', 'queued-before-crash');
        logger.logSync('UNCAUGHT_EXCEPTION', new Error('fatal boom'));

        const afterSync = fs.readFileSync(logFile, 'utf8');
        const queuedIndex = afterSync.indexOf('[BOOT] queued-before-crash');
        const fatalIndex = afterSync.indexOf('[UNCAUGHT_EXCEPTION] Error: fatal boom');
        expect(queuedIndex).toBeGreaterThan(-1);
        expect(fatalIndex).toBeGreaterThan(queuedIndex);
        expect(errors).toEqual([]);
    });

    test('resolveCompileCacheDir and enableBootstrapCompileCache honor NODE_COMPILE_CACHE and fallback directories', () => {
        const root = makeTempDir('luker-harmony-cc-');
        tempDirs.push(root);
        const envCacheDir = path.join(root, 'host-cache', 'v1');
        const fallbackDir = path.join(root, 'fallback-cache');

        expect(resolveCompileCacheDir({ env: { NODE_COMPILE_CACHE: `  ${envCacheDir}  ` }, fallbackDir })).toBe(envCacheDir);
        expect(resolveCompileCacheDir({ env: {}, fallbackDir })).toBe(fallbackDir);

        const disabled = enableBootstrapCompileCache({
            env: { NODE_DISABLE_COMPILE_CACHE: '1', NODE_COMPILE_CACHE: envCacheDir },
            fallbackDir,
        });
        expect(disabled).toEqual({ enabled: false, status: 'disabled', directory: null });

        const calls = [];
        const fakeModule = {
            constants: { compileCacheStatus: { FAILED: 0, ENABLED: 1, ALREADY_ENABLED: 2, DISABLED: 3 } },
            enableCompileCache: (dir) => {
                calls.push(dir);
                return { status: 1, directory: dir };
            },
        };
        const enabled = enableBootstrapCompileCache({
            env: { NODE_COMPILE_CACHE: envCacheDir },
            fallbackDir,
            moduleApi: fakeModule,
        });
        expect(enabled.enabled).toBe(true);
        expect(enabled.directory).toBe(envCacheDir);
        expect(calls).toEqual([envCacheDir]);
        expect(fs.existsSync(envCacheDir)).toBe(true);
    });
});
