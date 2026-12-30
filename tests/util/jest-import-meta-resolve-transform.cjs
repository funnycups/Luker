'use strict';

// Jest 29's --experimental-vm-modules runtime only sets `import.meta.url` and
// does not populate `import.meta.resolve`. Bridge calls in transformed ESM
// modules to Node's native `import.meta.resolve` exposed by jest-environment.js.
module.exports = {
    process(sourceText) {
        return {
            code: sourceText.replace(
                /\bimport\.meta\.resolve\s*\(/g,
                '((specifier, parent = import.meta.url) => globalThis.__lukerImportMetaResolve(specifier, parent))(',
            ),
        };
    },
};
