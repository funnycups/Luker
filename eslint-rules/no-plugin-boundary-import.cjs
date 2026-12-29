// eslint-rules/no-plugin-boundary-import.cjs
//
// Custom ESLint rule enforcing import boundaries between Luker-new plugins,
// the Luker platform layer, and Luker core.

const path = require('node:path');
const { classifyImportBoundary } = require('./plugin-boundary-policy.cjs');

const DEFAULT_REPO_ROOT = path.resolve(__dirname, '..');

function resolveRepoRoot(fromFile, cwd) {
    const absFile = path.resolve(fromFile);
    for (const candidate of [cwd && path.resolve(cwd), DEFAULT_REPO_ROOT]) {
        if (!candidate) continue;
        const rel = path.relative(candidate, absFile);
        if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
            return candidate;
        }
    }
    return DEFAULT_REPO_ROOT;
}

module.exports = {
    meta: {
        type: 'problem',
        docs: {
            description: 'Enforce import boundaries between Luker plugins, platform modules, and core',
        },
        schema: [],
        messages: {
            pluginToCore:
                'Luker plugin cannot import core module "{{target}}". Consume core capabilities via Luker.getContext(), or move an import-free leaf module into public/scripts/lib/.',
            pluginToPlugin:
                'Luker plugin cannot directly import sibling extension "{{peer}}" ("{{target}}"). Communicate via Luker.getContext().getExtensionApi(name) / registerExtensionApi(name, api).',
            platformToPlugin:
                'Platform module cannot import extension module "{{target}}". Move shared code into the platform layer instead.',
            coreToPlugin:
                'Core module cannot import Luker plugin module "{{target}}". Core must stay decoupled from Luker-new extensions.',
            serverToBundler:
                'Server module cannot directly import build-time bundler "{{target}}". Invoke frontend builds via src/frontend-bundles/subprocess-runner.js so bundler and WASM memory are reclaimed on worker exit.',
        },
    },
    create(context) {
        const rawFilename = context.getFilename();
        if (!rawFilename || rawFilename === '<input>' || rawFilename === '<text>') {
            return {};
        }

        const cwd = typeof context.getCwd === 'function' ? context.getCwd() : '';
        const absFile = path.isAbsolute(rawFilename)
            ? path.resolve(rawFilename)
            : path.resolve(cwd || DEFAULT_REPO_ROOT, rawFilename);
        const repoRoot = resolveRepoRoot(absFile, cwd);

        function checkSource(sourceNode) {
            if (!sourceNode) return;
            let spec = null;
            if (sourceNode.type === 'Literal' && typeof sourceNode.value === 'string') {
                spec = sourceNode.value;
            } else if (sourceNode.type === 'TemplateLiteral' && sourceNode.quasis.length > 0) {
                spec = sourceNode.quasis[0].value.cooked ?? '';
            }
            if (!spec) return;
            const violation = classifyImportBoundary(spec, absFile, repoRoot);
            if (!violation) return;

            context.report({
                node: sourceNode,
                messageId: violation.kind,
                data: {
                    target: violation.target,
                    peer: violation.peer || '',
                },
            });
        }

        return {
            ImportDeclaration(node) {
                checkSource(node.source);
            },
            ExportNamedDeclaration(node) {
                checkSource(node.source);
            },
            ExportAllDeclaration(node) {
                checkSource(node.source);
            },
            ImportExpression(node) {
                checkSource(node.source);
            },
            CallExpression(node) {
                if (node.callee?.type === 'Identifier' && node.callee.name === 'require' && node.arguments.length >= 1) {
                    checkSource(node.arguments[0]);
                }
            },
        };
    },
};
