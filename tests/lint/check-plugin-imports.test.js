import { describe, test, expect, afterEach } from '@jest/globals';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
    LUKER_PLATFORM_DIRS,
    LUKER_PLUGIN_DIRS,
    findPluginViolations,
    findReverseViolations,
} from '../../scripts/check-plugin-imports.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const SCRIPT = path.join(REPO_ROOT, 'scripts', 'check-plugin-imports.js');

const trees = [];
afterEach(() => {
    while (trees.length) rmSync(trees.pop(), { recursive: true, force: true });
});

function makeTree(files) {
    const root = mkdtempSync(path.join(tmpdir(), 'luker-plugin-imports-'));
    trees.push(root);
    mkdirSync(path.join(root, 'public', 'scripts', 'extensions'), { recursive: true });
    for (const [rel, content] of Object.entries(files)) {
        const abs = path.join(root, rel);
        mkdirSync(path.dirname(abs), { recursive: true });
        writeFileSync(abs, content);
    }
    return root;
}

function lint(root) {
    return spawnSync(process.execPath, [SCRIPT], {
        env: { ...process.env, LUKER_LINT_ROOT: root },
        encoding: 'utf8',
    });
}

const CORE_SUBDIRS = [
    'autocomplete',
    'character',
    'chats',
    'client-tokenizers',
    'floor-state',
    'generation',
    'image-generation',
    'macros',
    'messages',
    'presets',
    'settings',
    'shell',
    'slash-commands',
    'templates',
    'ui',
    'util',
    'variable-op-log',
    'workers',
    'world-info',
];

describe('check-plugin-imports', () => {
    test.each([
        ['public/scripts/core.js', 'import { x } from \'./extensions/orchestrator/x.js\';'],
        ['public/scripts/extensions/shared.js', 'import { x } from \'./orchestrator/x.js\';'],
        ['public/scripts/extensions/caption/index.js', 'import { x } from \'../memory-graph/main.js\';'],
        ['public/scripts/extensions/search-tools/a.js', 'import { x } from \'../orchestrator/x.js\';'],
        ['public/scripts/extensions/search-tools/a.js', 'import {\n x\n} from \'../orchestrator/x.js\';'],
        ['public/scripts/extensions/search-tools/a.js', 'import \'../orchestrator/x.js\';'],
        ['public/scripts/extensions/search-tools/a.js', 'import { getMultimodalCaption } from \'../shared.js\';'],
        ['public/scripts/skills/loader.js', 'import { x } from \'../extensions/shared.js\';'],
        ['public/scripts/lib/helper.js', 'import { x } from \'../extensions/shared.js\';'],
        ['public/scripts/lib/helper.js', 'import { x } from \'../extensions/custom-shim.js\';'],
        ['public/scripts/lib/nested/helper.js', 'import { x } from \'../../extensions/orchestrator/x.js\';'],
        ['src/endpoints/chats.js', 'import { x } from \'../../public/scripts/extensions/card-app/main.js\';'],
        ['src/endpoints/chats.js', 'import { x } from \'../../public/scripts/extensions/shared.js\';'],
        ['src/endpoints/chats.js', 'import { x } from \'../../public/scripts/extensions/any-top-file.js\';'],
    ])('detects forbidden import in %s with source %s', (file, source) => {
        const root = makeTree({ [file]: source });
        expect(lint(root).status).toBe(1);
    });

    test.each(CORE_SUBDIRS)('detects core → plugin reverse import from core subdirectory public/scripts/%s/', (subdir) => {
        const root = makeTree({
            [`public/scripts/${subdir}/probe.js`]: 'import { x } from \'../extensions/orchestrator/main.js\';\n',
        });
        const out = lint(root);
        expect(out.status).toBe(1);
        expect(out.stdout).toContain('Core → plugin violations:');
        expect(out.stdout).toContain(`public/scripts/${subdir}/probe.js:1`);
    });

    test('blocks core subdirectories from importing top-level extensions/*.js files', () => {
        const root = makeTree({
            'public/scripts/character/editor.js': 'import { getMultimodalCaption } from \'../extensions/shared.js\';\n',
        });
        const out = lint(root);
        expect(out.status).toBe(1);
        expect(out.stdout).toContain('Core → plugin violations:');
        expect(out.stdout).toContain('public/scripts/character/editor.js:1');
    });

    test('blocks public/scripts/lib/** from importing any file under public/scripts/extensions/**', () => {
        const root = makeTree({
            'public/scripts/lib/probe.js': [
                'import { a } from \'../extensions/shared.js\';',
                'import { b } from \'../extensions/arbitrary-top.js\';',
                'import { c } from \'../extensions/regex/engine.js\';',
                '',
            ].join('\n'),
        });
        const out = lint(root);
        expect(out.status).toBe(1);
        expect(out.stdout).toContain('Platform → plugin violations:');
        expect(out.stdout).toContain('public/scripts/lib/probe.js:1');
        expect(out.stdout).toContain('public/scripts/lib/probe.js:2');
        expect(out.stdout).toContain('public/scripts/lib/probe.js:3');
    });

    test('blocks src/** from importing any top-level file or subdirectory under public/scripts/extensions/**', () => {
        const root = makeTree({
            'src/server-probe.js': [
                'import { a } from \'../public/scripts/extensions/shared.js\';',
                'import { b } from \'../public/scripts/extensions/any-top.js\';',
                'import { c } from \'../public/scripts/extensions/regex/engine.js\';',
                '',
            ].join('\n'),
        });
        const out = lint(root);
        expect(out.status).toBe(1);
        expect(out.stdout).toContain('Core → plugin violations:');
        expect(out.stdout).toContain('src/server-probe.js:1');
        expect(out.stdout).toContain('src/server-probe.js:2');
        expect(out.stdout).toContain('src/server-probe.js:3');
    });
    test('a clean tree exits 0', () => {
        const root = makeTree({
            'public/scripts/lib/leaf.js': 'export const leaf = 1;\n',
            'public/scripts/extensions/orchestrator/a.js': 'import { leaf } from \'../../lib/leaf.js\';\nimport { x } from \'/scripts/lib/leaf.js\';\nexport * from \'/scripts/run-panel/events.js\';\n',
        });
        const out = lint(root);
        expect(out.status).toBe(0);
        expect(out.stdout).toContain('No plugin boundary violations.');
    });

    test('a platform dir importing a plugin is a violation', () => {
        const root = makeTree({
            'public/scripts/extensions/orchestrator/y.js': 'export const y = 1;\n',
            'public/scripts/iteration-library/x.js': '// header\nimport { y } from \'../extensions/orchestrator/y.js\';\n',
        });
        const out = lint(root);
        expect(out.status).toBe(1);
        expect(out.stdout).toContain('Platform → plugin violations:');
        expect(out.stdout).toContain('public/scripts/iteration-library/x.js:2');
    });

    test('absolute /scripts/ specifiers resolve to core, platform and plugin dirs', () => {
        const root = makeTree({
            'public/scripts/extensions/orchestrator/a.js': [
                'import { b } from \'/scripts/utils.js\';',
                'import { c } from \'/scripts/lib/c.js\';',
                'const mg = import(\'/scripts/extensions/memory-graph/main.js\');',
                '',
            ].join('\n'),
        });
        const out = lint(root);
        expect(out.status).toBe(1);
        expect(out.stdout).toContain('public/scripts/extensions/orchestrator/a.js:1  import \'/scripts/utils.js\'');
        expect(out.stdout).not.toContain('\'/scripts/lib/c.js\'');
        expect(out.stdout).toContain('(peer: memory-graph)');
    });

    test('re-exports from core are violations', () => {
        const root = makeTree({
            'public/scripts/extensions/search-tools/a.js': 'export * from \'../../utils.js\';\n',
        });
        const out = lint(root);
        expect(out.status).toBe(1);
        expect(out.stdout).toContain('public/scripts/extensions/search-tools/a.js:1');
    });

    test('workbench is a plugin while lens-shared and run-panel are platform dirs; detects AST edge cases, query suffixes, template dynamic imports, and .mjs files', () => {
        expect(LUKER_PLUGIN_DIRS.has('workbench')).toBe(true);
        expect(LUKER_PLATFORM_DIRS.has('workbench')).toBe(false);
        expect(LUKER_PLATFORM_DIRS.has('lens-shared')).toBe(true);
        expect(LUKER_PLATFORM_DIRS.has('run-panel')).toBe(true);

        const root = makeTree({
            'public/scripts/lens-shared/nested/bad.js': 'import { c } from \'../../extensions/shared.js\';\n',
            'public/scripts/run-panel/sub/bad.js': 'const mod = await import(\'../../extensions/regex/engine.js\');\n',
            'public/script.js': [
                'import { getRegexedString } from \'./scripts/extensions/regex/engine.js\';',
                'import { bad } from \'./scripts/extensions/card-app/main.js\';',
                '',
            ].join('\n'),
            'public/scripts/extensions/orchestrator/edge.mjs': [
                'import { "a" as a } from \'../../../script.js\';',
                'export * as $ns from \'../memory-graph/api.js?v=2\';',
                'function f(){}import(\'../search-tools/manifest.json\', { with: { type: \'json\' } });',
                'const dyn = import(`../card-app/${part}.js`);',
                'export { a, dyn };',
                '',
            ].join('\n'),
        });

        const { coreViolations, pluginViolations } = findPluginViolations(root);
        expect(coreViolations.get('orchestrator')).toEqual([
            expect.objectContaining({
                file: 'public/scripts/extensions/orchestrator/edge.mjs',
                line: 1,
                spec: '../../../script.js',
            }),
        ]);
        expect(pluginViolations.get('orchestrator').map(v => v.peer)).toEqual([
            'memory-graph',
            'search-tools',
            'card-app',
        ]);

        const reverseHits = findReverseViolations(root);
        expect(reverseHits.map(h => `${h.file}:${h.line}`)).toEqual([
            'public/script.js:2',
            'public/scripts/lens-shared/nested/bad.js:1',
            'public/scripts/run-panel/sub/bad.js:1',
        ]);
    });

    test('blocks server modules outside the isolated worker from importing bundler runtimes or in-process builders', () => {
        const badRoot = makeTree({
            'src/middleware/webpack-serve.js': [
                'const { default: webpack } = await import(\'webpack\');',
                'const mod = await import(\'../frontend-bundles/index.js\');',
                'export { webpack, mod };',
                '',
            ].join('\n'),
            'src/endpoints/debug.js': [
                'const terser = require(\'terser\');',
                'import { parseAst } from \'@rollup/wasm-node/parseAst\';',
                'export { terser, parseAst };',
                '',
            ].join('\n'),
        });
        const badOut = lint(badRoot);
        expect(badOut.status).toBe(1);
        expect(badOut.stdout).toContain('Server → bundler violations:');
        expect(badOut.stdout).toContain('src/middleware/webpack-serve.js:1');
        expect(badOut.stdout).toContain('src/middleware/webpack-serve.js:2');
        expect(badOut.stdout).toContain('src/endpoints/debug.js:1');
        expect(badOut.stdout).toContain('src/endpoints/debug.js:2');

        const okRoot = makeTree({
            'src/middleware/webpack-serve.js': 'import { runFrontendBuildInSubprocess } from \'../frontend-bundles/subprocess-runner.js\';\nexport { runFrontendBuildInSubprocess };\n',
            'src/frontend-bundles/build-worker.js': 'import { runFrontendBuild } from \'./index.js\';\nexport { runFrontendBuild };\n',
            'src/frontend-bundles/rollup-builder.js': 'const { rollup } = await import(\'@rollup/wasm-node\');\nexport { rollup };\n',
            'src/server/version.js': 'const v = require(\'webpack/package.json\').version;\nexport { v };\n',
        });
        expect(lint(okRoot).status).toBe(0);
    });
});
