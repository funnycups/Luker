import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { RuleTester } = require('eslint');
const rule = require('../../eslint-rules/no-plugin-boundary-import.cjs');

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const repoPath = (rel) => path.join(REPO_ROOT, rel);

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

const ruleTester = new RuleTester({
    parserOptions: {
        ecmaVersion: 'latest',
        sourceType: 'module',
    },
});

ruleTester.run('no-plugin-boundary-import', rule, {
    valid: [
        {
            code: `import { leaf } from '../../lib/leaf.js';
import { ok } from '../../lens-shared/workbench-api.js';
import { s } from '/scripts/run-panel/store.js';
export * from '/scripts/iteration-library/index.js';
import { helper } from './helper.js';`,
            filename: repoPath('public/scripts/extensions/orchestrator/main.js'),
        },
        {
            code: 'import { getRegexedString } from \'./scripts/extensions/regex/engine.js\';',
            filename: repoPath('public/script.js'),
        },
        {
            code: 'import { x } from \'../../utils.js\';',
            filename: repoPath('public/scripts/extensions/regex/engine.js'),
        },
        {
            code: 'import { y } from \'../lib/helper.js\';',
            filename: repoPath('public/scripts/lens-shared/view.js'),
        },
        {
            code: 'import { helper } from \'./helper.js\';',
            filename: repoPath('public/scripts/extensions/orchestrator/main.js'),
        },
        {
            code: 'const note = "import { x } from \'../../openai.js\'";',
            filename: repoPath('public/scripts/extensions/orchestrator/main.js'),
        },
        {
            code: 'import express from \'express\';',
            filename: repoPath('src/endpoints/chats.js'),
        },
        {
            code: 'import { runFrontendBuildInSubprocess } from \'../frontend-bundles/subprocess-runner.js\';',
            filename: repoPath('src/middleware/webpack-serve.js'),
        },
        {
            code: 'const ver = require(\'webpack/package.json\').version;',
            filename: repoPath('src/server/version.js'),
        },
        {
            code: 'const { rollup } = await import(\'@rollup/wasm-node\');',
            filename: repoPath('src/frontend-bundles/rollup-builder.js'),
        },
    ],
    invalid: [
        {
            code: 'import { x } from \'../../openai.js\';',
            filename: repoPath('public/scripts/extensions/orchestrator/main.js'),
            errors: [{ messageId: 'pluginToCore' }],
        },
        {
            code: 'import { x } from \'/script.js?v=1\';',
            filename: repoPath('public/scripts/extensions/orchestrator/main.js'),
            errors: [{ messageId: 'pluginToCore' }],
        },
        {
            code: 'import { getMultimodalCaption } from \'../shared.js?v=1\';',
            filename: repoPath('public/scripts/extensions/orchestrator/main.js'),
            errors: [{ messageId: 'pluginToCore' }],
        },
        {
            code: 'const mod = import(`../../../script.js`);',
            filename: repoPath('public/scripts/extensions/orchestrator/main.js'),
            errors: [{ messageId: 'pluginToCore' }],
        },
        {
            code: 'const mod = import(`../orchestrator/${name}.js`);',
            filename: repoPath('public/scripts/extensions/search-tools/a.js'),
            errors: [{ messageId: 'pluginToPlugin' }],
        },
        {
            code: 'import { b } from \'/scripts/utils.js\';',
            filename: repoPath('public/scripts/extensions/orchestrator/a.js'),
            errors: [{ messageId: 'pluginToCore' }],
        },
        {
            code: 'export * from \'../../utils.js\';',
            filename: repoPath('public/scripts/extensions/search-tools/a.js'),
            errors: [{ messageId: 'pluginToCore' }],
        },
        {
            code: 'export { x } from \'/script.js\';',
            filename: repoPath('public/scripts/extensions/workbench/pages/home.js'),
            errors: [{ messageId: 'pluginToCore' }],
        },
        {
            code: 'import { getMultimodalCaption } from \'../shared.js\';',
            filename: repoPath('public/scripts/extensions/orchestrator/main.js'),
            errors: [{ messageId: 'pluginToCore' }],
        },
        {
            code: 'import { mg } from \'../memory-graph/api.js\';',
            filename: repoPath('public/scripts/extensions/orchestrator/main.js'),
            errors: [{ messageId: 'pluginToPlugin' }],
        },
        {
            code: 'import \'../orchestrator/x.js\';',
            filename: repoPath('public/scripts/extensions/search-tools/a.js'),
            errors: [{ messageId: 'pluginToPlugin' }],
        },
        {
            code: 'import { registerRegexProvider } from \'../regex/engine.js\';',
            filename: repoPath('public/scripts/extensions/orchestrator/main.js'),
            errors: [{ messageId: 'pluginToPlugin' }],
        },
        {
            code: 'const mg = import(\'/scripts/extensions/memory-graph/main.js\');',
            filename: repoPath('public/scripts/extensions/orchestrator/a.js'),
            errors: [{ messageId: 'pluginToPlugin' }],
        },
        {
            code: 'import { y } from \'../extensions/orchestrator/y.js\';',
            filename: repoPath('public/scripts/iteration-library/x.js'),
            errors: [{ messageId: 'platformToPlugin' }],
        },
        {
            code: 'import { s } from \'../extensions/shared.js\';',
            filename: repoPath('public/scripts/iteration-library/x.js'),
            errors: [{ messageId: 'platformToPlugin' }],
        },
        {
            code: 'import { s } from \'../extensions/shared.js\';',
            filename: repoPath('public/scripts/skills/loader.js'),
            errors: [{ messageId: 'platformToPlugin' }],
        },
        {
            code: 'import { c } from \'../../extensions/shared.js\';',
            filename: repoPath('public/scripts/lens-shared/nested/bad.js'),
            errors: [{ messageId: 'platformToPlugin' }],
        },
        {
            code: 'const mod = import(\'../../extensions/regex/engine.js\');',
            filename: repoPath('public/scripts/run-panel/sub/bad.js'),
            errors: [{ messageId: 'platformToPlugin' }],
        },
        {
            code: 'import { s } from \'../extensions/shared.js\';',
            filename: repoPath('public/scripts/lib/helper.js'),
            errors: [{ messageId: 'platformToPlugin' }],
        },
        {
            code: 'import { x } from \'../extensions/any-top-file.js\';',
            filename: repoPath('public/scripts/lib/helper.js'),
            errors: [{ messageId: 'platformToPlugin' }],
        },
        {
            code: 'import { y } from \'../../extensions/orchestrator/y.js\';',
            filename: repoPath('public/scripts/lib/nested/helper.js'),
            errors: [{ messageId: 'platformToPlugin' }],
        },
        {
            code: 'import { bad } from \'./scripts/extensions/card-app/main.js\';',
            filename: repoPath('public/script.js'),
            errors: [{ messageId: 'coreToPlugin' }],
        },
        {
            code: 'import { x } from \'./extensions/orchestrator/x.js\';',
            filename: repoPath('public/scripts/core.js'),
            errors: [{ messageId: 'coreToPlugin' }],
        },
        {
            code: 'import { x } from \'./orchestrator/main.js\';',
            filename: repoPath('public/scripts/extensions/shared.js'),
            errors: [{ messageId: 'coreToPlugin' }],
        },
        {
            code: 'import { x } from \'../memory-graph/main.js\';',
            filename: repoPath('public/scripts/extensions/caption/index.js'),
            errors: [{ messageId: 'coreToPlugin' }],
        },
        {
            code: 'import { x } from \'../../public/scripts/extensions/memory-graph/main.js\';',
            filename: repoPath('src/server/private-endpoints.js'),
            errors: [{ messageId: 'coreToPlugin' }],
        },
        {
            code: 'import { x } from \'../../public/scripts/extensions/shared.js\';',
            filename: repoPath('src/server/private-endpoints.js'),
            errors: [{ messageId: 'coreToPlugin' }],
        },
        {
            code: 'import { x } from \'../../public/scripts/extensions/any-top-file.js\';',
            filename: repoPath('src/endpoints/chats.js'),
            errors: [{ messageId: 'coreToPlugin' }],
        },
        {
            code: 'import { x } from \'../../public/scripts/extensions/regex/engine.js\';',
            filename: repoPath('src/endpoints/chats.js'),
            errors: [{ messageId: 'coreToPlugin' }],
        },
        ...CORE_SUBDIRS.map((subdir) => ({
            code: 'import { x } from \'../extensions/workbench/index.js\';',
            filename: repoPath(`public/scripts/${subdir}/probe.js`),
            errors: [{ messageId: 'coreToPlugin' }],
        })),
        ...CORE_SUBDIRS.map((subdir) => ({
            code: 'import { getMultimodalCaption } from \'../extensions/shared.js\';',
            filename: repoPath(`public/scripts/${subdir}/probe.js`),
            errors: [{ messageId: 'coreToPlugin' }],
        })),
        {
            code: 'const { default: webpack } = await import(\'webpack\');',
            filename: repoPath('src/middleware/webpack-serve.js'),
            errors: [{ messageId: 'serverToBundler' }],
        },
        {
            code: 'import { parseAst } from \'@rollup/wasm-node/parseAst\';',
            filename: repoPath('src/server/lifecycle.js'),
            errors: [{ messageId: 'serverToBundler' }],
        },
        {
            code: 'const terser = require(\'terser\');',
            filename: repoPath('src/endpoints/debug.js'),
            errors: [{ messageId: 'serverToBundler' }],
        },
        {
            code: 'const mod = await import(\'../frontend-bundles/index.js\');',
            filename: repoPath('src/middleware/webpack-serve.js'),
            errors: [{ messageId: 'serverToBundler' }],
        },
        {
            code: 'import { buildRollupBundles } from \'../frontend-bundles/rollup-builder.js\';',
            filename: repoPath('src/server/create-app.js'),
            errors: [{ messageId: 'serverToBundler' }],
        },
    ],
});
