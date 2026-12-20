// eslint-rules/no-raw-secret-read.cjs
//
// Custom ESLint rule for the Luker project. Disallows importing or calling raw
// readSecret outside the secret infrastructure modules so request-handling
// layers always go through the strict resolution helpers in
// src/secrets/manager.js (re-exported by src/endpoints/secrets.js).

const path = require('node:path');

const EXEMPT_RELATIVE_PATHS = [
    'src/secrets/manager.js',
    'src/endpoints/secrets.js',
];

// Anchor exemptions to the repo root (one level above this rule file) so
// resolution does not depend on ESLint's working directory.
const EXEMPT_FILES = new Set(
    EXEMPT_RELATIVE_PATHS.map((p) => path.resolve(__dirname, '..', p)),
);
const EXEMPT_SUFFIXES = EXEMPT_RELATIVE_PATHS.map(
    (p) => path.sep + p.split('/').join(path.sep),
);

const SECRET_MODULE_PATTERN = /(?:^|\/)(?:secrets\/manager|secrets)\.js$/;

function isSecretModuleSource(sourceValue) {
    return typeof sourceValue === 'string' && SECRET_MODULE_PATTERN.test(sourceValue);
}

function getIdentifierOrLiteralName(node) {
    if (!node) return null;
    if (node.type === 'Identifier') return node.name;
    if (node.type === 'Literal') return node.value;
    return null;
}

function getImportedName(specifier) {
    return getIdentifierOrLiteralName(specifier.imported);
}

function isRawReadSecretCall(node) {
    const callee = node.callee;
    if (!callee) return false;
    if (callee.type === 'Identifier' && callee.name === 'readSecret') {
        return true;
    }
    if (callee.type === 'MemberExpression' && callee.property) {
        if (!callee.computed && callee.property.type === 'Identifier' && callee.property.name === 'readSecret') {
            return true;
        }
        if (callee.computed && callee.property.type === 'Literal' && callee.property.value === 'readSecret') {
            return true;
        }
    }
    return false;
}

module.exports = {
    meta: {
        type: 'problem',
        docs: {
            description: 'Disallow importing or calling raw readSecret outside secret infrastructure modules',
        },
        schema: [],
        messages: {
            rawSecretImport:
                'Do not import raw readSecret outside src/secrets/manager.js or src/endpoints/secrets.js. ' +
                'Use resolveRequestSecret, requireRequestSecret, or resolveSecretValue instead.',
            rawSecretCall:
                'Do not call raw readSecret outside src/secrets/manager.js or src/endpoints/secrets.js. ' +
                'Use resolveRequestSecret, requireRequestSecret, or resolveSecretValue instead.',
        },
    },
    create(context) {
        const resolved = path.resolve(context.getFilename());
        if (EXEMPT_FILES.has(resolved) || EXEMPT_SUFFIXES.some((s) => resolved.endsWith(s))) {
            return {};
        }

        return {
            ImportDeclaration(node) {
                if (!node.source || !isSecretModuleSource(node.source.value)) {
                    return;
                }
                for (const specifier of node.specifiers) {
                    if (specifier.type === 'ImportSpecifier' && getImportedName(specifier) === 'readSecret') {
                        context.report({
                            node: specifier,
                            messageId: 'rawSecretImport',
                        });
                    }
                }
            },
            ExportNamedDeclaration(node) {
                if (!node.source || !isSecretModuleSource(node.source.value)) {
                    return;
                }
                for (const specifier of node.specifiers) {
                    if (specifier.type === 'ExportSpecifier' && getIdentifierOrLiteralName(specifier.local) === 'readSecret') {
                        context.report({
                            node: specifier,
                            messageId: 'rawSecretImport',
                        });
                    }
                }
            },
            CallExpression(node) {
                if (isRawReadSecretCall(node)) {
                    context.report({
                        node,
                        messageId: 'rawSecretCall',
                    });
                }
            },
        };
    },
};
