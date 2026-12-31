import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

import {
    collectBundledRuntimeExternalPackages,
    collectDuplicateOnnxWasmEntries,
    shouldPruneNodeModulesEntry,
    stageMobileRuntime,
    writeDeterministicTar,
} from '../../scripts/stage-mobile-runtime.mjs';
import {
    bundleMobileServer,
    isJitlessTarget,
    normalizeMobileTarget,
} from '../../scripts/bundle-mobile-server.mjs';

function makeTempDir(prefix) {
    return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeValidBundleOutput(bundleDir, extraFiles = {}) {
    fs.mkdirSync(bundleDir, { recursive: true });
    const legacyFiles = ['lib.core.bundle.js', 'lib.optional.bundle.js', 'codemirror.bundle.js'];
    const hashedFiles = {
        libCore: 'lib.core.111111111111.js',
        libOptional: 'lib.optional.222222222222.js',
        codemirror: 'codemirror.333333333333.js',
        appInit: 'app.init.444444444444.js',
        appCore: 'app.core.555555555555.js',
        faviconTheme: 'favicon-theme.666666666666.js',
        extDemo: 'ext.demo.777777777777.js',
        ...extraFiles,
    };
    const fileNames = [...new Set(Object.values(hashedFiles))].sort();
    const manifest = {
        schemaVersion: 1,
        staticTreeHash: '0123456789ab',
        bundles: {
            libCore: `/_assets/${hashedFiles.libCore}`,
            libOptional: `/_assets/${hashedFiles.libOptional}`,
            codemirror: `/_assets/${hashedFiles.codemirror}`,
            appInit: `/_assets/${hashedFiles.appInit}`,
            appCore: `/_assets/${hashedFiles.appCore}`,
            faviconTheme: `/_assets/${hashedFiles.faviconTheme}`,
            extensions: {
                demo: `/_assets/${hashedFiles.extDemo}`,
            },
        },
        facades: {},
        files: fileNames,
    };
    for (const fileName of [...legacyFiles, ...fileNames]) {
        fs.writeFileSync(path.join(bundleDir, fileName), `// ${fileName}\n`);
    }
    fs.writeFileSync(path.join(bundleDir, 'asset-manifest.json'), JSON.stringify(manifest, null, 2));
    return { manifest, fileNames, legacyFiles };
}

function makeMinimalStageRepo(repoRoot) {
    fs.writeFileSync(path.join(repoRoot, 'server.js'), 'console.log("server");\n');
    fs.writeFileSync(path.join(repoRoot, 'webpack.config.js'), 'export default {};\n');
    fs.writeFileSync(path.join(repoRoot, 'plugins.js'), 'export default {};\n');
    fs.writeFileSync(path.join(repoRoot, 'package.json'), JSON.stringify({ name: 'luker', version: '2.9.0' }));
    fs.writeFileSync(path.join(repoRoot, 'package-lock.json'), JSON.stringify({ name: 'luker', lockfileVersion: 3 }));
    fs.mkdirSync(path.join(repoRoot, 'public', 'scripts'), { recursive: true });
    fs.writeFileSync(path.join(repoRoot, 'public', 'scripts', 'app.js'), 'console.log("app");\n');
    fs.mkdirSync(path.join(repoRoot, 'src'), { recursive: true });
    fs.writeFileSync(path.join(repoRoot, 'src', 'index.js'), 'export const ok = true;\n');
    fs.mkdirSync(path.join(repoRoot, 'node_modules'), { recursive: true });
    fs.mkdirSync(path.join(repoRoot, 'default'), { recursive: true });
    fs.writeFileSync(path.join(repoRoot, 'default', 'config.yaml'), 'port: 8000\n');
    fs.mkdirSync(path.join(repoRoot, 'plugins'), { recursive: true });
    fs.writeFileSync(path.join(repoRoot, 'plugins', 'keep.txt'), 'plugin\n');
    fs.mkdirSync(path.join(repoRoot, 'docs', 'zh-CN'), { recursive: true });
    fs.mkdirSync(path.join(repoRoot, 'docs', 'zh-TW'), { recursive: true });
    fs.mkdirSync(path.join(repoRoot, 'docs', 'guide'), { recursive: true });
    fs.writeFileSync(path.join(repoRoot, 'docs', 'changelog.md'), '# Changelog\n');
    fs.writeFileSync(path.join(repoRoot, 'docs', 'zh-CN', 'changelog.md'), '# Changelog\n');
    fs.writeFileSync(path.join(repoRoot, 'docs', 'zh-TW', 'changelog.md'), '# Changelog\n');
    fs.writeFileSync(path.join(repoRoot, 'docs', 'guide', 'getting-started.md'), '# Guide\n');
    return (_cmd, args) => {
        const target = args[args.length - 1];
        if (target === 'public') return 'public/scripts/app.js\0';
        if (target === 'default') return 'default/config.yaml\0';
        if (target === 'plugins') return 'plugins/keep.txt\0';
        if (target === 'docs') return 'docs/changelog.md\0docs/zh-CN/changelog.md\0docs/zh-TW/changelog.md\0docs/guide/getting-started.md\0';
        return '';
    };
}

describe('stage-mobile-runtime', () => {
    const tempDirs = [];

    afterEach(() => {
        while (tempDirs.length > 0) {
            const dir = tempDirs.pop();
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    test('shouldPruneNodeModulesEntry prunes non-runtime artifacts and preserves runtime + license files', () => {
        // Pruned files
        expect(shouldPruneNodeModulesEntry('foo/index.d.ts', false)).toBe(true);
        expect(shouldPruneNodeModulesEntry('foo/index.d.mts', false)).toBe(true);
        expect(shouldPruneNodeModulesEntry('foo/index.d.cts', false)).toBe(true);
        expect(shouldPruneNodeModulesEntry('foo/index.js.map', false)).toBe(true);
        expect(shouldPruneNodeModulesEntry('foo/README.md', false)).toBe(true);
        expect(shouldPruneNodeModulesEntry('foo/CHANGELOG.md', false)).toBe(true);
        expect(shouldPruneNodeModulesEntry('foo/CHANGELOG', false)).toBe(true);
        expect(shouldPruneNodeModulesEntry('foo/HISTORY.txt', false)).toBe(true);
        expect(shouldPruneNodeModulesEntry('foo/tsconfig.json', false)).toBe(true);
        expect(shouldPruneNodeModulesEntry('foo/binding.gyp', false)).toBe(true);
        expect(shouldPruneNodeModulesEntry('foo/src/native.cc', false)).toBe(true);
        expect(shouldPruneNodeModulesEntry('foo/src/header.h', false)).toBe(true);

        // Pruned directories
        expect(shouldPruneNodeModulesEntry('foo/__tests__', true)).toBe(true);
        expect(shouldPruneNodeModulesEntry('foo/__mocks__', true)).toBe(true);
        expect(shouldPruneNodeModulesEntry('foo/__image_snapshots__', true)).toBe(true);
        expect(shouldPruneNodeModulesEntry('foo/test', true)).toBe(true);
        expect(shouldPruneNodeModulesEntry('foo/tests', true)).toBe(true);
        expect(shouldPruneNodeModulesEntry('foo/example', true)).toBe(true);
        expect(shouldPruneNodeModulesEntry('foo/examples', true)).toBe(true);
        expect(shouldPruneNodeModulesEntry('foo/fixtures', true)).toBe(true);
        expect(shouldPruneNodeModulesEntry('foo/benchmark', true)).toBe(true);
        expect(shouldPruneNodeModulesEntry('foo/benchmarks', true)).toBe(true);
        expect(shouldPruneNodeModulesEntry('foo/src/__image_snapshots__/snap.png', false)).toBe(true);
        expect(shouldPruneNodeModulesEntry('@jimp/plugins/node_modules/@jimp/plugin-blit/test/a.png', false)).toBe(true);
        expect(shouldPruneNodeModulesEntry('foo/coverage', true)).toBe(true);
        expect(shouldPruneNodeModulesEntry('foo/.github', true)).toBe(true);

        // Preserved package roots whose package name matches a pruned directory name
        expect(shouldPruneNodeModulesEntry('test', true)).toBe(false);
        expect(shouldPruneNodeModulesEntry('test/index.js', false)).toBe(false);
        expect(shouldPruneNodeModulesEntry('@scope/test', true)).toBe(false);
        expect(shouldPruneNodeModulesEntry('@scope/test/index.js', false)).toBe(false);
        expect(shouldPruneNodeModulesEntry('foo/node_modules/examples', true)).toBe(false);
        expect(shouldPruneNodeModulesEntry('foo/node_modules/examples/index.js', false)).toBe(false);

        // Preserved runtime and compliance files (including `doc/` runtime folders like `yaml/dist/doc/directives.js`)
        expect(shouldPruneNodeModulesEntry('yaml/dist/doc', true)).toBe(false);
        expect(shouldPruneNodeModulesEntry('yaml/dist/doc/directives.js', false)).toBe(false);
        expect(shouldPruneNodeModulesEntry('foo/index.js', false)).toBe(false);
        expect(shouldPruneNodeModulesEntry('foo/package.json', false)).toBe(false);
        expect(shouldPruneNodeModulesEntry('foo/wasm.wasm', false)).toBe(false);
        expect(shouldPruneNodeModulesEntry('foo/addon.node', false)).toBe(false);
        expect(shouldPruneNodeModulesEntry('foo/LICENSE', false)).toBe(false);
        expect(shouldPruneNodeModulesEntry('foo/LICENSE.md', false)).toBe(false);
        expect(shouldPruneNodeModulesEntry('foo/NOTICE.txt', false)).toBe(false);
        expect(shouldPruneNodeModulesEntry('foo/lib', true)).toBe(false);

        // Redundant tiktoken / js-tiktoken bundles pruned while lite WASM + JSON encoders + js-tiktoken/lite stay
        expect(shouldPruneNodeModulesEntry('tiktoken/tiktoken_bg.wasm', false)).toBe(true);
        expect(shouldPruneNodeModulesEntry('tiktoken/tiktoken.cjs', false)).toBe(true);
        expect(shouldPruneNodeModulesEntry('tiktoken/encoders/cl100k_base.js', false)).toBe(true);
        expect(shouldPruneNodeModulesEntry('tiktoken/encoders/o200k_base.cjs', false)).toBe(true);
        expect(shouldPruneNodeModulesEntry('js-tiktoken/dist/index.cjs', false)).toBe(true);
        expect(shouldPruneNodeModulesEntry('js-tiktoken/dist/index.js', false)).toBe(true);
        expect(shouldPruneNodeModulesEntry('js-tiktoken/dist/ranks', true)).toBe(true);
        expect(shouldPruneNodeModulesEntry('js-tiktoken/dist/ranks/cl100k_base.js', false)).toBe(true);

        expect(shouldPruneNodeModulesEntry('tiktoken/lite/tiktoken_bg.wasm', false)).toBe(false);
        expect(shouldPruneNodeModulesEntry('tiktoken/lite/tiktoken_bg.js', false)).toBe(false);
        expect(shouldPruneNodeModulesEntry('tiktoken/lite/tiktoken.cjs', false)).toBe(false);
        expect(shouldPruneNodeModulesEntry('tiktoken/encoders/cl100k_base.json', false)).toBe(false);
        expect(shouldPruneNodeModulesEntry('tiktoken/model_to_encoding.json', false)).toBe(false);
        expect(shouldPruneNodeModulesEntry('js-tiktoken/dist/lite.cjs', false)).toBe(false);
        expect(shouldPruneNodeModulesEntry('js-tiktoken/dist/chunk-VL2OQCWN.js', false)).toBe(false);
    });

    test('stageMobileRuntime stages shippable files, excludes devDependencies, prunes node_modules, and writes .runtime-tree-version', () => {
        const repoRoot = makeTempDir('luker-stage-repo-');
        const outputDir = makeTempDir('luker-stage-out-');
        tempDirs.push(repoRoot, outputDir);

        fs.writeFileSync(path.join(repoRoot, 'server.js'), 'console.log("server");\n');
        fs.writeFileSync(path.join(repoRoot, 'webpack.config.js'), 'export default {};\n');
        fs.writeFileSync(path.join(repoRoot, 'plugins.js'), 'export default {};\n');
        fs.writeFileSync(path.join(repoRoot, 'package.json'), JSON.stringify({ name: 'luker', version: '2.9.0' }));
        fs.writeFileSync(
            path.join(repoRoot, 'package-lock.json'),
            JSON.stringify({
                name: 'luker',
                lockfileVersion: 3,
                packages: {
                    '': { name: 'luker' },
                    'node_modules/prod-pkg': { version: '1.0.0' },
                    'node_modules/dev-pkg': { version: '1.0.0', dev: true },
                    'node_modules/@types/node': { version: '20.0.0', dev: true },
                },
            }),
        );

        fs.mkdirSync(path.join(repoRoot, 'src'), { recursive: true });
        fs.writeFileSync(path.join(repoRoot, 'src', 'index.js'), 'export const ok = true;\n');

        fs.mkdirSync(path.join(repoRoot, 'default'), { recursive: true });
        fs.writeFileSync(path.join(repoRoot, 'default', 'config.yaml'), 'port: 8000\n');

        fs.mkdirSync(path.join(repoRoot, 'public', 'scripts'), { recursive: true });
        fs.writeFileSync(path.join(repoRoot, 'public', 'scripts', 'app.js'), 'console.log("app");\n');
        fs.writeFileSync(path.join(repoRoot, 'public', 'untracked-junk.tmp'), 'should-not-copy\n');

        fs.mkdirSync(path.join(repoRoot, 'plugins'), { recursive: true });
        fs.writeFileSync(path.join(repoRoot, 'plugins', 'keep.txt'), 'plugin\n');

        fs.mkdirSync(path.join(repoRoot, 'docs', 'zh-CN'), { recursive: true });
        fs.mkdirSync(path.join(repoRoot, 'docs', 'zh-TW'), { recursive: true });
        fs.mkdirSync(path.join(repoRoot, 'docs', 'guide'), { recursive: true });
        fs.mkdirSync(path.join(repoRoot, 'docs', 'public'), { recursive: true });
        fs.mkdirSync(path.join(repoRoot, 'docs', '.vitepress', 'dist'), { recursive: true });
        fs.mkdirSync(path.join(repoRoot, 'docs', 'superpowers'), { recursive: true });
        fs.writeFileSync(path.join(repoRoot, 'docs', 'changelog.md'), '# Changelog\n');
        fs.writeFileSync(path.join(repoRoot, 'docs', 'zh-CN', 'changelog.md'), '# Changelog\n');
        fs.writeFileSync(path.join(repoRoot, 'docs', 'zh-TW', 'changelog.md'), '# Changelog\n');
        fs.writeFileSync(path.join(repoRoot, 'docs', 'guide', 'getting-started.md'), '# Guide\n');
        fs.writeFileSync(path.join(repoRoot, 'docs', 'public', 'shot.png'), 'png');
        fs.writeFileSync(path.join(repoRoot, 'docs', '.vitepress', 'config.ts'), 'export default {};\n');
        fs.writeFileSync(path.join(repoRoot, 'docs', '.vitepress', 'dist', 'out.md'), '# built\n');
        fs.writeFileSync(path.join(repoRoot, 'docs', 'superpowers', 'draft.md'), '# draft\n');

        writeValidBundleOutput(path.join(repoRoot, 'dist'));

        // node_modules with prod-pkg, dev-pkg, __tests__/test/examples, and duplicate ONNX wasm binaries
        fs.mkdirSync(path.join(repoRoot, 'node_modules', 'prod-pkg', '__tests__'), { recursive: true });
        fs.mkdirSync(path.join(repoRoot, 'node_modules', 'prod-pkg', 'test'), { recursive: true });
        fs.mkdirSync(path.join(repoRoot, 'node_modules', 'prod-pkg', 'examples'), { recursive: true });
        fs.writeFileSync(path.join(repoRoot, 'node_modules', 'prod-pkg', 'package.json'), '{"name":"prod-pkg"}');
        fs.writeFileSync(path.join(repoRoot, 'node_modules', 'prod-pkg', 'index.js'), 'module.exports = 1;');
        fs.writeFileSync(path.join(repoRoot, 'node_modules', 'prod-pkg', 'index.d.ts'), 'export const x: number;');
        fs.writeFileSync(path.join(repoRoot, 'node_modules', 'prod-pkg', 'README.md'), '# Readme');
        fs.writeFileSync(path.join(repoRoot, 'node_modules', 'prod-pkg', 'LICENSE.md'), 'MIT');
        fs.writeFileSync(path.join(repoRoot, 'node_modules', 'prod-pkg', '__tests__', 'spec.js'), 'test()');
        fs.writeFileSync(path.join(repoRoot, 'node_modules', 'prod-pkg', 'test', 'fixture.png'), 'png');
        fs.writeFileSync(path.join(repoRoot, 'node_modules', 'prod-pkg', 'examples', 'demo.js'), 'demo()');

        fs.mkdirSync(path.join(repoRoot, 'node_modules', 'sillytavern-transformers', 'dist'), { recursive: true });
        fs.mkdirSync(path.join(repoRoot, 'node_modules', 'onnxruntime-web', 'dist'), { recursive: true });
        fs.writeFileSync(path.join(repoRoot, 'node_modules', 'sillytavern-transformers', 'dist', 'ort-wasm-simd.wasm'), Buffer.from('same-wasm-bytes'));
        fs.writeFileSync(path.join(repoRoot, 'node_modules', 'sillytavern-transformers', 'dist', 'ort-wasm.wasm'), Buffer.from('transformers-version'));
        fs.writeFileSync(path.join(repoRoot, 'node_modules', 'onnxruntime-web', 'dist', 'ort-wasm-simd.wasm'), Buffer.from('same-wasm-bytes'));
        fs.writeFileSync(path.join(repoRoot, 'node_modules', 'onnxruntime-web', 'dist', 'ort-wasm.wasm'), Buffer.from('different-version-bytes'));
        fs.writeFileSync(path.join(repoRoot, 'node_modules', 'onnxruntime-web', 'dist', 'ort-web.node.js'), 'module.exports = {};');

        expect(collectDuplicateOnnxWasmEntries(path.join(repoRoot, 'node_modules'))).toEqual(
            new Set(['onnxruntime-web/dist/ort-wasm-simd.wasm']),
        );

        fs.mkdirSync(path.join(repoRoot, 'node_modules', 'dev-pkg'), { recursive: true });
        fs.writeFileSync(path.join(repoRoot, 'node_modules', 'dev-pkg', 'index.js'), 'module.exports = 2;');

        fs.mkdirSync(path.join(repoRoot, 'node_modules', '@types', 'node'), { recursive: true });
        fs.writeFileSync(path.join(repoRoot, 'node_modules', '@types', 'node', 'index.d.ts'), 'declare var process: any;');
        fs.writeFileSync(path.join(repoRoot, 'node_modules', '@types', 'node', 'package.json'), '{"name":"@types/node"}');

        const bootstrapFile = path.join(repoRoot, 'bootstrap.js');
        fs.writeFileSync(bootstrapFile, 'console.log("bootstrap");\n');

        const fakeGitExec = (_cmd, args) => {
            const target = args[args.length - 1];
            if (target === 'public') return 'public/scripts/app.js\0';
            if (target === 'default') return 'default/config.yaml\0';
            if (target === 'plugins') return 'plugins/keep.txt\0';
            if (target === 'docs') {
                return [
                    'docs/changelog.md',
                    'docs/zh-CN/changelog.md',
                    'docs/zh-TW/changelog.md',
                    'docs/guide/getting-started.md',
                    'docs/public/shot.png',
                    'docs/.vitepress/config.ts',
                    'docs/.vitepress/dist/out.md',
                    'docs/superpowers/draft.md',
                ].join('\0') + '\0';
            }
            return '';
        };

        const result = stageMobileRuntime({
            repoRoot,
            outputDir,
            bootstrapPath: bootstrapFile,
            execFileSyncImpl: fakeGitExec,
        });

        expect(result.treeVersion).toMatch(/^sha256-[0-9a-f]{64}$/);
        expect(fs.readFileSync(path.join(outputDir, '.runtime-tree-version'), 'utf8').trim()).toBe(result.treeVersion);
        expect(fs.existsSync(path.join(outputDir, 'server.js'))).toBe(true);
        expect(fs.existsSync(path.join(outputDir, 'bootstrap.js'))).toBe(true);
        expect(fs.existsSync(path.join(outputDir, 'config.yaml'))).toBe(true);
        expect(fs.existsSync(path.join(outputDir, '_prebuilt-bundles', 'asset-manifest.json'))).toBe(true);
        expect(fs.existsSync(path.join(outputDir, '_prebuilt-bundles', 'lib.core.bundle.js'))).toBe(true);
        expect(fs.existsSync(path.join(outputDir, '_prebuilt-bundles', 'app.core.555555555555.js'))).toBe(true);
        expect(fs.existsSync(path.join(outputDir, '_prebuilt-bundles', 'ext.demo.777777777777.js'))).toBe(true);
        expect(fs.existsSync(path.join(outputDir, 'public', 'scripts', 'app.js'))).toBe(true);
        expect(fs.existsSync(path.join(outputDir, 'public', 'untracked-junk.tmp'))).toBe(false);
        expect(fs.existsSync(path.join(outputDir, 'docs', 'changelog.md'))).toBe(true);
        expect(fs.existsSync(path.join(outputDir, 'docs', 'zh-CN', 'changelog.md'))).toBe(true);
        expect(fs.existsSync(path.join(outputDir, 'docs', 'zh-TW', 'changelog.md'))).toBe(true);
        expect(fs.existsSync(path.join(outputDir, 'docs', 'guide', 'getting-started.md'))).toBe(true);
        expect(fs.existsSync(path.join(outputDir, 'docs', 'public', 'shot.png'))).toBe(false);
        expect(fs.existsSync(path.join(outputDir, 'docs', '.vitepress', 'config.ts'))).toBe(false);
        expect(fs.existsSync(path.join(outputDir, 'docs', '.vitepress', 'dist', 'out.md'))).toBe(false);
        expect(fs.existsSync(path.join(outputDir, 'docs', 'superpowers', 'draft.md'))).toBe(false);

        // prod-pkg kept, pruned artifacts removed, LICENSE.md kept, dev-pkg excluded
        expect(fs.existsSync(path.join(outputDir, 'node_modules', 'prod-pkg', 'index.js'))).toBe(true);
        expect(fs.existsSync(path.join(outputDir, 'node_modules', 'prod-pkg', 'LICENSE.md'))).toBe(true);
        expect(fs.existsSync(path.join(outputDir, 'node_modules', 'prod-pkg', 'index.d.ts'))).toBe(false);
        expect(fs.existsSync(path.join(outputDir, 'node_modules', 'prod-pkg', 'README.md'))).toBe(false);
        expect(fs.existsSync(path.join(outputDir, 'node_modules', 'prod-pkg', '__tests__'))).toBe(false);
        expect(fs.existsSync(path.join(outputDir, 'node_modules', 'prod-pkg', 'test'))).toBe(false);
        expect(fs.existsSync(path.join(outputDir, 'node_modules', 'prod-pkg', 'examples'))).toBe(false);
        expect(fs.existsSync(path.join(outputDir, 'node_modules', 'sillytavern-transformers', 'dist', 'ort-wasm-simd.wasm'))).toBe(true);
        expect(fs.existsSync(path.join(outputDir, 'node_modules', 'onnxruntime-web', 'dist', 'ort-wasm-simd.wasm'))).toBe(false);
        expect(fs.existsSync(path.join(outputDir, 'node_modules', 'onnxruntime-web', 'dist', 'ort-wasm.wasm'))).toBe(true);
        expect(fs.existsSync(path.join(outputDir, 'node_modules', 'onnxruntime-web', 'dist', 'ort-web.node.js'))).toBe(true);
        expect(fs.existsSync(path.join(outputDir, 'node_modules', 'dev-pkg'))).toBe(false);
        expect(fs.existsSync(path.join(outputDir, 'node_modules', '@types'))).toBe(false);
    });

    test('writes the packaged version file without feeding it back into repeated staging', () => {
        const repoRoot = makeTempDir('luker-stage-idem-repo-');
        const outputDir = makeTempDir('luker-stage-idem-out-');
        tempDirs.push(repoRoot, outputDir);

        fs.writeFileSync(path.join(repoRoot, 'server.js'), 'console.log("server");\n');
        fs.writeFileSync(path.join(repoRoot, 'package.json'), JSON.stringify({ name: 'luker' }));
        fs.writeFileSync(path.join(repoRoot, 'package-lock.json'), JSON.stringify({ name: 'luker', lockfileVersion: 3 }));
        fs.writeFileSync(path.join(repoRoot, 'webpack.config.js'), 'export default {};\n');
        fs.writeFileSync(path.join(repoRoot, 'plugins.js'), 'export default {};\n');
        fs.mkdirSync(path.join(repoRoot, 'public', 'scripts'), { recursive: true });
        fs.writeFileSync(path.join(repoRoot, 'public', 'scripts', 'app.js'), 'console.log("app");\n');
        fs.mkdirSync(path.join(repoRoot, 'src'), { recursive: true });
        fs.writeFileSync(path.join(repoRoot, 'src', 'index.js'), 'export const ok = true;\n');
        fs.mkdirSync(path.join(repoRoot, 'node_modules'), { recursive: true });
        fs.mkdirSync(path.join(repoRoot, 'default'), { recursive: true });
        fs.writeFileSync(path.join(repoRoot, 'default', 'config.yaml'), 'port: 8000\n');
        fs.mkdirSync(path.join(repoRoot, 'plugins'), { recursive: true });
        fs.writeFileSync(path.join(repoRoot, 'plugins', 'keep.txt'), 'plugin\n');

        fs.mkdirSync(path.join(repoRoot, 'docs', 'zh-CN'), { recursive: true });
        fs.mkdirSync(path.join(repoRoot, 'docs', 'zh-TW'), { recursive: true });
        fs.mkdirSync(path.join(repoRoot, 'docs', 'guide'), { recursive: true });
        fs.mkdirSync(path.join(repoRoot, 'docs', 'public'), { recursive: true });
        fs.mkdirSync(path.join(repoRoot, 'docs', '.vitepress', 'dist'), { recursive: true });
        fs.mkdirSync(path.join(repoRoot, 'docs', 'superpowers'), { recursive: true });
        fs.writeFileSync(path.join(repoRoot, 'docs', 'changelog.md'), '# Changelog\n');
        fs.writeFileSync(path.join(repoRoot, 'docs', 'zh-CN', 'changelog.md'), '# Changelog\n');
        fs.writeFileSync(path.join(repoRoot, 'docs', 'zh-TW', 'changelog.md'), '# Changelog\n');
        fs.writeFileSync(path.join(repoRoot, 'docs', 'guide', 'getting-started.md'), '# Guide\n');
        fs.writeFileSync(path.join(repoRoot, 'docs', 'public', 'shot.png'), 'png');
        fs.writeFileSync(path.join(repoRoot, 'docs', '.vitepress', 'config.ts'), 'export default {};\n');
        fs.writeFileSync(path.join(repoRoot, 'docs', '.vitepress', 'dist', 'out.md'), '# built\n');
        fs.writeFileSync(path.join(repoRoot, 'docs', 'superpowers', 'draft.md'), '# draft\n');
        writeValidBundleOutput(path.join(repoRoot, 'dist'));

        const tarOutDir = makeTempDir('luker-stage-idem-tar-');
        tempDirs.push(tarOutDir);
        const tarPath = path.join(tarOutDir, 'runtime-bundle.tar');
        const tarSizeFile = path.join(outputDir, 'runtime-bundle-size.txt');
        const versionFile = path.join(outputDir, 'runtime-tree-version.txt');
        const fakeGitExec = (_cmd, args) => {
            const target = args[args.length - 1];
            if (target === 'public') return 'public/scripts/app.js\0';
            if (target === 'default') return 'default/config.yaml\0';
            if (target === 'plugins') return 'plugins/keep.txt\0';
            if (target === 'docs') return 'docs/changelog.md\0docs/zh-CN/changelog.md\0docs/zh-TW/changelog.md\0docs/guide/getting-started.md\0';
            return '';
        };

        const first = stageMobileRuntime({
            repoRoot,
            outputDir,
            tarPath,
            tarSizeFilePath: tarSizeFile,
            versionFilePath: versionFile,
            execFileSyncImpl: fakeGitExec,
        });
        expect(fs.readFileSync(versionFile, 'utf8').trim()).toBe(first.treeVersion);
        expect(fs.readFileSync(tarSizeFile, 'utf8').trim()).toBe(String(first.tarBytes));
        expect(first.tarBytes).toBe(fs.statSync(tarPath).size);

        const second = stageMobileRuntime({
            repoRoot,
            outputDir,
            tarPath,
            tarSizeFilePath: tarSizeFile,
            versionFilePath: versionFile,
            execFileSyncImpl: fakeGitExec,
        });
        expect(second.treeVersion).toBe(first.treeVersion);
        expect(second.tarBytes).toBe(first.tarBytes);
    });

    test('writeDeterministicTar creates a POSIX USTAR/PAX tar archive that preserves short and >100 char paths', () => {
        const srcDir = makeTempDir('luker-tar-src-');
        const extractDir = makeTempDir('luker-tar-extract-');
        const tarOut = path.join(makeTempDir('luker-tar-out-'), 'runtime-bundle.tar');
        tempDirs.push(srcDir, extractDir, path.dirname(tarOut));

        fs.writeFileSync(path.join(srcDir, 'server.js'), 'console.log("hello tar");\n');
        const deepRelDir = path.join(
            'node_modules',
            '@scope-with-very-long-organization-name',
            'package-with-a-remarkably-long-descriptive-identifier',
            'dist',
            'nested',
            'deeply',
            'subfolder',
        );
        fs.mkdirSync(path.join(srcDir, deepRelDir), { recursive: true });
        const deepRelFile = path.join(deepRelDir, 'implementation-module-filename.js');
        expect(deepRelFile.length).toBeGreaterThan(110);
        fs.writeFileSync(path.join(srcDir, deepRelFile), 'export const deep = 42;\n');

        const stats = writeDeterministicTar(srcDir, tarOut);
        expect(stats.entryCount).toBeGreaterThanOrEqual(2);
        expect(fs.existsSync(tarOut)).toBe(true);

        execFileSync('tar', ['-xf', tarOut, '-C', extractDir]);
        expect(fs.readFileSync(path.join(extractDir, 'server.js'), 'utf8')).toBe('console.log("hello tar");\n');
        expect(fs.readFileSync(path.join(extractDir, deepRelFile), 'utf8')).toBe('export const deep = 42;\n');

        // Rewriting mtimes on source files must not change a single byte of the archive.
        const tarOutSecond = path.join(path.dirname(tarOut), 'runtime-bundle-second.tar');
        const bumpedTime = new Date('2029-05-01T12:34:56.000Z');
        fs.utimesSync(path.join(srcDir, 'server.js'), bumpedTime, bumpedTime);
        fs.utimesSync(path.join(srcDir, deepRelFile), bumpedTime, bumpedTime);
        writeDeterministicTar(srcDir, tarOutSecond);
        expect(Buffer.compare(fs.readFileSync(tarOut), fs.readFileSync(tarOutSecond))).toBe(0);
    });

    test('stageMobileRuntime rejects legacy-only and incomplete bundle manifests', () => {
        const repoRoot = makeTempDir('luker-stage-legacy-');
        const outputDir = makeTempDir('luker-stage-legacy-out-');
        tempDirs.push(repoRoot, outputDir);
        const fakeGitExec = makeMinimalStageRepo(repoRoot);

        const webpackOutput = path.join(repoRoot, 'dist', '_webpack', 'abc123', 'output');
        fs.mkdirSync(webpackOutput, { recursive: true });
        for (const bundle of ['lib.core.bundle.js', 'lib.optional.bundle.js', 'codemirror.bundle.js']) {
            fs.writeFileSync(path.join(webpackOutput, bundle), `// ${bundle}\n`);
        }

        expect(() => stageMobileRuntime({
            repoRoot,
            outputDir,
            execFileSyncImpl: fakeGitExec,
        })).toThrow(/asset-manifest\.json/);

        const { fileNames } = writeValidBundleOutput(webpackOutput);
        const missingChunk = fileNames.find(name => name.startsWith('ext.demo.'));
        fs.unlinkSync(path.join(webpackOutput, missingChunk));

        expect(() => stageMobileRuntime({
            repoRoot,
            outputDir,
            execFileSyncImpl: fakeGitExec,
        })).toThrow(missingChunk);
    });

    test('stageMobileRuntime copies asset-manifest.json and all flat chunks from dist/_webpack/*/output', () => {
        const repoRoot = makeTempDir('luker-stage-full-');
        const outputDir = makeTempDir('luker-stage-full-out-');
        tempDirs.push(repoRoot, outputDir);
        const fakeGitExec = makeMinimalStageRepo(repoRoot);

        const webpackOutput = path.join(repoRoot, 'dist', '_webpack', 'cafebabe', 'output');
        const { fileNames, legacyFiles } = writeValidBundleOutput(webpackOutput, { lazyChunk: 'lazy.panel.888888888888.js' });
        fs.writeFileSync(path.join(webpackOutput, 'lib.core.111111111111.js.LICENSE.txt'), 'MIT');

        stageMobileRuntime({
            repoRoot,
            outputDir,
            execFileSyncImpl: fakeGitExec,
        });

        const stagedBundlesDir = path.join(outputDir, '_prebuilt-bundles');
        expect(fs.readdirSync(stagedBundlesDir).sort()).toEqual([
            'asset-manifest.json',
            ...legacyFiles,
            ...fileNames,
            'lib.core.111111111111.js.LICENSE.txt',
        ].sort());
    });

    test('stageMobileRuntime selects the newest valid cache dir by asset-manifest.json mtimeMs', () => {
        const repoRoot = makeTempDir('luker-stage-mtime-');
        const outputDir = makeTempDir('luker-stage-mtime-out-');
        tempDirs.push(repoRoot, outputDir);
        const fakeGitExec = makeMinimalStageRepo(repoRoot);

        const earlierOutput = path.join(repoRoot, 'dist', '_webpack', '0000aaaa', 'output');
        const laterOutput = path.join(repoRoot, 'dist', '_webpack', 'ffffbbbb', 'output');
        writeValidBundleOutput(earlierOutput, { marker: 'lazy.older.111111111111.js' });
        writeValidBundleOutput(laterOutput, { marker: 'lazy.newer.222222222222.js' });
        const olderTime = new Date('2026-01-01T00:00:00.000Z');
        const newerTime = new Date('2026-01-02T00:00:00.000Z');
        fs.utimesSync(path.join(earlierOutput, 'asset-manifest.json'), olderTime, olderTime);
        fs.utimesSync(path.join(laterOutput, 'asset-manifest.json'), newerTime, newerTime);

        stageMobileRuntime({
            repoRoot,
            outputDir,
            execFileSyncImpl: fakeGitExec,
        });

        const stagedBundlesDir = path.join(outputDir, '_prebuilt-bundles');
        expect(fs.existsSync(path.join(stagedBundlesDir, 'lazy.newer.222222222222.js'))).toBe(true);
        expect(fs.existsSync(path.join(stagedBundlesDir, 'lazy.older.111111111111.js'))).toBe(false);
    });

    test('stageMobileRuntime prefers validated dist/_prebuilt-bundles over dist/_webpack and fails if dist/_prebuilt-bundles is invalid', () => {
        const repoRoot = makeTempDir('luker-stage-prebuilt-pref-');
        const outputDir = makeTempDir('luker-stage-prebuilt-pref-out-');
        tempDirs.push(repoRoot, outputDir);
        const fakeGitExec = makeMinimalStageRepo(repoRoot);

        const webpackOutput = path.join(repoRoot, 'dist', '_webpack', 'ffffbbbb', 'output');
        const prebuiltDir = path.join(repoRoot, 'dist', '_prebuilt-bundles');
        writeValidBundleOutput(webpackOutput, { marker: 'lazy.webpack.222222222222.js' });
        writeValidBundleOutput(prebuiltDir, { marker: 'lazy.prebuilt.111111111111.js' });
        const olderTime = new Date('2026-01-01T00:00:00.000Z');
        const newerTime = new Date('2026-01-05T00:00:00.000Z');
        fs.utimesSync(path.join(prebuiltDir, 'asset-manifest.json'), olderTime, olderTime);
        fs.utimesSync(path.join(webpackOutput, 'asset-manifest.json'), newerTime, newerTime);

        stageMobileRuntime({
            repoRoot,
            outputDir,
            execFileSyncImpl: fakeGitExec,
        });

        const stagedBundlesDir = path.join(outputDir, '_prebuilt-bundles');
        expect(fs.existsSync(path.join(stagedBundlesDir, 'lazy.prebuilt.111111111111.js'))).toBe(true);
        expect(fs.existsSync(path.join(stagedBundlesDir, 'lazy.webpack.222222222222.js'))).toBe(false);

        // A corrupt dist/_prebuilt-bundles must fail fast rather than silently falling back to dist/_webpack.
        fs.unlinkSync(path.join(prebuiltDir, 'lazy.prebuilt.111111111111.js'));
        expect(() => stageMobileRuntime({
            repoRoot,
            outputDir,
            execFileSyncImpl: fakeGitExec,
        })).toThrow(/lazy\.prebuilt\.111111111111\.js/);
    });

    test('shouldPruneNodeModulesEntry enforces mobile target pruning while keeping desktop untargeted behavior', () => {
        expect(normalizeMobileTarget(null)).toBeNull();
        expect(normalizeMobileTarget('IOS')).toBe('ios');
        expect(isJitlessTarget('ios')).toBe(true);
        expect(isJitlessTarget('harmony')).toBe(true);
        expect(isJitlessTarget('android')).toBe(false);
        expect(() => normalizeMobileTarget('windows')).toThrow(/Invalid mobile target/);

        // Untargeted / desktop retains native `.node` addons and full toolchain packages
        expect(shouldPruneNodeModulesEntry('better-sqlite3/build/Release/better_sqlite3.node', false)).toBe(false);
        expect(shouldPruneNodeModulesEntry('webpack/lib/webpack.js', false)).toBe(false);
        expect(shouldPruneNodeModulesEntry('sillytavern-transformers/src/transformers.js', false)).toBe(false);

        // All mobile targets prune host `.node` binaries and build/desktop-only packages
        for (const target of ['android', 'ios', 'harmony']) {
            expect(shouldPruneNodeModulesEntry('better-sqlite3/build/Release/better_sqlite3.node', false, { target })).toBe(true);
            expect(shouldPruneNodeModulesEntry('fsevents/fsevents.node', false, { target })).toBe(true);
            expect(shouldPruneNodeModulesEntry('foo/addon.node', false, { target })).toBe(true);
            expect(shouldPruneNodeModulesEntry('terser/dist/bundle.min.js', false, { target })).toBe(true);
            expect(shouldPruneNodeModulesEntry('esbuild/lib/main.js', false, { target })).toBe(true);
            expect(shouldPruneNodeModulesEntry('@esbuild/darwin-arm64/bin/esbuild', false, { target })).toBe(true);
            expect(shouldPruneNodeModulesEntry('node-gyp/bin/node-gyp.js', false, { target })).toBe(true);
            expect(shouldPruneNodeModulesEntry('typescript/lib/typescript.js', false, { target })).toBe(true);
            expect(shouldPruneNodeModulesEntry('protobufjs/cli/pbjs.js', false, { target })).toBe(true);
            expect(shouldPruneNodeModulesEntry('just-bash/vendor/cpython-emscripten/python.wasm', false, { target })).toBe(true);
            expect(shouldPruneNodeModulesEntry('just-bash/dist/bin/just-bash.js', false, { target })).toBe(true);

            // `webpack` and `@rollup/wasm-node` keep only package.json + LICENSE for version reads
            expect(shouldPruneNodeModulesEntry('webpack', true, { target })).toBe(false);
            expect(shouldPruneNodeModulesEntry('webpack/package.json', false, { target })).toBe(false);
            expect(shouldPruneNodeModulesEntry('webpack/LICENSE', false, { target })).toBe(false);
            expect(shouldPruneNodeModulesEntry('webpack/lib', true, { target })).toBe(true);
            expect(shouldPruneNodeModulesEntry('webpack/lib/webpack.js', false, { target })).toBe(true);
            expect(shouldPruneNodeModulesEntry('@rollup/wasm-node/package.json', false, { target })).toBe(false);
            expect(shouldPruneNodeModulesEntry('@rollup/wasm-node/dist/wasm-node/bindings_wasm_bg.wasm', false, { target })).toBe(true);

            // KaTeX static route needs `dist/**` only
            expect(shouldPruneNodeModulesEntry('katex/dist/katex.min.css', false, { target })).toBe(false);
            expect(shouldPruneNodeModulesEntry('katex/dist/fonts/KaTeX_Main-Regular.woff2', false, { target })).toBe(false);
            expect(shouldPruneNodeModulesEntry('katex/src', true, { target })).toBe(true);
            expect(shouldPruneNodeModulesEntry('katex/contrib', true, { target })).toBe(true);

            // Browser tokenizer static assets stay available on every mobile target
            expect(shouldPruneNodeModulesEntry('tiktoken/lite/tiktoken_bg.wasm', false, { target })).toBe(false);
            expect(shouldPruneNodeModulesEntry('tiktoken/encoders/o200k_base.json', false, { target })).toBe(false);
            expect(shouldPruneNodeModulesEntry('js-tiktoken/dist/lite.cjs', false, { target })).toBe(false);
            expect(shouldPruneNodeModulesEntry('@agnai/web-tokenizers/lib/index.js', false, { target })).toBe(false);
            expect(shouldPruneNodeModulesEntry('@agnai/sentencepiece-js/dist/index.js', false, { target })).toBe(false);
        }

        // Android keeps JIT/WASM packages (minus browser-only bundles)
        expect(shouldPruneNodeModulesEntry('sillytavern-transformers/src/transformers.js', false, { target: 'android' })).toBe(false);
        expect(shouldPruneNodeModulesEntry('sillytavern-transformers/dist/ort-wasm.wasm', false, { target: 'android' })).toBe(false);
        expect(shouldPruneNodeModulesEntry('sillytavern-transformers/dist/transformers.min.js', false, { target: 'android' })).toBe(true);
        expect(shouldPruneNodeModulesEntry('onnxruntime-web/dist/ort-web.node.js', false, { target: 'android' })).toBe(false);
        expect(shouldPruneNodeModulesEntry('onnxruntime-web/dist/ort.js', false, { target: 'android' })).toBe(true);
        expect(shouldPruneNodeModulesEntry('@jimp/wasm-webp/dist/index.js', false, { target: 'android' })).toBe(false);
        expect(shouldPruneNodeModulesEntry('@jsquash/webp/codec/dec/webp_dec.wasm', false, { target: 'android' })).toBe(false);

        // Jitless targets (`ios`, `harmony`) prune WASM-only packages completely
        for (const target of ['ios', 'harmony']) {
            expect(shouldPruneNodeModulesEntry('sillytavern-transformers', true, { target })).toBe(true);
            expect(shouldPruneNodeModulesEntry('onnxruntime-web', true, { target })).toBe(true);
            expect(shouldPruneNodeModulesEntry('onnx-proto', true, { target })).toBe(true);
            expect(shouldPruneNodeModulesEntry('protobufjs', true, { target })).toBe(true);
            expect(shouldPruneNodeModulesEntry('jimp', true, { target })).toBe(true);
            expect(shouldPruneNodeModulesEntry('@jimp/wasm-webp', true, { target })).toBe(true);
            expect(shouldPruneNodeModulesEntry('@jimp/wasm-png', true, { target })).toBe(true);
            expect(shouldPruneNodeModulesEntry('@jsquash', true, { target })).toBe(true);
            expect(shouldPruneNodeModulesEntry('sql.js', true, { target })).toBe(true);
        }
    });

    test('stageMobileRuntime target mode restricts node_modules to external runtime closure and prunes jitless/native artifacts', () => {
        const repoRoot = makeTempDir('luker-stage-target-repo-');
        const iosOut = makeTempDir('luker-stage-target-ios-');
        const androidOut = makeTempDir('luker-stage-target-android-');
        tempDirs.push(repoRoot, iosOut, androidOut);
        const fakeGitExec = makeMinimalStageRepo(repoRoot);
        writeValidBundleOutput(path.join(repoRoot, 'dist', '_prebuilt-bundles'));

        fs.writeFileSync(
            path.join(repoRoot, 'package-lock.json'),
            JSON.stringify({
                name: 'luker',
                lockfileVersion: 3,
                packages: {
                    '': { name: 'luker' },
                    'node_modules/lodash': { version: '4.18.1' },
                    'node_modules/katex': { version: '0.19.1' },
                    'node_modules/webpack': { version: '5.106.1' },
                    'node_modules/@rollup/wasm-node': { version: '4.70.2' },
                    'node_modules/write-file-atomic': { version: '5.0.1', dependencies: { imurmurhash: '^0.1.4' } },
                    'node_modules/imurmurhash': { version: '0.1.4' },
                    'node_modules/better-sqlite3': { version: '12.10.0' },
                    'node_modules/sillytavern-transformers': { version: '2.14.6', dependencies: { jimp: '^0.22.10', 'onnxruntime-web': '1.14.0' } },
                    'node_modules/onnxruntime-web': { version: '1.14.0', dependencies: { 'onnx-proto': '^4.0.4' } },
                    'node_modules/onnx-proto': { version: '4.0.4', dependencies: { protobufjs: '^7.2.4' } },
                    'node_modules/protobufjs': { version: '7.2.4' },
                    'node_modules/jimp': { version: '0.22.10', dependencies: { '@jimp/custom': '^0.22.10' } },
                    'node_modules/@jimp/custom': { version: '0.22.10', dependencies: { strtok3: '^6.3.0' } },
                    'node_modules/@jimp/custom/node_modules/strtok3': { version: '6.3.0', dependencies: { 'peek-readable': '^4.1.0' } },
                    'node_modules/@jimp/custom/node_modules/peek-readable': { version: '4.1.0' },
                },
            }),
        );

        const mk = (rel, content = 'module.exports = {};\n') => {
            const full = path.join(repoRoot, 'node_modules', rel);
            fs.mkdirSync(path.dirname(full), { recursive: true });
            fs.writeFileSync(full, content);
        };
        mk('lodash/index.js');
        mk('katex/package.json', '{"name":"katex"}');
        mk('katex/dist/katex.min.css', '/* css */');
        mk('katex/src/ParseError.js');
        mk('webpack/package.json', '{"name":"webpack","version":"5.106.1"}');
        mk('webpack/lib/webpack.js');
        mk('@rollup/wasm-node/package.json', '{"name":"@rollup/wasm-node","version":"4.70.2"}');
        mk('@rollup/wasm-node/dist/wasm-node/bindings_wasm_bg.wasm', 'wasm');
        mk('write-file-atomic/lib/index.js');
        mk('imurmurhash/imurmurhash.js');
        mk('better-sqlite3/build/Release/better_sqlite3.node', 'macho');
        mk('sillytavern-transformers/src/transformers.js');
        mk('sillytavern-transformers/dist/transformers.min.js');
        mk('onnxruntime-web/dist/ort-web.node.js');
        mk('onnxruntime-web/dist/ort.js');
        mk('protobufjs/minimal.js');
        mk('protobufjs/cli/pbjs.js');
        mk('jimp/dist/index.js');
        mk('@jimp/custom/dist/index.js');
        mk('@jimp/custom/node_modules/strtok3/lib/index.js');
        mk('@jimp/custom/node_modules/peek-readable/lib/index.js');

        // Ancestor node_modules walk must resolve sibling nested dependency `peek-readable`.
        const androidAllowed = collectBundledRuntimeExternalPackages(repoRoot, 'android');
        expect(androidAllowed.has('@jimp/custom/node_modules/peek-readable')).toBe(true);

        const stubBundleServer = ({ outputDir }) => {
            fs.mkdirSync(path.join(outputDir, 'src'), { recursive: true });
            fs.writeFileSync(path.join(outputDir, 'server.js'), 'import "./src/server-main.js";\n');
            fs.writeFileSync(path.join(outputDir, 'plugins.js'), 'import "./src/plugins-cli.js";\n');
            fs.writeFileSync(path.join(outputDir, 'src', 'server-main.js'), 'export const bundled = true;\n');
            return { fileCount: 3, bundleBytes: 120, chunkCount: 1, copiedAssetCount: 0 };
        };

        const iosStats = stageMobileRuntime({
            repoRoot,
            outputDir: iosOut,
            target: 'ios',
            bundleServerImpl: stubBundleServer,
            execFileSyncImpl: fakeGitExec,
        });
        expect(iosStats.target).toBe('ios');
        expect(iosStats.bundledServer).toBe(true);
        expect(fs.existsSync(path.join(iosOut, 'node_modules', 'katex', 'dist', 'katex.min.css'))).toBe(true);
        expect(fs.existsSync(path.join(iosOut, 'node_modules', 'katex', 'src'))).toBe(false);
        expect(fs.existsSync(path.join(iosOut, 'node_modules', 'webpack', 'package.json'))).toBe(true);
        expect(fs.existsSync(path.join(iosOut, 'node_modules', 'webpack', 'lib'))).toBe(false);
        expect(fs.existsSync(path.join(iosOut, 'node_modules', '@rollup', 'wasm-node', 'package.json'))).toBe(true);
        expect(fs.existsSync(path.join(iosOut, 'node_modules', '@rollup', 'wasm-node', 'dist'))).toBe(false);
        expect(fs.existsSync(path.join(iosOut, 'node_modules', 'write-file-atomic', 'lib', 'index.js'))).toBe(true);
        expect(fs.existsSync(path.join(iosOut, 'node_modules', 'imurmurhash', 'imurmurhash.js'))).toBe(true);
        // Bundled-only, native, and jitless-WASM packages are all stripped on iOS
        expect(fs.existsSync(path.join(iosOut, 'node_modules', 'lodash'))).toBe(false);
        expect(fs.existsSync(path.join(iosOut, 'node_modules', 'better-sqlite3'))).toBe(false);
        expect(fs.existsSync(path.join(iosOut, 'node_modules', 'sillytavern-transformers'))).toBe(false);
        expect(fs.existsSync(path.join(iosOut, 'node_modules', 'onnxruntime-web'))).toBe(false);
        expect(fs.existsSync(path.join(iosOut, 'node_modules', 'protobufjs'))).toBe(false);

        const androidStats = stageMobileRuntime({
            repoRoot,
            outputDir: androidOut,
            target: 'android',
            bundleServerImpl: stubBundleServer,
            execFileSyncImpl: fakeGitExec,
        });
        expect(androidStats.target).toBe('android');
        expect(androidStats.bundledServer).toBe(true);
        expect(fs.existsSync(path.join(androidOut, 'node_modules', 'sillytavern-transformers', 'src', 'transformers.js'))).toBe(true);
        expect(fs.existsSync(path.join(androidOut, 'node_modules', 'sillytavern-transformers', 'dist', 'transformers.min.js'))).toBe(false);
        expect(fs.existsSync(path.join(androidOut, 'node_modules', 'onnxruntime-web', 'dist', 'ort-web.node.js'))).toBe(true);
        expect(fs.existsSync(path.join(androidOut, 'node_modules', 'onnxruntime-web', 'dist', 'ort.js'))).toBe(false);
        expect(fs.existsSync(path.join(androidOut, 'node_modules', 'protobufjs', 'minimal.js'))).toBe(true);
        expect(fs.existsSync(path.join(androidOut, 'node_modules', 'protobufjs', 'cli'))).toBe(false);
        expect(fs.existsSync(path.join(androidOut, 'node_modules', '@jimp', 'custom', 'node_modules', 'peek-readable', 'lib', 'index.js'))).toBe(true);
        expect(fs.existsSync(path.join(androidOut, 'node_modules', 'better-sqlite3'))).toBe(false);
        expect(fs.existsSync(path.join(androidOut, 'node_modules', 'lodash'))).toBe(false);
    });

    test('bundleMobileServer bundles server entries including lazy chunks anchored on serverDirectory and emits explicit unavailability errors on jitless/mobile', async () => {
        const repoRoot = makeTempDir('luker-bundle-server-repo-');
        const outDir = makeTempDir('luker-bundle-server-out-');
        tempDirs.push(repoRoot, outDir);

        fs.writeFileSync(path.join(repoRoot, 'package.json'), JSON.stringify({ name: 'luker', type: 'module', version: '2.11.0' }));
        fs.writeFileSync(path.join(repoRoot, 'server.js'), [
            'import { serverDirectory } from "./src/server-directory.js";',
            'import { cliTag } from "./src/command-line.js";',
            'import { loadMainInfo } from "./src/server-main.js";',
            'const mainInfo = await loadMainInfo();',
            'console.log(JSON.stringify({ serverDirectory, cliTag, ...mainInfo }));',
        ].join('\n'));
        fs.writeFileSync(path.join(repoRoot, 'plugins.js'), [
            'import { serverDirectory } from "./src/server-directory.js";',
            'console.log(JSON.stringify({ pluginsDir: serverDirectory, serverDirectory }));',
        ].join('\n'));

        const writeSrc = (rel, content) => {
            const full = path.join(repoRoot, 'src', rel);
            fs.mkdirSync(path.dirname(full), { recursive: true });
            fs.writeFileSync(full, content);
        };
        writeSrc('server-directory.js', [
            'import path from "node:path";',
            'import { fileURLToPath } from "node:url";',
            'export const serverDirectory = path.dirname(import.meta.dirname ?? path.dirname(fileURLToPath(import.meta.url)));',
        ].join('\n'));
        writeSrc('command-line.js', 'export const cliTag = "cli-ok";\n');
        writeSrc('util/version-detect.js', [
            'import path from "node:path";',
            'import { createRequire } from "node:module";',
            'import { serverDirectory } from "../server-directory.js";',
            'const require = createRequire(import.meta.url);',
            'export const packageJson = require(path.join(serverDirectory, "package.json"));',
        ].join('\n'));
        writeSrc('endpoints/ai.js', [
            'import { packageJson } from "../util/version-detect.js";',
            'export const aiServerVersion = typeof packageJson?.version === "string" ? packageJson.version.trim() : "";',
        ].join('\n'));
        writeSrc('storage/engines/sqlite-schema.js', [
            'import path from "node:path";',
            'import { serverDirectory } from "../../server-directory.js";',
            'export const sqliteMigrationsDir = path.join(serverDirectory, "src", "storage", "engines", "migrations");',
        ].join('\n'));
        writeSrc('storage/engines/migrations/sqlite/0001-initial.sql', 'SELECT 1;\n');
        writeSrc('tokenizers/sample.json', '{}\n');
        writeSrc('sync/backends/s3/verify-runner.js', [
            'import path from "node:path";',
            'import { pathToFileURL } from "node:url";',
            'import { serverDirectory } from "../../../server-directory.js";',
            'export const workerUrlHref = pathToFileURL(path.join(serverDirectory, "src", "sync", "backends", "s3", "verify-worker.js")).href;',
        ].join('\n'));
        writeSrc('sync/backends/s3/verify-worker.js', 'export const workerReady = true;\n');
        writeSrc('ai/bash-worker.js', 'export const bashWorkerReady = true;\n');
        writeSrc('ai/vfs/index.js', [
            'import { serverDirectory } from "../../server-directory.js";',
            'export const vfsRepoRoot = serverDirectory;',
        ].join('\n'));
        writeSrc('server-main.js', [
            'import Database from "better-sqlite3";',
            'import { pipeline } from "sillytavern-transformers";',
            'import { sqliteMigrationsDir } from "./storage/engines/sqlite-schema.js";',
            'import { workerUrlHref } from "./sync/backends/s3/verify-runner.js";',
            'import { vfsRepoRoot } from "./ai/vfs/index.js";',
            'export async function loadMainInfo() {',
            '  const { aiServerVersion } = await import("./endpoints/ai.js");',
            '  let sqliteErr = null;',
            '  try { new Database(":memory:"); } catch (e) { sqliteErr = e.message; }',
            '  let transformersErr = null;',
            '  try { pipeline("feature-extraction"); } catch (e) { transformersErr = e.message; }',
            '  return { sqliteMigrationsDir, workerUrlHref, vfsRepoRoot, aiServerVersion, sqliteErr, transformersErr };',
            '}',
        ].join('\n'));

        const stats = await bundleMobileServer({
            repoRoot,
            outputDir: outDir,
            target: 'ios',
        });
        fs.writeFileSync(path.join(outDir, 'package.json'), JSON.stringify({ name: 'luker', type: 'module', version: '2.11.0' }));
        expect(stats.chunkCount).toBeGreaterThanOrEqual(4);
        expect(fs.existsSync(path.join(outDir, 'src', 'storage', 'engines', 'migrations', 'sqlite', '0001-initial.sql'))).toBe(true);
        expect(fs.existsSync(path.join(outDir, 'src', 'tokenizers', 'sample.json'))).toBe(true);
        expect(fs.existsSync(path.join(outDir, 'src', 'sync', 'backends', 's3', 'verify-worker.js'))).toBe(true);
        expect(fs.readdirSync(path.join(outDir, 'src')).some(f => f.startsWith('_chunk-ai-'))).toBe(true);

        const realOutDir = fs.realpathSync(outDir);
        const serverOut = JSON.parse(execFileSync(process.execPath, [path.join(outDir, 'server.js')], { encoding: 'utf8' }));
        expect(fs.realpathSync(serverOut.serverDirectory)).toBe(realOutDir);
        expect(serverOut.cliTag).toBe('cli-ok');
        expect(serverOut.aiServerVersion).toBe('2.11.0');
        expect(fs.realpathSync(serverOut.sqliteMigrationsDir)).toBe(path.join(realOutDir, 'src', 'storage', 'engines', 'migrations'));
        expect(fs.realpathSync(serverOut.vfsRepoRoot)).toBe(realOutDir);
        expect(serverOut.workerUrlHref.endsWith('/src/sync/backends/s3/verify-worker.js')).toBe(true);
        expect(serverOut.sqliteErr).toMatch(/better-sqlite3 native addon is unavailable on mobile target "ios"/);
        expect(serverOut.transformersErr).toMatch(/sillytavern-transformers requires WebAssembly, which is unavailable on jitless target "ios"/);

        const pluginsOut = JSON.parse(execFileSync(process.execPath, [path.join(outDir, 'plugins.js')], { encoding: 'utf8' }));
        expect(fs.realpathSync(pluginsOut.pluginsDir)).toBe(realOutDir);
        expect(fs.realpathSync(pluginsOut.serverDirectory)).toBe(realOutDir);
    });

    test('bundleMobileServer rejects module-relative import.meta path resolution in bundled repository modules', async () => {
        const repoRoot = makeTempDir('luker-bundle-guard-repo-');
        const outDir = makeTempDir('luker-bundle-guard-out-');
        tempDirs.push(repoRoot, outDir);

        fs.writeFileSync(path.join(repoRoot, 'package.json'), JSON.stringify({ name: 'luker', type: 'module', version: '2.11.0' }));
        fs.writeFileSync(path.join(repoRoot, 'server.js'), 'import "./src/server-main.js";\n');
        fs.writeFileSync(path.join(repoRoot, 'plugins.js'), 'import { serverDirectory } from "./src/server-directory.js"; export { serverDirectory };\n');

        const writeSrc = (rel, content) => {
            const full = path.join(repoRoot, 'src', rel);
            fs.mkdirSync(path.dirname(full), { recursive: true });
            fs.writeFileSync(full, content);
        };
        writeSrc('server-directory.js', [
            'import path from "node:path";',
            'import { fileURLToPath } from "node:url";',
            'export const serverDirectory = path.dirname(import.meta.dirname ?? path.dirname(fileURLToPath(import.meta.url)));',
        ].join('\n'));
        writeSrc('command-line.js', 'export const ok = true;\n');
        writeSrc('sync/backends/s3/verify-worker.js', 'export const ok = true;\n');
        writeSrc('ai/bash-worker.js', 'export const ok = true;\n');
        writeSrc('endpoints/bad.js', [
            'import path from "node:path";',
            'import { fileURLToPath } from "node:url";',
            'export const badRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");',
        ].join('\n'));
        writeSrc('server-main.js', 'export const load = () => import("./endpoints/bad.js");\n');

        await expect(bundleMobileServer({
            repoRoot,
            outputDir: outDir,
            target: 'harmony',
        })).rejects.toThrow(/src\/endpoints\/bad\.js.*line 3/);

        // Also reject `new URL('./...', import.meta.url)`
        writeSrc('endpoints/bad.js', [
            'export const workerUrl = new URL("./worker.js", import.meta.url);',
        ].join('\n'));
        await expect(bundleMobileServer({
            repoRoot,
            outputDir: outDir,
            target: 'harmony',
        })).rejects.toThrow(/src\/endpoints\/bad\.js.*line 1/);

        // Also reject `createRequire(import.meta.url)` called with relative paths (bound or immediate)
        writeSrc('endpoints/bad.js', [
            'import { createRequire } from "node:module";',
            'const req = createRequire(import.meta.url);',
            'export const pkg = req("../../package.json");',
        ].join('\n'));
        await expect(bundleMobileServer({
            repoRoot,
            outputDir: outDir,
            target: 'harmony',
        })).rejects.toThrow(/relative createRequire\(import\.meta\.url\).*src\/endpoints\/bad\.js.*line 3/);

        writeSrc('endpoints/bad.js', [
            'import { createRequire } from "node:module";',
            'export const pkg = createRequire(import.meta.url)("../../package.json");',
        ].join('\n'));
        await expect(bundleMobileServer({
            repoRoot,
            outputDir: outDir,
            target: 'harmony',
        })).rejects.toThrow(/relative createRequire\(import\.meta\.url\).*src\/endpoints\/bad\.js.*line 2/);
    });
});
