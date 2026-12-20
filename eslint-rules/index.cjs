// eslint-plugin-luker — registry of Luker-internal ESLint rules.
const noRawFsInEndpoint = require('./no-raw-fs-in-endpoint.cjs');
const noRawSecretRead = require('./no-raw-secret-read.cjs');

module.exports = {
    rules: {
        'no-raw-fs-in-endpoint': noRawFsInEndpoint,
        'no-raw-secret-read': noRawSecretRead,
    },
};
