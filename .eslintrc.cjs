const fs = require('node:fs');
const Module = require('node:module');
const path = require('node:path');

// Resolve `eslint-plugin-luker` (and `eslint-plugin-luker/*` subpaths such as
// `package.json` under `DEBUG=eslint:*`) from the active checkout's
// `eslint-rules/` directory even when `node_modules` is symlinked elsewhere or
// multiple worktrees are linted in the same Node process.
const checkoutRoot = path.resolve(__dirname);
const checkoutPluginDir = path.join(checkoutRoot, 'eslint-rules');
if (!Module._lukerPluginRoots) {
    Module._lukerPluginRoots = new Map();
}
Module._lukerPluginRoots.set(checkoutRoot, checkoutPluginDir);
try {
    const realRoot = fs.realpathSync(checkoutRoot);
    if (realRoot !== checkoutRoot) {
        Module._lukerPluginRoots.set(realRoot, path.join(realRoot, 'eslint-rules'));
    }
} catch {
    // Keep path.resolve(__dirname) registered when realpath cannot be resolved.
}
Module._lukerPluginDefaultDir = checkoutPluginDir;

if (!Module._lukerPluginResolverInstalled) {
    const origResolveFilename = Module._resolveFilename;
    const resolveRealOrigin = (targetPath) => {
        let current = path.resolve(targetPath);
        const tail = [];
        for (;;) {
            try {
                const realCurrent = fs.realpathSync(current);
                return tail.length > 0 ? path.join(realCurrent, ...tail.reverse()) : realCurrent;
            } catch {
                const parentDir = path.dirname(current);
                if (parentDir === current) {
                    return null;
                }
                tail.push(path.basename(current));
                current = parentDir;
            }
        }
    };
    const pickLukerPluginDir = (parent, options) => {
        const origins = [
            ...(Array.isArray(options?.paths) ? options.paths : []),
            parent?.path,
            parent?.filename ? path.dirname(parent.filename) : null,
        ];
        for (const origin of origins) {
            if (typeof origin !== 'string' || !origin) {
                continue;
            }
            const resolvedOrigin = path.resolve(origin);
            const realOrigin = resolveRealOrigin(resolvedOrigin);
            const candidates = realOrigin && realOrigin !== resolvedOrigin
                ? [realOrigin, resolvedOrigin]
                : [resolvedOrigin];
            for (const candidateOrigin of candidates) {
                let bestRootLen = -1;
                let matchedDir = null;
                for (const [root, pluginDir] of Module._lukerPluginRoots.entries()) {
                    const rel = path.relative(root, candidateOrigin);
                    if (
                        (!rel || (!rel.startsWith('..') && !path.isAbsolute(rel)))
                        && root.length > bestRootLen
                    ) {
                        bestRootLen = root.length;
                        matchedDir = pluginDir;
                    }
                }
                if (matchedDir) {
                    return matchedDir;
                }
            }
        }
        return Module._lukerPluginDefaultDir;
    };
    Module._resolveFilename = function (request, parent, isMain, options) {
        if (
            request === 'eslint-plugin-luker'
            || (typeof request === 'string' && request.startsWith('eslint-plugin-luker/'))
        ) {
            const pluginDir = pickLukerPluginDir(parent, options);
            const subPath = request === 'eslint-plugin-luker'
                ? 'index.cjs'
                : request.slice('eslint-plugin-luker/'.length);
            const candidate = path.resolve(pluginDir, subPath);
            const relSub = path.relative(pluginDir, candidate);
            if (!relSub || (!relSub.startsWith('..') && !path.isAbsolute(relSub))) {
                return origResolveFilename.call(this, candidate, parent, isMain, options);
            }
        }
        return origResolveFilename.call(this, request, parent, isMain, options);
    };
    Module._lukerPluginResolverInstalled = true;
}

module.exports = {
    root: true,
    extends: [
        'eslint:recommended',
    ],
    plugins: [
        'jsdoc',
        'luker',
    ],
    env: {
        es6: true,
    },
    parserOptions: {
        ecmaVersion: 'latest',
    },
    overrides: [
        {
            // Server-side files (plus this configuration file)
            files: ['src/**/*.js', './*.js', 'plugins/**/*.js', 'scripts/**/*.js'],
            env: {
                node: true,
            },
            parserOptions: {
                sourceType: 'module',
            },
            globals: {
                globalThis: 'readonly',
                Deno: 'readonly',
            },
        },
        {
            files: ['*.cjs'],
            parserOptions: {
                sourceType: 'commonjs',
            },
            env: {
                node: true,
            },
        },
        {
            files: ['src/**/*.mjs', 'scripts/**/*.mjs', 'packages/**/*.mjs'],
            parserOptions: {
                sourceType: 'module',
            },
            env: {
                node: true,
            },
        },
        {
            // Browser-side files
            files: ['public/**/*.js'],
            env: {
                browser: true,
                jquery: true,
            },
            parserOptions: {
                sourceType: 'module',
            },
            // These scripts are loaded in HTML; tell ESLint not to complain about them being undefined
            globals: {
                globalThis: 'readonly',
                ePub: 'readonly',
                pdfjsLib: 'readonly',
                toastr: 'readonly',
                Luker: 'readonly',
                SillyTavern: 'readonly',
                Profiler: 'readonly',
            },
        },
        {
            // Worker scripts use the worker global scope (self, importScripts, postMessage, ...).
            files: ['public/scripts/workers/**/*.js'],
            env: {
                worker: true,
            },
        },
        {
            // Endpoint handlers must go through storage Repos, not raw fs on
            // request.user.directories.*. See eslint-rules/no-raw-fs-in-endpoint.cjs.
            files: ['src/endpoints/**/*.js'],
            rules: {
                'luker/no-raw-fs-in-endpoint': 'error',
            },
        },
        {
            // Enforce plugin/platform/core import boundaries directly in ESLint
            // so `npm run lint` and IDE diagnostics catch violations immediately.
            // See eslint-rules/no-plugin-boundary-import.cjs.
            files: [
                'src/**/*.js',
                'public/script.js',
                'public/scripts/**/*.js',
            ],
            rules: {
                'luker/no-plugin-boundary-import': 'error',
            },
        },
        {
            // Request-handling layers must use strict secret resolution helpers
            // instead of raw readSecret. See eslint-rules/no-raw-secret-read.cjs.
            files: [
                'src/**/*.js',
            ],
            excludedFiles: [
                'src/custom-auth.js',
                'src/plugin-context.js',
                'src/users/crypto.js',
                'src/util/upstream-endpoint.js',
            ],
            rules: {
                'luker/no-raw-secret-read': 'error',
            },
        },
    ],
    ignorePatterns: [
        '**/node_modules/**',
        '**/dist/**',
        '**/.git/**',
        'public/lib/**',
        'public/scripts/extensions/third-party/**',
        'backups/**',
        'data/**',
        'cache/**',
        'src/tokenizers/**',
        'docker/**',
        'plugins/**',
        '**/*.min.js',
        'public/scripts/extensions/quick-reply/lib/**',
        'public/scripts/extensions/tts/lib/**',
        'public/scripts/vendor/**',
    ],
    rules: {
        'jsdoc/no-undefined-types': ['warn', { disableReporting: true, markVariablesAsUsed: true }],
        'no-unused-vars': ['error', { args: 'none', varsIgnorePattern: '^_' }],
        'no-control-regex': 'off',
        'no-constant-condition': ['error', { checkLoops: false }],
        'require-yield': 'off',
        'quotes': ['error', 'single'],
        'semi': ['error', 'always'],
        'indent': ['error', 4, { SwitchCase: 1, FunctionDeclaration: { parameters: 'first' } }],
        'comma-dangle': ['error', 'always-multiline'],
        'eol-last': ['error', 'always'],
        'no-trailing-spaces': 'error',
        'object-curly-spacing': ['error', 'always'],
        'space-infix-ops': 'error',
        'no-unused-expressions': ['error', { allowShortCircuit: true, allowTernary: true }],
        'no-cond-assign': 'error',
        'no-unneeded-ternary': 'error',
        'no-irregular-whitespace': ['error', { skipStrings: true, skipTemplates: true }],
        'dot-notation': ['error', { 'allowPattern': '[A-Z]\\w*$' }],
        // These rules should eventually be enabled.
        'no-async-promise-executor': 'off',
        'no-inner-declarations': 'off',
        // Additional formatting rules based on codebase conventions
        'brace-style': ['error', '1tbs', { allowSingleLine: true }],
        'array-bracket-spacing': ['error', 'never'],
        'computed-property-spacing': ['error', 'never'],
        'block-spacing': ['error', 'always'],
        'keyword-spacing': ['error', { before: true, after: true }],
        'space-before-blocks': ['error', 'always'],
        'space-before-function-paren': ['error', { anonymous: 'always', named: 'never', asyncArrow: 'always' }],
        'space-in-parens': ['error', 'never'],
        'comma-spacing': ['error', { before: false, after: true }],
        'key-spacing': ['error', { beforeColon: false, afterColon: true }],
        'func-call-spacing': ['error', 'never'],
        'no-multiple-empty-lines': ['error', { max: 2, maxEOF: 1, maxBOF: 0 }],
        'padded-blocks': ['error', 'never'],
        'no-whitespace-before-property': 'error',
        'space-unary-ops': ['error', { words: true, nonwords: false }],
        'arrow-spacing': ['error', { before: true, after: true }],
        'template-curly-spacing': ['error', 'never'],
        'rest-spread-spacing': ['error', 'never'],
        'generator-star-spacing': ['error', { before: false, after: true }],
        'yield-star-spacing': ['error', { before: false, after: true }],
        'template-tag-spacing': ['error', 'never'],
        'switch-colon-spacing': ['error', { after: true, before: false }],
    },
};
