import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

import {
    collectDuplicateOnnxWasmEntries,
    shouldPruneNodeModulesEntry,
    stageMobileRuntime,
    writeDeterministicTar,
} from '../../scripts/stage-mobile-runtime.mjs';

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
});
